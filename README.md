# VoiceLog

Voice-first shop-floor logging for small manufacturers. Speak in English, Tamil or Hindi (or a mix). The app turns it into a structured entry: work order, machine, pieces done, rejects, downtime.

## Features
- Voice to text and field extraction with OpenAI
- Several fields in one sentence, in any order
- Dashboard, CSV export, and an Ask tab for manager questions
- Works on PC and mobile, and can be installed as an app

## Run
    pip install -r requirements.txt
    set OPENAI_API_KEY=sk-...        (Windows)
    export OPENAI_API_KEY=sk-...     (Mac/Linux)
    uvicorn main:app --port 3010

Open http://localhost:3010 in Chrome. Without a key the app still opens and shows "Key not set".

## Test
    pytest tests

## Structure
- `main.py`: FastAPI backend (`/api/transcribe`, `/api/parse`, `/api/ask`)
- `public/`: frontend (HTML, CSS, JS, PWA files)