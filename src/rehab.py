"""Persistent storage, inbox ingestion, and summary stats for Rehab Exam Studio.

Each session snapshots one code change (diff hunks plus optional full before/after
text) alongside every exam attempt taken against it, so spaced review always
has the real code on screen. Both HTTP server mode and portless Desktop Mode
read and write the same directory under APP_DIR.
"""
import json
import re
import secrets
import time
from pathlib import Path

from src.config import REHAB_DIR, REHAB_INBOX_DIR, REHAB_SESSIONS_DIR, logger
from src.events import broadcast_event
from src.history import atomic_write_json

REHAB_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,128}$")

REHAB_CATEGORIES = (
    "control-flow",
    "edge-cases",
    "state-mutation",
    "error-handling",
    "data-flow",
    "api-contract",
    "architecture",
)
VALID_MODES = frozenset((
    "defense",
    "teachback",
    "hunk_signoff",
    "pr_review",
    "spotlight",
    "cloze",
    "contract_cloze",
    "tracer",
    "dataflow",
    "bughunt",
    "reconstruct",
    "mixed",
))
VALID_VERDICTS = frozenset(("strong", "partial", "missed"))
VALID_ACTIONS = frozenset(("create", "modify", "delete", "command"))
VALID_DIFFICULTIES = frozenset(("standard", "strict"))

MAX_REHAB_SESSIONS = 500
MAX_INBOX_FILES = 100
MAX_SESSION_FILES = 60
MAX_FILE_CHARS = 200000
MAX_HUNKS_PER_FILE = 100
MAX_EXAMS_PER_SESSION = 50
MAX_QUESTIONS_PER_EXAM = 20
MAX_FOLLOWUPS_PER_QUESTION = 30
MAX_MISSED_POINTS = 10
MAX_TITLE_CHARS = 240
MAX_TEXT_CHARS = 16000
MAX_DATA_DEPTH = 6
MAX_DATA_KEYS = 80
MAX_DATA_LIST_ITEMS = 120


def sanitize_rehab_id(raw_id) -> str:
    if not isinstance(raw_id, str):
        return ""
    clean = raw_id.strip()
    if REHAB_ID_RE.match(clean) and clean not in (".", ".."):
        return clean
    return ""


def generate_session_id() -> str:
    return f"rehab_{int(time.time() * 1000)}_{secrets.token_hex(3)}"


def ensure_rehab_dirs() -> None:
    REHAB_DIR.mkdir(parents=True, exist_ok=True)
    REHAB_SESSIONS_DIR.mkdir(parents=True, exist_ok=True)
    REHAB_INBOX_DIR.mkdir(parents=True, exist_ok=True)


def _clip_str(value, limit: int) -> str:
    if not isinstance(value, str):
        return ""
    return value[:limit]


def _clean_int_or_none(value):
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)):
        num = int(value)
        return num if num >= 0 else None
    return None


def _clean_timestamp(value, fallback: int) -> int:
    if isinstance(value, bool) or value is None:
        return fallback
    if isinstance(value, (int, float)) and value > 0:
        return int(value)
    return fallback


def _clean_hunk(raw) -> dict | None:
    if not isinstance(raw, dict):
        return None
    search = _clip_str(raw.get("search"), MAX_FILE_CHARS)
    replace = _clip_str(raw.get("replace"), MAX_FILE_CHARS)
    if not search and not replace:
        return None
    return {"search": search, "replace": replace}


def _clean_file(raw) -> dict | None:
    if not isinstance(raw, dict):
        return None
    path = _clip_str(raw.get("path"), 512).strip()
    if not path:
        return None
    action = str(raw.get("action") or "modify").strip().lower()
    if action not in VALID_ACTIONS:
        action = "modify"
    raw_hunks = raw.get("hunks") if isinstance(raw.get("hunks"), list) else []
    hunks = []
    for item in raw_hunks[:MAX_HUNKS_PER_FILE]:
        cleaned = _clean_hunk(item)
        if cleaned is not None:
            hunks.append(cleaned)
    old_text = raw.get("oldText") if isinstance(raw.get("oldText"), str) else None
    new_text = raw.get("newText") if isinstance(raw.get("newText"), str) else None
    if old_text is not None:
        old_text = old_text[:MAX_FILE_CHARS]
    if new_text is not None:
        new_text = new_text[:MAX_FILE_CHARS]
    return {
        "path": path,
        "action": action,
        "hunks": hunks,
        "oldText": old_text,
        "newText": new_text,
        "added": _clean_int_or_none(raw.get("added")),
        "removed": _clean_int_or_none(raw.get("removed")),
    }


