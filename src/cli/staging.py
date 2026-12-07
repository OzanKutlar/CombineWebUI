"""Python port of pages/static/js/composer.js: a staged combineCopy paste.

The full payload is kept as pasted. On send it is rebuilt from that text:
dropped files and sections are cut out and the request spans take the edited
request. Nothing else is touched, so an unedited paste is sent byte for byte.
"""
import re

from src.prompt_parser import parse_combinecopy_prompt

MAX_PASTE_CHARS = 20_000_000
MAX_EDITS = 4000
# Every combineCopy header and FILE block contains it, so it is a cheap gate.
PASTE_MARKER = '---'
FILE_SEP = '-' * 35
_FILE_CONTEXT_HEADER_RE = re.compile(r'^--- (?:REQUESTED )?FILE CONTEXT ---[ \t]*\r?\n?', re.M)
_TRAILING_FENCE_RE = re.compile(r'\n```$')
KIND_FILE = 'file'
KIND_SECTION = 'section'
KIND_REPO = 'repo'


def parse_paste_text(text):
    """The parsed payload for pasted text, or None when it is not worth parsing."""
    if not isinstance(text, str) or not text or len(text) > MAX_PASTE_CHARS or PASTE_MARKER not in text:
        return None
    return parse_combinecopy_prompt(text)


def is_stageable(parsed):
    """Only payloads carrying something besides the request are staged."""
    if not isinstance(parsed, dict) or parsed.get('isStructured') is not True:
        return False
    return bool(parsed.get('files')) or bool(parsed.get('sections'))


def _valid_range(raw, start, end):
    return isinstance(start, int) and isinstance(end, int) and 0 <= start <= end <= len(raw)


def _removal_edits(raw, items, removed):
    edits = []
    for index in sorted(removed):
        if 0 <= index < len(items):
            item = items[index]
            if _valid_range(raw, item.get('start'), item.get('end')):
                edits.append((item['start'], item['end'], ''))
    return edits


def _span_text(raw, span, text):
    """What one request span becomes once the request is text."""
    if span.get('kind') == 'preamble':
        return text if span.get('primary') else ''
    if not span.get('empty'):
        return text
    if not text:
        return ''
    # An empty header body is an insertion point, so it needs its own line.
    lead = '\n' if span['start'] > 0 and raw[span['start'] - 1] != '\n' else ''
    return lead + text + '\n'


def _request_edits(raw, parsed, text):
    edits = []
    for span in parsed.get('requestSpans') or []:
        if isinstance(span, dict) and _valid_range(raw, span.get('start'), span.get('end')):
            edits.append((span['start'], span['end'], _span_text(raw, span, text)))
    return edits


def _apply_edits(raw, edits):
    """Applies non-overlapping edits front to back. An overlapping edit is skipped."""
    out = []
    cursor = 0
    for start, end, text in sorted(edits[:MAX_EDITS], key=lambda edit: (edit[0], edit[1])):
        if start < cursor:
            continue
        out.append(raw[cursor:start])
        out.append(text)
        cursor = end
    out.append(raw[cursor:])
    return ''.join(out)


def _normalize_path(path):
    return path.strip().replace('\\', '/') if isinstance(path, str) else ''


def _file_key(item):
    path = _normalize_path(item.get('path') if isinstance(item, dict) else '')
    if not path:
        return ''
    repo = (item.get('repository') or '').strip() if isinstance(item.get('repository'), str) else ''
    return f'{repo}::{path}' if repo else path


def _extract_file_block(raw, item):
    if isinstance(item, dict) and _valid_range(raw, item.get('start'), item.get('end')):
        chunk = raw[item['start']:item['end']].rstrip()
        if _TRAILING_FENCE_RE.search(chunk):
            return chunk + '\n\n'
    path = (item.get('path') or '').strip() if isinstance(item, dict) else ''
    body = (item.get('content') or '') if isinstance(item, dict) else ''
    return f'{FILE_SEP}\nFILE: {path}\n{FILE_SEP}\n```\n{body}\n```\n\n'


def _dedup_incoming(files):
    out = []
    by_key = {}
    for item in files:
        if not isinstance(item, dict):
            continue
        key = _file_key(item)
        if not key:
            out.append(item)
            continue
        if key in by_key:
            prev = by_key[key]
            if not item.get('isPruned') or out[prev].get('isPruned'):
                out[prev] = item
            continue
        by_key[key] = len(out)
        out.append(item)
    return out


