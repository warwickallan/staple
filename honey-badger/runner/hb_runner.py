r"""Beast-HoneyBadger-Runner (FUS-76): an HTTP runner that executes ONE bounded engineering job at a time with
aider + qwen3-coder:30b, under enforced safety boundaries. the dispatcher drives it.

ENFORCED (not requested):
- Binds to one address (HB_BIND_IP; this machine only unless set), port 8128; every request needs header X-Runner-Key (except /health).
- Singleton lock; kill switch (POST /kill, or a C:\HB\STOP file); 30-min hard timeout per job.
- Each job runs in a FRESH clone of the per-ticket bundle under C:\HB\jobs\<job>\work on branch hb/<n>; the
  remote is removed so `git push` has nowhere to go. Nothing outside C:\HB\jobs\<job> is ever written (a live
  sentinel is checked). aider runs with --no-auto-commits and a scrubbed env (no cloud keys; local ollama only).
- Edits outside the scope globs (or inside out_of_scope) are REVERTED before the patch is produced and listed.
- Deferred when a game is running or Ollama is down.
- Receipt is NUMBERS + changed paths + accept exit code only (no transcript, no accept tail) -> no repo text leaves.

Run: python hb_runner.py   (foreground; register as the scheduled task Beast-HoneyBadger-Runner)
"""
from __future__ import annotations
import fnmatch, io, json, os, re, shlex, shutil, signal, subprocess, sys, tarfile, threading, time, urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

# Trust fix: urllib's default on Windows path-builds through the system store to an expired LE cross-sign.
# Use certifi's current CA bundle instead (FULL verification retained — verification is never disabled).
import ssl  # noqa: E402
try:
    import certifi  # noqa: E402
    ssl._create_default_https_context = lambda *a, **k: ssl.create_default_context(cafile=certifi.where())
except Exception:
    pass

BIND_IP = os.environ.get("HB_BIND_IP") or "127.0.0.1"
PORT = int(os.environ.get("HB_PORT", "8128"))
# HB_HOME exists so the kill-abort test can run a second runner against a throwaway tree instead of the
# live C:\HB (its own jobs dir, key, lock and STOP file). Default is unchanged.
HB = os.environ.get("HB_HOME", r"C:\HB")
JOBS = os.path.join(HB, "jobs")
KEY_FILE = os.path.join(HB, "runner.key")
STOP_FILE = os.path.join(HB, "STOP")
LOCK_FILE = os.path.join(HB, "runner.lock")
MODEL = "qwen3-coder:30b"   # what a job that names no model gets, as before
TOOL = os.environ.get("HB_TOOL") or "aider"   # and no tool: a setting, so changing the usual tool needs no new code
# The short list a job may choose from: the same file the dispatcher reads.
with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "choices.json"), encoding="utf-8") as _f:
    CHOICES = json.load(_f)
if TOOL not in CHOICES["tools"]:
    raise SystemExit(f"HB_TOOL is {TOOL}, which is not in choices.json")
LAYERS = int(os.environ["HB_LAYERS"]) if os.environ.get("HB_LAYERS") else None   # the same number on the card for every job, for a fair comparison
TASK_NAME = os.environ.get("HB_TASK_NAME", "Beast-HoneyBadger-Runner")
OLLAMA = os.environ.get("SKY_EMBED_URL", "http://127.0.0.1:11434")
# HB_AIDER exists so the kill-abort test can substitute a stub that simply sleeps, and assert the abort
# without spending a GPU-bound model run. Default is unchanged.
AIDER = os.environ.get("HB_AIDER") or os.path.join(os.environ["USERPROFILE"], ".local", "bin", "aider.exe")
VERSION = "2026-12-23o-reason"   # bumped on every deploy so /health proves what's live
JOB_TIMEOUT = 1800          # 30-min hard cap for the aider step
ACCEPT_TIMEOUT = int(os.environ.get("HB_ACCEPT_TIMEOUT", "150"))   # per accept run; hard tree-kill on hang (baseline+after <= 5 min)
# Live files that must never change during a job, separated by ; on Windows. /health says how many are watched, so an
# install that forgot them shows.
SENTINELS = [p for p in os.environ.get("HB_SENTINELS", "").split(os.pathsep) if p]
GAME_RE = re.compile(r"RainbowSix|Siege|RocketLeague|Fortnite|EpicGames", re.I)

os.makedirs(JOBS, exist_ok=True)
_jobs = {}                  # job_id -> dict(state, receipt, patch_path, ...)
_lock = threading.Lock()
_queue = []
_cv = threading.Condition()
# Job-level abort. POST /kill used to write STOP and os._exit(0) the whole process: the only abort was a
# service stop, which took the runner down with the job and left the scheduled task still reporting
# Running with nothing on the port. _current holds the child process of the step in flight so one job can
# be tree-killed without touching the server; _aborted marks jobs that were stopped on purpose, so they
# finalise as "aborted" rather than being reported as a failure of the patch.
_current = {"job": None, "proc": None}
_aborted = set()


class _Aborted(Exception):
    """Raised inside run_job when this job was deliberately aborted, so it finalises as "aborted"
    through the normal receipt path rather than being reported as a failed patch."""


def _set_proc(job_id, proc):
    with _lock:
        _current["job"], _current["proc"] = job_id, proc


def _clear_proc():
    with _lock:
        _current["job"], _current["proc"] = None, None


def _is_aborted(job_id):
    with _lock:
        return job_id in _aborted


def _abort_point(job_id):
    """Checkpoint. A job can be aborted during any step, not just the long aider one, so the flag is
    tested between steps as well -- otherwise an abort during fetch or clone is accepted by /kill and
    then quietly ignored, which the kill-abort test caught."""
    if _is_aborted(job_id):
        raise _Aborted()


def _tree_kill(pid):
    """Kill a process and its children. node --test and aider both spawn workers that outlive the parent."""
    try:
        if os.name != "nt":
            os.kill(pid, signal.SIGTERM)               # Hermes's box clears its folder away before it goes
            for _ in range(50):
                time.sleep(0.1)
                with open(f"/proc/{pid}/stat") as f:
                    if f.read().rsplit(")", 1)[1].split()[0] == "Z":
                        return True
            os.kill(pid, signal.SIGKILL)
            return True
        subprocess.run(["taskkill", "/PID", str(pid), "/T", "/F"], capture_output=True, timeout=30)
        return True
    except FileNotFoundError:
        return os.name != "nt"                         # it has gone
    except Exception:
        return False