def _clean_grade(raw) -> dict | None:
    if not isinstance(raw, dict):
        return None
    verdict = str(raw.get("verdict") or "").strip().lower()
    if verdict not in VALID_VERDICTS:
        return None
    default_score = 2 if verdict == "strong" else (1 if verdict == "partial" else 0)
    raw_missed = raw.get("missedPoints") if isinstance(raw.get("missedPoints"), list) else []
    missed = [_clip_str(item, 400).strip() for item in raw_missed[:MAX_MISSED_POINTS] if isinstance(item, str) and item.strip()]
    return {
        "verdict": verdict,
        "score": default_score,
        "feedback": _clip_str(raw.get("feedback"), MAX_TEXT_CHARS).strip(),
        "missedPoints": missed,
        "modelAnswer": _clip_str(raw.get("modelAnswer"), MAX_TEXT_CHARS).strip(),
    }


def _clean_followups(raw) -> list[dict]:
    if not isinstance(raw, list):
        return []
    out = []
    for entry in raw[:MAX_FOLLOWUPS_PER_QUESTION]:
        if not isinstance(entry, dict):
            continue
        role = str(entry.get("role") or "").strip().lower()
        content = _clip_str(entry.get("content"), MAX_TEXT_CHARS).strip()
        if role in ("user", "assistant") and content:
            out.append({"role": role, "content": content})
    return out


def _clean_question(raw, index: int) -> dict | None:
    if not isinstance(raw, dict):
        return None
    prompt = _clip_str(raw.get("prompt"), 2000).strip()
    if not prompt:
        return None
    category = str(raw.get("category") or "").strip().lower()
    if category not in REHAB_CATEGORIES:
        category = "control-flow"
    return {
        "id": _clip_str(str(raw.get("id") or f"Q{index + 1}"), 32).strip() or f"Q{index + 1}",
        "category": category,
        "file": _clip_str(raw.get("file"), 512).strip(),
        "focus": _clip_str(raw.get("focus"), 160).strip(),
        "prompt": prompt,
        "rubric": _clip_str(raw.get("rubric"), 2000).strip(),
        "answer": _clip_str(raw.get("answer"), MAX_TEXT_CHARS),
        "skipped": bool(raw.get("skipped", False)),
        "grade": _clean_grade(raw.get("grade")),
        "followups": _clean_followups(raw.get("followups")),
    }


def compute_exam_summary(questions: list[dict]) -> dict:
    strong = 0
    partial = 0
    missed = 0
    weak_tags = []
    for q in questions:
        grade = q.get("grade")
        if not isinstance(grade, dict):
            continue
        verdict = grade.get("verdict")
        if verdict == "strong":
            strong += 1
        elif verdict == "partial":
            partial += 1
            if q.get("category") and q["category"] not in weak_tags:
                weak_tags.append(q["category"])
        elif verdict == "missed":
            missed += 1
            if q.get("category") and q["category"] not in weak_tags:
                weak_tags.append(q["category"])
    answered = strong + partial + missed
    score_pct = round(((strong * 2 + partial) / (answered * 2)) * 100) if answered > 0 else None
    return {
        "strong": strong,
        "partial": partial,
        "missed": missed,
        "answered": answered,
        "total": len(questions),
        "scorePercent": score_pct,
        "weakTags": weak_tags,
    }


def _clean_data_value(value, depth: int = 0):
    if depth > MAX_DATA_DEPTH:
        return None
    if value is None or isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value
    if isinstance(value, str):
        return value[:MAX_TEXT_CHARS]
    if isinstance(value, list):
        out = []
        for item in value[:MAX_DATA_LIST_ITEMS]:
            cleaned = _clean_data_value(item, depth + 1)
            if cleaned is not None or item is None:
                out.append(cleaned)
        return out
    if isinstance(value, dict):
        out = {}
        count = 0
        for key, item in value.items():
            if count >= MAX_DATA_KEYS:
                break
            if not isinstance(key, str) or not key:
                continue
            clean_key = key[:120]
            out[clean_key] = _clean_data_value(item, depth + 1)
            count += 1
        return out
    return None


