// STA-391: JARVIS's voice and ears (jarvis/voices) stay loaded while nothing else wants the card.
// The two real programs run here with their libraries, the card and the gate stood in for, and their clock 1,000 times fast:
// a second of their time is a millisecond of ours. Times below are in their seconds.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { promisify } from 'node:util';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const run = promisify(execFile);
const PY = process.platform === 'win32' ? 'python' : 'python3';

const HARNESS = String.raw`
import io, json, os, queue, shutil, subprocess, sys, tempfile, threading, time, types, urllib.request

which, scenario = sys.argv[1], json.loads(sys.argv[2])
real_sleep, real_time, real_exit, real_get = time.sleep, time.time, os._exit, queue.Queue.get
t0 = real_time()
def now(): return (real_time() - t0) * 1000
time.time = lambda: t0 + now()
time.sleep = lambda s: real_sleep(s / 1000)
queue.Queue.get = lambda q, block=True, timeout=None: real_get(q, block, None if timeout is None else timeout / 1000)

events, gate = [], {"card": None, "broken": False, "smi_free": 10000, "during": None}
def note(what): events.append([what, round(now())])
def finish():
    print("RESULT " + json.dumps(events), flush=True)
    real_exit(0)
def left(code):
    note("left")
    finish()
os._exit = left

def urlopen(url, timeout=None):
    if url.endswith("/api/ps"):
        return io.BytesIO(b'{"models": []}')
    card = gate["card"]
    if gate["during"]:
        gate["during"]()
    if card is None:
        raise OSError("no answer")
    return io.BytesIO(json.dumps(card).encode())
urllib.request.urlopen = urlopen
def nvidia(cmd, **kw):
    free = gate["smi_free"]
    return types.SimpleNamespace(stdout=("2000, %d\n" % free) if "memory.used" in cmd[1] else "%d\n" % free)
subprocess.run = nvidia

def made(device):
    if gate["broken"]:
        note("tried")
        raise RuntimeError("broken for the test")
    note("loaded " + device)
class Voice:
    @staticmethod
    def from_pretrained(name, device, dtype):
        made(device)
        return Voice()
    def generate_voice_clone_streaming(self, text, **kw):
        for _ in range(4 if text == "a long line" else 1):
            if text == "a long line":
                time.sleep(300)
            yield [0.0], 24000, None
class Ears:
    def __init__(self, name, device, compute_type): made(device)
    def transcribe(self, audio, **kw): return [], None

def module(name, **kw):
    sys.modules[name] = m = types.ModuleType(name)
    m.__dict__.update(kw)
class App:
    def get(self, *a, **kw): return lambda f: f
    post = get
class Reply:
    def __init__(self, *a, **kw): pass
module("fastapi", FastAPI=App, File=lambda *a, **kw: None, Form=lambda *a, **kw: None, UploadFile=object, HTTPException=RuntimeError)
module("fastapi.responses", JSONResponse=Reply, Response=Reply, StreamingResponse=Reply, PlainTextResponse=Reply)
module("pydantic", BaseModel=object)
module("numpy", asarray=lambda x, dtype=None: types.SimpleNamespace(reshape=lambda *a: x))
module("av")
module("torch", bfloat16=None, cat=None)
module("faster_qwen3_tts", FasterQwen3TTS=Voice, streaming=types.SimpleNamespace(fast_generate_streaming=None))
module("faster_whisper", WhisperModel=Ears)

READY = {"state": "ready", "turn": None, "waiting": [], "free_mib": 10000, "spare_mib": 1500}
def card_of(change):
    if change is None or isinstance(change, list):
        return change
    return {**READY, **change}

gate["card"] = card_of(scenario.get("card", {}))
gate["broken"] = scenario.get("broken", False)
gate["smi_free"] = scenario.get("smi_free", 10000)

with tempfile.TemporaryDirectory() as folder:
    shutil.copy(os.path.join("jarvis", "voices", which, "server.py"), folder)
    with open(os.path.join(folder, "voices.json"), "w", encoding="utf8") as f:
        json.dump({"jarvis": {"clip": "ref.wav", "words": "x"}}, f)
    sys.path.insert(0, folder)
    sys.dont_write_bytecode = True
    import server

    def use():
        if which == "live":
            server.warm()
        else:
            server.transcribe(types.SimpleNamespace(file=io.BytesIO(b"")), "en", "json", None)
        note("used")

    if "first" in scenario:          # what the gate says while it is first used
        gate["card"] = card_of(scenario["first"])
    if scenario.get("use"):
        use()
        gate["card"] = card_of(scenario.get("card", {}))
    if scenario.get("line"):
        said = queue.Queue()
        server.jobs.put(("a long line", {"clip": "ref.wav", "words": "x"}, said, threading.Event()))
        def hear():
            while said.get() is not server.DONE:
                pass
            note("said")
        threading.Thread(target=hear, daemon=True).start()
    if scenario.get("asked_while_reading"):   # something arrives just as the gate is being read, after the idle time is up
        def during():
            if now() > 120:
                gate["during"] = None
                if which == "live":
                    server.jobs.put(("", {"clip": "ref.wav", "words": "x"}, queue.Queue(), threading.Event()))
                    note("asked")
                else:
                    asked = threading.Thread(target=use, daemon=True)
                    asked.start()
                    asked.join(5)
                    note("asked")
        gate["during"] = during
    later = list(scenario.get("later", []))
    while now() < scenario.get("until", 2700):
        if later and now() >= later[0][0]:
            change = later.pop(0)[1]
            if "broken" in change:
                gate["broken"] = change["broken"]
            else:
                gate["card"] = card_of(change["card"])
        real_sleep(0.005)
    note("stayed")
    finish()
`;

