"""Python port of pruneManual.js plus the payload half of prune.js and execution.js.

Every write to a user message's content that relates to pruning goes through
rebuild_message_content(), as in the web UI, and the fields written
(originalContent, manualPrunedPaths, modelPrunedPaths, modelPruneActive,
prunedContent, pruneInfo) have the shape the browser reads.
"""
import json
import os
import re
from functools import lru_cache

from src.config import logger
from src.prompt_parser import PRUNED_PREFIX, scan_file_blocks_for_text

DEFAULT_MANUAL_REASON = 'Manually pruned by user'
MAX_REASON_CHARS = 120
MAX_INDEX_ROWS = 2000
MAX_JSON_CANDIDATES = 20
MAX_XML_CANDIDATES = 20
MAX_XML_FILES = 2000
CHARS_PER_TOKEN = 4.0
TOKENIZER_ENV = 'COMBINE_CLI_TOKENIZER'

_HEADER_RE = re.compile(r'-{35}\r?\nFILE: .*?\r?\n-{35}\r?\n')
_OPEN_FENCE_RE = re.compile(r'[ \t]*```[\w.+-]*\r?\n', re.ASCII)
_REASON_STRIP_RE = re.compile(r'[`\x00-\x1f]+')
_SPACES_RE = re.compile(r'\s+')
_XML_OPEN_RE = re.compile(r'<[a-zA-Z0-9_]+_payload>')
_PRUNE_FENCE_RE = re.compile(
    r'```(?:xml)?\s*(<([a-zA-Z0-9_]+_payload)>(?:(?!</\2>)[\s\S])*?<phase>PRUNE</phase>[\s\S]*?</\2>)\s*```', re.I)
_PRUNE_TAG_RE = re.compile(
    r'<([a-zA-Z0-9_]+_payload)>(?:(?!</\1>)[\s\S])*?<phase>PRUNE</phase>[\s\S]*?</\1>', re.I)
_PRUNE_FILE_RE = re.compile(
    r'<file>[\s\S]*?<path>(.*?)</path>[\s\S]*?<stay>(.*?)</stay>[\s\S]*?<reason>([\s\S]*?)</reason>[\s\S]*?</file>', re.I)
_TRAILING_COMMA_RE = re.compile(r',\s*([}\]])')
_FENCE_BEFORE_RE = re.compile(r'```(?:json)?\s*\Z', re.I)
_FENCE_AFTER_RE = re.compile(r'\s*```')


# ---------------------------------------------------------------------------
# Tokens
# ---------------------------------------------------------------------------

@lru_cache(maxsize=1)
def _encoder():
    """tiktoken encoder, or None when it is missing, disabled or cannot load offline."""
    if os.environ.get(TOKENIZER_ENV, '').strip().lower() == 'heuristic':
        return None
    try:
        from src.utils import get_tokenizer
        return get_tokenizer('')
    except Exception as e:  # ImportError, or a failed download of the encoding
        logger.warn(f'tiktoken is unavailable ({e}); token counts use a characters / 4 estimate')
        return None


@lru_cache(maxsize=8192)
def _count_cached(text):
    encoder = _encoder()
    if encoder is not None:
        try:
            return len(encoder.encode(text))
        except Exception as e:
            logger.debug(f'Tokenizer failed, using the estimate instead: {e}')
    return max(1, int(round(len(text) / CHARS_PER_TOKEN)))


def count_tokens(text):
    if not isinstance(text, str) or not text:
        return 0
    return _count_cached(text)


def tokenizer_name():
    encoder = _encoder()
    return getattr(encoder, 'name', 'tiktoken') if encoder is not None else 'characters / 4 estimate'


# ---------------------------------------------------------------------------
# Paths and baselines
# ---------------------------------------------------------------------------

def normalize_path(path):
    if not isinstance(path, str):
        return ''
    return path.strip().replace('\\', '/')


def file_block_key(block):
    if not isinstance(block, dict):
        return ''
    path = normalize_path(block.get('path'))
    if not path:
        return ''
    repo = (block.get('repository') or '').strip() if isinstance(block.get('repository'), str) else ''
    return f'{repo}::{path}' if repo else path


def split_repo_key(key):
    if not isinstance(key, str) or '::' not in key:
        return '', key if isinstance(key, str) else ''
    repo, path = key.split('::', 1)
    return repo, path


def sanitize_reason(reason):
    """Reasons are embedded in the payload, so anything that could end a fence or split a line goes."""
    raw = reason if isinstance(reason, str) else ''
    clean = _SPACES_RE.sub(' ', _REASON_STRIP_RE.sub(' ', raw)).strip()
    return clean[:MAX_REASON_CHARS] if clean else DEFAULT_MANUAL_REASON


