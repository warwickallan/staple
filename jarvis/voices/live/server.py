"""JARVIS's voice: a small local speech server (OpenAI-style POST /v1/audio/speech).

One worker thread owns the graphics card. The model stays loaded while the Beast's gate says nothing else wants
the card (STA-391). Otherwise the whole process exits after IDLE seconds without a request, so systemd restarts
it holding no card memory, and it loads again once the gate shows there's room. Once a job has the card, JOB_IDLE
seconds are enough.
It refuses to load while something else (a game) is using the card.
"""
import io, json, os, queue, subprocess, threading, time, urllib.request

import av
import numpy as np
from fastapi import FastAPI, HTTPException
from fastapi.responses import JSONResponse, Response, StreamingResponse
from pydantic import BaseModel

HERE = os.path.dirname(os.path.abspath(__file__))
MODEL = os.environ.get("VOICE_MODEL", "Qwen/Qwen3-TTS-12Hz-1.7B-Base")
IDLE = int(os.environ.get("VOICE_IDLE_SECONDS", "900"))
JOB_IDLE = int(os.environ.get("VOICE_JOB_IDLE_SECONDS", "120"))  # quiet time that is enough once a job has the card
BUSY_MB = int(os.environ.get("VOICE_CARD_BUSY_MB", "4000"))  # held by anything but Ollama: a game
FREE_MB = int(os.environ.get("VOICE_CARD_FREE_MB", "6144"))  # what the voice itself needs
OLLAMA = os.environ.get("VOICE_OLLAMA_URL", "http://beast.tailbc1fe3.ts.net:11434")
GATE = os.environ.get("VOICE_GATE_URL", "http://beast-gate:11435/card")
STAY = ("ready", "resting", "loading")  # the gate's states in which nothing else wants the card
# Room to come back: the voice and the ears together, as the screen counts them, so the two can't both squeeze into the gate's spare.
NEED_MB = 6000 + 800
FIRST = int(os.environ.get("VOICE_FIRST_STEPS", "4"))  # steps of sound (12 a second) in a line's first piece. Half the usual 8, so later pieces end where they always did: with 3 they don't, and the sound changes a little
RATE = 24000
SLICE = 480  # samples (20 ms) given to the speed filter at a time
TYPES = {"pcm": "audio/pcm", "wav": "audio/wav", "mp3": "audio/mpeg", "opus": "audio/ogg", "flac": "audio/flac"}
CODECS = {"wav": ("wav", "pcm_s16le"), "mp3": ("mp3", "libmp3lame"), "opus": ("ogg", "libopus"), "flac": ("flac", "flac")}

app = FastAPI()
jobs: queue.Queue = queue.Queue()
state = {"loaded": False, "last": 0, "busy": False}  # last: when it was last asked for
DONE = object()


def voices():
    with open(os.path.join(HERE, "voices.json"), encoding="utf8") as f:
        return json.load(f)


def card_mb():
    r = subprocess.run(["/usr/lib/wsl/lib/nvidia-smi", "--query-gpu=memory.used,memory.free", "--format=csv,noheader,nounits"],
                       capture_output=True, text=True, timeout=10, check=True)
    used, free = r.stdout.splitlines()[0].split(",")
    return int(used), int(free)


def ollama_mb():
    """What Ollama's loaded models hold on the card. No answer counts as nothing, so nothing is forgiven."""
    try:
        with urllib.request.urlopen(OLLAMA + "/api/ps", timeout=3) as r:
            return sum(m.get("size_vram", 0) for m in json.load(r).get("models", [])) // 1048576
    except Exception:
        return 0


def gate_card():
    """What the gate's /card says, or nothing when it can't be read."""
    try:
        with urllib.request.urlopen(GATE, timeout=3) as r:
            return dict(json.load(r))
    except Exception:
        return {}


