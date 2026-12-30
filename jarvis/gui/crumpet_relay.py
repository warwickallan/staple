"""Talk to Crumpet: words from the JARVIS screen for an outside agent that can only call out, and its answers (GH #321).

Off unless JARVIS_RELAY_KEY is set. Everything is kept in memory: no words and no key are ever written down or passed to Hermes.
"""
from __future__ import annotations

import asyncio
from datetime import datetime, timezone
import hmac
import json
import re
import time
from typing import Any

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse

KEY_MIN = 32
BODY_MAX = 16 * 1024
TEXT_MAX = 2000
WAIT_MAX = 25   # seconds one call may be held open
THREAD_TURNS, THREAD_CHARS = 12, 8000   # how much of the talk so far goes with a message
LINES_KEPT = 20   # of the last answer, for a page that was away when they came
# What must not reach the page or Crumpet: control characters, the ones that turn text round, and halves of characters.
_CONTROL = re.compile("[\\x00-\\x1f\\x7f-\\x9f\\u2028-\\u202e\\u2066-\\u2069\\ud800-\\udfff]")


def plain(text: str) -> str:
    return _CONTROL.sub("", re.sub(r"\s+", " ", text)).strip()


class CrumpetRelay:
    answer_s: float = 180   # with no line from Crumpet for this long after it took the words, the wait is over
    hold_s: float = 300   # words it hasn't taken yet are kept this long
    quiet_s: float = 30   # it last asked longer ago than this: he is told his words are held, not passed on
    gone_s: float = 300   # and longer ago than this: not connected. Its calls do stop for a minute or more and start again
    idle_s: float = 30 * 60   # the switch goes off by itself

    def __init__(self, key: str, hub: Any) -> None:
        self._key = key.encode()
        self.hub = hub
        self.on = False
        self.message: dict[str, Any] | None = None   # the one waiting for an answer
        self.taken = self.held = False   # whether Crumpet has collected it; whether he was told it's being held
        self.missed = ""   # words it never collected, until he says something else: the page they were said on puts them back in the box
        self.asker: Any = None   # the device it was said on: only that one speaks the answer
        self.page = ""   # the page it was said on, by the name that page gave itself: its connection can drop and come back during the wait
        self.lines: list[dict[str, Any]] = []   # the answer to its last message, numbered, so that page can ask for what it missed
        self.last_line = 0
        self.turns: list[dict[str, str]] = []   # the talk since the switch went on, without the waiting message and its answer so far
        self.now: list[dict[str, str]] = []   # those
        self.seen = float("-inf")
        self.last_id = 0
        self.changed = asyncio.Event()
        self._answer: asyncio.TimerHandle | None = None
        self._idle: asyncio.TimerHandle | None = None
        self._tasks: set[asyncio.Task] = set()

    def opens(self, headers: Any) -> bool:
        scheme, _, key = (headers.get("authorization") or "").partition(" ")
        return scheme.lower() == "bearer" and hmac.compare_digest(key.strip().encode(), self._key)

    def state(self, **extra: Any) -> dict[str, Any]:
        return {"on": self.on, "waiting": self.message is not None, **({"held": True} if self.held else {}), **extra}

    async def _tell(self, **extra: Any) -> None:
        await self.hub.broadcast_event("crumpet.state", self.state(**extra))

    def _later(self, old: asyncio.TimerHandle | None, seconds: float | None, what: Any = None) -> asyncio.TimerHandle | None:
        if old is not None:
            old.cancel()
        if seconds is None:
            return None

        def go() -> None:
            task = asyncio.create_task(what())
            self._tasks.add(task)
            task.add_done_callback(self._tasks.discard)
        return asyncio.get_running_loop().call_later(seconds, go)

    def _put(self, message: dict[str, Any] | None, asker: Any = None) -> None:
        """The one waiting message, or none. Every way a wait starts or ends comes through here."""
        self.message, self.asker = message, asker
        self.taken, self.missed = False, ""
        self.held = message is not None and time.monotonic() - self.seen > self.quiet_s
        self.turns, self.now = (self.turns + self.now)[-THREAD_TURNS:], [{"who": "warwick", "text": message["text"]}] if message else []
        self._answer = self._later(self._answer, self.hold_s if message else None, self._uncollected)
        self.changed.set()
        self.changed = asyncio.Event()

    async def _uncollected(self) -> None:
        asker, text = self.asker, self.message["text"]
        self.now = []   # taken back, like words stopped before any answer
        self._put(None)
        self.missed = text
        await self.hub.send_event(asker, "crumpet.missed", {"text": text})
        await self.hub.send_event(asker, "crumpet.state", self.state())
        await self.hub.broadcast_event("crumpet.state", self.state(note="Crumpet didn't pick that up."), skip=asker)

    async def _unanswered(self, note: str) -> None:
        self._put(None)
        await self._tell(note=note)

    async def _switch(self, on: bool, **extra: Any) -> None:
        self.on = on
        self._put(None)
        self.turns, self.lines = [], []
        self._idle = self._later(self._idle, self.idle_s if on else None, self._left_on)
        await self._tell(**extra)

    async def _left_on(self) -> None:
        await self._switch(False, note="Crumpet was switched off, as you hadn't said anything to it for a while.")

    async def handle(self, ws: Any, method: str, params: Any) -> str:
        """One thing asked by a signed-in screen. Returns why not, or nothing."""
        params = params if isinstance(params, dict) else {}
        if method == "crumpet.switch":
            on = params.get("on") is True
            if on and not self.on and self.hub.turn_in_flight:
                return "JARVIS is still answering. Switch to Crumpet when it has finished."
            if on != self.on:
                await self._switch(on)
            return ""
        if method == "crumpet.stop":
            if len(self.now) == 1:   # stopped before any answer: taken back, so it doesn't go along with his next words either
                self.now = []
            self._put(None)
            self.lines = []
            await self._tell(stopped=True)
            return ""
        if method == "crumpet.here":
            have = params.get("have")
            if self.page and params.get("page") == self.page and type(have) is int:
                if self.message is not None:
                    self.asker = ws   # the rest of the answer comes here
                if self.missed:
                    await self.hub.send_event(ws, "crumpet.missed", {"text": self.missed})
                for line in [x for x in self.lines if x["n"] > have]:
                    await self.hub.send_event(ws, "crumpet.reply", {**line, "speak": True, "late": True})
            return ""
        if method != "crumpet.ask":
            return "The screen's server doesn't know that request."
        text = plain(str(params.get("text") or ""))
        if not self.on:
            return "The Crumpet switch is off."
        if not text:
            return "There were no words in it."
        self._idle = self._later(self._idle, self.idle_s, self._left_on)
        if time.monotonic() - self.seen > self.gone_s:   # earlier words still being held stay held
            return "Crumpet isn't connected just now."
        self.page, self.lines = str(params.get("page") or "")[:64], []
        self.last_id = max(self.last_id + 1, int(time.time() * 1000))   # still newer than any before a restart
        self._put({"id": self.last_id, "text": text, "at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")}, ws)
        await self.hub.broadcast_event("crumpet.said", {"text": text}, skip=ws)
        await self._tell()
        return ""

    def thread(self) -> list[dict[str, str]]:
        """What was said before the waiting message, oldest first: whoever answers may remember nothing."""
        kept: list[dict[str, str]] = []
        room = THREAD_CHARS
        for turn in reversed(self.turns):
            if len(turn["text"]) > room:
                if not kept:   # one very long turn: its end is better than nothing
                    kept.append({**turn, "text": turn["text"][-room:]})
                break
            kept.append(turn)
            room -= len(turn["text"])
        return kept[::-1]

    async def next(self, after: int, wait: float) -> dict[str, Any]:
        self.seen = time.monotonic()
        until = self.seen + wait
        while self.on:
            if self.message is not None and self.message["id"] > after:
                found = {"on": True, "message": self.message, "thread": self.thread()}
                if not self.taken:
                    held, self.taken, self.held = self.held, True, False
                    self._answer = self._later(self._answer, self.answer_s, lambda: self._unanswered("Crumpet hasn't answered."))
                    if held:
                        await self._tell()
                return found
            try:
                await asyncio.wait_for(self.changed.wait(), until - time.monotonic())
            except asyncio.TimeoutError:
                break
        return {"on": self.on, "message": None}

    async def say(self, reply_to: int, text: str, done: bool) -> str:
        """One line from Crumpet. It can only answer: with nothing waiting there is nothing it can say. Returns why not, or nothing."""
        if not self.on:
            return "The switch is off."
        if self.message is None or self.message["id"] != reply_to:
            return "That message isn't waiting for an answer."
        asker = self.asker
        if len(self.now) == 1:
            self.now.append({"who": "crumpet", "text": text})
        else:   # several lines are one turn
            self.now[1]["text"] = f"{self.now[1]['text']} {text}"[-THREAD_CHARS:]
        if done:
            self._put(None)
        else:
            self._answer = self._later(self._answer, self.answer_s, lambda: self._unanswered("Crumpet didn't finish its answer."))
        self.last_line = max(self.last_line + 1, int(time.time() * 1000))   # like the message ids
        self.lines = [*self.lines, {"text": text, "n": self.last_line}][-LINES_KEPT:]
        await self.hub.send_event(asker, "crumpet.reply", {**self.lines[-1], "speak": True})
        await self.hub.broadcast_event("crumpet.reply", {"text": text, "speak": False}, skip=asker)
        await self._tell()
        return ""

    def add_routes(self, app: FastAPI) -> None:
        """Crumpet's own two addresses. Its key opens these and nothing else, and nothing else opens these."""
        def reply(status: int, body: dict[str, Any]) -> JSONResponse:
            return JSONResponse(body, status_code=status, headers={"Cache-Control": "no-store"})

        def refuse(status: int, why: str) -> JSONResponse:
            return reply(status, {"ok": False, "reason": why})

        @app.get("/jarvis-relay/next")
        async def relay_next(req: Request) -> JSONResponse:
            if not self.opens(req.headers):
                return refuse(401, "Wrong or missing key.")
            try:
                after, wait = (int(req.query_params.get(k) or 0) for k in ("after", "wait"))
            except ValueError:
                return refuse(400, "after and wait must be whole numbers.")
            return reply(200, await self.next(after, min(WAIT_MAX, max(0, wait))))

        @app.post("/jarvis-relay/say")
        async def relay_say(req: Request) -> JSONResponse:
            if not self.opens(req.headers):
                return refuse(401, "Wrong or missing key.")
            raw = b""
            async for chunk in req.stream():
                raw += chunk
                if len(raw) > BODY_MAX:
                    return refuse(413, "Too long.")
            try:
                body = json.loads(raw)
            except (ValueError, RecursionError):
                body = None
            if not isinstance(body, dict) or type(body.get("reply_to")) is not int or not isinstance(body.get("text"), str) or not isinstance(body.get("done", True), bool):
                return refuse(400, "Send JSON with reply_to (the message's id), text, and done if more lines follow.")
            text = plain(body["text"])
            if not 1 <= len(text) <= TEXT_MAX:
                return refuse(400, f"text must be 1 to {TEXT_MAX} characters.")
            why = await self.say(body["reply_to"], text, body.get("done", True))
            return refuse(409, why) if why else reply(200, {"ok": True})