def _is_user(msg):
    return isinstance(msg, dict) and msg.get('role') == 'user' and isinstance(msg.get('content'), str)


def get_baseline(msg):
    """Pristine text of a user message, captured once and never overwritten."""
    if not isinstance(msg, dict) or not isinstance(msg.get('content'), str):
        return ''
    original = msg.get('originalContent')
    if not isinstance(original, str) or not original:
        msg['originalContent'] = msg['content']
    return msg['originalContent']


def read_baseline(msg):
    """Non-mutating read of the baseline."""
    if not isinstance(msg, dict) or not isinstance(msg.get('content'), str):
        return ''
    original = msg.get('originalContent')
    return original if isinstance(original, str) and original else msg['content']


def collect_pruned_paths(text):
    """{file key: reason} for every block already carrying the pruned marker."""
    found = {}
    if not isinstance(text, str) or not text:
        return found
    for block in scan_file_blocks_for_text(text):
        if block['isPruned']:
            key = file_block_key(block)
            if key:
                found[key] = block['prunedReason'] or ''
    return found


# ---------------------------------------------------------------------------
# Rewriting content
# ---------------------------------------------------------------------------

def _resolve_target(block, targets):
    full_key = file_block_key(block)
    if full_key in targets:
        return targets[full_key]
    block_repo = (block.get('repository') or '').strip() if isinstance(block.get('repository'), str) else ''
    block_path = normalize_path(block.get('path'))
    if block_repo:
        repo_lower = block_repo.lower()
        for target, reason in targets.items():
            t_repo, t_path = split_repo_key(target)
            if t_repo and t_repo.lower() == repo_lower and t_path == block_path:
                return reason
    if block_path in targets:
        return targets[block_path]
    repo_prefix = f'{block_repo.lower()}/' if block_repo else ''
    for target, reason in targets.items():
        if '::' in target:
            continue
        if repo_prefix and target.lower().startswith(repo_prefix):
            if target[len(repo_prefix):] == block_path:
                return reason
        if block_path.endswith('/' + target):
            return reason
    return None


def _prune_targets(prune_files):
    targets = {}
    for item in prune_files if isinstance(prune_files, list) else []:
        if not isinstance(item, dict) or item.get('stay') is not False:
            continue
        path = normalize_path(item.get('path'))
        if path and item.get('reason'):
            targets[path] = sanitize_reason(item.get('reason'))
    return targets


def prune_files_from_content(content, prune_files):
    """Replaces the body of every matching FILE block with the pruned marker. None when nothing matched."""
    if not isinstance(content, str) or not content:
        return None
    targets = _prune_targets(prune_files)
    if not targets:
        return None
    result = content
    mutated = False
    # Back to front, so every offset still refers to unmodified text when used.
    for block in reversed(scan_file_blocks_for_text(content)):
        if block['isPruned']:
            continue
        reason = _resolve_target(block, targets)
        if reason is None:
            continue
        header = _HEADER_RE.match(content, block['start'], block['end'])
        if not header:
            continue
        body_start = header.end()
        fence = _OPEN_FENCE_RE.match(content, body_start, block['end'])
        marker = f'{PRUNED_PREFIX} {reason})'
        body = (fence.group(0) + marker + '\n```\n\n') if fence else (marker + '\n\n')
        result = result[:body_start] + body + result[block['end']:]
        mutated = True
    return result if mutated else None


# Model prunes are stored per source reply, so one PRUNE payload can never
# overwrite another's file list on the same message:
#   msg['modelPrunes'] = {'<source key>': {'paths': {'a.py': 'reason'}, 'active': True}}
# restoredModelPaths holds files restored by hand; they stay out of every model
# set until a new reply prunes them again. Older threads migrate once into the
# 'legacy' source. Mirrors pruneManual.js.

LEGACY_PRUNE_SOURCE = 'legacy'
LEGACY_MODEL_FIELDS = ('modelPrunedPaths', 'modelPruneActive', 'prunedContent')
MAX_REPAIR_MESSAGES = 20000


def _has_legacy(msg):
    return isinstance(msg, dict) and any(field in msg for field in LEGACY_MODEL_FIELDS)


def _legacy_model_map(msg):
    stored = msg.get('modelPrunedPaths')
    if isinstance(stored, dict):
        found = {}
        for key, reason in stored.items():
            clean = normalize_path(key)
            if clean:
                found[clean] = sanitize_reason(reason)
        return found
    snapshot = msg.get('prunedContent')
    if isinstance(snapshot, str) and snapshot:
        return collect_pruned_paths(snapshot)
    return {}