def has_room(card, need):
    """The screen's room check (jarvis/gui/server.py, _card_has_room): nothing else has the card or is asking for it,
    and loading would leave what the gate keeps spare. Anything unclear is a no."""
    if card.get("state") not in ("ready", "resting") or card.get("turn", True) or card.get("waiting", True):
        return False
    free, spare = card.get("free_mib"), card.get("spare_mib")
    return isinstance(free, (int, float)) and isinstance(spare, (int, float)) and free >= need + spare


def clone_args(v):
    return dict(language="English", ref_audio=os.path.join(HERE, v["clip"]), ref_text=v["words"], chunk_size=v.get("chunk", 8))


def first_piece_small(generate, first, join):
    """The library makes sound in pieces of one size, so the first word waits for a whole piece. This asks it for
    small ones, hands on the first as it is, and joins the rest back up to at least the usual size. On the way there
    no piece is made longer than the sound already handed on, or that would run out before the piece arrived."""
    def pieces(*args, chunk_size=12, **kw):
        held, steps, sent = [], 0, 0
        for ids, timing in generate(*args, chunk_size=min(first, chunk_size), **kw):
            held.append(ids)
            steps += len(ids)
            if steps >= min(sent, chunk_size):
                yield join(held), {**timing, "chunk_steps": steps}
                held, steps, sent = [], 0, sent + steps
        if held:
            yield join(held), {**timing, "chunk_steps": steps}
    return pieces


def load():
    used, free = card_mb()
    ours = ollama_mb()
    if used - ours > BUSY_MB or free < FREE_MB:
        why = f"card used {used} MB, of it Ollama {ours} MB, free {free} MB"
        print("voice not loaded: " + why, flush=True)
        raise RuntimeError(f"the graphics card is in use ({why}); not loading the voice")
    import torch
    from faster_qwen3_tts import FasterQwen3TTS, streaming
    streaming.fast_generate_streaming = first_piece_small(streaming.fast_generate_streaming, FIRST, torch.cat)
    m = FasterQwen3TTS.from_pretrained(MODEL, device="cuda", dtype=torch.bfloat16)
    for v in voices().values():
        for _ in m.generate_voice_clone_streaming(text="Ready when you are. This is a short warm up.", **clone_args(v)):
            pass
    return m


def worker():
    model = None
    try:  # part of the first load, paid before anyone asks (STA-391); importing does not start the card
        import torch, faster_qwen3_tts  # noqa: F401
    except Exception as e:
        print(f"voice libraries not imported at start: {e}", flush=True)
    again = 0  # after a load of its own that failed, when to try the next
    while True:
        try:
            text, voice, out, stop = jobs.get(timeout=15)
        except queue.Empty:
            # Between lines, never in one: this thread is also the one that speaks.
            if model is None:
                if time.time() >= again and has_room(gate_card(), NEED_MB):  # back after a job, or a restart
                    try:
                        model = load()
                        state["loaded"] = True
                    except Exception as e:
                        print(f"voice not loaded again: {e}", flush=True)
                        again = time.time() + 300
            elif time.time() - state["last"] > min(IDLE, JOB_IDLE):
                says = gate_card().get("state")
                if says not in STAY and (says == "job" or time.time() - state["last"] > IDLE) and jobs.empty():
                    os._exit(0)  # systemd starts a fresh, empty one
            continue
        state["busy"] = True
        try:
            if model is None:
                model = load()
                state["loaded"] = True
            if text and not stop.is_set():
                for chunk, _sr, _t in model.generate_voice_clone_streaming(text=text, **clone_args(voice)):
                    if stop.is_set():
                        break
                    out.put(np.asarray(chunk, dtype="float32").reshape(-1))
        except Exception as e:  # the caller gets the reason; the server carries on
            out.put(e)
        finally:
            state.update(busy=False, last=time.time())
            out.put(DONE)


threading.Thread(target=worker, daemon=True).start()