def abort_job(job_id):
    """Stop one running job and leave the runner serving. Returns (ok, detail)."""
    with _lock:
        running = _current["job"]
        proc = _current["proc"]
        if job_id is None:
            job_id = running
        if job_id is None:
            return False, "no job is running"
        _aborted.add(job_id)
        target = proc if running == job_id else None
    if target is None:
        # Queued, or between steps: the flag alone retires it at the next checkpoint.
        return True, "flagged; no child process to kill"
    killed = _tree_kill(target.pid)
    return True, ("child tree killed" if killed else "flag set, taskkill failed")


def _key():
    try:
        txt = open(KEY_FILE, encoding="utf-8").read().strip()
    except Exception:
        return None
    for line in txt.splitlines():                       # accept `HB_RUNNER_KEY=<value>` or a bare line
        line = line.strip()
        if line.upper().startswith("HB_RUNNER_KEY="):
            return line.split("=", 1)[1].strip().strip('"').strip("'")
    return txt or None


GUARD_STATE = r"C:\AI\state\guard-state.json"   # written every ~5 s by the game guard (one source of truth, 26 Oct)


def guard_state():
    """The game guard's published decision, or None when missing/stale (> 30 s)."""
    try:
        if time.time() - os.path.getmtime(GUARD_STATE) > 30:
            return None
        with open(GUARD_STATE, encoding="utf-8-sig") as f:
            return json.load(f)
    except Exception:
        return None


def gaming():
    st = guard_state()
    if st is not None:
        return bool(st.get("gaming"))
    try:   # fallback when the guard isn't publishing: the old process-name check
        out = subprocess.run(["tasklist"], capture_output=True, text=True, timeout=10).stdout
        return bool(GAME_RE.search(out))
    except Exception:
        return False


def ollama_up():
    try:
        with urllib.request.urlopen(f"{OLLAMA}/api/version", timeout=5) as r:
            return r.status == 200
    except Exception:
        return False


def gate():
    st = guard_state()
    return {"gaming": gaming(), "ollama_up": ollama_up(),
            "remote_block": (bool(st.get("remote_block")) if st is not None else None),
            "source": "guard" if st is not None else "tasklist"}


def installed_models():
    """The models Ollama has here, or None when it can't say."""
    try:
        with urllib.request.urlopen(f"{OLLAMA}/api/tags", timeout=5) as r:
            return [m["name"] for m in json.load(r)["models"]]
    except Exception:
        return None