def _clean_paths(paths):
    clean = {}
    for key, reason in (paths.items() if isinstance(paths, dict) else []):
        normal = normalize_path(key)
        if normal:
            clean[normal] = sanitize_reason(reason)
    return clean


def _source_paths(source):
    paths = source.get('paths') if isinstance(source, dict) else None
    return paths if isinstance(paths, dict) else {}


def _sources(msg):
    sources = msg.get('modelPrunes')
    if not isinstance(sources, dict):
        sources = {}
        msg['modelPrunes'] = sources
    return sources


def _drop_empty(msg, field):
    if isinstance(msg.get(field), dict) and not msg[field]:
        del msg[field]


def migrate_model_prunes(msg):
    """Moves the legacy single-set fields into the 'legacy' source. True when anything moved."""
    if not _is_user(msg) or not _has_legacy(msg):
        return False
    legacy = _legacy_model_map(msg)
    sources = _sources(msg)
    if legacy and not isinstance(sources.get(LEGACY_PRUNE_SOURCE), dict):
        sources[LEGACY_PRUNE_SOURCE] = {'paths': legacy, 'active': msg.get('modelPruneActive') is not False}
    for field in LEGACY_MODEL_FIELDS:
        msg.pop(field, None)
    return True


def write_model_source(msg, key, paths, active=True):
    """Stores one reply's prune set without rebuilding. An empty set removes the source."""
    if not _is_user(msg) or not isinstance(key, str) or not key:
        return False
    migrate_model_prunes(msg)
    clean = _clean_paths(paths)
    if not clean:
        return delete_model_source(msg, key)
    _sources(msg)[key] = {'paths': clean, 'active': active is not False}
    return True


def delete_model_source(msg, key):
    """Removes one reply's prune set without rebuilding. True when it existed."""
    if not _is_user(msg):
        return False
    migrate_model_prunes(msg)
    sources = msg.get('modelPrunes')
    if not isinstance(sources, dict) or key not in sources:
        return False
    del sources[key]
    return True


def clear_model_sources(msg, keep_legacy=False):
    """Drops every source, or every one but 'legacy', without rebuilding."""
    if not _is_user(msg):
        return False
    changed = migrate_model_prunes(msg)
    sources = msg.get('modelPrunes')
    if not isinstance(sources, dict):
        return changed
    for key in [k for k in sources if not (keep_legacy and k == LEGACY_PRUNE_SOURCE)]:
        del sources[key]
        changed = True
    return changed


def clear_restored_marks(msg, keys):
    """Lifts hand restores for paths a new reply has pruned again. No rebuild."""
    restored = msg.get('restoredModelPaths') if isinstance(msg, dict) else None
    if not isinstance(restored, dict):
        return False
    changed = False
    for key in keys if isinstance(keys, (list, tuple, set)) else []:
        normal = normalize_path(key)
        if normal in restored:
            del restored[normal]
            changed = True
    _drop_empty(msg, 'restoredModelPaths')
    return changed


def model_source_paths(msg):
    """Every path any source names, active or not."""
    found = set()
    sources = msg.get('modelPrunes') if isinstance(msg, dict) else None
    if isinstance(sources, dict):
        for source in sources.values():
            found.update(normalize_path(key) for key in _source_paths(source))
    found.discard('')
    return found


def all_model_prune_paths(msg):
    """{path: reason} across every source, ignoring on/off and restores. The token counter bills from this."""
    found = {}
    sources = msg.get('modelPrunes') if isinstance(msg, dict) else None
    if isinstance(sources, dict):
        for source in sources.values():
            for key, reason in _source_paths(source).items():
                found.setdefault(normalize_path(key), sanitize_reason(reason))
    found.pop('', None)
    return found


def _active_model_prunes(msg):
    """Union of the active sources, minus anything restored by hand."""
    active = {}
    if not isinstance(msg, dict):
        return active
    sources = msg.get('modelPrunes')
    if isinstance(sources, dict):
        for source in sources.values():
            if not isinstance(source, dict) or source.get('active') is False:
                continue
            for key, reason in _source_paths(source).items():
                clean = normalize_path(key)
                if clean and clean not in active:
                    active[clean] = sanitize_reason(reason)
    if _has_legacy(msg) and msg.get('modelPruneActive') is not False:
        for key, reason in _legacy_model_map(msg).items():
            active.setdefault(key, reason)
    restored = msg.get('restoredModelPaths')
    if isinstance(restored, dict):
        for key in restored:
            active.pop(normalize_path(key), None)
    return active


