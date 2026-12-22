"""JARVIS voice pipeline client: STT -> Hermes GatewayAgent -> streaming TTS + barge-in."""
from __future__ import annotations

from dataclasses import dataclass
import json
import os
from pathlib import Path
import queue
import re
import tempfile
import threading
import time
from typing import Any, Callable, Optional
import urllib.request


_SENTENCE_BREAK_RE = re.compile(r"(?<=[.!?])\s+|\n+|(?<=[A-Za-z][.!?])$")


def split_ready_sentences(buf: str, *, min_len: int = 12) -> tuple[list[str], str]:
    """Split complete spoken chunks out of *buf* while keeping the trailing partial sentence."""
    parts = [p for p in _SENTENCE_BREAK_RE.split(buf) if p is not None]
    if len(parts) <= 1:
        return [], buf
    ready: list[str] = []
    acc = ""
    for piece in parts[:-1]:
        piece = piece.strip()
        if not piece:
            continue
        acc = f"{acc} {piece}".strip() if acc else piece
        if len(acc) >= min_len:
            ready.append(acc)
            acc = ""
    tail = parts[-1]
    if acc:
        tail = f"{acc} {tail}".strip() if tail.strip() else acc
    return ready, tail


@dataclass
class VoiceTurnMetrics:
    transcript: str
    response_text: str
    provider: str
    model: str
    stt_s: float
    llm_first_token_s: float
    tts_first_audio_s: float
    start_speaking_s: float
    total_s: float
    audio_bytes: int
    interrupted: bool = False
    agent_stopped: bool = False
    tts_stopped: bool = False


def warm_jarvis_voice(tts_base_url: str = "http://127.0.0.1:8463/v1", timeout_s: float = 30.0) -> dict[str, Any]:
    """Warm jarvis-voice so first-turn cold model load does not penalize turn latency."""
    base = tts_base_url.rstrip("/")
    if base.endswith("/v1"):
        base = base[:-3]
    req = urllib.request.Request(f"{base}/warm", method="POST", data=b"")
    try:
        with urllib.request.urlopen(req, timeout=timeout_s) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except Exception:
        # Fallback: tiny synthesis request
        return {"pcm_bytes": len(synthesize_pcm("Ready.", tts_base_url=tts_base_url, timeout_s=timeout_s))}


def synthesize_wav(
    text: str,
    *,
    tts_base_url: str = "http://127.0.0.1:8463/v1",
    model: str = "jarvis",
    voice: str = "jarvis",
    timeout_s: float = 30.0,
) -> bytes:
    url = f"{tts_base_url.rstrip('/')}/audio/speech"
    payload = json.dumps(
        {"model": model, "voice": voice, "input": text, "response_format": "wav"}
    ).encode("utf-8")
    req = urllib.request.Request(url, data=payload, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout_s) as resp:
        return resp.read()


def synthesize_pcm(
    text: str,
    *,
    tts_base_url: str = "http://127.0.0.1:8463/v1",
    model: str = "jarvis",
    voice: str = "jarvis",
    timeout_s: float = 30.0,
    cancel_event: Optional[threading.Event] = None,
    on_first_chunk: Optional[Callable[[float], None]] = None,
) -> bytes:
    url = f"{tts_base_url.rstrip('/')}/audio/speech"
    payload = json.dumps(
        {"model": model, "voice": voice, "input": text, "response_format": "pcm"}
    ).encode("utf-8")
    req = urllib.request.Request(url, data=payload, headers={"Content-Type": "application/json"})
    chunks: list[bytes] = []
    first_seen = False
    with urllib.request.urlopen(req, timeout=timeout_s) as resp:
        while True:
            if cancel_event is not None and cancel_event.is_set():
                break
            chunk = resp.read(4096)
            if not chunk:
                break
            if not first_seen:
                first_seen = True
                if on_first_chunk is not None:
                    on_first_chunk(time.monotonic())
            chunks.append(chunk)
    return b"".join(chunks)