def say(text, voice, speed, stop):
    """Yield s16 mono sample arrays, time-stretched to `speed` with the pitch kept."""
    out = queue.Queue()
    jobs.put((text, voice, out, stop))
    g = None
    if abs(speed - 1) > 0.01:
        g = av.filter.Graph()
        src = g.add_abuffer(sample_rate=RATE, format="s16", layout="mono", time_base="1/%d" % RATE)
        mid, end = g.add("atempo", "%.3f" % speed), g.add("abuffersink")
        fmt = g.add("aformat", "sample_fmts=s16:channel_layouts=mono:sample_rates=%d" % RATE)
        src.link_to(mid); mid.link_to(fmt); fmt.link_to(end); g.configure()

    def drain():
        while True:
            try:
                yield g.pull().to_ndarray().reshape(-1)
            except (av.error.BlockingIOError, av.error.EOFError):
                return
    pts = 0
    try:
        while (x := out.get()) is not DONE:
            if isinstance(x, Exception):
                raise x
            s = np.clip(x * 32768, -32768, 32767).astype("int16")
            if g is None:
                yield s
                continue
            # In small slices: the filter keeps back what it was last given until it's given more, so a whole piece
            # at once would hold up the first word until the second piece was made. The sound is the same.
            for at in range(0, len(s), SLICE):
                part = s[at:at + SLICE]
                f = av.AudioFrame.from_ndarray(part.reshape(1, -1), format="s16", layout="mono")
                f.sample_rate, f.pts = RATE, pts
                pts += len(part)
                g.push(f)
                yield from drain()
        if g is not None and pts:
            g.push(None)
            yield from drain()
    finally:
        stop.set()  # he interrupted, or the caller went away


def encode(samples, fmt):
    box, codec = CODECS[fmt]
    buf = io.BytesIO()
    with av.open(buf, "w", format=box) as c:
        rate = 48000 if fmt == "opus" else RATE
        st = c.add_stream(codec, rate=rate, layout="mono")
        f = av.AudioFrame.from_ndarray(samples.reshape(1, -1), format="s16", layout="mono")
        f.sample_rate = RATE
        rs = av.AudioResampler(format=st.format, layout="mono", rate=rate, frame_size=st.frame_size or None)
        for r in rs.resample(f) + rs.resample(None):
            c.mux(st.encode(r))
        c.mux(st.encode(None))
    return buf.getvalue()


class Speech(BaseModel):
    input: str
    model: str = "jarvis"
    voice: str = "jarvis"
    response_format: str = "mp3"
    speed: float | None = None


@app.get("/health")
def health():
    return {"ok": True, **state}


@app.post("/warm")
def warm():
    out = queue.Queue()
    jobs.put(("", next(iter(voices().values())), out, threading.Event()))
    while (x := out.get()) is not DONE:
        raise HTTPException(503, str(x))
    return {"ok": True}


class Spoken(StreamingResponse):
    """Tells the voice to stop as soon as the listener goes. Left to Python, that waits until it next tidies up, the
    whole line is made for nobody, and the next line waits behind it."""
    async def __call__(self, scope, receive, send):
        try:
            await super().__call__(scope, receive, send)
        finally:
            self.stop.set()


@app.post("/v1/audio/speech")
def speech(r: Speech):
    vs = voices()
    if r.voice not in vs:
        raise HTTPException(400, f"no voice called {r.voice!r}; there is {', '.join(vs)}")
    if r.response_format not in TYPES:
        raise HTTPException(400, "formats: " + ", ".join(TYPES))
    if not r.input.strip():
        raise HTTPException(400, "nothing to say")
    v = vs[r.voice]
    # the voice's own usual pace, times whatever the caller asks for
    speed = min(2.0, max(0.5, v.get("speed", 1.0) * (r.speed or 1.0)))
    stop = threading.Event()
    parts = say(r.input, v, speed, stop)
    try:
        first = next(parts, None)
    except Exception as e:
        return JSONResponse({"error": {"message": str(e)}}, 503)
    if first is None:
        return JSONResponse({"error": {"message": "no speech came out"}}, 502)

    def rest():
        yield first
        yield from parts
    if r.response_format == "pcm":
        line = Spoken((s.tobytes() for s in rest()), media_type=TYPES["pcm"])
        line.stop = stop
        return line
    return Response(encode(np.concatenate(list(rest())), r.response_format), media_type=TYPES[r.response_format])