def desired_prune_paths(msg):
    """The model's active set plus the user's manual set, as {normalized path: reason}."""
    desired = _active_model_prunes(msg)
    manual = msg.get('manualPrunedPaths') if isinstance(msg, dict) else None
    if isinstance(manual, dict):
        for key, reason in manual.items():
            desired[normalize_path(key)] = sanitize_reason(reason)
    return desired


def build_content_for_paths(msg, path_map):
    """Baseline text with exactly path_map pruned. Non-mutating."""
    baseline = read_baseline(msg)
    if not baseline:
        content = msg.get('content') if isinstance(msg, dict) else None
        return content if isinstance(content, str) else ''
    if not path_map:
        return baseline
    files = [{'path': path, 'stay': False, 'reason': reason} for path, reason in path_map.items()]
    return prune_files_from_content(baseline, files) or baseline


def rebuild_message_content(msg):
    """Recomputes content from the baseline. Idempotent. Returns True when it changed."""
    if not _is_user(msg) or not read_baseline(msg):
        return False
    nxt = build_content_for_paths(msg, desired_prune_paths(msg))
    if msg['content'] == nxt:
        return False
    msg['content'] = nxt
    return True


# ---------------------------------------------------------------------------
# Manual pruning (the drawer)
# ---------------------------------------------------------------------------

def _available_blocks(baseline):
    return scan_file_blocks_for_text(baseline)


def _available_paths(baseline):
    return {file_block_key(block) for block in _available_blocks(baseline)} - {''}


def _apply_key(msg, key, should_prune, reason, model_active):
    restored = msg.get('restoredModelPaths')
    if should_prune:
        manual = msg.get('manualPrunedPaths')
        if not isinstance(manual, dict):
            manual = {}
            msg['manualPrunedPaths'] = manual
        changed = manual.get(key) != reason
        manual[key] = reason
        if isinstance(restored, dict) and key in restored:
            del restored[key]
            changed = True
        return changed
    changed = False
    manual = msg.get('manualPrunedPaths')
    if isinstance(manual, dict) and key in manual:
        del manual[key]
        changed = True
    if key in model_active:
        # Marked rather than deleted from the reply's source, so a replay of
        # that reply cannot prune the file again.
        if not isinstance(restored, dict):
            restored = {}
            msg['restoredModelPaths'] = restored
        restored[key] = True
        changed = True
    return changed


def set_prune_state(messages, keys, should_prune, reason=''):
    """Prunes or restores keys on every user message carrying them. Returns messages touched.

    Restoring clears both the manual and the model set, so a file the AI pruned
    can be brought back directly.
    """
    if not isinstance(messages, list) or not isinstance(keys, (list, tuple, set)):
        return 0
    wanted = {normalize_path(key) for key in keys} - {''}
    if not wanted:
        return 0
    clean_reason = sanitize_reason(reason)
    touched = 0
    for msg in messages:
        if not _is_user(msg):
            continue
        baseline = get_baseline(msg)
        if 'FILE: ' not in baseline:
            continue
        blocks = _available_blocks(baseline)
        available = {file_block_key(block) for block in blocks} - {''}
        if not available:
            continue
        migrate_model_prunes(msg)
        model_active = _active_model_prunes(msg)
        changed = False
        for key in sorted(wanted):
            if key in available:
                changed = _apply_key(msg, key, should_prune, clean_reason, model_active) or changed
                continue
            if '::' not in key:
                for block in blocks:
                    if normalize_path(block['path']) == key:
                        full_key = file_block_key(block)
                        if full_key:
                            changed = _apply_key(msg, full_key, should_prune, clean_reason, model_active) or changed
        if not changed:
            continue
        _drop_empty(msg, 'manualPrunedPaths')
        _drop_empty(msg, 'restoredModelPaths')
        rebuild_message_content(msg)
        touched += 1
    return touched


def restore_all_manual(messages):
    """Drops every manual prune, leaving the model's set intact."""
    touched = 0
    for msg in messages if isinstance(messages, list) else []:
        if _is_user(msg) and 'manualPrunedPaths' in msg:
            del msg['manualPrunedPaths']
            rebuild_message_content(msg)
            touched += 1
    return touched


