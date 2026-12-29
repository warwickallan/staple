"""JARVIS's ears: a small local speech-to-text server (OpenAI-style POST /v1/audio/transcriptions).

Loads on the first request and exits after IDLE seconds without one, so it holds no card memory.
Uses the processor instead of the graphics card while the Beast's gate says a game is on, when the gate
can't be read, or when the card is short of room. A model ready on the card is not a game.
"""
import io, json, os, subprocess, threading, time, urllib.request

from fastapi import FastAPI, File, Form, UploadFile
from fastapi.responses import PlainTextResponse

MODEL = os.environ.get("EARS_MODEL", "small.en")
IDLE = int(os.environ.get("EARS_IDLE_SECONDS", "900"))
FREE_MB = int(os.environ.get("EARS_CARD_FREE_MB", "2048"))  # room small.en needs on the card
GATE = os.environ.get("EARS_GATE_URL", "http://beast-gate:11435/card")

app = FastAPI()
lock = threading.Lock()
state = {"loaded": False, "device": None, "last": time.time()}
model = None


def card_free_mb():
    r = subprocess.run(["/usr/lib/wsl/lib/nvidia-smi", "--query-gpu=memory.free", "--format=csv,noheader,nounits"],
                       capture_output=True, text=True, timeout=10, check=True)
    return int(r.stdout.split()[0])


def pick_device():
    try:
        with urllib.request.urlopen(GATE, timeout=3) as r:
            card = json.load(r).get("state")
    except Exception as x:
        return "cpu", f"the gate can't be read ({x})"
    if card in (None, "game", "unknown"):
        return "cpu", f"the gate says {card}"
    free = card_free_mb()
    if free < FREE_MB:
        return "cpu", f"only {free} MB free on the card"
    return "cuda", f"gate {card}, {free} MB free"


def load():
    global model
    from faster_whisper import WhisperModel
    device, why = pick_device()
    print(f"ears loading on {device}: {why}", flush=True)
    model = WhisperModel(MODEL, device=device, compute_type="float16" if device == "cuda" else "int8")
    state.update(loaded=True, device=device)


def idle():
    while True:
        time.sleep(15)
        with lock:
            if model is not None and time.time() - state["last"] > IDLE:
                os._exit(0)  # systemd starts a fresh, empty one


threading.Thread(target=idle, daemon=True).start()


@app.get("/health")
def health():
    return {"ok": True, **state}


@app.post("/v1/audio/transcriptions")
def transcribe(file: UploadFile = File(...), language: str = Form("en"), response_format: str = Form("json"),
               prompt: str = Form(None)):
    audio = io.BytesIO(file.file.read())
    with lock:
        if model is None:
            load()
        segments, _ = model.transcribe(audio, language=language or "en", initial_prompt=prompt, beam_size=1,
                                       vad_filter=True)
        text = " ".join(s.text.strip() for s in segments).strip()
        state["last"] = time.time()
    return PlainTextResponse(text) if response_format == "text" else {"text": text}
