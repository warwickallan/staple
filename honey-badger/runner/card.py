# Replaced by card.mjs (GH-457). Nothing runs this file; it comes out later.
"""One local model kept ready on the graphics card, which leaves by itself for a game, JARVIS or a bigger job (GH-457).

Three users, one file:
- the game guard makes one Keeper and calls tick(gaming) each time round, then publishes what it returns as "card" in
  its guard-state.json. The guard is the only one that decides.
- a job takes a Turn: it asks, waits for 'go', keeps saying it's alive, and says when it's done.
- the Ollama gate makes one Door and passes every call through it, so a caller can't skip the line.

Way back: empty the "model" in the settings file. The model is unloaded and everyone is told 'go', as before this existed.
Nothing here lifts the gaming pause, and it never unloads a model it didn't load."""
from __future__ import annotations
import contextlib, http.client, json, os, socket, subprocess, threading, time, urllib.parse, uuid

LEASE = 120     # seconds Ollama keeps the ready model without word from the guard: if the guard stops, the model leaves
RENEW = 30
QUIET = 60      # nothing may have wanted the card for this long before the model comes back
SILENT = 60     # a job that hasn't been heard from for this long has lost its turn
STALE = 30      # a published state older than this isn't trusted (the same limit the runner uses)
LINGER = 20     # the gate keeps a model's turn this long between calls, so a run of calls doesn't queue for each one


def write_json(path, value):
    tmp = f"{path}.{uuid.uuid4().hex}.tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(value, f)
    for attempt in range(20):               # Windows refuses to replace a file while somebody is reading it
        try:
            return os.replace(tmp, path)
        except PermissionError:
            if attempt == 19:
                os.remove(tmp)
                raise
            time.sleep(0.05)


def read_json(path):
    with open(path, encoding="utf-8-sig") as f:     # PowerShell writes a mark at the start
        return json.load(f)