def _clean_exam_data(raw) -> dict:
    if not isinstance(raw, dict):
        return {}
    cleaned = _clean_data_value(raw, depth=0)
    return cleaned if isinstance(cleaned, dict) else {}


def _clean_weak_tags(raw_tags) -> list[str]:
    if not isinstance(raw_tags, list):
        return []
    out = []
    for item in raw_tags[:len(REHAB_CATEGORIES)]:
        tag = str(item or "").strip().lower()
        if tag in REHAB_CATEGORIES and tag not in out:
            out.append(tag)
    return out


def _summarize_verdict_items(items: list, verdict_getter, category_getter) -> dict:
    strong = 0
    partial = 0
    missed = 0
    weak_tags = []
    for item in items:
        if not isinstance(item, dict):
            continue
        verdict = str(verdict_getter(item) or "").strip().lower()
        if verdict == "strong":
            strong += 1
        elif verdict == "partial":
            partial += 1
            tag = str(category_getter(item) or "").strip().lower()
            if tag in REHAB_CATEGORIES and tag not in weak_tags:
                weak_tags.append(tag)
        elif verdict == "missed":
            missed += 1
            tag = str(category_getter(item) or "").strip().lower()
            if tag in REHAB_CATEGORIES and tag not in weak_tags:
                weak_tags.append(tag)
    answered = strong + partial + missed
    total = len(items)
    score_pct = round(((strong * 2 + partial) / (answered * 2)) * 100) if answered > 0 else None
    return {
        "strong": strong,
        "partial": partial,
        "missed": missed,
        "answered": answered,
        "total": total,
        "scorePercent": score_pct,
        "weakTags": weak_tags,
    }


def _clean_fallback_summary(raw_summary) -> dict:
    if not isinstance(raw_summary, dict):
        return {"strong": 0, "partial": 0, "missed": 0, "answered": 0, "total": 0, "scorePercent": None, "weakTags": []}
    strong = _clean_int_or_none(raw_summary.get("strong")) or 0
    partial = _clean_int_or_none(raw_summary.get("partial")) or 0
    missed = _clean_int_or_none(raw_summary.get("missed")) or 0
    answered = _clean_int_or_none(raw_summary.get("answered")) or (strong + partial + missed)
    total = _clean_int_or_none(raw_summary.get("total")) or answered
    raw_pct = raw_summary.get("scorePercent")
    score_pct = None
    if isinstance(raw_pct, (int, float)) and not isinstance(raw_pct, bool):
        score_pct = max(0, min(100, int(round(raw_pct))))
    elif answered > 0:
        score_pct = round(((strong * 2 + partial) / (answered * 2)) * 100)
    return {
        "strong": strong,
        "partial": partial,
        "missed": missed,
        "answered": answered,
        "total": total,
        "scorePercent": score_pct,
        "weakTags": _clean_weak_tags(raw_summary.get("weakTags")),
    }