def run_spoken_turn(
    agent: Any,
    audio_path: Path | str,
    *,
    transcribe_fn: Callable[[str], dict[str, Any]],
    tts_base_url: str = "http://127.0.0.1:8463/v1",
    conversation_history: Optional[list[dict[str, Any]]] = None,
    interrupt_after_first_audio: bool = False,
) -> VoiceTurnMetrics:
    """Execute one real spoken turn: WAV -> local STT -> JARVIS turn -> streaming PCM TTS."""
    t_turn0 = time.monotonic()
    stt_res = transcribe_fn(str(audio_path))
    if not stt_res.get("success", True) and not stt_res.get("transcript"):
        raise RuntimeError(f"STT failed: {stt_res}")
    transcript = str(stt_res.get("transcript") or "").strip()
    t_stt_done = time.monotonic()
    stt_s = t_stt_done - t_turn0

    # Measure LLM first token + stream chunks into sentence TTS queue immediately.
    t_llm0 = time.monotonic()
    first_token_at: Optional[float] = None
    first_audio_at: Optional[float] = None
    cancel_ev = threading.Event()
    tts_q: queue.Queue[Optional[str]] = queue.Queue()
    audio_bytes_total = 0
    buf = ""

    def tts_worker() -> None:
        nonlocal first_audio_at, audio_bytes_total
        while True:
            item = tts_q.get()
            if item is None or cancel_ev.is_set():
                break
            def _mark(ts: float) -> None:
                nonlocal first_audio_at
                if first_audio_at is None:
                    first_audio_at = ts
                    if interrupt_after_first_audio:
                        cancel_ev.set()
                        with _suppress():
                            agent.interrupt("barge-in")
            try:
                pcm = synthesize_pcm(
                    item,
                    tts_base_url=tts_base_url,
                    cancel_event=cancel_ev,
                    on_first_chunk=_mark,
                )
                audio_bytes_total += len(pcm)
            except Exception:
                if cancel_ev.is_set():
                    break
                raise

    worker = threading.Thread(target=tts_worker, daemon=True)
    worker.start()

    def on_delta(delta: str) -> None:
        nonlocal first_token_at, buf
        if cancel_ev.is_set() or not delta:
            return
        if first_token_at is None:
            first_token_at = time.monotonic()
        buf += delta
        ready, buf = split_ready_sentences(buf, min_len=12)
        for chunk in ready:
            tts_q.put(chunk)

    result = agent.run_conversation(
        transcript,
        conversation_history=conversation_history,
        stream_callback=on_delta,
    )
    final_text = str(result.get("final_response") or "").strip()
    if not cancel_ev.is_set():
        tail = buf.strip()
        if not tail and final_text and first_token_at is None:
            # Blocked/short-circuited turn (e.g. pre_llm_call veto) had no streaming deltas: speak final_text.
            first_token_at = time.monotonic()
            tail = final_text
        if tail:
            tts_q.put(tail)
    tts_q.put(None)
    worker.join(timeout=30.0)
    t_end = time.monotonic()

    llm_first_s = (first_token_at - t_llm0) if first_token_at else (t_end - t_llm0)
    tts_first_s = (first_audio_at - t_llm0) if first_audio_at else (t_end - t_llm0)
    start_speaking_s = (first_audio_at - t_turn0) if first_audio_at else (t_end - t_turn0)
    agent_stopped = bool(result.get("interrupted"))
    tts_stopped = bool(cancel_ev.is_set() and first_audio_at is not None and audio_bytes_total <= 16384)
    interrupted_ok = bool(interrupt_after_first_audio and agent_stopped and tts_stopped)

    return VoiceTurnMetrics(
        transcript=transcript,
        response_text=final_text,
        provider=str(getattr(agent, "provider", "") or ""),
        model=str(getattr(agent, "model", "") or ""),
        stt_s=round(stt_s, 3),
        llm_first_token_s=round(llm_first_s, 3),
        tts_first_audio_s=round(tts_first_s, 3),
        start_speaking_s=round(start_speaking_s, 3),
        total_s=round(t_end - t_turn0, 3),
        audio_bytes=audio_bytes_total,
        interrupted=interrupted_ok,
        agent_stopped=agent_stopped,
        tts_stopped=tts_stopped,
    )


class _suppress:
    def __enter__(self):
        return self

    def __exit__(self, *_):
        return True