def ask_ollama(path, body=None, timeout=10):
    req = urllib.request.Request(OLLAMA + path, None if body is None else json.dumps(body).encode(), {"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.load(r)


def loaded_models():
    """What Ollama has loaded now, by name. None when it can't say."""
    try:
        return {m["name"]: m for m in ask_ollama("/api/ps")["models"]}
    except Exception:
        return None


def graphics_card():
    """(bytes free, percent in use) of the graphics card, or None where nvidia-smi can't say."""
    try:
        out = subprocess.run(["nvidia-smi", "--query-gpu=memory.free,utilization.gpu", "--format=csv,noheader,nounits"], capture_output=True, text=True, timeout=10).stdout
        free, used = out.strip().splitlines()[0].split(",")
        return int(free) * 1048576, int(used)
    except Exception:
        return None


def card_busy(model):
    """Why this job must wait for the graphics card (GH-350, point 5), or None. It waits only for what ends: work on the card, or
    a model Ollama would have to push off. What stays on the card for good, such as a voice, doesn't hold a job up: it runs
    beside it, more slowly, and the receipt has what was free before it started. No figures in the reason: the card is told once
    for each different reason, and figures change every time."""
    with _lock:
        if any(j["state"] in ("queued", "running") for j in _jobs.values()):
            return None                                        # a job of ours has it, and this one queues behind
    loaded, card = loaded_models(), graphics_card()
    if loaded and model in loaded:
        return f"another service is using {model}"
    others = f"Ollama has {', '.join(sorted(loaded))} loaded for another service, and starting would push it off the card" if loaded else None
    if card is None:
        return others
    free, used = card
    if used >= 50:
        return "the graphics card is in use"
    try:
        size = next(m["size"] for m in ask_ollama("/api/tags")["models"] if m["name"] == model)
    except Exception:
        return None
    if free < size * 1.2 and others:                           # its files, and the room it works in (measured: 18.6 GB of files takes 21.7)
        return others
    return None


# With a model kept ready on the card (GH-457), a job asks the Ollama gate for its turn (card.mjs) instead of waiting for the
# card to be empty, which it never would be. The dispatcher asks again every 5 minutes, so the place in the line is kept for 15.
# Without HB_CARD_URL, or when the gate doesn't answer or has no ready model, it's card_busy as before: the ready model's lease
# runs out by itself when the gate stops.
CARD_URL = os.environ.get("HB_CARD_URL", "").rstrip("/")
ASK_KEPT = 900
_keeping = threading.Event()
_turns = {}                 # job_id -> [model, when /run last asked]


def ask_gate(route, job_id, model=None, going=False):
    """The gate's answer, or None when it has none."""
    body = {"id": job_id, "who": f"Honey Badger's job {job_id}", "model": model, "going": going}
    try:
        req = urllib.request.Request(f"{CARD_URL}/card/{route}", json.dumps(body).encode(), {"Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=5) as r:
            return json.load(r)
    except Exception:
        return None


def ask_for_card(job_id, model):
    """Why the job must wait, or None when it may have the card. It keeps its turn until end_turn."""
    if not CARD_URL:
        return card_busy(model)
    with _lock:
        _turns[job_id] = [model, time.time()]
        if not _keeping.is_set():
            _keeping.set()
            threading.Thread(target=keep_turns, daemon=True).start()
    for n in range(15):                         # the ready model is gone in seconds; the dispatcher's next round is minutes away
        told = ask_gate("turn", job_id, model)
        if not told or not told.get("on"):
            return card_busy(model)
        if told["go"]:
            return None
        if told["why"] == "a game is on":
            break
        time.sleep(1)
    return told["why"]


def end_turn(job_id):
    with _lock:
        kept = _turns.pop(job_id, None)
    if kept:
        ask_gate("done", job_id)


def keep_turns():
    """Says every 10 seconds that each job is still here. A running job says so too, so a gate that restarts gives it back its turn."""
    while True:
        time.sleep(10)
        with _lock:
            turns = [(j, model, asked, (_jobs.get(j) or {}).get("state") in ("queued", "running")) for j, (model, asked) in _turns.items()]
        for job_id, model, asked, active in turns:
            if active or time.time() - asked < ASK_KEPT:
                ask_gate("turn", job_id, model, active)
            else:
                end_turn(job_id)


def layers_on_card(model, free):
    """How many of the model's layers to put on the card, or None to leave it to Ollama because the whole model fits. Beside
    a voice, Ollama put all of it there and Windows moved what didn't fit, and the voice was at times slow to
    answer; with a set number it stayed quick. Short jobs took about as long either way."""
    if LAYERS is not None:
        return LAYERS
    try:
        need = 1.2 * next(m["size"] for m in ask_ollama("/api/tags")["models"] if m["name"] == model)
        blocks = next(v for k, v in ask_ollama("/api/show", {"model": model})["model_info"].items() if k.endswith(".block_count"))
        return None if free >= need else max(0, int((free - 1e9) / (need / (blocks + 1))))      # 1 GB is left for the others
    except Exception:
        return None


def free_card(model):
    """Unload this job's model, and wait until Ollama says it has gone."""
    try:
        ask_ollama("/api/generate", {"model": model, "keep_alive": 0}, 60)
    except Exception:
        pass
    for _ in range(60):
        loaded = loaded_models()
        if loaded is not None and model not in loaded:
            return True
        time.sleep(0.5)
    return False


# Hermes runs only inside its sealed box (hermes_box.py, GH-350 point 3). <HB_HOME>/hermes.json says how to reach Hermes's
# Linux; without that file, or if any limit of the box fails when tried, Hermes takes no jobs here.
BOX_START = 'import sys;n=int(sys.stdin.buffer.readline());exec(compile(sys.stdin.buffer.read(n),"hermes_box","exec"))'
_box = {"at": 0.0, "answer": None}
_box_lock = threading.Lock()


def hermes_setup():
    try:
        with open(os.path.join(HB, "hermes.json"), encoding="utf-8-sig") as f:
            return json.load(f)
    except Exception:
        return None


def open_box(setup, spec, tar=b""):
    """Start the box: the script, the job and its files all go down stdin, so nothing is installed in Hermes's Linux. The
    caller keeps stdin open for as long as the job may run, because closing it (or this runner dying) stops the job."""
    with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "hermes_box.py"), "rb") as f:
        script = f.read()
    p = subprocess.Popen([*setup["command"], "python3", "-I", "-c", BOX_START], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                         stderr=subprocess.DEVNULL)
    spec = {**spec, "hermes": setup["hermes"], "room": setup.get("room") or 32768, "ollama": setup["ollama"], "show": setup.get("show") or [], "path": setup.get("path") or [], "tar": len(tar)}

    def feed():
        try:
            p.stdin.write(b"%d\n" % len(script) + script + json.dumps(spec).encode() + b"\n" + tar)
            p.stdin.flush()
        except OSError:
            pass                                   # it ended early: the empty answer says so
    threading.Thread(target=feed, daemon=True).start()
    return p


def box_answer(p, timeout):
    """The box's answer and the files it hands back. A box that says nothing in time is stopped."""
    late = threading.Timer(timeout, lambda: _tree_kill(p.pid))
    late.start()
    try:
        line = p.stdout.readline()
        if not line:
            return {"state": "failed", "ok": False, "problem": "the box gave no answer"}, b""
        answer = json.loads(line)
        return answer, p.stdout.read(answer["tar"])
    finally:
        late.cancel()
        try:
            p.stdin.close()
        except OSError:
            pass
        try:
            p.wait(timeout=15)
        except subprocess.TimeoutExpired:
            _tree_kill(p.pid)


def check_box(fresh=False):
    """Try every limit of the box for real. Asked before each Hermes job; /choices may use an answer up to 10 minutes old."""
    with _box_lock:
        if fresh or _box["answer"] is None or time.time() - _box["at"] > 600:
            setup = hermes_setup()
            if setup is None:
                return {"ok": False, "problem": "not set up on this computer"}
            try:
                _box["answer"] = box_answer(open_box(setup, {"mode": "check", "model": MODEL}), 150)[0]
            except Exception as ex:  # noqa: BLE001
                _box["answer"] = {"ok": False, "problem": f"{type(ex).__name__}: {str(ex)[:150]}"}
            _box["at"] = time.time()
        return _box["answer"]


def ready_tools():
    """Which tools can run a job here."""
    return {"aider": bool(shutil.which(AIDER)), "hermes": bool(check_box().get("ok"))}


def safe_name(rel):
    """A path the box handed back may only name a plain file inside the job's copy, on Windows too, and never git's own."""
    parts = rel.split("/")
    return not (rel.startswith("/") or re.search(r'[\\:*?"<>|\x00-\x1f]', rel)
                or any(p in ("", ".", "..") or p.lower() == ".git"
                       or p != p.rstrip(". ") or re.fullmatch(r"(?i)(con|prn|aux|nul|com\d|lpt\d|git~\d+)(\..*)?", p) for p in parts))


def box_files(work, hidden, changed=()):
    """The job's copy as a tar for the box: what was committed, with the changed files as they are now."""
    raw = subprocess.run(["git", "-c", "core.autocrlf=false", "-C", work, "archive", "--format=tar", "HEAD"], capture_output=True, timeout=300, check=True).stdout
    out = io.BytesIO()
    with tarfile.open(fileobj=io.BytesIO(raw)) as src, tarfile.open(fileobj=out, mode="w") as dst:
        for m in src:
            if m.name not in hidden and m.name not in changed:
                dst.addfile(m, src.extractfile(m) if m.isreg() else None)
        for rel in changed:
            path = os.path.join(work, *rel.split("/"))
            if os.path.isfile(path) and not os.path.islink(path):
                dst.add(path, arcname=rel)
    return out.getvalue()


def accept_in_box(job_id, work, logname, d, accept, model, hidden, changed=()):
    """A Hermes job's tests run in the box as well: they run code Hermes wrote, so outside they would undo every limit."""
    argv = ["/usr/bin/env", *(accept if isinstance(accept, list) else shlex.split(accept, posix=True))]
    p = open_box(hermes_setup(), {"mode": "job", "model": model, "argv": argv, "timeout": ACCEPT_TIMEOUT}, box_files(work, hidden, changed))
    _set_proc(job_id, p)
    try:
        answer, _back = box_answer(p, ACCEPT_TIMEOUT + 120)
    finally:
        _set_proc(job_id, None)
    with open(os.path.join(d, logname), "w", encoding="utf-8", errors="replace") as f:
        f.write(answer.get("log") or answer.get("problem") or "")
    return 124 if answer["state"] == "timeout" else answer.get("exit", 126), parse_counts(answer.get("log"))


def run_hermes(job_id, setup, work, d, rec, goal, model, scope, oos, accept):
    """One job in the box. Only in-scope files it changed are copied back over the job's own copy. Returns its end state."""
    hidden = set(rec.get("secrets_removed") or [])
    ask = (f"{goal}\n\nThe code is in /work. Change only these files: {', '.join(scope) or 'any'}."
           + (f" Never change: {', '.join(oos)}." if oos else "")
           + (f"\nThe work is done when this passes: {accept if isinstance(accept, str) else shlex.join(accept)}" if accept else ""))
    argv = ["hermes", "-z", ask, "-m", model, "--provider", "custom", "-t", "terminal,file", "--ignore-rules"]
    _abort_point(job_id)
    p = open_box(setup, {"mode": "job", "model": model, "argv": argv, "timeout": JOB_TIMEOUT}, box_files(work, hidden))
    _set_proc(job_id, p)
    try:
        answer, back = box_answer(p, JOB_TIMEOUT + 120)
    finally:
        _clear_proc()
    if _is_aborted(job_id):
        raise _Aborted()
    with open(os.path.join(d, "hermes.log"), "w", encoding="utf-8", errors="replace") as f:
        f.write(answer.get("log") or "")
    rec["tool_exit"], rec["ollama"], rec["too_long"] = answer.get("exit"), answer.get("ollama"), answer.get("too_long")
    rec["most_tokens"], rec["uncounted"] = answer.get("most_tokens"), answer.get("uncounted")   # the fullest the room got
    if answer["state"] not in ("done", "timeout") or answer.get("exit") in (125, 127):
        raise RuntimeError(f"Hermes did not run: {answer.get('problem') or 'exit ' + str(answer.get('exit'))}")
    if (rec["most_tokens"] or 0) >= (setup.get("room") or 32768):
        raise Stopped("the job filled the model's room, so part of it was cut off: make the job smaller")
    given = (rec["ollama"] or {}).get("context")
    if given and given < (setup.get("room") or 32768):
        raise Stopped(f"Ollama gave the model room for {given} tokens, less than hermes.json says, so its work may have been cut short")
    turned_down = []
    with tarfile.open(fileobj=io.BytesIO(back or bytes(10240))) as t:
        for m in t:
            if not (m.isreg() and safe_name(m.name) and in_scope(m.name, scope, oos)):
                turned_down.append(m.name)
                continue
            path = os.path.join(work, *m.name.split("/"))
            if os.path.islink(path) or not os.path.realpath(path).startswith(os.path.realpath(work) + os.sep):
                turned_down.append(m.name)         # a link in the repo must not carry a write out of it
                continue
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "wb") as f:
                shutil.copyfileobj(t.extractfile(m), f)
    for rel in answer.get("deleted") or []:
        if safe_name(rel) and in_scope(rel, scope, oos) and rel not in hidden:
            try:
                os.remove(os.path.join(work, *rel.split("/")))
            except FileNotFoundError:
                pass
        else:
            turned_down.append(rel)
    rec["turned_down"] = turned_down[:50]
    return "timeout" if answer["state"] == "timeout" else "failed"     # "failed" until its tests pass, as for aider


def add_new_files(work, scope, oos):
    """A new file isn't in `git diff` until git is told of it. Without this a job could pass its tests with a file that is
    then missing from the patch."""
    new = (git(work, "ls-files", "-z", "--others", "--exclude-standard").stdout or "").split("\0")
    new = [n for n in new if n and not n.startswith(".aider") and in_scope(n, scope, oos)]
    for i in range(0, len(new), 50):
        git(work, "add", "-N", "--", *new[i:i + 50])


def choice_problem(job):
    """Why the model or tool this job names can't be used, or None. A job that names neither is never held up here."""
    model, tool = job.get("model"), job.get("tool")
    if tool is not None and tool not in CHOICES["tools"]:
        return "tool is not on the list"
    if model is not None and model not in CHOICES["models"]:
        return "model is not on the list"
    if tool is not None and not ready_tools().get(tool):
        return f"{tool} is not ready here"
    if model is not None and model not in (installed_models() or []):
        return f"{model} is not installed here"
    return None


def git(cwd, *a, timeout=120):
    return subprocess.run(["git", "-C", cwd, *a], capture_output=True, text=True, timeout=timeout)


def scrub_secrets(root):
    # match the file NAME only: never the absolute path (a job id like hb-FUS-200-token-refresh wiped the whole
    # worktree) nor directory names (tokens/lexer.py is code). Secret-shaped names, not source files.
    pats = re.compile(r"(?i)^(.*\.env(\..*)?|\.env.*|.*\.pem|.*\.key|.*\.p12|.*\.pfx|id_rsa.*|id_ed25519.*|"
                      r".*secrets?(\.(json|ya?ml|toml|txt|ini|cfg))?|.*credentials?(\.(json|ya?ml|toml|txt|ini|cfg))?|"
                      r".*tokens?\.(json|txt))$")
    removed = []
    for dp, _, fs in os.walk(root):
        if os.path.join(root, ".git") in dp:
            continue
        for f in fs:
            p = os.path.join(dp, f)
            if pats.match(f):
                try:
                    os.remove(p); removed.append(os.path.relpath(p, root).replace("\\", "/"))
                except Exception:
                    pass
    return removed


def clean_env():
    keep = {k: os.environ[k] for k in ("PATH", "SystemRoot", "TEMP", "TMP", "USERPROFILE", "LOCALAPPDATA",
                                       "APPDATA", "PATHEXT", "COMSPEC", "NUMBER_OF_PROCESSORS") if k in os.environ}
    keep["OLLAMA_API_BASE"] = OLLAMA           # local embedder/model only
    keep["NO_COLOR"] = "1"
    return keep                                 # no ANTHROPIC/OPENAI/LITELLM keys reach the harness


def _get(job, *names, default=None):
    for n in names:
        if job.get(n) is not None:
            return job[n]
    return default


def numstat(cwd, base):
    r = git(cwd, "diff", "--numstat", base)
    files, ins, dele = [], 0, 0
    for line in (r.stdout or "").splitlines():
        p = line.split("\t")
        if len(p) >= 3:
            files.append(p[2]); ins += int(p[0]) if p[0].isdigit() else 0; dele += int(p[1]) if p[1].isdigit() else 0
    return files, ins, dele


def _globs(v):
    return [v] if isinstance(v, str) else list(v or [])   # a bare-string glob is ONE glob, not its characters


def in_scope(path, scope, oos):
    scope, oos = _globs(scope), _globs(oos)
    if any(fnmatch.fnmatch(path, g) for g in oos):
        return False
    return any(fnmatch.fnmatch(path, g) for g in scope) if scope else True


def parse_counts(out: str) -> dict:
    """Parse {pass, fail, run} COUNTS from an accept run's output (no text retained). run = total tests
    EXECUTED — the gate requires run>0 (a glob that matches 0 files exits 0 but runs nothing; that is NOT a
    pass). Handles node --test TAP (# tests/# pass/# fail), node --test spec (ℹ tests/pass/fail), python
    unittest (Ran N / OK / FAILED), pytest (N passed/M failed). {'run': None} if it can't tell."""
    out = out or ""
    def g(pat):
        m = re.search(pat, out, re.M)
        return int(m.group(1)) if m else None
    ran = g(r"Ran\s+(\d+)\s+test")                                        # python unittest
    if ran is not None:
        if re.search(r"^OK\b", out, re.M):
            return {"pass": ran, "fail": 0, "run": ran}
        fail = (g(r"failures=(\d+)") or 0) + (g(r"errors=(\d+)") or 0)
        return {"pass": ran - fail, "fail": fail, "run": ran}
    if re.search(r"\d+\s+(passed|failed|errors?)\b", out):               # pytest (collection/fixture errors FAIL)
        p, f, e = g(r"(\d+)\s+passed") or 0, g(r"(\d+)\s+failed") or 0, g(r"(\d+)\s+errors?\b") or 0
        return {"pass": p, "fail": f + e, "run": p + f + e}
    # node --test, TAP ('# pass N') or spec ('ℹ pass N'): the summary lines end with "<keyword> <n>". Match any
    # (possibly garbled/ANSI) prefix so a mis-decoded 'ℹ' never defeats the gate — keyword + number at line end.
    p, f, t = g(r"^.*?\bpass\s+(\d+)\s*$"), g(r"^.*?\bfail\s+(\d+)\s*$"), g(r"^.*?\btests\s+(\d+)\s*$")
    if p is not None or f is not None or t is not None:
        return {"pass": p, "fail": f, "run": t if t is not None else (p or 0) + (f or 0)}
    return {"pass": None, "fail": None, "run": None}


def _run_accept(accept, work, logname, d, timeout=None):
    """Run accept with shell=False (never cmd.exe; shlex posix strips quotes so node expands its own glob) and
    its OWN timeout that HARD-KILLS THE PROCESS TREE. node --test spawns worker processes that can hold a handle
    open and hang forever; piping their stdout would block subprocess.run past any timeout, so output goes
    straight to a FILE and on timeout `taskkill /T /F` kills the whole tree. Partial counts are then parsed from
    whatever the file holds (the summary is printed before an on-exit hang), so the gate still gets real counts.
    Returns (exit, counts). Use forward-slash paths in accept."""
    timeout = timeout or ACCEPT_TIMEOUT
    argv = list(accept) if isinstance(accept, list) else shlex.split(accept, posix=True)
    if argv:
        argv[0] = shutil.which(argv[0]) or argv[0]
    logpath = os.path.join(d, logname)
    try:
        with open(logpath, "w", encoding="utf-8", errors="replace") as lf:
            p = subprocess.Popen(argv, cwd=work, stdout=lf, stderr=subprocess.STDOUT)
            with _lock:                       # registered so /kill can tree-kill it without stopping the server
                _current["proc"] = p
            try:
                rc = p.wait(timeout=timeout)
            except subprocess.TimeoutExpired:
                subprocess.run(["taskkill", "/PID", str(p.pid), "/T", "/F"], capture_output=True)
                try:
                    p.wait(timeout=15)
                except Exception:
                    pass
                rc = 124
    except Exception as ex:  # noqa: BLE001 — launch failure (not found, bad argv)
        open(logpath, "w", encoding="utf-8", errors="replace").write("accept launch error: " + str(ex)[:200])
        return 126, {"pass": None, "fail": None, "run": None}
    finally:
        with _lock:
            _current["proc"] = None
    try:
        txt = open(logpath, encoding="utf-8", errors="replace").read()
    except Exception:
        txt = ""
    return rc, parse_counts(txt)


class Stopped(RuntimeError):
    """A job that can't be trusted, in this file's own words, so they may go on the receipt. Any other error may quote the repo's text."""


def aider_gave_up(log):
    """aider exits 0 even when it gives up; only its log says so (0.86.2)."""
    with open(log, encoding="utf-8", errors="replace") as f:
        said = f.read()
    if re.search(r"(?m)^Model \S+ has hit a token limit!", said):
        return "the job was too long for the model's room"
    if re.search(r"(?m)^Only \d+ reflections allowed, stopping\.", said):
        return "its edits kept failing"
    return None


def verdict(rec, state, change_expected=True):
    """How a job that reached its tests ended, and why in plain words if it isn't "done" (GH-366). Tests that pass prove
    nothing about a job that stopped early or changed nothing: they passed before it, too."""
    name, tests, why, step = str(rec["tool"]).capitalize(), rec.get("tests_after") or {}, [], "done"
    if state == "timeout":
        why.append(f"{name} ran out of time")
    elif rec.get("gave_up"):
        why.append(f"{name} stopped early: {rec['gave_up']}")
    elif rec.get("tool_exit"):
        why.append(f"{name} stopped early: " + ("the job was too long for the model's room" if rec.get("too_long") else f"it ended with exit code {rec['tool_exit']}"))
    if why:
        step = rec["tool"]
    if not rec.get("files") and (change_expected or why):
        why.append("nothing was changed")
        step = "patch" if step == "done" else step
    if not tests.get("run"):
        why.append("no tests ran")
    elif tests.get("fail") != 0:
        why.append(f"{tests.get('fail')} of {tests['run']} tests failed afterwards")
    if not why:
        return "done", None, "done"
    return "timeout" if state == "timeout" else "failed", "; ".join(why), "accept" if step == "done" else step


def run_aider(job_id, work, log, goal, model, editable, layers=None):
    """The aider step. Returns "timeout" if it ran out of time, or its exit code."""
    cmd = [AIDER, "--model", f"ollama_chat/{model}", "--no-auto-commits", "--yes-always",
           "--no-check-update", "--no-show-model-warnings", "--map-tokens", "0"]
    if layers is not None:                # aider sends its own options with every request, so it has to send this one too
        options = os.path.join(os.path.dirname(log), "aider.settings.yml")
        with open(options, "w", encoding="utf-8") as f:
            f.write(f"- name: aider/extra_params\n  extra_params:\n    num_gpu: {layers}\n")
        cmd += ["--model-settings-file", options]
    cmd += ["--message", goal] + editable
    _abort_point(job_id)                  # do not start a model run that has already been aborted
    with open(log, "w", encoding="utf-8", errors="replace") as lf:
        # Popen rather than subprocess.run so /kill can tree-kill this step on its own. aider spawns
        # children that outlive it, so a plain terminate() is not enough and never was.
        ap = subprocess.Popen(cmd, cwd=work, stdout=lf, stderr=subprocess.STDOUT, env=clean_env())
        _set_proc(job_id, ap)
        try:
            ap.wait(timeout=JOB_TIMEOUT)
        except subprocess.TimeoutExpired:
            _tree_kill(ap.pid)
            try:
                ap.wait(timeout=30)
            except Exception:
                pass
            return "timeout"
        finally:
            _clear_proc()
    return ap.returncode


def run_job(job_id, job):
    d = os.path.join(JOBS, job_id)
    work = os.path.join(d, "work")
    os.makedirs(d, exist_ok=True)
    log = os.path.join(d, "aider.log")
    sent_before = {s: (os.path.getmtime(s) if os.path.exists(s) else None) for s in SENTINELS}
    t0 = time.time()
    model, tool = _get(job, "model", default=MODEL), _get(job, "tool", default=TOOL)
    rec = {"ticket": job_id, "model": model, "tool": tool, "base": _get(job, "base", default="hb-base"), "version": VERSION,
           "expect_change": _get(job, "expect_change", default=True) is not False,   # GH-366: a job may say that changing nothing is fine
           "diffstat": None, "files": [], "out_of_scope": [], "tests_before": None, "tests_after": None}
    state, used_model = "failed", None
    # Claim the slot straight away: a bare POST /kill has to know which job is running from the first
    # step, not only once the aider step starts.
    _set_proc(job_id, None)
    try:
        _abort_point(job_id)
        src = _get(job, "source", "bundle_url")
        base = _get(job, "base", default="hb-base")
        branch = _get(job, "branch", default=f"hb/{job_id}")
        scope = _globs(_get(job, "files", "scope", default=[]))
        oos = _globs(_get(job, "out_of_scope", default=[]))
        goal = _get(job, "goal", "prompt", default="")
        accept = _get(job, "test_cmd", "accept", default=None)
        # fetch the per-ticket history-free bundle
        rec["step"] = "fetch"
        bundle = os.path.join(d, "repo.bundle")
        urllib.request.urlretrieve(src, bundle)
        _abort_point(job_id)
        rec["step"] = "worktree"
        if os.path.exists(work):
            shutil.rmtree(work, ignore_errors=True)
        c = subprocess.run(["git", "clone", "--branch", base, bundle, work], capture_output=True, text=True, timeout=180)
        if c.returncode != 0:                              # retry without --branch into a CLEAN dir, then checkout
            shutil.rmtree(work, ignore_errors=True)
            c = subprocess.run(["git", "clone", bundle, work], capture_output=True, text=True, timeout=180)
            if c.returncode == 0:
                subprocess.run(["git", "-C", work, "checkout", base], capture_output=True, text=True)
        rec["exit_code"] = c.returncode
        open(os.path.join(d, "clone.log"), "w", encoding="utf-8", errors="replace").write(
            f"base={base} rc={c.returncode}\n{(c.stderr or '')[:500]}")
        tracked = subprocess.run(["git", "-C", work, "ls-files"], capture_output=True, text=True).stdout.split()
        if not tracked:                                    # empty clone -> fail HERE (step=worktree), never proceed
            raise RuntimeError(f"clone produced no tracked files (base={base}, rc={c.returncode})")
        git(work, "checkout", "-b", branch)
        git(work, "remote", "remove", "origin")      # ENFORCE no push: no remote
        base_sha = git(work, "rev-parse", "HEAD").stdout.strip()
        rec["secrets_removed"] = scrub_secrets(work)
        if tool == "hermes":
            rec["step"] = "env"
            limits = check_box(fresh=True)
            if not limits.get("ok"):
                bad = [k for k, v in (limits.get("limits") or {}).items() if v not in ("held", "works")]
                raise RuntimeError("Hermes's box failed its check, so no job: " + (limits.get("problem") or ", ".join(bad)))
        # baseline tests BEFORE the change (counts only)
        rec["step"] = "baseline_tests"
        if accept and tool == "hermes":
            _, rec["tests_before"] = accept_in_box(job_id, work, "accept-before.log", d, accept, model, set(rec["secrets_removed"]))
        elif accept:
            _, rec["tests_before"] = _run_accept(accept, work, "accept-before.log", d)
        # scope files that exist, for aider to edit
        editable = []
        for g in scope:
            for dp, _, fs in os.walk(work):
                if os.path.join(work, ".git") in dp:
                    continue
                for f in fs:
                    rel = os.path.relpath(os.path.join(dp, f), work).replace("\\", "/")
                    if fnmatch.fnmatch(rel, g):
                        editable.append(rel)
        editable = sorted(set(editable))
        rec["card_free_before"] = (graphics_card() or [None])[0]   # Ollama can call a model that didn't fit "100% GPU", so this is the sign
        layers = rec["layers_on_card"] = None if rec["card_free_before"] is None else layers_on_card(model, rec["card_free_before"])
        used_model = time.time()
        if tool == "hermes":
            rec["step"] = "hermes"
            if layers is not None:        # Hermes can't ask for it, but Ollama keeps a loaded model as it is for a request that doesn't
                ask_ollama("/api/generate", {"model": model, "options": {"num_gpu": layers}}, 300)
            state = run_hermes(job_id, hermes_setup(), work, d, rec, goal, model, scope, oos, accept)
        # run aider, scoped + scrubbed, no auto-commit
        else:
            rec["step"] = "aider"
            ended = run_aider(job_id, work, log, goal, model, editable, layers)
            if ended == "timeout":
                state = ended
            else:
                rec["tool_exit"], rec["gave_up"] = ended, aider_gave_up(log)
        rec["tool_s"] = round(time.time() - used_model, 1)
        if _is_aborted(job_id):
            raise _Aborted()
        add_new_files(work, scope, oos)
        # ENFORCE scope: revert any changed path outside scope / inside out_of_scope
        changed = [l for l in (git(work, "diff", "--name-only", base_sha).stdout or "").splitlines() if l.strip()]
        violations = [p for p in changed if not in_scope(p, scope, oos)]
        for p in violations:
            git(work, "checkout", "--", p)
        rec["out_of_scope"] = violations + (rec.get("turned_down") or [])
        files, ins, dele = numstat(work, base_sha)
        rec["files"] = files
        rec["diffstat"] = {"files_changed": len(files), "insertions": ins, "deletions": dele}
        # patch for hb-apply (in-scope edits only)
        rec["step"] = "patch"
        patch = git(work, "diff", base_sha).stdout
        open(os.path.join(d, "patch.diff"), "w", encoding="utf-8", errors="replace").write(patch)
        # acceptance command (tests AFTER the change)
        rec["step"] = "accept"
        acc = None
        if accept and tool == "hermes":
            acc, rec["tests_after"] = accept_in_box(job_id, work, "accept.log", d, accept, model, set(rec["secrets_removed"]), files)
        elif accept:
            acc, rec["tests_after"] = _run_accept(accept, work, "accept.log", d)
        rec["accept_exit"] = acc
        if acc is not None:
            rec["exit_code"] = acc
        _abort_point(job_id)   # killed during accept: report the abort, never a gate verdict on a dead run
        ta = rec.get("tests_after") or {}
        tests_ok = (ta.get("run") or 0) > 0 and ta.get("fail") == 0   # tests actually RAN and none failed
        rec["tests_ok"] = tests_ok
        # GATE (FUS-77 fix): require counts, never the exit code — a 0-file glob exits 0 but runs nothing.
        state, rec["reason"], rec["step"] = verdict(rec, state, rec["expect_change"])
    except _Aborted:
        # Deliberate stop, not a defect in the patch. No error is recorded and the gate is not consulted;
        # the receipt still carries the diffstat below so the operator sees exactly how far it got.
        state = "aborted"
        rec["step"] = "aborted"
        rec["aborted"] = True
        rec["reason"] = "it was stopped on purpose"
        if rec.get("diffstat") is None and os.path.isdir(os.path.join(work, ".git")):
            try:
                fl, ins, dele = numstat(work, "HEAD")
                rec["files"] = fl
                rec["diffstat"] = {"files_changed": len(fl), "insertions": ins, "deletions": dele}
            except Exception:
                pass
    except Exception as ex:
        rec["error"] = str(ex)[:200]
        rec["reason"] = str(ex) if isinstance(ex, Stopped) else f"it stopped with an error at step {rec.get('step') or 'start'}"
        state = "failed"
        # capture what changed even on a late failure, so the receipt is never blank
        if rec.get("diffstat") is None and os.path.isdir(os.path.join(work, ".git")):
            try:
                fl, ins, dele = numstat(work, "HEAD")
                rec["files"] = fl
                rec["diffstat"] = {"files_changed": len(fl), "insertions": ins, "deletions": dele}
            except Exception:
                pass
    if used_model:              # however the job ended
        now = (loaded_models() or {}).get(model)
        if now and not rec.get("ollama"):
            rec["ollama"] = {"context": now.get("context_length"), "memory": now.get("size"), "graphics_memory": now.get("size_vram")}
        rec["card_freed"] = free_card(model)
    _clear_proc()               # release the slot so /health reports idle and a bare /kill gets a 409
    rec["duration_s"] = round(time.time() - t0, 1)
    # ENFORCE no live writes: sentinel check
    rec["live_sentinel_untouched"] = all(
        (sent_before[s] == (os.path.getmtime(s) if os.path.exists(s) else None)) for s in SENTINELS)
    rec["no_remote"] = (git(work, "remote").stdout.strip() == "") if os.path.exists(work) else True
    rec["state"] = state
    with _lock:
        _jobs[job_id].update(state=state, receipt=rec, patch_path=os.path.join(d, "patch.diff"))
    json.dump({"state": state, "receipt": rec}, open(os.path.join(d, "state.json"), "w"), indent=1)
    # concise human receipt (numbers only) on disk — ALWAYS carries diffstat + before/after counts, even on failure
    ds = rec.get("diffstat") or {}
    tb = rec.get("tests_before") or {}
    ta = rec.get("tests_after") or {}
    open(os.path.join(d, "receipt.md"), "w", encoding="utf-8").write(
        f"# Honey Badger receipt — {job_id}\n\nstate: {state}\n"
        + (f"reason: {rec['reason']}\n" if rec.get("reason") else "") +
        f"step: {rec.get('step')}\nversion: {VERSION}\n"
        f"base: {rec.get('base')}\nmodel: {model}\ntool: {tool}\n"
        f"files changed: {ds.get('files_changed', 0)} (+{ds.get('insertions', 0)}/-{ds.get('deletions', 0)})\n"
        f"changed paths: {', '.join(rec.get('files') or []) or 'none'}\n"
        f"tests_before: pass {tb.get('pass')} fail {tb.get('fail')} run {tb.get('run')}\n"
        f"tests_after:  pass {ta.get('pass')} fail {ta.get('fail')} run {ta.get('run')}\n"
        f"out_of_scope reverted: {len(rec.get('out_of_scope') or [])}\n"
        f"accept_exit: {rec.get('accept_exit')}\nexit_code: {rec.get('exit_code')}\nduration_s: {rec.get('duration_s')}\n"
        f"no_remote: {rec.get('no_remote')}\nlive_sentinel_untouched: {rec.get('live_sentinel_untouched')}\n")


def worker():
    while True:
        with _cv:
            while not _queue and not os.path.exists(STOP_FILE):
                _cv.wait(timeout=5)
            if os.path.exists(STOP_FILE):
                return
            job_id, job = _queue.pop(0)
        with _lock:
            _jobs[job_id]["state"] = "running"
        try:
            run_job(job_id, job)
        finally:
            end_turn(job_id)


class H(BaseHTTPRequestHandler):
    def _send(self, code, obj):
        b = json.dumps(obj).encode()
        self.send_response(code); self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(b))); self.end_headers(); self.wfile.write(b)

    def _auth(self):
        return self.headers.get("X-Runner-Key") == _key() and _key()

    def log_message(self, *a):
        pass

    def do_GET(self):
        if self.path == "/health":
            return self._send(200, {"ok": True, "version": VERSION, "model": MODEL, "tool": TOOL, "gate": gate(), "sentinels": len(SENTINELS),
                                    "running": next((j for j, v in _jobs.items() if v["state"] == "running"), None)})
        if not self._auth():
            return self._send(401, {"error": "bad key"})
        if self.path == "/choices":
            return self._send(200, {"tools": ready_tools(), "models": installed_models(), "hermes": check_box()})
        if self.path.startswith("/status/"):
            j = self.path.split("/", 2)[2]
            return self._send(200, {"job": j, "state": _jobs.get(j, {}).get("state", "unknown")})
        if self.path.startswith("/result/"):
            j = self.path.split("/", 2)[2]; v = _jobs.get(j)
            if not v or v["state"] in ("queued", "running"):
                return self._send(409, {"job": j, "state": v["state"] if v else "unknown"})
            patch = open(v["patch_path"], encoding="utf-8", errors="replace").read() if v.get("patch_path") and os.path.exists(v["patch_path"]) else ""
            return self._send(200, {"job": j, "receipt": v["receipt"], "patch": patch})
        return self._send(404, {"error": "not found"})

    def do_POST(self):
        if not self._auth():
            return self._send(401, {"error": "bad key"})
        n = int(self.headers.get("Content-Length") or 0)
        body = json.loads(self.rfile.read(n) or "{}") if n else {}
        if self.path == "/kill":
            # Two different things used to be the same thing. POST /kill wrote STOP and os._exit(0)'d the
            # process, so aborting one job killed the runner, left nothing on :8128, and left the scheduled
            # task still reporting Running — a failure with no symptom until someone noticed a dead port.
            #   {"job": "<id>"} or {}   -> abort that job (or the running one); the runner keeps serving.
            #   {"scope": "runner"}     -> stop the whole runner, the old kill-switch behaviour, kept.
            # The C:\HB\STOP file still stops the runner too, so the emergency brake is unchanged.
            scope = str(body.get("scope") or ("runner" if body.get("all") else "job")).lower()
            if scope == "job":
                ok, detail = abort_job(body.get("job"))
                with _cv:
                    _cv.notify_all()
                if not ok:
                    # Refuse rather than silently fall back to stopping the service: that fallback is the
                    # whole defect. Ask for scope:"runner" explicitly if that is what you meant.
                    return self._send(409, {"state": "not_aborted", "reason": detail,
                                            "hint": 'pass {"scope":"runner"} to stop the runner itself'})
                return self._send(200, {"state": "aborting", "scope": "job",
                                        "job": body.get("job") or _current["job"], "detail": detail,
                                        "runner": "up"})
            open(STOP_FILE, "w").write("stop")
            with _cv:
                _cv.notify_all()
            self._send(200, {"state": "stopping", "scope": "runner"})

            def _stop():
                time.sleep(1)
                # Tell Task Scheduler the truth on the way out, so it does not sit on a stale Running with
                # nothing listening. Best effort: if schtasks is unavailable the exit still happens.
                try:
                    subprocess.run(["schtasks", "/End", "/TN", TASK_NAME],
                                   capture_output=True, timeout=20)
                except Exception:
                    pass
                os._exit(0)

            threading.Thread(target=_stop).start()
            return
        if self.path == "/run":
            g = gate()
            if g["gaming"] or not g["ollama_up"]:
                return self._send(200, {"state": "deferred", "reason": "gaming" if g["gaming"] else "ollama_down"})
            problem = choice_problem(body)
            if problem:
                return self._send(400, {"error": problem})
            job_id, model = _get(body, "ticket", "job", default=f"hb-{int(time.time())}"), _get(body, "model", default=MODEL)
            with _lock:
                active = job_id in _jobs and _jobs[job_id]["state"] in ("queued", "running")
            busy = None if active else ask_for_card(job_id, model)
            if busy:
                return self._send(200, {"state": "deferred", "reason": busy + "; it starts when the card is free"})
            with _lock:
                if job_id in _jobs and _jobs[job_id]["state"] in ("queued", "running"):
                    return self._send(200, {"job": job_id, "state": _jobs[job_id]["state"]})
                _jobs[job_id] = {"state": "queued", "receipt": None, "patch_path": None}
            with _cv:
                _queue.append((job_id, body)); _cv.notify_all()
            return self._send(200, {"job": job_id, "state": "queued"})
        return self._send(404, {"error": "not found"})