// Each run is a process that mostly sleeps: six at a time keeps the file quick without crowding the clock.
let free = 6;
const queued = [];
async function play(which, scenario) {
  if (free) free--; else await new Promise((go) => queued.push(go));
  try { return await one(which, scenario); } finally { const next = queued.shift(); if (next) next(); else free++; }
}
const all = (things, fn) => Promise.all(things.map(fn));

async function one(which, scenario) {
  const { stdout } = await run(PY, ['-c', HARNESS, which, JSON.stringify(scenario)], {
    cwd: REPO_ROOT, encoding: 'utf8', timeout: 60000,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', VOICE_GATE_URL: 'http://gate.invalid/card', EARS_GATE_URL: 'http://gate.invalid/card', VOICE_OLLAMA_URL: 'http://ollama.invalid' },
  });
  const line = stdout.split('\n').find((l) => l.startsWith('RESULT '));
  assert.ok(line, stdout);
  const events = JSON.parse(line.slice(7));
  const at = (what) => events.find(([w]) => w === what)?.[1];
  return { events, at, loads: events.filter(([w]) => w.startsWith('loaded')).map(([w]) => w) };
}

const PROGRAMS = [['live', 'the voice', 8300], ['stt', 'the ears', 2300]];   // and the free MiB each needs to come back

