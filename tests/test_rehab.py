"""Tests for Rehab Exam Studio persistence, inbox ingestion, and HTTP endpoints."""
import json
import pytest
from fastapi.testclient import TestClient

import src.rehab as rehab
from src.server import app


@pytest.fixture()
def isolated_rehab_dirs(tmp_path, monkeypatch):
    rehab_dir = tmp_path / "rehab"
    sessions_dir = rehab_dir / "sessions"
    inbox_dir = rehab_dir / "inbox"
    monkeypatch.setattr(rehab, "REHAB_DIR", rehab_dir)
    monkeypatch.setattr(rehab, "REHAB_SESSIONS_DIR", sessions_dir)
    monkeypatch.setattr(rehab, "REHAB_INBOX_DIR", inbox_dir)
    return rehab_dir, sessions_dir, inbox_dir


def test_sanitize_rehab_id_rejects_traversal():
    assert rehab.sanitize_rehab_id("rehab_12345_abc") == "rehab_12345_abc"
    assert rehab.sanitize_rehab_id("../secret") == ""
    assert rehab.sanitize_rehab_id("a/b") == ""
    assert rehab.sanitize_rehab_id("") == ""
    assert rehab.sanitize_rehab_id(None) == ""


def test_rehab_crud_and_weak_tag_aggregation(isolated_rehab_dirs):
    client = TestClient(app)
    payload = {
        "title": "Guard empty list",
        "repository": "DemoRepo",
        "commitMessage": "fix(core) : guard empty list",
        "source": {"kind": "chat_execution", "convId": "conv_1", "fingerprint": "exec_fp_1"},
        "files": [
            {
                "path": "core.py",
                "action": "modify",
                "hunks": [{"search": "return items[0]", "replace": "return items[0] if items else None"}],
                "added": 1,
                "removed": 1,
            }
        ],
    }
    res = client.post("/v1/rehab/intake", json=payload)
    assert res.status_code == 200
    session = res.json()["session"]
    sid = session["id"]

    # Duplicate fingerprint returns the same session without creating a second copy.
    dup = client.post("/v1/rehab/intake", json=payload)
    assert dup.status_code == 200
    assert dup.json()["session"]["id"] == sid

    # Persist a completed Oral Defense exam with one strong and one missed question.
    session["exams"] = [
        {
            "id": "exam_1",
            "mode": "defense",
            "model": "local-qwen",
            "status": "completed",
            "questions": [
                {
                    "id": "Q1",
                    "category": "edge-cases",
                    "file": "core.py",
                    "prompt": "What happens when items is empty?",
                    "answer": "Returns None instead of IndexError.",
                    "grade": {"verdict": "strong", "feedback": "Spot on."},
                },
                {
                    "id": "Q2",
                    "category": "api-contract",
                    "file": "core.py",
                    "prompt": "What must callers now handle?",
                    "answer": "Nothing changes.",
                    "grade": {"verdict": "missed", "feedback": "Callers must handle None."},
                },
            ],
        }
    ]
    put_res = client.put(f"/v1/rehab/sessions/{sid}", json=session)
    assert put_res.status_code == 200
    saved = put_res.json()["session"]
    assert saved["exams"][0]["summary"]["scorePercent"] == 50
    assert saved["exams"][0]["summary"]["weakTags"] == ["api-contract"]

    listed = client.get("/v1/rehab/sessions").json()
    assert len(listed["sessions"]) == 1
    assert listed["sessions"][0]["status"] == "needs_review"
    assert listed["stats"]["completedExams"] == 1
    assert listed["stats"]["avgScore"] == 50
    assert listed["stats"]["weakTags"] == [{"tag": "api-contract", "count": 1}]

    del_res = client.delete(f"/v1/rehab/sessions/{sid}")
    assert del_res.status_code == 200
    assert client.get(f"/v1/rehab/sessions/{sid}").status_code == 404


def test_rehab_inbox_ingestion_and_malformed_quarantine(isolated_rehab_dirs):
    _, _, inbox_dir = isolated_rehab_dirs
    inbox_dir.mkdir(parents=True, exist_ok=True)

    valid_drop = inbox_dir / "drop1.json"
    valid_drop.write_text(
        json.dumps({
            "title": "Inbox drop change",
            "repository": "AI-Tools",
            "files": [{"path": "app.py", "action": "create", "newText": "print('hi')\n", "added": 1, "removed": 0}],
        }),
        encoding="utf-8",
    )
    bad_drop = inbox_dir / "broken.json"
    bad_drop.write_text("{not valid json", encoding="utf-8")

    client = TestClient(app)
    data = client.get("/v1/rehab/sessions").json()
    assert data["ingested"] == 1
    assert len(data["sessions"]) == 1
    assert data["sessions"][0]["title"] == "Inbox drop change"
    assert data["sessions"][0]["status"] == "untested"
    assert not valid_drop.exists()
    assert (inbox_dir / "broken.json.bad").exists()