def set_model_source_active(msg, key, active):
    """Turns one reply's prunes on or off and rebuilds. True when the state changed."""
    if not _is_user(msg):
        return False
    migrate_model_prunes(msg)
    sources = msg.get('modelPrunes')
    source = sources.get(key) if isinstance(sources, dict) else None
    if not isinstance(source, dict):
        return False
    wanted = active is not False
    if (source.get('active') is not False) == wanted:
        return False
    source['active'] = wanted
    rebuild_message_content(msg)
    return True


# ---------------------------------------------------------------------------
# File index
# ---------------------------------------------------------------------------

def _extension(key):
    name = key.rsplit('/', 1)[-1]
    dot = name.rfind('.')
    return name[dot + 1:].lower() if dot > 0 else ''


def _new_row(key, path, repository, index):
    return {'key': key, 'path': path, 'repository': repository, 'ext': _extension(normalize_path(path)),
            'tokens': 0, 'prunedTokens': 0, 'count': 0, 'prunedCount': 0, 'manualCount': 0,
            'partialCount': 0, 'reason': '', 'firstIndex': index, 'labels': [], 'occurrences': []}


def _add_occurrence(row, block, index, label, is_pruned, is_manual, reason):
    tokens = count_tokens(block['content'])
    row['occurrences'].append({'messageIndex': index, 'label': label, 'tokens': tokens,
                               'isPruned': is_pruned, 'isManual': is_manual})
    row['count'] += 1
    row['tokens'] += tokens
    if is_pruned:
        row['prunedCount'] += 1
        row['prunedTokens'] += tokens
        if not row['reason']:
            row['reason'] = reason
    if is_manual:
        row['manualCount'] += 1
    if block['isPartial']:
        row['partialCount'] += 1
    if label not in row['labels']:
        row['labels'].append(label)


def build_file_index(messages):
    """One row per distinct path across every user message, with its occurrences.

    State comes from the live text and sizes from the baseline, so a pruned file
    still reports what it would cost if restored.
    """
    rows = {}
    user_count = 0
    for index, msg in enumerate(messages if isinstance(messages, list) else []):
        if len(rows) >= MAX_INDEX_ROWS:
            break
        if not _is_user(msg):
            continue
        user_count += 1
        baseline = read_baseline(msg)
        if 'FILE: ' not in baseline:
            continue
        pruned_now = collect_pruned_paths(msg['content'])
        manual = msg.get('manualPrunedPaths') if isinstance(msg.get('manualPrunedPaths'), dict) else {}
        label = f'U{user_count}'
        for block in scan_file_blocks_for_text(baseline):
            key = file_block_key(block)
            if not key:
                continue
            row = rows.get(key)
            if row is None:
                if len(rows) >= MAX_INDEX_ROWS:
                    continue
                row = _new_row(key, block['path'], block.get('repository') or '', index)
                rows[key] = row
            _add_occurrence(row, block, index, label, key in pruned_now, key in manual, pruned_now.get(key, ''))
    result = list(rows.values())
    for row in result:
        row['isPruned'] = row['count'] > 0 and row['prunedCount'] == row['count']
        row['isMixed'] = 0 < row['prunedCount'] < row['count']
        row['isPartial'] = row['partialCount'] > 0
    return result


# ---------------------------------------------------------------------------
# Payload scanning (execution.js)
# ---------------------------------------------------------------------------

def _json_object_end(text, start):
    """Index of the brace closing the object opened at start, or -1. Respects string quoting."""
    depth = 0
    in_string = False
    escape_next = False
    for index in range(start, len(text)):
        ch = text[index]
        if escape_next:
            escape_next = False
        elif ch == '\\':
            escape_next = True
        elif ch == '"':
            in_string = not in_string
        elif not in_string:
            if ch == '{':
                depth += 1
            elif ch == '}':
                depth -= 1
                if depth == 0:
                    return index
    return -1


def scan_json_objects(text):
    """Top-level {...} objects in text, each with its enclosing markdown fence range."""
    results = []
    if not isinstance(text, str) or not text:
        return results
    cursor = 0
    for _ in range(MAX_JSON_CANDIDATES):
        start = text.find('{', cursor)
        if start == -1:
            break
        end = _json_object_end(text, start)
        if end == -1:
            cursor = start + 1
            continue
        block_start, block_end = start, end + 1
        before = _FENCE_BEFORE_RE.search(text, 0, block_start)
        if before:
            block_start = before.start()
        after = _FENCE_AFTER_RE.match(text, block_end)
        if after:
            block_end = after.end()
        results.append({'raw': text[start:end + 1], 'fullBlock': text[block_start:block_end],
                        'start': block_start, 'end': block_end})
        cursor = end + 1
    return results