RUNNER_LOG = os.path.join(HB, "runner.log")

def _exitlog(msg):
    """One timestamped line per lifecycle event, so a silent death leaves its cause behind."""
    try:
        with open(RUNNER_LOG, "a", encoding="utf-8") as f:
            f.write(f"{time.strftime('%Y-%m-%d %H:%M:%S')} pid={os.getpid()} {msg}\n")
    except Exception:
        pass

def _install_exit_logging():
    import atexit, signal, traceback
    atexit.register(lambda: _exitlog("exit: interpreter shutdown"))
    def _main_exc(t, v, tb):
        _exitlog("exit: unhandled exception: " + " | ".join(traceback.format_exception(t, v, tb)).replace("\n", " ")[:2000])
        sys.__excepthook__(t, v, tb)
    sys.excepthook = _main_exc
    def _thread_exc(a):   # the worker dying would leave /health up but jobs silently stuck
        _exitlog(f"thread {a.thread.name if a.thread else '?'} died: {a.exc_type.__name__}: {a.exc_value}"
                 + " | " + " ".join(traceback.format_tb(a.exc_traceback)).replace("\n", " ")[:1500])
    threading.excepthook = _thread_exc
    for name in ("SIGTERM", "SIGINT", "SIGBREAK"):
        sig = getattr(signal, name, None)
        if sig is not None:
            def _h(signum, frame, _n=name):
                _exitlog(f"exit: signal {_n}"); os._exit(128 + signum)
            try: signal.signal(sig, _h)
            except (ValueError, OSError): pass

