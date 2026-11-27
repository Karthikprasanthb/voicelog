"""VoiceLog backend (FastAPI). Voice -> text and text -> fields both use OpenAI.
The API key comes only from the OPENAI_API_KEY environment variable."""
import json
import os
import re
from pathlib import Path

import httpx
from fastapi import FastAPI, File, Form, UploadFile
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

OPENAI_BASE_URL = "https://api.openai.com/v1"
TRANSCRIBE_MODEL = os.getenv("TRANSCRIBE_MODEL", "gpt-4o-transcribe")
LLM_MODEL = os.getenv("LLM_MODEL", "gpt-4o")
MAX_AUDIO_BYTES = 10 * 1024 * 1024
PUBLIC = Path(__file__).parent / "public"

app = FastAPI(title="VoiceLog")


class KeyNotSet(Exception):
    pass


class AiFailed(Exception):
    pass


@app.exception_handler(KeyNotSet)
async def _no_key(_, __):
    return JSONResponse({"error": "key_not_set"}, status_code=503)


@app.exception_handler(AiFailed)
async def _ai_failed(_, __):
    return JSONResponse({"error": "ai_failed"}, status_code=502)


def api_key() -> str:
    return os.getenv("OPENAI_API_KEY", "").strip()


async def openai_post(path: str, **kwargs) -> dict:
    key = api_key()
    if not key:
        raise KeyNotSet()
    try:
        async with httpx.AsyncClient(timeout=45) as client:
            r = await client.post(OPENAI_BASE_URL + path, headers={"Authorization": "Bearer " + key}, **kwargs)
    except httpx.HTTPError as exc:
        raise AiFailed() from exc
    if r.status_code >= 400:
        raise AiFailed()
    return r.json()


async def llm_json(system: str, user: str) -> dict:
    out = await openai_post("/chat/completions", json={
        "model": LLM_MODEL,
        "temperature": 0,
        "response_format": {"type": "json_object"},
        "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}],
    })
    try:
        return json.loads(out["choices"][0]["message"]["content"])
    except (KeyError, IndexError, ValueError) as exc:
        raise AiFailed() from exc


PARSE_SYSTEM = """You extract factory production-log fields from what an operator said.
Speech may be English, Tamil, Hindi or any mix (Tanglish, Hinglish), in Latin or native script, with recognition errors.
Convert spoken numbers and Tamil/Hindi/English number words to digits (irupathu=20, bees=20, nooru=100, "four five two one"=4521, நூற்று இருபது=120, एक सौ बीस=120).
Fields can come in ANY order and several can be in one sentence. Return ONLY a JSON object with exactly these keys:
work_order (digits string), machine (integer), quantity_done (integer), quantity_rejected (integer),
reject_reason (short English phrase), downtime_minutes (integer), downtime_reason (short English phrase),
intent ("save" if the speaker confirms or says save/yes/சரி/ஆமா/हाँ/ठीक है, "discard" if they cancel, else null).
Rules: null for anything not said, never guess. "no rejects"/"ரிஜெக்ட் இல்லை"/"कोई रिजेक्ट नहीं" -> quantity_rejected 0; no downtime -> downtime_minutes 0.
Hours -> minutes. Translate reasons to short English (டூல் மாற்றம் -> "tool change", पावर कट -> "power cut").
If the user message lists "Still needed" fields and the speech is only bare numbers, assign them to those fields in the listed order.
Examples:
"மெஷின் 3ல் வொர்க் ஆர்டர் 4521, 120 முடிந்தது, 6 ரிஜெக்ட் சர்ஃபேஸ் டேமேஜ், 15 நிமிஷம் டூல் மாத்தினதால நின்னுச்சு" -> {"work_order":"4521","machine":3,"quantity_done":120,"quantity_rejected":6,"reject_reason":"surface damage","downtime_minutes":15,"downtime_reason":"tool change","intent":null}
"WO 3310 mein 80 ban gaye, 2 reject, machine 2, koi downtime nahi" -> {"work_order":"3310","machine":2,"quantity_done":80,"quantity_rejected":2,"reject_reason":null,"downtime_minutes":0,"downtime_reason":null,"intent":null}"""

