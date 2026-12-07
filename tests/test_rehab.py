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