def test_rehab_teachback_and_hunk_signoff_persistence(isolated_rehab_dirs):
    client = TestClient(app)
    payload = {
        "title": "Harden session cleanup",
        "files": [
            {
                "path": "store.py",
                "action": "modify",
                "hunks": [
                    {"search": "items = load()", "replace": "items = load() or []"},
                    {"search": "save(items)", "replace": "if items:\n    save(items)"},
                ],
                "added": 3,
                "removed": 2,
            }
        ],
    }
    sid = client.post("/v1/rehab/intake", json=payload).json()["session"]["id"]
    session = client.get(f"/v1/rehab/sessions/{sid}").json()

    session["exams"] = [
        {
            "id": "exam_tb_1",
            "mode": "teachback",
            "model": "small-local",
            "data": {
                "explanation": "Defaults load() to empty list and skips saving empty lists.",
                "audit": {
                    "verdict": "strong",
                    "scorePercent": 92,
                    "nailed": ["Caught fallback to []", "Caught skip-save guard"],
                    "misconceptions": [],
                    "blindSpots": [],
                    "weakTags": [],
                },
            },
        },
        {
            "id": "exam_hs_1",
            "mode": "hunk_signoff",
            "model": "small-local",
            "data": {
                "hunks": [
                    {
                        "id": "H1",
                        "filePath": "store.py",
                        "hunkIndex": 0,
                        "note": "Prevents None from load()",
                        "grade": {"verdict": "strong", "feedback": "Accurate.", "category": "error-handling"},
                    },
                    {
                        "id": "H2",
                        "filePath": "store.py",
                        "hunkIndex": 1,
                        "note": "Always saves items",
                        "grade": {"verdict": "missed", "feedback": "It only saves when non-empty.", "category": "control-flow"},
                    },
                ]
            },
        },
    ]
    saved = client.put(f"/v1/rehab/sessions/{sid}", json=session).json()["session"]
    tb = saved["exams"][0]
    hs = saved["exams"][1]

    assert tb["status"] == "completed"
    assert tb["summary"]["scorePercent"] == 92
    assert tb["summary"]["strong"] == 1
    assert hs["status"] == "completed"
    assert hs["summary"]["scorePercent"] == 50
    assert hs["summary"]["weakTags"] == ["control-flow"]

    listed = client.get("/v1/rehab/sessions").json()
    assert listed["stats"]["completedExams"] == 2
    assert listed["stats"]["avgScore"] == 71
    assert listed["stats"]["weakTags"] == [{"tag": "control-flow", "count": 1}]


def test_clean_exam_data_enforces_depth_bounds():
    nested = {"a": {"b": {"c": {"d": {"e": {"f": {"g": {"h": "too deep"}}}}}}}}
    cleaned = rehab._clean_exam_data(nested)
    assert cleaned["a"]["b"]["c"]["d"]["e"]["f"]["g"] is None


def test_rehab_pr_review_and_spotlight_persistence(isolated_rehab_dirs):
    client = TestClient(app)
    payload = {
        "title": "Add retry guard",
        "files": [
            {
                "path": "net.py",
                "action": "modify",
                "hunks": [
                    {"search": "fetch()", "replace": "for _ in range(3):\n    fetch()"},
                ],
                "added": 2,
                "removed": 1,
            }
        ],
    }
    sid = client.post("/v1/rehab/intake", json=payload).json()["session"]["id"]
    session = client.get(f"/v1/rehab/sessions/{sid}").json()

    session["exams"] = [
        {
            "id": "exam_pr_1",
            "mode": "pr_review",
            "model": "small-local",
            "status": "completed",
            "data": {
                "threads": [
                    {
                        "id": "T1",
                        "filePath": "net.py",
                        "hunkIndex": 0,
                        "lineIndex": 1,
                        "status": "flagged",
                        "messages": [
                            {"role": "user", "content": "No backoff between retries?"},
                            {"role": "assistant", "content": "Real catch: retries hammer immediately."},
                        ],
                    }
                ]
            },
        },
        {
            "id": "exam_sp_1",
            "mode": "spotlight",
            "model": "small-local",
            "status": "completed",
            "data": {
                "totalHunks": 2,
                "exploredHunks": ["0:0"],
                "entries": [
                    {
                        "id": "S1",
                        "kind": "verify",
                        "filePath": "net.py",
                        "hunkIndex": 0,
                        "lineIndex": 1,
                        "prompt": "Caps retries at 3 attempts",
                        "grade": {"verdict": "strong", "category": "control-flow", "feedback": "Exact."},
                    }
                ],
            },
        },
    ]
    saved = client.put(f"/v1/rehab/sessions/{sid}", json=session).json()["session"]
    pr_ex = saved["exams"][0]
    sp_ex = saved["exams"][1]

    assert pr_ex["status"] == "completed"
    assert pr_ex["summary"]["scorePercent"] == 100
    assert pr_ex["summary"]["strong"] == 1
    assert sp_ex["status"] == "completed"
    assert sp_ex["summary"]["scorePercent"] == 100
    assert sp_ex["summary"]["answered"] == 1
    assert sp_ex["summary"]["total"] == 2