def compute_exam_summary_for_mode(mode: str, questions: list[dict], data: dict, raw_summary) -> dict:
    if mode == "defense" or questions:
        return compute_exam_summary(questions)
    if mode == "teachback":
        audit = data.get("audit") if isinstance(data.get("audit"), dict) else None
        if audit is None:
            return {"strong": 0, "partial": 0, "missed": 0, "answered": 0, "total": 1, "scorePercent": None, "weakTags": []}
        verdict = str(audit.get("verdict") or "partial").strip().lower()
        if verdict not in VALID_VERDICTS:
            verdict = "partial"
        raw_pct = audit.get("scorePercent")
        if isinstance(raw_pct, (int, float)) and not isinstance(raw_pct, bool):
            score_pct = max(0, min(100, int(round(raw_pct))))
        else:
            score_pct = 90 if verdict == "strong" else (60 if verdict == "partial" else 25)
        return {
            "strong": 1 if verdict == "strong" else 0,
            "partial": 1 if verdict == "partial" else 0,
            "missed": 1 if verdict == "missed" else 0,
            "answered": 1,
            "total": 1,
            "scorePercent": score_pct,
            "weakTags": _clean_weak_tags(audit.get("weakTags")),
        }
    if mode == "hunk_signoff":
        hunks = data.get("hunks") if isinstance(data.get("hunks"), list) else []
        return _summarize_verdict_items(
            hunks,
            lambda item: (item.get("grade") or {}).get("verdict") if isinstance(item.get("grade"), dict) else "",
            lambda item: (item.get("grade") or {}).get("category") if isinstance(item.get("grade"), dict) else "",
        )
    if mode in ("cloze", "contract_cloze"):
        blanks = data.get("blanks") if isinstance(data.get("blanks"), list) else []
        return _summarize_verdict_items(
            blanks,
            lambda item: item.get("verdict") or "",
            lambda item: item.get("category") or "",
        )
    if mode == "tracer":
        cases = data.get("cases") if isinstance(data.get("cases"), list) else []
        return _summarize_verdict_items(
            cases,
            lambda item: (item.get("grade") or {}).get("verdict") if isinstance(item.get("grade"), dict) else "",
            lambda item: item.get("category") or "control-flow",
        )
    if mode == "dataflow":
        stages = data.get("stages") if isinstance(data.get("stages"), list) else []
        blank_stages = [s for s in stages if isinstance(s, dict) and s.get("blanked", True)]
        return _summarize_verdict_items(
            blank_stages,
            lambda item: (item.get("grade") or {}).get("verdict") if isinstance(item.get("grade"), dict) else "",
            lambda item: "data-flow",
        )
    if mode == "pr_review":
        threads = data.get("threads") if isinstance(data.get("threads"), list) else []
        valid_threads = [t for t in threads if isinstance(t, dict)]
        replied = 0
        open_only = 0
        for t in valid_threads:
            msgs = t.get("messages") if isinstance(t.get("messages"), list) else []
            has_ai = any(isinstance(m, dict) and m.get("role") == "assistant" for m in msgs)
            if has_ai:
                replied += 1
            else:
                open_only += 1
        total = len(valid_threads)
        score_pct = round(((replied * 2 + open_only) / (total * 2)) * 100) if total > 0 else None
        return {
            "strong": replied,
            "partial": open_only,
            "missed": 0,
            "answered": total,
            "total": total,
            "scorePercent": score_pct,
            "weakTags": [],
        }
    if mode == "spotlight":
        entries = data.get("entries") if isinstance(data.get("entries"), list) else []
        verifications = [
            e for e in entries
            if isinstance(e, dict) and e.get("kind") == "verify" and isinstance(e.get("grade"), dict)
        ]
        explored = data.get("exploredHunks") if isinstance(data.get("exploredHunks"), list) else []
        total_hunks = _clean_int_or_none(data.get("totalHunks")) or 0
        if verifications:
            summary = _summarize_verdict_items(
                verifications,
                lambda item: (item.get("grade") or {}).get("verdict") if isinstance(item.get("grade"), dict) else "",
                lambda item: (item.get("grade") or {}).get("category") if isinstance(item.get("grade"), dict) else "",
            )
            if total_hunks > 0:
                summary["answered"] = min(len(explored), total_hunks)
                summary["total"] = total_hunks
            return summary
        explored_count = len(explored)
        score_pct = min(100, round((explored_count / total_hunks) * 100)) if total_hunks > 0 and explored_count > 0 else None
        return {
            "strong": explored_count,
            "partial": 0,
            "missed": 0,
            "answered": explored_count,
            "total": total_hunks,
            "scorePercent": score_pct,
            "weakTags": [],
        }
    return _clean_fallback_summary(raw_summary)