def _clean_json_string(raw):
    """Escapes raw control characters inside JSON strings, which models often emit."""
    out = []
    in_string = False
    escape_next = False
    for ch in raw:
        if escape_next:
            escape_next = False
            out.append(ch)
        elif ch == '\\':
            escape_next = True
            out.append(ch)
        elif ch == '"':
            in_string = not in_string
            out.append(ch)
        elif in_string and ord(ch) < 0x20:
            out.append(json.dumps(ch)[1:-1])
        else:
            out.append(ch)
    return ''.join(out)


def safe_json_parse(raw):
    """json.loads with the web UI's two fallbacks; None when nothing parses."""
    if not isinstance(raw, str) or not raw:
        return None
    cleaned = _clean_json_string(raw)
    for candidate in (raw, cleaned, _TRAILING_COMMA_RE.sub(r'\1', cleaned)):
        try:
            return json.loads(candidate)
        except (ValueError, RecursionError):
            continue
    return None


def has_xml_payload_tag(text):
    return isinstance(text, str) and '_payload>' in text and bool(_XML_OPEN_RE.search(text))


def _parse_prune_xml_files(xml):
    files = []
    for match in _PRUNE_FILE_RE.finditer(xml):
        if len(files) >= MAX_XML_FILES:
            break
        files.append({'path': match.group(1).strip(), 'stay': match.group(2).strip().lower() == 'true',
                      'reason': match.group(3).strip()})
    return files


def _xml_entry(raw, full, start, end):
    files = _parse_prune_xml_files(raw)
    return {'format': 'xml', 'raw': raw, 'fullBlock': full, 'start': start, 'end': end,
            'data': {'phase': 'PRUNE', 'files': files}, 'files': files}


def _scan_prune_xml(text):
    results = []
    for match in _PRUNE_FENCE_RE.finditer(text):
        if len(results) >= MAX_XML_CANDIDATES:
            break
        results.append(_xml_entry(match.group(1), match.group(0), match.start(), match.end()))
    if results:
        return results
    for match in _PRUNE_TAG_RE.finditer(text):
        if len(results) >= MAX_XML_CANDIDATES:
            break
        results.append(_xml_entry(match.group(0), match.group(0), match.start(), match.end()))
    return results


def extract_all_prune_payloads(text):
    """Every JSON and XML PRUNE payload in text, in document order."""
    if not isinstance(text, str) or not text:
        return []
    payloads = []
    for candidate in scan_json_objects(text):
        data = safe_json_parse(candidate['raw'])
        if isinstance(data, dict) and data.get('phase') == 'PRUNE' and isinstance(data.get('files'), list):
            payloads.append(dict(candidate, format='json', data=data, files=data['files']))
    if 'PRUNE' in text and has_xml_payload_tag(text):
        payloads.extend(_scan_prune_xml(text))
    payloads.sort(key=lambda payload: payload['start'])
    return payloads


def extract_execution_payloads(text):
    """Every JSON EXECUTION payload in text, for rendering as a card."""
    found = []
    if not isinstance(text, str) or not text:
        return found
    for candidate in scan_json_objects(text):
        data = safe_json_parse(candidate['raw'])
        if isinstance(data, dict) and data.get('phase') == 'EXECUTION' and isinstance(data.get('files'), list):
            found.append(dict(candidate, format='json', data=data))
    return found


# ---------------------------------------------------------------------------
# Applying model prunes (prune.js)
# ---------------------------------------------------------------------------

def _index_of(messages, target):
    for index, msg in enumerate(messages):
        if msg is target:
            return index
    return -1


def _path_token_map(messages, limit):
    tokens = {}
    for msg in messages[:limit]:
        if not _is_user(msg):
            continue
        baseline = get_baseline(msg)
        if 'FILE: ' not in baseline:
            continue
        for block in scan_file_blocks_for_text(baseline):
            if block['isPruned']:
                continue
            size = count_tokens(block['content'])
            full_key = file_block_key(block)
            bare = normalize_path(block['path'])
            if full_key:
                tokens[full_key] = tokens.get(full_key, 0) + size
            if bare and bare != full_key:
                tokens[bare] = tokens.get(bare, 0) + size
    return tokens