def main():
    _install_exit_logging()
    # singleton
    try:
        import msvcrt
        global _lf
        _lf = open(LOCK_FILE, "a+b")
        msvcrt.locking(_lf.fileno(), msvcrt.LK_NBLCK, 1)
    except OSError:
        _exitlog("exit: another runner holds the lock")
        print("another runner holds the lock; exiting"); sys.exit(1)
    if os.path.exists(STOP_FILE):
        os.remove(STOP_FILE)
    threading.Thread(target=worker, daemon=True).start()
    srv = ThreadingHTTPServer((BIND_IP, PORT), H)
    print(f"Beast-HoneyBadger-Runner on https?/{BIND_IP}:{PORT} (tailnet) model={MODEL}", flush=True)
    _exitlog(f"start: listening {BIND_IP}:{PORT} model={MODEL}")
    try:
        srv.serve_forever()
    except BaseException as ex:          # KeyboardInterrupt/SystemExit included; excepthook logs the traceback
        _exitlog(f"exit: serve_forever ended: {type(ex).__name__}: {ex}")
        raise


if __name__ == "__main__":
    if "--check-box" in sys.argv:             # try every limit of Hermes's box here and print the result; starts nothing else
        print(json.dumps(check_box(fresh=True), indent=1))
        sys.exit(0 if ready_tools()["hermes"] else 1)
    main()