def _clean_exam(raw, index: int, now_ms: int) -> dict | None:
    if not isinstance(raw, dict):
        return None
    mode = str(raw.get("mode") or "defense").strip().lower()
    if mode not in VALID_MODES:
        mode = "defense"
    difficulty = str(raw.get("difficulty") or "standard").strip().lower()
    if difficulty not in VALID_DIFFICULTIES:
        difficulty = "standard"
    raw_questions = raw.get("questions") if isinstance(raw.get("questions"), list) else []
    questions = []
    for q_idx, item in enumerate(raw_questions[:MAX_QUESTIONS_PER_EXAM]):
        cleaned = _clean_question(item, q_idx)
        if cleaned is not None:
            questions.append(cleaned)
    data = _clean_exam_data(raw.get("data"))
    summary = compute_exam_summary_for_mode(mode, questions, data, raw.get("summary"))
    auto_complete = summary["total"] > 0 and summary["answered"] >= summary["total"]
    if mode in ("pr_review", "spotlight"):
        status = "completed" if raw.get("status") == "completed" else "in_progress"
    else:
        status = "completed" if (raw.get("status") == "completed" or auto_complete) else "in_progress"
    created_at = _clean_timestamp(raw.get("createdAt"), now_ms)
    completed_at = _clean_timestamp(raw.get("completedAt"), now_ms) if status == "completed" else None
    exam_id = sanitize_rehab_id(raw.get("id")) or f"exam_{now_ms}_{index + 1}"
    return {
        "id": exam_id,
        "mode": mode,
        "model": _clip_str(raw.get("model"), 200).strip(),
        "difficulty": difficulty,
        "createdAt": created_at,
        "completedAt": completed_at,
        "status": status,
        "questions": questions,
        "data": data,
        "summary": summary,
    }


def _clean_source(raw) -> dict:
    if not isinstance(raw, dict):
        return {"kind": "manual", "convId": "", "msgIndex": None, "payloadIndex": None, "fingerprint": ""}
    kind = str(raw.get("kind") or "manual").strip().lower()
    if kind not in ("chat_execution", "intake", "manual"):
        kind = "manual"
    return {
        "kind": kind,
        "convId": _clip_str(raw.get("convId"), 128).strip(),
        "msgIndex": _clean_int_or_none(raw.get("msgIndex")),
        "payloadIndex": _clean_int_or_none(raw.get("payloadIndex")),
        "fingerprint": _clip_str(raw.get("fingerprint"), 160).strip(),
    }


def _derive_title(raw: dict, files: list[dict]) -> str:
    title = _clip_str(raw.get("title"), MAX_TITLE_CHARS).strip()
    if title:
        return title
    commit_msg = _clip_str(raw.get("commitMessage"), 400).strip()
    if commit_msg:
        first_line = commit_msg.splitlines()[0].strip()
        if first_line:
            return first_line[:MAX_TITLE_CHARS]
    if files:
        first_path = files[0]["path"]
        extra = len(files) - 1
        return f"{first_path} (+{extra} more)" if extra > 0 else first_path
    return "Untitled Rehab Session"


def normalize_session(raw: dict, session_id: str | None = None) -> dict | None:
    if not isinstance(raw, dict):
        return None
    now_ms = int(time.time() * 1000)
    clean_id = sanitize_rehab_id(session_id or raw.get("id")) or generate_session_id()
    raw_files = raw.get("files") if isinstance(raw.get("files"), list) else []
    files = []
    for item in raw_files[:MAX_SESSION_FILES]:
        cleaned = _clean_file(item)
        if cleaned is not None:
            files.append(cleaned)
    if not files:
        return None
    raw_exams = raw.get("exams") if isinstance(raw.get("exams"), list) else []
    exams = []
    for idx, item in enumerate(raw_exams[:MAX_EXAMS_PER_SESSION]):
        cleaned = _clean_exam(item, idx, now_ms)
        if cleaned is not None:
            exams.append(cleaned)
    created_at = _clean_timestamp(raw.get("createdAt"), now_ms)
    updated_at = _clean_timestamp(raw.get("updatedAt"), now_ms)
    return {
        "id": clean_id,
        "createdAt": created_at,
        "updatedAt": max(created_at, updated_at),
        "source": _clean_source(raw.get("source")),
        "title": _derive_title(raw, files),
        "repository": _clip_str(raw.get("repository"), 128).strip(),
        "commitMessage": _clip_str(raw.get("commitMessage"), 2000).strip(),
        "userRequest": _clip_str(raw.get("userRequest"), 4000).strip(),
        "files": files,
        "exams": exams,
    }