describe('STA-391', { concurrency: true }, () => {
  for (const [which, name, enough] of PROGRAMS) {
    test(`STA-391 ${name}: stay loaded, however long idle, while the gate says ready, resting or loading`, async () => {
      await all(['ready', 'resting', 'loading'], async (state) => {
        const r = await play(which, { use: true, card: { state } });
        assert.equal(r.at('left'), undefined, `${state}: ${JSON.stringify(r.events)}`);
      });
    });

    test(`STA-391 ${name}: a job on the card gets them off after 2 quiet minutes, even one sent right after a use`, async () => {
      const r = await play(which, { use: true, later: [[10, { card: { state: 'job', turn: 'x' } }]], until: 1500 });
      assert.ok(r.at('left') >= 120 && r.at('left') < 900, JSON.stringify(r.events));
    });

    test(`STA-391 ${name}: another state or no answer from the gate keeps the 15-minute rule`, async () => {
      const cards = { 'short of room': { state: 'jarvis' }, 'not known': { state: 'unknown' }, 'no room': { state: 'no-room' }, off: { state: 'off' }, 'no answer': null, nonsense: [1] };
      await all(Object.entries(cards), async ([what, card]) => {
        const r = await play(which, { use: true, card });
        assert.ok(r.at('left') >= 900 && r.at('left') < 2500, `${what}: left 15 minutes after it was last used, ${JSON.stringify(r.events)}`);
      });
    });

    test(`STA-391 ${name}: come back by itself once the job is over, and then stays`, async () => {
      const r = await play(which, { card: { state: 'job', turn: 'x' }, later: [[600, { card: {} }]] });
      assert.deepEqual(r.loads, ['loaded cuda'], JSON.stringify(r.events));
      assert.ok(r.at('loaded cuda') >= 600, `not while the job had the card: ${JSON.stringify(r.events)}`);
      assert.equal(r.at('left'), undefined, JSON.stringify(r.events));
      const resting = await play(which, { card: { state: 'resting' }, until: 600 });
      assert.deepEqual(resting.loads, ['loaded cuda'], JSON.stringify(resting.events));
    });

    test(`STA-391 ${name}: a job soon after they came back by themselves doesn't wait 15 minutes`, async () => {
      const r = await play(which, { later: [[200, { card: { state: 'job', turn: 'x' } }]], until: 800 });
      assert.ok(r.at('loaded cuda') < 200 && r.at('left') < 700, JSON.stringify(r.events));
    });

    test(`STA-391 ${name}: come back only when the screen's room check passes`, async () => {
      const no = {
        'a turn': { turn: 'x' }, 'someone waiting': { waiting: ['x'] }, loading: { state: 'loading' }, 'short of room': { state: 'jarvis' }, 'not known': { state: 'unknown' },
        'just too little room': { free_mib: enough - 1 }, 'free not known': { free_mib: null }, 'spare not known': { spare_mib: null }, 'no answer': null, nonsense: [1],
      };
      await all(Object.entries(no), async ([what, card]) => {
        const r = await play(which, { card, until: 600 });
        assert.deepEqual(r.loads, [], `${what}: ${JSON.stringify(r.events)}`);
      });
      const yes = await play(which, { card: { free_mib: enough }, until: 600 });
      assert.deepEqual(yes.loads, ['loaded cuda'], JSON.stringify(yes.events));
    });

    test(`STA-391 ${name}: a load of its own that fails is tried again later, not every few seconds`, async () => {
      const r = await play(which, { broken: true, later: [[500, { broken: false }]], until: 1200 });
      const tried = r.events.filter(([w]) => w === 'tried').length;
      assert.ok(tried >= 1 && tried <= 2, JSON.stringify(r.events));
      assert.deepEqual(r.loads, ['loaded cuda'], `it came back once it could: ${JSON.stringify(r.events)}`);
    });

    test(`STA-391 ${name}: something that arrives while the gate is being read is not thrown away`, async () => {
      const r = await play(which, { use: true, card: { state: 'job', turn: 'x' }, asked_while_reading: true, until: 1500 });
      assert.ok(r.at('asked') > 120, `the gate is read once the quiet time is up: ${JSON.stringify(r.events)}`);
      assert.ok(r.at('left') >= r.at('asked') + 120, `it kept what arrived, then left after its quiet time: ${JSON.stringify(r.events)}`);
    });
  }

  test('STA-391 the voice: never leaves in the middle of a line', async () => {
    const r = await play('live', { line: true, card: { state: 'job', turn: 'x' }, until: 3500 });
    assert.ok(r.at('said') >= 1200 && r.at('left') >= r.at('said') + 120, JSON.stringify(r.events));
  });

  test('STA-391 the ears: loaded on the processor, they keep the 15-minute rule so they can come back to the card', async () => {
    const r = await play('stt', { use: true, first: null, card: {} });
    assert.deepEqual(r.loads, ['loaded cpu'], JSON.stringify(r.events));
    assert.ok(r.at('left') >= 900, JSON.stringify(r.events));
  });

  test("STA-391 the voice and ears use the same room check as the screen", async () => {
    const code = `
import ast, json
def take(path, name, known):
    tree = ast.parse(open(path, encoding="utf8").read())
    fn = next(n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == name)
    scope = dict(known)
    exec(compile(ast.Module([fn], []), path, "exec"), scope)
    return scope[name]
Any = object
screen = take("jarvis/gui/server.py", "_card_has_room", {"Any": object})
theirs = [take("jarvis/voices/%s/server.py" % w, "has_room", {}) for w in ("live", "stt")]
base = {"state": "ready", "game_started": None, "turn": None, "waiting": [], "free_mib": 9000, "spare_mib": 1500}
cards = [base] + [{**base, **c} for c in ({"state": "resting"}, {"state": "loading"}, {"state": "job"}, {"state": "jarvis"}, {"state": "unknown"}, {"state": "off"}, {"state": "no-room"},
    {"turn": "x"}, {"waiting": ["x"]}, {"free_mib": 2300}, {"free_mib": 2299}, {"free_mib": None}, {"spare_mib": None})]
cards += [{k: v for k, v in base.items() if k != gone} for gone in ("state", "turn", "waiting", "free_mib", "spare_mib")]
print(json.dumps([[c, need] for c in cards for need in (800, 6800) for f in theirs if f(c, need) != screen(c, need)]))
`;
    const { stdout } = await run(PY, ['-c', code], { cwd: REPO_ROOT, encoding: 'utf8' });
    assert.deepEqual(JSON.parse(stdout), []);
  });
});

