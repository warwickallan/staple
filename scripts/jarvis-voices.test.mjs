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
module("torch", bfloat16=None)
module("faster_qwen3_tts", FasterQwen3TTS=Voice)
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