def summarize_session(session: dict) -> dict:
    files = session.get("files") or []
    exams = session.get("exams") or []
    total_added = sum(f["added"] for f in files if isinstance(f.get("added"), int))
    total_removed = sum(f["removed"] for f in files if isinstance(f.get("removed"), int))
    latest = exams[-1] if exams else None
    latest_summary = None
    status = "untested"
    weak_tags = []
    if isinstance(latest, dict):
        summary = latest.get("summary") or {}
        score_pct = summary.get("scorePercent")
        missed = summary.get("missed", 0)
        weak_tags = list(summary.get("weakTags") or [])
        latest_summary = {
            "id": latest.get("id", ""),
            "mode": latest.get("mode", "defense"),
            "model": latest.get("model", ""),
            "status": latest.get("status", "in_progress"),
            "createdAt": latest.get("createdAt"),
            "completedAt": latest.get("completedAt"),
            "scorePercent": score_pct,
            "answered": summary.get("answered", 0),
            "total": summary.get("total", 0),
            "strong": summary.get("strong", 0),
            "partial": summary.get("partial", 0),
            "missed": missed,
            "weakTags": weak_tags,
        }
        if latest.get("status") != "completed":
            status = "in_progress"
        elif isinstance(score_pct, int) and score_pct >= 80 and missed == 0:
            status = "mastered"
        else:
            status = "needs_review"
    return {
        "id": session["id"],
        "title": session.get("title", "Untitled Rehab Session"),
        "repository": session.get("repository", ""),
        "commitMessage": session.get("commitMessage", ""),
        "createdAt": session.get("createdAt", 0),
        "updatedAt": session.get("updatedAt", 0),
        "source": session.get("source") or {},
        "fileCount": len(files),
        "added": total_added,
        "removed": total_removed,
        "examCount": len(exams),
        "latestExam": latest_summary,
        "status": status,
        "weakTags": weak_tags,
    }


def _session_path(session_id: str) -> Path:
    return REHAB_SESSIONS_DIR / f"{session_id}.json"


def _read_session_file(path: Path) -> dict | None:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        logger.warn(f"Skipping unreadable rehab session {path.name}: {exc}")
        return None
    if not isinstance(data, dict) or not sanitize_rehab_id(data.get("id")):
        return None
    return data


def _quarantine_inbox_file(path: Path, reason: str) -> None:
    logger.warn(f"Quarantining malformed rehab inbox file {path.name}: {reason}")
    bad_path = path.with_suffix(path.suffix + ".bad")
    try:
        path.replace(bad_path)
    except OSError as exc:
        logger.warn(f"Could not quarantine {path.name}: {exc}")


def _find_by_fingerprint(fingerprint: str) -> dict | None:
    if not fingerprint or not REHAB_SESSIONS_DIR.exists():
        return None
    checked = 0
    for path in REHAB_SESSIONS_DIR.glob("*.json"):
        if checked >= MAX_REHAB_SESSIONS:
            break
        checked += 1
        session = _read_session_file(path)
        if session is None:
            continue
        src = session.get("source")
        if isinstance(src, dict) and src.get("fingerprint") == fingerprint:
            return session
    return None


def ingest_inbox() -> list[dict]:
    """Sweeps JSON diff bundles dropped into REHAB_INBOX_DIR (used by Desktop Mode and CLI)."""
    ensure_rehab_dirs()
    imported = []
    processed = 0
    for path in sorted(REHAB_INBOX_DIR.glob("*.json")):
        if processed >= MAX_INBOX_FILES:
            break
        processed += 1
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            _quarantine_inbox_file(path, str(exc))
            continue
        if not isinstance(raw, dict):
            _quarantine_inbox_file(path, "root JSON value is not an object")
            continue
        raw.setdefault("source", {})
        if isinstance(raw["source"], dict) and not raw["source"].get("kind"):
            raw["source"]["kind"] = "intake"
        saved = intake_session(raw)
        if saved is None:
            _quarantine_inbox_file(path, "no valid file entries found")
            continue
        try:
            path.unlink()
        except OSError as exc:
            logger.warn(f"Could not remove processed inbox file {path.name}: {exc}")
        imported.append(summarize_session(saved))
    return imported