def prune_source_key(assistant_msg, index):
    """Stable key for the reply a payload came from, matching pruneSourceKey in prune.js."""
    if not isinstance(assistant_msg, dict):
        return ''
    variants = assistant_msg.get('variants')
    if isinstance(variants, list) and variants:
        active = assistant_msg.get('activeVariant')
        if not (isinstance(active, int) and not isinstance(active, bool) and 0 <= active < len(variants)):
            active = 0
        entry = variants[active]
        vid = entry.get('vid') if isinstance(entry, dict) else None
        if isinstance(vid, str) and vid:
            return f'vid:{vid}'
    ts = assistant_msg.get('ts')
    if isinstance(ts, (int, float)) and not isinstance(ts, bool) and ts > 0:
        return f'ts:{int(ts)}'
    return f'at:{index}' if isinstance(index, int) and index >= 0 else ''


def _info_targets(info):
    targets = info.get('targetIndices')
    if not isinstance(targets, list):
        single = info.get('userMsgIndex', -1)
        targets = [single] if isinstance(single, int) and single > -1 else []
    return [t for t in targets if isinstance(t, int) and not isinstance(t, bool)]


def _apply_model_prunes(messages, limit, prune_files, source):
    """Writes one reply's source onto every earlier user message it prunes.

    Returns (targets, touched, saved). Rebuilding is left to the caller.
    """
    targets, touched, saved = [], [], 0
    for index in range(limit - 1, -1, -1):
        msg = messages[index]
        if not _is_user(msg):
            continue
        baseline = get_baseline(msg)
        if not baseline:
            continue
        pruned = prune_files_from_content(baseline, prune_files)
        paths = {}
        if pruned:
            before = collect_pruned_paths(baseline)
            paths = {path: reason for path, reason in collect_pruned_paths(pruned).items() if path not in before}
        if not paths:
            # A source this reply no longer accounts for is stale.
            if delete_model_source(msg, source['key']):
                touched.append(index)
            continue
        write_model_source(msg, source['key'], paths, source['active'])
        if source['fresh']:
            clear_restored_marks(msg, list(paths))
        saved += max(0, count_tokens(baseline) - count_tokens(pruned))
        targets.append(index)
        touched.append(index)
    return targets, touched, saved


def _payload_item(payload, token_map):
    dropped, kept, saved = [], [], 0
    files = payload.get('files') if isinstance(payload.get('files'), list) else []
    for entry in files:
        if not isinstance(entry, dict):
            continue
        path = str(entry.get('path') or '').strip()
        reason = sanitize_reason(entry.get('reason') or '')
        if entry.get('stay') is True:
            kept.append({'path': path, 'reason': reason})
            continue
        tokens = token_map.get(normalize_path(path), 0)
        dropped.append({'path': path, 'reason': reason, 'tokens': tokens})
        saved += tokens
    return {'raw': payload['raw'], 'fullBlock': payload['fullBlock'], 'start': payload['start'],
            'end': payload['end'], 'dropped': dropped, 'kept': kept, 'tokensSaved': saved}


def _apply_payload(assistant_msg, messages, fresh, rebuild):
    """(pruneInfo or None, user indices whose prune state changed). Mirrors applyPrunePayload in prune.js."""
    if not isinstance(assistant_msg, dict) or not isinstance(assistant_msg.get('content'), str):
        return None, []
    payloads = extract_all_prune_payloads(assistant_msg['content'])
    if not payloads:
        assistant_msg.pop('pruneInfo', None)
        return None, []
    if not isinstance(messages, list) or len(messages) < 2:
        return None, []
    position = _index_of(messages, assistant_msg)
    limit = position if position > -1 else len(messages)
    source_key = prune_source_key(assistant_msg, position)
    if not source_key:
        return None, []
    previous = assistant_msg.get('pruneInfo')
    active = not (isinstance(previous, dict) and previous.get('isPruned') is False)
    token_map = _path_token_map(messages, limit)
    prune_files = [entry for payload in payloads for entry in (payload.get('files') or [])]
    source = {'key': source_key, 'active': active, 'fresh': bool(fresh)}
    targets, touched, saved = _apply_model_prunes(messages, limit, prune_files, source)
    if rebuild:
        for index in touched:
            rebuild_message_content(messages[index])
    info = {
        'isPruned': active,
        'tokensSaved': saved,
        'targetIndices': targets,
        'userMsgIndex': targets[0] if targets else -1,
        'items': [_payload_item(payload, token_map) for payload in payloads],
        'sourceKey': source_key,
    }
    assistant_msg['pruneInfo'] = info
    return info, touched


def handle_prune_payload(assistant_msg, messages, fresh=False):
    """Applies the PRUNE payloads in assistant_msg to every earlier user message, as its own source.

    Earlier replies' prunes on the same message are kept. fresh marks a reply that
    just arrived, which lifts hand restores for the files it prunes. Writes and
    returns pruneInfo, or returns None when the reply has no payload.
    """
    return _apply_payload(assistant_msg, messages, fresh, True)[0]


