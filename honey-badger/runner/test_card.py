# Replaced by card.mjs (GH-457). Nothing runs this file; it comes out later.
"""The making-room rule (card.py, GH-457) with made-up jobs: a stand-in guard loop, graphics card and Ollama, and the real rule,
queue files and HTTP calls. Every wait is about 60 times shorter than in life. No graphics card, model or network needed.
    python -B test_card.py"""
import json, os, select, sys, tempfile, threading, time, unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import card

card.LEASE, card.RENEW, card.QUIET, card.SILENT, card.STALE, card.LINGER = 2, 0.4, 0.8, 1.0, 1.0, 0.4
READY, CODER = "ready:35b", "coder:30b"
SIZE = {READY: 13000, CODER: 19000, "small:4b": 4000}


class FakeOllama:
    """What the rule relies on in Ollama: a load takes time and is dropped if its caller hangs up, a lease runs out, and a model told
    to go finishes its answer first. `clash` records every moment when two models were loaded or loading together."""
    def __init__(self, load_s=0.3):
        me = self
        self.load_s, self.loaded, self.loading, self.answering, self.calls, self.clash = load_s, {}, [], [], [], []
        self.lock, self.up = threading.RLock(), True

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def send(self, code, value):
                b = json.dumps(value).encode()
                self.send_response(code); self.send_header("Content-Length", str(len(b))); self.end_headers(); self.wfile.write(b)

            def gone(self):
                return bool(select.select([self.connection], [], [], 0)[0])

            def do_GET(self):
                if not me.up:
                    return self.send(503, {})
                me.sweep()
                with me.lock:
                    self.send(200, {"models": [{"name": m, "context_length": v["ctx"]} for m, v in me.loaded.items()]})

            def do_POST(self):
                b = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                if not me.up:
                    return self.send(503, {})
                m = b["model"]
                me.calls.append(b)
                if b.get("keep_alive") == 0:
                    while m in me.answering:
                        time.sleep(0.02)
                    with me.lock:
                        me.loaded.pop(m, None)
                    return self.send(200, {})
                ctx = (b.get("options") or {}).get("num_ctx", 4096)
                me.sweep()
                if me.loaded.get(m, {}).get("ctx") != ctx:
                    with me.lock:
                        me.loaded.pop(m, None); me.loading.append(m); me.note()
                    end = time.time() + me.load_s
                    while time.time() < end and me.up and not self.gone():
                        time.sleep(0.02)
                    with me.lock:
                        me.loading.remove(m)
                        if time.time() < end:
                            return
                        me.loaded[m] = {"ctx": ctx, "until": 0}
                with me.lock:
                    me.loaded.setdefault(m, {"ctx": ctx})["until"] = time.time() + float(str(b.get("keep_alive", "300s")).rstrip("s"))
                    me.note()
                if b.get("answer_s"):
                    me.answering.append(m)
                    end = time.time() + b["answer_s"]
                    while time.time() < end and not self.gone():
                        time.sleep(0.02)
                    me.answering.remove(m)
                    if time.time() < end:
                        return
                self.send(200, {})
        self.s = ThreadingHTTPServer(("127.0.0.1", 0), H)
        self.s.daemon_threads = True
        threading.Thread(target=self.s.serve_forever, daemon=True).start()
        self.url = f"http://127.0.0.1:{self.s.server_address[1]}"

    def note(self):
        both = set(self.loaded) | set(self.loading)
        if len(both) > 1:
            self.clash.append(sorted(both))

    def sweep(self):
        with self.lock:
            for m in [m for m, v in self.loaded.items() if v["until"] < time.time() and m not in self.answering]:
                del self.loaded[m]

    def has(self, m):
        self.sweep()
        return m in self.loaded

    def restart(self, down=0.3):
        self.up = False
        with self.lock:
            self.loaded.clear()
        time.sleep(down)
        self.up = True