def get_session(session_id: str) -> dict | None:
    safe_id = sanitize_rehab_id(session_id)
    if not safe_id:
        return None
    path = _session_path(safe_id)
    if not path.is_file():
        return None
    return _read_session_file(path)


def save_session(raw_session: dict, notify: bool = True) -> dict | None:
    ensure_rehab_dirs()
    if not isinstance(raw_session, dict):
        return None
    normalized = normalize_session(raw_session, session_id=raw_session.get("id"))
    if normalized is None:
        return None
    normalized["updatedAt"] = int(time.time() * 1000)
    if not atomic_write_json(_session_path(normalized["id"]), normalized):
        return None
    if notify:
        broadcast_event("rehab_updated", summarize_session(normalized))
    return normalized


def intake_session(raw_payload: dict) -> dict | None:
    """Creates or returns an existing session matched by source.fingerprint."""
    ensure_rehab_dirs()
    if not isinstance(raw_payload, dict):
        return None
    src = raw_payload.get("source") if isinstance(raw_payload.get("source"), dict) else {}
    fingerprint = _clip_str(src.get("fingerprint"), 160).strip()
    if fingerprint:
        existing = _find_by_fingerprint(fingerprint)
        if existing is not None:
            return existing
    normalized = normalize_session(raw_payload)
    if normalized is None:
        return None
    if not atomic_write_json(_session_path(normalized["id"]), normalized):
        return None
    broadcast_event("rehab_updated", summarize_session(normalized))
    return normalized


def delete_session(session_id: str) -> bool:
    safe_id = sanitize_rehab_id(session_id)
    if not safe_id:
        return False
    path = _session_path(safe_id)
    if not path.is_file():
        return False
    try:
        path.unlink()
    except OSError as exc:
        logger.error(f"Failed removing rehab session {safe_id}: {exc}")
        return False
    broadcast_event("rehab_deleted", {"id": safe_id})
    return True


def _aggregate_stats(sessions: list[dict]) -> dict:
    completed_exams = 0
    scores = []
    weak_counts: dict[str, int] = {}
    untested_count = 0
    for session in sessions:
        exams = session.get("exams") or []
        if not exams:
            untested_count += 1
        for exam in exams:
            if not isinstance(exam, dict):
                continue
            summary = exam.get("summary") or {}
            if exam.get("status") == "completed":
                completed_exams += 1
                score = summary.get("scorePercent")
                if isinstance(score, int):
                    scores.append(score)
            exam_questions = exam.get("questions") or []
            if exam_questions:
                for q in exam_questions:
                    grade = q.get("grade") if isinstance(q, dict) else None
                    if not isinstance(grade, dict):
                        continue
                    if grade.get("verdict") in ("partial", "missed"):
                        tag = q.get("category")
                        if tag in REHAB_CATEGORIES:
                            weak_counts[tag] = weak_counts.get(tag, 0) + 1
            else:
                for tag in summary.get("weakTags") or []:
                    if tag in REHAB_CATEGORIES:
                        weak_counts[tag] = weak_counts.get(tag, 0) + 1
    avg_score = round(sum(scores) / len(scores)) if scores else None
    ranked_weak = [
        {"tag": tag, "count": count}
        for tag, count in sorted(weak_counts.items(), key=lambda item: (-item[1], item[0]))
    ]
    return {
        "totalSessions": len(sessions),
        "completedExams": completed_exams,
        "avgScore": avg_score,
        "untestedCount": untested_count,
        "weakTags": ranked_weak,
    }


def list_sessions() -> dict:
    ingested = ingest_inbox()
    sessions = []
    if REHAB_SESSIONS_DIR.exists():
        loaded = 0
        for path in REHAB_SESSIONS_DIR.glob("*.json"):
            if loaded >= MAX_REHAB_SESSIONS:
                break
            session = _read_session_file(path)
            if session is not None:
                sessions.append(session)
                loaded += 1
    sessions.sort(key=lambda item: item.get("updatedAt", 0), reverse=True)
    summaries = [summarize_session(session) for session in sessions]
    return {
        "sessions": summaries,
        "stats": _aggregate_stats(sessions),
        "ingested": len(ingested),
    }