def _find_file_insert_target(raw, parsed):
    files = parsed.get('files') or []
    if files:
        return files[-1]['end'], False
    match = _FILE_CONTEXT_HEADER_RE.search(raw)
    if match:
        return match.end(), False
    sections = parsed.get('sections') or []
    ast = [s for s in sections if isinstance(s.get('id'), str) and s['id'].startswith('ast_map_')]
    if ast and isinstance(ast[-1].get('end'), int):
        return ast[-1]['end'], True
    if sections and isinstance(sections[0].get('start'), int):
        return sections[0]['start'], True
    return len(raw), True


def _orphan_repo_edits(raw, parsed, removed_files):
    markers = parsed.get('repoMarkers') or []
    if not markers:
        return []
    active_repos = set()
    for idx, item in enumerate(parsed.get('files') or []):
        if idx in removed_files:
            continue
        repo = (item.get('repository') or '').strip() if isinstance(item, dict) else ''
        if repo:
            active_repos.add(repo)
    edits = []
    for marker in markers:
        if marker.get('name') not in active_repos and _valid_range(raw, marker.get('start'), marker.get('end')):
            edits.append((marker['start'], marker['end'], ''))
    return edits


class Staging:
    """A pasted payload waiting for send, with files or sections dropped and an editable request."""

    def __init__(self, raw, parsed):
        if not isinstance(raw, str) or not raw or not is_stageable(parsed):
            raise ValueError('Only a structured combineCopy payload can be staged.')
        self.raw = raw
        self.parsed = parsed
        self.removed_files = set()
        self.removed_sections = set()
        self.request_text = parsed.get('userRequest') or ''

    @property
    def files(self):
        return self.parsed.get('files') or []

    @property
    def sections(self):
        return self.parsed.get('sections') or []

    @property
    def repositories(self):
        return self.parsed.get('repositories') or []

    @property
    def loose_file_indices(self):
        return self.parsed.get('looseFileIndices') or []

    def set_removed(self, kind, index, removed):
        """Drops or restores one item (or a whole repository). Returns False for an invalid index."""
        if kind == KIND_REPO:
            repos = self.repositories
            if not isinstance(index, int) or not 0 <= index < len(repos):
                return False
            for file_idx in repos[index].get('fileIndices') or []:
                if removed:
                    self.removed_files.add(file_idx)
                else:
                    self.removed_files.discard(file_idx)
            return True
        if kind == KIND_FILE:
            items, chosen = self.files, self.removed_files
        else:
            items, chosen = self.sections, self.removed_sections
        if not isinstance(index, int) or not 0 <= index < len(items):
            return False
        if removed:
            chosen.add(index)
        else:
            chosen.discard(index)
        return True

    def append(self, raw, parsed):
        """Merges another structured payload (files, repos, AST maps) into this staging."""
        if not isinstance(raw, str) or not raw or not isinstance(parsed, dict) or parsed.get('isStructured') is not True:
            return False
        inc_files = parsed.get('files') or []
        existing_ast_repos = {(s.get('repository') or '').strip() for s in self.sections
                              if isinstance(s.get('id'), str) and s['id'].startswith('ast_map_')}
        new_ast_maps = []
        for sec in parsed.get('sections') or []:
            if isinstance(sec.get('id'), str) and sec['id'].startswith('ast_map_'):
                repo = (sec.get('repository') or '').strip()
                if repo and repo not in existing_ast_repos:
                    existing_ast_repos.add(repo)
                    new_ast_maps.append(sec)
        if not inc_files and not new_ast_maps:
            return False

        existing_by_key = {}
        last_idx_by_repo = {}
        for idx, item in enumerate(self.files):
            key = _file_key(item)
            if key:
                existing_by_key[key] = idx
            repo = (item.get('repository') or '').strip() if isinstance(item, dict) else ''
            last_idx_by_repo[repo] = idx

        removed_keys = {_file_key(self.files[idx]) for idx in self.removed_files if 0 <= idx < len(self.files)} - {''}
        removed_sec_keys = {(self.sections[idx].get('title', ''), self.sections[idx].get('repository') or '')
                            for idx in self.removed_sections if 0 <= idx < len(self.sections)}

        edits = []
        inserts = {} 
        new_repo_groups = {}
        new_repo_order = []
        replaced_last = False

        if new_ast_maps:
            ast_sections = [s for s in self.sections if isinstance(s.get('id'), str) and s['id'].startswith('ast_map_')]
            if ast_sections and isinstance(ast_sections[-1].get('end'), int):
                ast_off = ast_sections[-1]['end']
            else:
                hdr = _FILE_CONTEXT_HEADER_RE.search(self.raw)
                ast_off = hdr.start() if hdr else (self.files[0]['start'] if self.files else len(self.raw))
            lead = '\n' if ast_off > 0 and self.raw[ast_off - 1] != '\n' else ''
            ast_text = ''.join(f'--- DIRECTORY AST MAP ---\n{s["body"]}\n\n' for s in new_ast_maps)
            inserts[ast_off] = inserts.get(ast_off, '') + lead + ast_text

        for inc in _dedup_incoming(inc_files):
            key = _file_key(inc)
            if key:
                removed_keys.discard(key)
            if key and key in existing_by_key:
                ex_idx = existing_by_key[key]
                ex_file = self.files[ex_idx]
                if inc.get('isPruned') and not ex_file.get('isPruned'):
                    continue
                if _valid_range(self.raw, ex_file.get('start'), ex_file.get('end')):
                    edits.append((ex_file['start'], ex_file['end'], _extract_file_block(raw, inc)))
                    if ex_idx == len(self.files) - 1:
                        replaced_last = True
                    continue
            repo = (inc.get('repository') or '').strip() if isinstance(inc, dict) else ''
            block_text = _extract_file_block(raw, inc)
            if repo in last_idx_by_repo:
                t_idx = last_idx_by_repo[repo]
                off = self.files[t_idx]['end']
                if t_idx == len(self.files) - 1:
                    replaced_last = True
                lead = '\n' if off > 0 and self.raw[off - 1] != '\n' and off not in inserts else ''
                inserts[off] = inserts.get(off, '') + lead + block_text
            else:
                if repo not in new_repo_groups:
                    new_repo_groups[repo] = []
                    new_repo_order.append(repo)
                new_repo_groups[repo].append(block_text)

        if new_repo_order:
            target_off, needs_hdr = _find_file_insert_target(self.raw, self.parsed)
            last_ex_repo = ((self.files[-1].get('repository') or '').strip()) if self.files else ''
            chunk = '--- FILE CONTEXT ---\n' if (needs_hdr and target_off not in inserts) else ''
            for pos, repo in enumerate(new_repo_order):
                blocks = ''.join(new_repo_groups[repo])
                if repo:
                    chunk += f'REPOSITORY: {repo}\n\n{blocks}'
                else:
                    needs_reset = (not needs_hdr) and pos == 0 and bool(last_ex_repo)
                    chunk += ('--- FILE CONTEXT ---\n' if needs_reset else '') + blocks
            lead = '\n' if (not replaced_last and target_off > 0 and self.raw[target_off - 1] != '\n' and target_off not in inserts) else ''
            inserts[target_off] = inserts.get(target_off, '') + lead + chunk

        for off, text in inserts.items():
            edits.append((off, off, text))

        next_raw = _apply_edits(self.raw, edits) if edits else self.raw
        if len(next_raw) > MAX_PASTE_CHARS:
            return False
        next_parsed = parse_paste_text(next_raw) if edits else self.parsed
        if not is_stageable(next_parsed):
            return False

        self.raw = next_raw
        self.parsed = next_parsed
        self.removed_files = {idx for idx, f in enumerate(self.files) if _file_key(f) in removed_keys}
        self.removed_sections = {idx for idx, s in enumerate(self.sections)
                                 if (s.get('title', ''), s.get('repository') or '') in removed_sec_keys}
        if not self.request_text.strip() and next_parsed.get('userRequest'):
            self.request_text = next_parsed['userRequest']
        return True

    def compose(self):
        """The text that will actually be sent."""
        edits = _removal_edits(self.raw, self.files, self.removed_files)
        edits += _orphan_repo_edits(self.raw, self.parsed, self.removed_files)
        edits += _removal_edits(self.raw, self.sections, self.removed_sections)
        request = self.request_text.strip()
        prefix = ''
        if request != (self.parsed.get('userRequest') or '').strip():
            swaps = _request_edits(self.raw, self.parsed, request)
            if swaps:
                edits += swaps
            elif request:
                # A payload with nowhere to hold a request gets it as a preamble.
                prefix = request + '\n\n'
        if not edits:
            return prefix + self.raw
        return prefix + _apply_edits(self.raw, edits)
