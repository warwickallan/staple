"""JARVIS's ears: a small local speech-to-text server (OpenAI-style POST /v1/audio/transcriptions).

Loads on the first request, and stays on the graphics card while the Beast's gate says nothing else wants it
(STA-391). Otherwise it exits after IDLE seconds without a request, so it holds no card memory, and loads again
once the gate shows there's room. Once a job has the card, JOB_IDLE seconds are enough.
Uses the processor instead of the graphics card while the Beast's gate says a game is on, when the gate
can't be read, or when the card is short of room. A model ready on the card is not a game.
"""
import io, json, os, subprocess, threading, time, urllib.request

from fastapi import FastAPI, File, Form, UploadFile
from fastapi.responses import PlainTextResponse

MODEL = os.environ.get("EARS_MODEL", "small.en")
IDLE = int(os.environ.get("EARS_IDLE_SECONDS", "900"))
JOB_IDLE = int(os.environ.get("EARS_JOB_IDLE_SECONDS", "120"))  # quiet time that is enough once a job has the card
FREE_MB = int(os.environ.get("EARS_CARD_FREE_MB", "2048"))  # room small.en needs on the card
GATE = os.environ.get("EARS_GATE_URL", "http://beast-gate:11435/card")
STAY = ("ready", "resting", "loading")  # the gate's states in which nothing else wants the card
NEED_MB = 800  # what the ears take on the card, as the screen counts it

app = FastAPI()
lock = threading.Lock()
state = {"loaded": False, "device": None, "last": 0}  # last: when it was last asked for
model = None


def card_free_mb():
    r = subprocess.run(["/usr/lib/wsl/lib/nvidia-smi", "--query-gpu=memory.free", "--format=csv,noheader,nounits"],
                       capture_output=True, text=True, timeout=10, check=True)
    return int(r.stdout.split()[0])


def gate_card():
    with urllib.request.urlopen(GATE, timeout=3) as r:
        return dict(json.load(r))


def has_room(card, need):
    """The screen's room check (jarvis/gui/server.py, _card_has_room): nothing else has the card or is asking for it,
    and loading would leave what the gate keeps spare. Anything unclear is a no."""
    if card.get("state") not in ("ready", "resting") or card.get("turn", True) or card.get("waiting", True):
        return False
    free, spare = card.get("free_mib"), card.get("spare_mib")
    return isinstance(free, (int, float)) and isinstance(spare, (int, float)) and free >= need + spare


def pick_device():
    try:
        card = gate_card().get("state")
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
    again = 0  # after a load of its own that failed, when to try the next
    while True:
        time.sleep(15)
        try:
            card = gate_card()  # read without the lock, so a clip never waits for the gate
        except Exception:
            card = {}
        with lock:  # held while it hears, so it never leaves in the middle of a clip
            if model is None:
                if time.time() >= again and has_room(card, NEED_MB):  # back after a job, or a restart
                    try:
                        load()
                    except Exception as e:
                        print(f"ears not loaded again: {e}", flush=True)
                        again = time.time() + 300
            # On the processor they keep the 15 minutes, so that the next load can be on the card.
            else:
                on_card, says = state["device"] == "cuda", card.get("state")
                wait = JOB_IDLE if on_card and says == "job" else IDLE
                if time.time() - state["last"] > wait and not (on_card and says in STAY):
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