test('GH-321 the voice: a small first piece, then the usual size, and nothing lost, repeated or moved', async () => {
  const code = `
import ast, json
src = ast.parse(open("jarvis/voices/live/server.py", encoding="utf8").read())
fn = next(n for n in src.body if isinstance(n, ast.FunctionDef) and n.name == "first_piece_small")
scope = {}
exec(compile(ast.Module([fn], []), "server.py", "exec"), scope)
asked = []
def steps(total):
    def generate(chunk_size=12, **kw):   # the library's: pieces of chunk_size, and a shorter last one
        asked.append([chunk_size, kw])
        for at in range(0, total, chunk_size):
            ids = list(range(at, min(at + chunk_size, total)))
            yield ids, {"chunk_steps": len(ids)}
    return generate
def sizes(total, first, size):
    got = list(scope["first_piece_small"](steps(total), first, lambda parts: sum(parts, []))(chunk_size=size, top_k=50))
    assert sum((ids for ids, _ in got), []) == list(range(total)), got
    return [len(ids) for ids, _ in got]
out = {"%d of %d, %d" % c: sizes(*c) for c in ((27, 3, 8), (2, 3, 8), (3, 3, 8), (4, 3, 8), (11, 3, 8), (0, 3, 8), (10, 2, 4), (20, 8, 8), (20, 12, 8))}
early = scope["first_piece_small"](steps(1000), 3, lambda parts: sum(parts, []))(chunk_size=8)
next(early); early.close()   # Stop, after the first piece
# and the voice really uses it: load() itself, with the library and the card stood in for
import sys, types
lib = types.ModuleType("faster_qwen3_tts")
lib.streaming = types.SimpleNamespace(fast_generate_streaming=steps(27))
heard = []
class Voice:
    @staticmethod
    def from_pretrained(*a, **kw): return Voice()
    def generate_voice_clone_streaming(self, text, chunk_size, **kw):   # as the library does, it looks the function up when called
        for ids, _ in lib.streaming.fast_generate_streaming(chunk_size=chunk_size):
            heard.append(len(ids))
            yield ids, 24000, {}
lib.FasterQwen3TTS = Voice
sys.modules["faster_qwen3_tts"] = lib
sys.modules["torch"] = types.SimpleNamespace(bfloat16=None, cat=lambda parts: sum(parts, []))
load = next(n for n in src.body if isinstance(n, ast.FunctionDef) and n.name == "load")
first = next(n.value for n in src.body if isinstance(n, ast.Assign) and n.targets[0].id == "FIRST")
first = eval(compile(ast.Expression(first), "server.py", "eval"), {"os": types.SimpleNamespace(environ={}), "int": int})   # as it is set when nothing says otherwise
scope.update(card_mb=lambda: (0, 99999), ollama_mb=lambda: 0, MODEL="x", FIRST=first, voices=lambda: {"jarvis": {}}, clone_args=lambda v: {"chunk_size": 8})
exec(compile(ast.Module([load], []), "server.py", "exec"), scope)
for n in ast.walk(load):   # its limits on card memory don't matter here
    if isinstance(n, ast.Name) and n.id.isupper(): scope.setdefault(n.id, 0)
scope["load"]()
print(json.dumps([out, asked[0], heard]))
`;
  const { stdout } = await run(PY, ['-c', code], { cwd: REPO_ROOT, encoding: 'utf8' });
  const [out, asked, heard] = JSON.parse(stdout);
  assert.deepEqual(out, {
    '27 of 3, 8': [3, 3, 6, 9, 6], '2 of 3, 8': [2], '3 of 3, 8': [3], '4 of 3, 8': [3, 1], '11 of 3, 8': [3, 3, 5], '0 of 3, 8': [],
    '10 of 2, 4': [2, 2, 4, 2], '20 of 8, 8': [8, 8, 4], '20 of 12, 8': [8, 8, 4],
  });
  assert.deepEqual(asked, [3, { top_k: 50 }], 'the other settings are passed on as they were');
  assert.deepEqual(heard, [4, 4, 8, 8, 3], 'load() puts it in the voice, and after the first 8 the pieces end where they always did, or the sound changes');
});