def toggle_prune_source(assistant_msg, messages, active):
    """The prune card toggle: turns only this reply's prunes on or off. Returns user messages changed.

    A card saved before sources existed registers its own source first.
    """
    info = assistant_msg.get('pruneInfo') if isinstance(assistant_msg, dict) else None
    if not isinstance(info, dict) or not isinstance(messages, list):
        return 0
    info['isPruned'] = bool(active)
    key = info.get('sourceKey')
    if not isinstance(key, str) or not key:
        _, touched = _apply_payload(assistant_msg, messages, False, True)
        return len(touched)
    count = 0
    for index in _info_targets(info):
        if 0 <= index < len(messages) and set_model_source_active(messages[index], key, active):
            count += 1
    return count


def _sources_to_drop(msg, index):
    key = msg['pruneInfo'].get('sourceKey')
    if isinstance(key, str) and key:
        return [key]
    # A card from before sources existed: its derived key, plus the legacy set.
    derived = prune_source_key(msg, index)
    return [derived, LEGACY_PRUNE_SOURCE] if derived else [LEGACY_PRUNE_SOURCE]


def restore_pruned_from_index(messages, cut_index):
    """Removes the prune sources of replies after cut_index. Other replies' and manual prunes stay.

    Returns the number of user messages touched.
    """
    if not isinstance(messages, list) or not isinstance(cut_index, int):
        return 0
    touched = set()
    for position in range(max(0, cut_index + 1), len(messages)):
        msg = messages[position]
        info = msg.get('pruneInfo') if isinstance(msg, dict) else None
        if not isinstance(info, dict):
            continue
        keys = _sources_to_drop(msg, position)
        for index in _info_targets(info):
            if 0 <= index <= cut_index and index < len(messages) and _is_user(messages[index]):
                removed = [delete_model_source(messages[index], key) for key in keys]
                if any(removed):
                    touched.add(index)
    for index in sorted(touched):
        rebuild_message_content(messages[index])
    return len(touched)


def _replay(messages, limit, touched):
    """Re-applies every reply's payloads in thread order. Returns how many replies carry one."""
    payloads = 0
    for index in range(limit):
        msg = messages[index]
        if not isinstance(msg, dict) or msg.get('role') != 'assistant' or msg.get('isError'):
            continue
        content = msg.get('content')
        if 'pruneInfo' not in msg and not (isinstance(content, str) and 'PRUNE' in content):
            continue
        info, changed = _apply_payload(msg, messages, False, False)
        touched.update(changed)
        if info:
            payloads += 1
    return payloads


def _restore_uncovered_legacy(msg, source):
    covered = model_source_paths(msg)
    rest = {path: reason for path, reason in _source_paths(source).items() if normalize_path(path) not in covered}
    if rest:
        write_model_source(msg, LEGACY_PRUNE_SOURCE, rest, source.get('active') is not False)


def repair_chat_prunes(messages):
    """Fix prunes in this chat: rebuilds every reply's prune source from the payloads in the thread.

    Prunes an older build let a later payload overwrite come back. Each card keeps
    its own on/off state, manual prunes and hand restores are untouched, and a legacy
    prune no remaining payload accounts for is kept. Returns {'payloads', 'messages',
    'before', 'after'}: replies with a payload, user messages whose content changed,
    and AI-pruned files before and after.
    """
    report = {'payloads': 0, 'messages': 0, 'before': 0, 'after': 0}
    if not isinstance(messages, list):
        return report
    limit = min(len(messages), MAX_REPAIR_MESSAGES)
    legacy = {}
    touched = set()
    for index in range(limit):
        msg = messages[index]
        if not _is_user(msg):
            continue
        report['before'] += len(_active_model_prunes(msg))
        migrate_model_prunes(msg)
        sources = msg.get('modelPrunes')
        saved = sources.get(LEGACY_PRUNE_SOURCE) if isinstance(sources, dict) else None
        if isinstance(saved, dict):
            legacy[index] = saved
        if clear_model_sources(msg):
            touched.add(index)
    report['payloads'] = _replay(messages, limit, touched)
    for index, source in legacy.items():
        _restore_uncovered_legacy(messages[index], source)
    for index in sorted(touched):
        if rebuild_message_content(messages[index]):
            report['messages'] += 1
    report['after'] = sum(len(_active_model_prunes(msg)) for msg in messages[:limit] if _is_user(msg))
    return report