ASK_SYSTEM = """You are a production assistant for a factory manager.
Answer in at most two short sentences, in the same language as the question (English, Tamil or Hindi), using ONLY the log entries given.
If they cannot answer it, say so. Never invent numbers. Return ONLY JSON: {"answer": "...", "used": ["entry ids you relied on"]}."""

TRANSCRIBE_HINT = ("Factory shop-floor log in English, Tamil or Hindi, often mixed. "
                   "Words: work order, machine, pieces, done, rejected, downtime, tool change, surface damage.")


def _int(v):
    if v is None or v == "":
        return None
    try:
        return round(float(re.sub(r"[^0-9.]", "", str(v)) or "x"))
    except ValueError:
        return None


def _str(v):
    s = "" if v is None else str(v).strip()[:60]
    return s or None


def sanitize(o) -> dict:
    o = o if isinstance(o, dict) else {}
    wo = re.sub(r"\D", "", "" if o.get("work_order") is None else str(o["work_order"]))
    intent = o.get("intent") if o.get("intent") in ("save", "discard") else None
    return {
        "fields": {
            "work_order": wo or None,
            "machine": _int(o.get("machine")),
            "quantity_done": _int(o.get("quantity_done")),
            "quantity_rejected": _int(o.get("quantity_rejected")),
            "reject_reason": _str(o.get("reject_reason")),
            "downtime_minutes": _int(o.get("downtime_minutes")),
            "downtime_reason": _str(o.get("downtime_reason")),
        },
        "intent": intent,
    }


class ParseBody(BaseModel):
    transcript: str = Field(max_length=600)
    expect: list[str] = []


class AskBody(BaseModel):
    question: str = Field(max_length=300)
    entries: list[dict] = []


@app.get("/api/health")
async def health():
    return {"ok": True, "llm": bool(api_key())}


@app.post("/api/transcribe")
async def transcribe(audio: UploadFile = File(...), language: str = Form("")):
    data = await audio.read()
    if not data or len(data) > MAX_AUDIO_BYTES:
        return JSONResponse({"error": "bad_audio"}, status_code=400)
    ctype = (audio.content_type or "audio/webm").split(";")[0]
    ext = "mp4" if "mp4" in ctype else "ogg" if "ogg" in ctype else "wav" if "wav" in ctype else "webm"
    form = {"model": TRANSCRIBE_MODEL, "prompt": TRANSCRIBE_HINT, "response_format": "json"}
    if language in ("en", "ta", "hi"):
        form["language"] = language
    out = await openai_post("/audio/transcriptions", data=form, files={"file": ("audio." + ext, data, ctype)})
    return {"text": str(out.get("text") or "").strip()}


@app.post("/api/parse")
async def parse(body: ParseBody):
    if not body.transcript.strip():
        return JSONResponse({"error": "transcript is required"}, status_code=400)
    user = body.transcript.strip()
    if body.expect:
        user += "\nStill needed (in order): " + ", ".join(body.expect)
    return sanitize(await llm_json(PARSE_SYSTEM, user))


@app.post("/api/ask")
async def ask(body: AskBody):
    if not body.question.strip():
        return JSONResponse({"error": "question is required"}, status_code=400)
    from datetime import date
    payload = f"Today is {date.today().isoformat()}.\nEntries (JSON): {json.dumps(body.entries[:300], ensure_ascii=False)}\nQuestion: {body.question}"
    out = await llm_json(ASK_SYSTEM, payload)
    return {"answer": str(out.get("answer") or "").strip(), "used": out.get("used") or []}


app.mount("/", StaticFiles(directory=PUBLIC, html=True), name="static")