// Needs the real speed filter (PyAV), so it skips where that isn't installed. Where the screen's own Python runs, it is.
const HAS_AV = await run(PY, ['-c', 'import av, numpy']).then(() => true, () => false);
test('GH-321 the voice: the first piece is heard before the second is made, and the sound is the same', { skip: !HAS_AV && 'needs PyAV' }, async () => {
  const code = `
import ast, json, math, queue, threading
import av, numpy as np
src = ast.parse(open("jarvis/voices/live/server.py", encoding="utf8").read())
keep = [n for n in src.body if (isinstance(n, ast.FunctionDef) and n.name == "say") or (isinstance(n, ast.Assign) and n.targets[0].id in ("RATE", "SLICE"))]
def play(pieces, speed, cut=None):
    asked, heard = [0], []
    class Out:
        def get(self):
            asked[0] += 1
            return pieces[asked[0] - 1] if asked[0] <= len(pieces) else DONE
    DONE = object()
    scope = {"av": av, "np": np, "threading": threading, "DONE": DONE, "queue": type("Q", (), {"Queue": Out}), "jobs": queue.Queue()}
    exec(compile(ast.Module(keep, []), "server.py", "exec"), scope)
    if cut: scope["SLICE"] = cut
    for s in scope["say"]("x", {}, speed, threading.Event()):
        heard.append([asked[0], len(s), s])
    return heard
t = np.arange(1920 * 30) / 24000
sound = (0.4 * np.sin(2 * math.pi * 180 * t) * (0.6 + 0.4 * np.sin(2 * math.pi * 3 * t))).astype("float32")
small = [sound[a:b] for a, b in zip((0, 5760, 11520, 23040), (5760, 11520, 23040, len(sound)))]
out = {}
for speed in (0.9, 1.15, 1.5):
    new, whole = play(small, speed), play([sound], speed, 10 ** 9)
    a, b = (np.concatenate([x[2] for x in r]) for r in (new, whole))
    out[speed] = {"first": sum(n for k, n, _ in new if k == 1) / 24000, "same": len(a) == len(b) and bool((a == b).all())}
print(json.dumps(out))
`;
  const { stdout } = await run(PY, ['-c', code], { cwd: REPO_ROOT, encoding: 'utf8' });
  for (const [speed, r] of Object.entries(JSON.parse(stdout))) {
    assert.ok(r.first >= 0.24 / speed - 0.07,   // all of it but the little the filter always keeps
      `at ${speed}: ${r.first} s of the first piece was heard before the second was made`);
    assert.ok(r.same, `at ${speed}: the same sound as in one go`);
  }
});

// The whole server over real HTTP with a stand-in voice, so it needs the server's own libraries.
const HAS_SERVER = await run(PY, ['-c', 'import av, numpy, fastapi, uvicorn']).then(() => true, () => false);
test('GH-321 the voice: a line he was stopped in is dropped at once, so the next one does not wait for it', { skip: !HAS_SERVER && 'needs fastapi, uvicorn and PyAV' }, async () => {
  const code = `
import gc, http.client, importlib.util, json, os, socket, sys, threading, time
os.environ["VOICE_GATE_URL"] = "http://127.0.0.1:9/card"
sys.dont_write_bytecode = True
import numpy as np, uvicorn
spec = importlib.util.spec_from_file_location("voice_server", "jarvis/voices/live/server.py")
S = importlib.util.module_from_spec(spec)
spec.loader.exec_module(S)
made = {}
class Voice:
    def generate_voice_clone_streaming(self, text, **kw):
        for i in range(100 if text == "long" else 2):
            time.sleep(0.05)
            made[text] = i + 1
            yield np.full(7680, 0.1, "float32"), 24000, {}
S.load, S.voices, S.clone_args = lambda: Voice(), lambda: {"jarvis": {"speed": 1.15}}, lambda v: {}
free = socket.socket(); free.bind(("127.0.0.1", 0)); port = free.getsockname()[1]; free.close()
server = uvicorn.Server(uvicorn.Config(S.app, host="127.0.0.1", port=port, log_level="error"))
threading.Thread(target=server.run, daemon=True).start()
while not server.started: time.sleep(0.02)
def ask(text):
    k = http.client.HTTPConnection("127.0.0.1", port, timeout=30)
    k.request("POST", "/v1/audio/speech", json.dumps({"input": text, "voice": "jarvis", "response_format": "pcm"}), {"Content-Type": "application/json"})
    r = k.getresponse()
    return k, r, r.read1(4096)
ask("warm")[1].read()
gc.disable()   # or Python's own tidying up might end the line by luck
k, r, _ = ask("long"); r.close(); k.close()
k, r, first = ask("next"); rest = r.read()
print(json.dumps([made["long"], made["next"], len(first + rest)]), flush=True)
os._exit(0)
`;
  const { stdout } = await run(PY, ['-c', code], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 60000 });
  const [long, next, bytes] = JSON.parse(stdout.trim().split('\n').pop());
  assert.ok(long < 20, `${long} of 100 pieces were made of a line nobody was listening to`);
  assert.equal(next, 2, 'the next line is said in full');
  assert.ok(bytes > 2 * 2 * 7680 / 1.15 * 0.95, `the next line is heard in full: ${bytes} bytes`);
});
