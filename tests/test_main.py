import os, sys
sys.path.insert(0, os.path.dirname(os.path.dirname(__file__)))
from fastapi.testclient import TestClient
import main

c = TestClient(main.app)


def test_starts_without_key(monkeypatch):
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    assert c.get("/").status_code == 200
    assert c.get("/api/health").json() == {"ok": True, "llm": False}
    r = c.post("/api/parse", json={"transcript": "machine 3"})
    assert r.status_code == 503 and r.json()["error"] == "key_not_set"


def test_parse_sanitizes(monkeypatch):
    async def fake(system, user):
        assert "Still needed" in user
        return {"work_order": "WO-4521", "machine": "3", "quantity_done": 120.0, "quantity_rejected": None,
                "reject_reason": "", "downtime_minutes": "15 min", "downtime_reason": "tool change", "intent": "save"}
    monkeypatch.setattr(main, "llm_json", fake)
    r = c.post("/api/parse", json={"transcript": "x", "expect": ["machine"]}).json()
    assert r["fields"]["work_order"] == "4521" and r["fields"]["machine"] == 3
    assert r["fields"]["downtime_minutes"] == 15 and r["fields"]["reject_reason"] is None
    assert r["intent"] == "save"


def test_transcribe(monkeypatch):
    seen = {}
    async def fake(path, **kw):
        seen.update(path=path, form=kw["data"])
        return {"text": " வொர்க் ஆர்டர் 4521 "}
    monkeypatch.setattr(main, "openai_post", fake)
    r = c.post("/api/transcribe", files={"audio": ("a", b"123", "audio/webm;codecs=opus")}, data={"language": "ta"})
    assert r.json() == {"text": "வொர்க் ஆர்டர் 4521"} and seen["form"]["language"] == "ta"