class Rule(unittest.TestCase):
    def setUp(self):
        self.t = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        at = lambda n: os.path.join(self.t.name, n)
        self.settings, self.state, self.asks = at("ready-model.json"), at("guard-state.json"), at("asks")
        self.o, self.gaming, self.other_use, self.blind, self.running = FakeOllama(), False, 700, False, True
        self.set(READY)
        self.doors = []
        self.guard = self.start_guard()

    def tearDown(self):
        self.running = False
        self.guard.join()
        for d in self.doors:
            d.close()
        self.o.s.shutdown(); self.o.s.server_close()
        self.t.cleanup()

    def set(self, model, context=32768):
        card.write_json(self.settings, {"model": model, "layers": 24, "context": context, "needs_mib": 13100, "spare_mib": 1500})

    def free(self):
        return None if self.blind else 24576 - self.other_use - sum(SIZE[m] for m in self.o.loaded)

    def start_guard(self):
        self.keeper, self.seen = card.Keeper(self.settings, self.asks, card.Ollama(self.o.url), self.free), []

        def loop(keeper):
            while self.running:
                told = keeper.tick(self.gaming)
                if not self.seen or self.seen[-1] != told["state"]:
                    self.seen.append(told["state"])
                card.write_json(self.state, {"gaming": self.gaming, "card": told})
                time.sleep(0.05)
        g = threading.Thread(target=loop, args=(self.keeper,), daemon=True)
        g.start()
        return g

    def until(self, what, seconds=6):
        end = time.time() + seconds
        while time.time() < end:
            if what():
                return
            time.sleep(0.02)
        self.fail(f"didn't happen in {seconds} s; state {self.keeper.told}, loaded {list(self.o.loaded)}")

    def ready(self):
        self.until(lambda: self.keeper.told.get("state") == "ready")

    def never(self, what, seconds):
        end = time.time() + seconds
        while time.time() < end:
            self.assertFalse(what(), self.keeper.told)
            time.sleep(0.02)

    def turn(self, who, model=CODER):
        return card.Turn(self.state, self.asks, who, model)

    def ask(self, **b):
        import http.client
        c = http.client.HTTPConnection(self.o.url[7:], timeout=20)
        c.request("POST", "/api/generate", json.dumps(b)); c.getresponse().read(); c.close()

    def door(self):
        self.doors.append(card.Door(self.state, self.asks, every=0.1))
        return self.doors[-1]

    # Point 1: a game, or JARVIS
    def test_a_game_takes_the_card_from_a_ready_model_and_it_returns_after_a_quiet_spell(self):
        self.ready()
        self.gaming = True
        self.until(lambda: not self.o.has(READY), 1)
        self.never(lambda: self.o.has(READY) or READY in self.o.loading, 1.5)       # never while the pause is on
        self.assertEqual(self.keeper.told["state"], "game")
        self.assertIsNotNone(self.keeper.told["left_s"])
        self.gaming, ended = False, time.time()
        self.ready()
        self.assertGreaterEqual(time.time() - ended, card.QUIET)

    def test_a_game_starting_during_the_load_breaks_it_off(self):
        self.o.load_s = 3
        self.until(lambda: READY in self.o.loading)
        self.gaming = True
        self.until(lambda: not self.o.loading, 1)
        self.never(lambda: self.o.has(READY), 0.5)

    def test_a_game_cuts_a_long_answer_short_at_the_gate(self):
        self.ready()
        d, cut = self.door(), []

        def call():
            with d.call({"model": READY}) as b:
                import http.client
                c = http.client.HTTPConnection(self.o.url[7:], timeout=20)
                c.request("POST", "/api/generate", json.dumps({**b, "answer_s": 8}))
                while not d.must_stop(b):
                    time.sleep(0.05)
                c.close(); cut.append(1)
        threading.Thread(target=call, daemon=True).start()
        self.until(lambda: self.o.answering)
        self.gaming = True
        self.until(lambda: cut and not self.o.has(READY), 1.5)

    def test_jarvis_short_of_room_sends_the_model_away_and_it_stays_away_while_there_is_none(self):
        self.ready()
        self.other_use = 11000
        self.until(lambda: not self.o.has(READY), 1)
        self.assertIn("jarvis", self.seen)
        self.never(lambda: self.o.has(READY) or self.o.loading, 1.5)
        self.assertEqual(self.keeper.told["state"], "no-room")
        self.other_use = 700
        self.ready()

    # Point 2: other jobs
    def test_two_jobs_take_turns_and_the_model_comes_back(self):
        self.ready()
        a = self.turn("job A"); time.sleep(0.02); b = self.turn("job B", "small:4b")
        self.until(lambda: a.status()[0] == "go")
        self.assertFalse(self.o.has(READY))
        self.assertEqual(b.status()[0], "wait")
        self.ask(model=CODER)
        for _ in range(8):
            a.beat(); b.beat(); time.sleep(0.1)
            self.assertEqual(b.status()[0], "wait")
        a.done()
        self.never(lambda: (b.beat(), b.status()[0])[1] == "go", 0.4)              # A's model is still there
        self.ask(model=CODER, keep_alive=0)
        self.until(lambda: b.status()[0] == "go")
        self.ask(model="small:4b"); self.ask(model="small:4b", keep_alive=0)
        b.done()
        self.ready()
        self.assertEqual(self.o.clash, [])

    def test_a_job_that_dies_holding_the_card_loses_its_turn(self):
        self.ready()
        a = self.turn("job A")
        self.until(lambda: a.status()[0] == "go")
        b = self.turn("job B")
        self.until(lambda: (b.beat(), b.status()[0])[1] == "go", 3)
        self.assertEqual(a.status()[0], "wait")
        b.done()
        self.ready()

    def test_a_model_loaded_by_somebody_who_never_asked_is_left_alone_and_ours_goes(self):
        self.ready()
        self.ask(model="small:4b", keep_alive="1.5s")
        self.until(lambda: not self.o.has(READY), 1)
        self.assertTrue(self.o.has("small:4b"))
        self.ready()
        self.assertEqual([c for c in self.o.calls if c["model"] == "small:4b" and c.get("keep_alive") == 0], [])

    def test_no_turn_is_given_while_a_game_is_on(self):
        self.gaming = True
        self.until(lambda: self.keeper.told.get("state") == "game")
        a = self.turn("job A")
        self.never(lambda: (a.beat(), a.status()[0])[1] == "go", 0.6)
        self.gaming = False
        self.until(lambda: (a.beat(), a.status()[0])[1] == "go")
        a.done()

    # The gate asks for everyone, so nobody skips the line
    def test_calls_through_the_gate_never_load_two_models_together(self):
        self.ready()
        d, ended = self.door(), []

        def caller(model, n):
            for _ in range(n):
                with d.call({"model": model}, wait=30) as b:
                    self.ask(**{**b, "answer_s": 0.05, "keep_alive": b.get("keep_alive", "0.3s")})
            ended.append(model)
        jobs = [threading.Thread(target=caller, args=a, daemon=True) for a in ((CODER, 5), ("small:4b", 5), (READY, 5), (READY, 5), (CODER, 5))]
        for j in jobs:
            j.start()
        self.until(lambda: len(ended) == 5, 25)
        self.assertEqual(self.o.clash, [])
        self.assertEqual({(c["options"]["num_gpu"], c["options"]["num_ctx"]) for c in self.o.calls if c["model"] == READY and c.get("keep_alive") != 0}, {(24, 32768)})
        self.ready()

    def test_a_call_waiting_for_the_ready_model_does_not_hold_up_the_job_ahead_of_it(self):
        self.ready()
        a = self.turn("job A")
        self.until(lambda: self.keeper.told["state"] == "job")
        d, got = self.door(), []

        def call():
            with d.call({"model": READY}, wait=20):
                got.append(1)
        threading.Thread(target=call, daemon=True).start()
        self.until(lambda: (a.beat(), a.status()[0])[1] == "go", 2)
        self.assertEqual(got, [])
        a.done()
        self.until(lambda: got)

    def test_a_caller_cannot_pin_the_ready_model_or_change_its_settings(self):
        self.ready()
        with self.door().call({"model": READY, "keep_alive": -1, "options": {"num_ctx": 4096, "temperature": 0}}) as b:
            self.assertEqual((b["keep_alive"], b["options"]), ("2s", {"num_ctx": 32768, "num_gpu": 24, "temperature": 0}))

    def test_a_call_that_waits_too_long_is_told_why(self):
        self.gaming = True
        self.until(lambda: self.keeper.told.get("state") == "game")
        with self.assertRaisesRegex(card.CardBusy, "a game is on"):
            with self.door().call({"model": CODER}, wait=0.3):
                self.fail("it went")

    # Point 3 and 4: restarts, and not being able to tell
    def test_ollama_restarting_brings_the_model_back(self):
        self.ready()
        self.o.restart()
        self.assertIn("unknown", self.seen)
        self.ready()

    def test_ollama_restarting_during_a_game_does_not(self):
        self.ready()
        self.gaming = True
        self.until(lambda: not self.o.has(READY), 1)
        self.o.restart()
        self.never(lambda: self.o.has(READY) or self.o.loading, 1.5)

    def test_a_card_or_game_check_that_cannot_be_read_unloads_and_says_so(self):
        for blind, gaming, words in ((True, False, "the graphics card"), (False, None, "the game check")):
            self.ready()
            self.blind, self.gaming = blind, gaming
            self.until(lambda: not self.o.has(READY), 1)
            self.never(lambda: self.o.has(READY) or self.o.loading, 1.2)
            with open(self.state, encoding="utf-8") as f:
                said = json.load(f)["card"]
            self.assertEqual((said["state"], said["reason"]), ("unknown", f"can't read {words}"))
            self.blind, self.gaming = False, False

    def test_settings_that_cannot_be_read_unload_it(self):
        self.ready()
        with open(self.settings, "w", encoding="utf-8") as f:
            f.write('{"model": "ready')
        self.until(lambda: not self.o.has(READY), 1)
        self.assertEqual(self.keeper.told["state"], "unknown")

    def test_the_model_leaves_by_itself_when_the_guard_stops_and_a_restarted_guard_keeps_a_job_going(self):
        self.ready()
        self.running = False
        self.guard.join()
        a = self.turn("job A")
        self.assertEqual(a.status()[0], "go" if time.time() - os.path.getmtime(self.state) > card.STALE + card.LEASE else "wait")
        self.until(lambda: not self.o.has(READY), card.LEASE + 1)
        self.running = True
        self.guard = self.start_guard()
        self.until(lambda: (a.beat(), a.status()[0])[1] == "go")
        self.ask(model=CODER)
        self.running = False
        self.guard.join()
        b = self.turn("job B"); b.a["asked"] = 0; b.beat()                          # even one that claims to be older
        self.running = True
        self.guard = self.start_guard()
        self.never(lambda: (a.beat(), b.beat(), b.status()[0])[2] == "go", 0.5)
        self.assertEqual(a.status()[0], "go")

    # The way back, and either model
    def test_an_empty_setting_unloads_it_and_everyone_goes_as_before(self):
        self.ready()
        self.set("")
        self.until(lambda: not self.o.has(READY), 1)
        self.assertEqual((self.keeper.told["state"], self.turn("job A").status()[0]), ("off", "go"))
        with self.door().call({"model": CODER, "keep_alive": -1}) as b:
            self.assertEqual(b, {"model": CODER, "keep_alive": -1})
        self.never(lambda: self.o.loading, 1.2)

    def test_changing_the_model_or_its_working_space_swaps_it(self):
        self.ready()
        self.set("small:4b")
        self.until(lambda: self.o.has("small:4b") and not self.o.has(READY))
        self.ready()
        self.set("small:4b", context=8192)
        self.until(lambda: self.o.loaded.get("small:4b", {}).get("ctx") == 8192)

    def test_no_settings_file_means_off(self):
        os.remove(self.settings)
        self.until(lambda: self.keeper.told.get("state") == "off" and not self.o.has(READY))


if __name__ == "__main__":
    unittest.main(verbosity=1)