def test_rehab_cloze_modes_persistence(isolated_rehab_dirs):
    client = TestClient(app)
    payload = {
        "title": "Validate timeout bounds",
        "files": [
            {
                "path": "client.py",
                "action": "modify",
                "hunks": [{"search": "timeout = raw", "replace": "timeout = max(1, min(30, raw))"}],
                "added": 1,
                "removed": 1,
            }
        ],
    }
    sid = client.post("/v1/rehab/intake", json=payload).json()["session"]["id"]
    session = client.get(f"/v1/rehab/sessions/{sid}").json()
    session["exams"] = [
        {
            "id": "exam_cloze_1",
            "mode": "contract_cloze",
            "model": "small-local",
            "data": {
                "blanks": [
                    {"id": "B1", "target": "max(1, min(30, raw))", "verdict": "strong", "category": "edge-cases"},
                    {"id": "B2", "target": "30", "verdict": "partial", "category": "api-contract"},
                ]
            },
        }
    ]
    saved = client.put(f"/v1/rehab/sessions/{sid}", json=session).json()["session"]
    ex = saved["exams"][0]
    assert ex["status"] == "completed"
    assert ex["summary"]["scorePercent"] == 75
    assert ex["summary"]["strong"] == 1
    assert ex["summary"]["partial"] == 1
    assert ex["summary"]["weakTags"] == ["api-contract"]


def test_rehab_tracer_and_dataflow_persistence(isolated_rehab_dirs):
    client = TestClient(app)
    payload = {
        "title": "Normalize payload field",
        "files": [
            {
                "path": "pipeline.py",
                "action": "modify",
                "hunks": [{"search": "val = req['x']", "replace": "val = str(req.get('x') or '').strip()"}],
                "added": 1,
                "removed": 1,
            }
        ],
    }
    sid = client.post("/v1/rehab/intake", json=payload).json()["session"]["id"]
    session = client.get(f"/v1/rehab/sessions/{sid}").json()
    session["exams"] = [
        {
            "id": "exam_trace_1",
            "mode": "tracer",
            "model": "small-local",
            "data": {
                "cases": [
                    {"id": "C1", "kind": "happy", "category": "control-flow", "grade": {"verdict": "strong"}},
                    {"id": "C2", "kind": "edge", "category": "edge-cases", "grade": {"verdict": "missed"}},
                ]
            },
        },
        {
            "id": "exam_df_1",
            "mode": "dataflow",
            "model": "small-local",
            "data": {
                "subject": "val",
                "stages": [
                    {"id": "DF1", "key": "origin", "blanked": False, "anchorText": "Read from req"},
                    {"id": "DF2", "key": "transform", "blanked": True, "grade": {"verdict": "strong"}},
                    {"id": "DF3", "key": "fallback", "blanked": True, "grade": {"verdict": "partial"}},
                ],
            },
        },
    ]
    saved = client.put(f"/v1/rehab/sessions/{sid}", json=session).json()["session"]
    tr = saved["exams"][0]
    df = saved["exams"][1]

    assert tr["status"] == "completed"
    assert tr["summary"]["scorePercent"] == 50
    assert tr["summary"]["weakTags"] == ["edge-cases"]
    assert df["status"] == "completed"
    assert df["summary"]["total"] == 2
    assert df["summary"]["scorePercent"] == 75
    assert df["summary"]["weakTags"] == ["data-flow"]