def card_free():
    """MiB free on the graphics card, or None when it can't be read."""
    try:
        out = subprocess.run(["nvidia-smi", "--query-gpu=memory.free", "--format=csv,noheader,nounits"], capture_output=True, text=True, timeout=5,
                             creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        return int(out.stdout.split()[0]) if out.returncode == 0 else None
    except Exception:
        return None


class Ollama:
    """Loading takes over half a minute, so it's done on the side and can be broken off: Ollama drops a load whose caller hangs up."""
    def __init__(self, url="http://127.0.0.1:11434"):
        self.at = urllib.parse.urlsplit(url).netloc
        self._lock, self._load, self._unloading = threading.Lock(), None, set()

    def _ask(self, conn, path, body=None):
        conn.request("GET" if body is None else "POST", path, None if body is None else json.dumps(body), {"Content-Type": "application/json"})
        r = conn.getresponse()
        data = r.read()
        if r.status != 200:
            raise OSError(f"Ollama answered {r.status}")
        return json.loads(data)

    def loaded(self):
        """The names of what's loaded now, or None when Ollama can't say."""
        conn = http.client.HTTPConnection(self.at, timeout=3)
        try:
            return {m["name"] for m in self._ask(conn, "/api/ps")["models"]}
        except Exception:
            return None
        finally:
            conn.close()

    def loading(self):
        return self._load is not None

    def load(self, model, options):
        """Load it, or renew its lease if it's there. Returns at once."""
        with self._lock:
            if self._load:
                return
            job = self._load = {"conn": http.client.HTTPConnection(self.at, timeout=300), "stop": False}

        def run():
            try:
                job["conn"].connect()
                if not job["stop"]:
                    self._ask(job["conn"], "/api/generate", {"model": model, "keep_alive": f"{LEASE}s", "options": options, "stream": False})
            except Exception:
                pass                        # the next tick sees that it isn't loaded and tries again
            finally:
                job["conn"].close()
                with self._lock:
                    if self._load is job:
                        self._load = None
        threading.Thread(target=run, daemon=True).start()

    def stop_loading(self):
        with self._lock:
            job, self._load = self._load, None
        if job:
            job["stop"] = True
            sock = job["conn"].sock
            if sock:
                with contextlib.suppress(OSError):
                    sock.shutdown(socket.SHUT_RDWR)

    def unload(self, model):
        with self._lock:
            if model in self._unloading:
                return
            self._unloading.add(model)

        def run():
            conn = http.client.HTTPConnection(self.at, timeout=60)
            try:
                self._ask(conn, "/api/generate", {"model": model, "keep_alive": 0, "stream": False})
            except Exception:
                pass
            finally:
                conn.close()
                self._unloading.discard(model)
        threading.Thread(target=run, daemon=True).start()


class Keeper:
    """The guard's part. `settings` is a file: {"model": "", "layers": 24, "context": 32768, "needs_mib": 13100, "spare_mib": 1500}.
    needs_mib is what the model takes on the card, spare_mib what must stay free for JARVIS. An empty model means off."""
    def __init__(self, settings, asks, ollama=None, free=card_free, clock=time.time):
        self.settings_file, self.asks_dir, self.ollama, self.free, self.clock = settings, asks, ollama or Ollama(), free, clock
        os.makedirs(asks, exist_ok=True)
        self.turn, self.mine, self.busy_at, self.renewed = None, None, None, 0
        self.told, self.leaving, self.left_s = {}, None, None

    def settings(self):
        """The settings, None for off. Raises when the file is there and can't be understood."""
        if not os.path.exists(self.settings_file):
            return None
        s = read_json(self.settings_file)
        if not s.get("model"):
            return None
        return {"model": str(s["model"]), "layers": int(s["layers"]), "context": int(s["context"]), "needs_mib": int(s["needs_mib"]), "spare_mib": int(s["spare_mib"])}

    def asks(self, now):
        found = []
        for name in os.listdir(self.asks_dir):
            path = os.path.join(self.asks_dir, name)
            if not name.endswith(".json"):
                continue
            try:
                a = read_json(path)
                a = {"id": str(a["id"]), "who": str(a["who"]), "model": str(a["model"]), "asked": float(a["asked"]), "beat": float(a["beat"]), "using": bool(a.get("using")), "going": bool(a.get("going"))}
            except Exception:
                continue                    # half-written or somebody else's
            if now - a["beat"] <= SILENT:
                found.append(a)
            elif now - a["beat"] > 86400:
                with contextlib.suppress(OSError):
                    os.remove(path)         # a job that died yesterday
        return sorted(found, key=lambda a: (a["asked"], a["id"]))

    def decide(self, s, gaming, loaded, free, asks, now):
        """(state, reason) and, for a job, whose turn it is. First match wins."""
        model, waiting = s["model"], [a for a in asks if not a["using"]]
        if self.turn is None:               # a guard that has just started takes over the turn it finds under way
            self.turn = next((a["id"] for a in waiting if a["going"]), None)
        if self.turn not in [a["id"] for a in waiting]:
            self.turn = None
        if gaming is None or loaded is None or free is None:
            what = " and ".join(n for n, v in (("the game check", gaming), ("Ollama", loaded), ("the graphics card", free)) if v is None)
            return "unknown", f"can't read {what}"
        if gaming:
            return "game", "a game is on"
        if (model in loaded or self.ollama.loading()) and self.turn is None and free < s["spare_mib"]:
            return "jarvis", "JARVIS is short of room on the card"
        if waiting and self.turn is None:
            first = waiting[0]
            # A caller that read 'ready' just before this has already left its mark, so one more round shows it.
            clear = self.told.get("state") not in (None, "ready", "loading", "off") and not self.ollama.loading() and not any(a["using"] and a["going"] for a in asks)
            if clear and (not loaded or (set(loaded) == {first["model"]} and first["model"] != model)):
                self.turn = first["id"]
            else:
                return "job", f"making room for {first['who']}"
        if self.turn:
            return "job", f"{next(a['who'] for a in waiting if a['id'] == self.turn)} has the card"
        others = sorted(set(loaded) - {model})
        if others:
            return "job", f"{', '.join(others)} is still loaded"
        if model not in loaded and self.busy_at is not None and now - self.busy_at < QUIET:
            return "resting", "waiting for the card to stay quiet"
        if model not in loaded and not self.ollama.loading() and free < s["needs_mib"] + s["spare_mib"]:
            return "no-room", "something else is using too much of the card"
        if model in loaded:
            return "ready", "ready"
        return "loading", "loading"

    def tick(self, gaming):
        """One round. gaming is True, False, or None when the guard can't tell. Returns what to publish; never waits on a load."""
        now, loaded = self.clock(), self.ollama.loaded()
        s = None
        try:
            s = self.settings()
            if s is None:
                state, reason, self.turn = "off", "no ready model is set", None
            else:
                state, reason = self.decide(s, gaming, loaded, self.free(), self.asks(now), now)
        except Exception as e:
            state, reason, self.turn = "unknown", f"can't read the settings or the queue ({type(e).__name__})", None
        want = s["model"] if s else None
        if state in ("unknown", "game", "jarvis", "job", "off"):
            self.busy_at = now              # 'off' too, so switching it on waits for whatever is running
        keep = state in ("ready", "loading")
        if keep:
            if self.mine and self.mine != want and self.mine in loaded:
                self.ollama.unload(self.mine)
            self.mine = want
            if state == "loading" or now - self.renewed >= RENEW:
                self.ollama.load(want, {"num_gpu": s["layers"], "num_ctx": s["context"]})
                self.renewed = now
        elif self.mine or (want and state != "off" and want in (loaded or {})):
            self.ollama.stop_loading()
            for m in {self.mine, want} - {None}:
                if self.turn is None and (loaded is None or m in loaded):
                    self.ollama.unload(m)
        there = loaded is None or any(m in loaded for m in {self.mine, want} - {None})
        if self.told.get("state") in ("ready", "loading") and not keep:
            self.leaving = now
        if self.leaving is not None and not there:
            self.left_s, self.leaving = round(now - self.leaving, 1), None
        if not keep and not there:
            self.mine = None
        self.told = {"state": state, "reason": reason, "since": now if self.told.get("state") != state else self.told["since"], "turn": self.turn,
                     "ready_model": want, "options": {"num_gpu": s["layers"], "num_ctx": s["context"]} if s else None, "left_s": self.left_s}
        return dict(self.told)


class Turn:
    """A job's part. Ask, wait until status() says 'go', beat() at least every 20 seconds or so, and done() however it ends."""
    def __init__(self, state_file, asks, who, model, using=False, clock=time.time):
        self.state_file, self.asks_dir, self.clock = state_file, asks, clock
        self.a = {"id": uuid.uuid4().hex, "who": who, "model": model, "asked": clock(), "beat": 0, "using": using, "going": False}
        self.path, self._lock, self._over = os.path.join(asks, self.a["id"] + ".json"), threading.Lock(), False
        self.beat()

    def beat(self):
        with self._lock:
            if not self._over:
                self.a["beat"] = self.clock()
                write_json(self.path, self.a)

    def status(self):
        """('go' or 'wait', why). A job goes only on the guard's word, or when there's no such rule here to wait for."""
        card, age = published(self.state_file, self.clock)
        if card is None:
            if age is not None and age <= STALE + LEASE:
                return "wait", "the guard has stopped answering"
            return "go", "no guard is running this rule"      # and its model has left by now
        if card["state"] == "off":
            return "go", card["reason"]
        if self.a["using"]:
            if card["state"] != "ready":
                return "wait", card["reason"]
            self.a["going"] = True              # leave the mark first, then look again: the guard gives nobody the card past a mark
            self.beat()
            card, _ = published(self.state_file, self.clock)
            if card and card["state"] == "ready":
                return "go", "ready"
            self.a["going"] = False
            self.beat()
            return "wait", card["reason"] if card else "the guard has stopped answering"
        if card.get("turn") == self.a["id"] and card["state"] == "job":
            if not self.a["going"]:
                self.a["going"] = True
                self.beat()
            return "go", card["reason"]
        return "wait", card["reason"]

    def done(self):
        with self._lock:
            self._over = True
            with contextlib.suppress(OSError):
                os.remove(self.path)


def published(state_file, clock=time.time):
    """(the guard's "card" section or None, how old the file is or None). A guard that has no such section gives (None, None)."""
    try:
        age = clock() - os.path.getmtime(state_file)
    except OSError:
        return None, None
    if age > STALE:
        return None, age
    try:
        card = read_json(state_file).get("card")
        return (card, age) if card else (None, None)
    except Exception:
        return None, age


class CardBusy(Exception):
    pass


class Door:
    """The gate's part. `with door.call(body) as body:` around every request that names a model to run. The ready model's calls pass
    while it's ready, with its own settings put back; any other model gets a turn. CardBusy means answer 503 with its words."""
    def __init__(self, state_file, asks, clock=time.time, every=5.0):
        self.state_file, self.asks_dir, self.clock, self.every = state_file, asks, clock, every
        self._lock, self._turns, self._closed = threading.Lock(), {}, threading.Event()
        threading.Thread(target=self._beats, daemon=True).start()

    def _beats(self):
        while not self._closed.wait(self.every):
            with self._lock:
                for model, t in list(self._turns.items()):
                    try:
                        if t["calls"] == 0 and (self.clock() - t["idle"] > LINGER or self._others_wait(t["turn"])):
                            del self._turns[model]
                            t["turn"].done()
                        else:
                            t["turn"].beat()
                    except OSError:
                        pass                # tried again next time

    def _others_wait(self, turn):
        for name in os.listdir(self.asks_dir):
            if name.endswith(".json") and name != os.path.basename(turn.path):
                with contextlib.suppress(Exception):
                    a = read_json(os.path.join(self.asks_dir, name))
                    if not a["using"] and self.clock() - a["beat"] <= SILENT:
                        return True
        return False

    def must_stop(self, body):
        """While an answer is being passed on, ask this every second or so. True: hang up on Ollama now, or a long answer holds the
        card after a game starts (Ollama unloads a model only when it has finished answering)."""
        card, _ = published(self.state_file, self.clock)
        if card is None or card["state"] in ("off", "ready", "loading"):
            return False
        return card["state"] in ("game", "jarvis", "unknown") if body.get("model") == card["ready_model"] else card["state"] == "game"

    @contextlib.contextmanager
    def call(self, body, wait=600):
        card, _ = published(self.state_file, self.clock)
        ready = bool(card) and body.get("model") == card.get("ready_model")
        with self._lock:
            t = None if ready else self._turns.get(body["model"])
            if t is None:
                t = {"turn": Turn(self.state_file, self.asks_dir, f"a call for {body['model']}", body["model"], using=ready, clock=self.clock), "calls": 0, "idle": 0}
                self._turns[t["turn"].a["id"] if ready else body["model"]] = t
            t["calls"] += 1
        try:
            until = self.clock() + wait
            while True:
                go, why = t["turn"].status()
                if go == "go":
                    break
                if self.clock() >= until:
                    raise CardBusy(why)
                time.sleep(min(1.0, self.every))
            if ready:
                card, _ = published(self.state_file, self.clock)
                if card and card.get("options"):        # other settings would make Ollama load it again, and a keep_alive could pin it
                    body = {**body, "keep_alive": f"{LEASE}s", "options": {**(body.get("options") or {}), **card["options"]}}
            yield body
        finally:
            with self._lock:
                t["calls"] -= 1
                t["idle"] = self.clock()
                if ready:
                    self._turns.pop(t["turn"].a["id"], None)
                    t["turn"].done()

    def close(self):
        self._closed.set()
        with self._lock:
            for t in self._turns.values():
                t["turn"].done()
            self._turns.clear()
