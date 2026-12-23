"""A sealed box for one Hermes job (GH-350, point 3). Linux only, Python 3.12, nothing to install.

The runner sends this file, the job and its files down stdin to a Python inside Hermes's own Linux, so nothing is installed
there and nothing stays. Hermes skips its own approval prompts when it runs one job, so this box is the only protection:

- No internet: its own network with nothing in it. One pipe leads out, to a door that only lets it chat with this job's model.
  Ollama's other calls (pull, push, create) are refused there, because Ollama itself can reach the internet.
- No writing outside the job's copy: every folder it can see is read-only except /work. /tmp and its home are made for the job.
- No keys: the real home folders aren't there, only the code folders it needs to run (`show`).
- No memory: Hermes's home starts empty each time, so there are no saved sessions, skills or notes, and it goes with the box.
- No way back to Windows: no Windows drives, programs or virtual sockets.
- Nothing left running: every process in the box dies when the job ends, when the runner stops it, or when this script dies.

In:  one JSON line, then `tar` bytes of files. Stdin stays open while the job may run; closing it stops the job.
Out: one JSON line, then `tar` bytes of the regular files that changed. What comes back is untrusted: the runner checks it.
"""
import ctypes, hashlib, http.client, io, json, os, re, resource, select, shutil, signal, socket, socketserver, struct, sys, tarfile, tempfile, threading, time
from http.server import BaseHTTPRequestHandler
from urllib.parse import urlsplit

libc = ctypes.CDLL(None, use_errno=True)
PORT = 11434                       # where Hermes finds Ollama inside the box
MAX_BACK = 50_000_000              # the most changed bytes a job may hand back
MS_RDONLY, MS_NOSUID, MS_NODEV, MS_REMOUNT, MS_BIND, MS_REC, MS_PRIVATE = 1, 2, 4, 32, 4096, 16384, 1 << 18


def _call(name, *args):
    if getattr(libc, name)(*args) != 0:
        err = ctypes.get_errno()
        raise OSError(err, f"{name}: {os.strerror(err)}")


def _syscall(nr, *args):
    libc.syscall.restype = ctypes.c_long
    if libc.syscall(ctypes.c_long(nr), *args) < 0:
        err = ctypes.get_errno()
        raise OSError(err, f"syscall {nr}: {os.strerror(err)}")


def mount(src, dst, kind=None, flags=0, data=None):
    enc = lambda s: s.encode() if s is not None else None
    _call("mount", enc(src), enc(dst), enc(kind), ctypes.c_ulong(flags), enc(data))


def read_only(path):
    """Read-only for the folder and everything mounted under it (mount_setattr, recursive)."""
    attr = struct.pack("QQQQ", 0x1 | 0x2 | 0x4, 0, 0, 0)       # RDONLY | NOSUID | NODEV
    _syscall(442, ctypes.c_long(-100), path.encode(), ctypes.c_long(0x8000), attr, ctypes.c_long(len(attr)))


def show(path, root, writable=False, at=None):
    dst = root + (at or path)
    if os.path.isdir(path):
        os.makedirs(dst, exist_ok=True)
    else:
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        open(dst, "a").close()
    mount(path, dst, flags=MS_BIND | MS_REC)
    if not writable:
        read_only(dst)


def build(job, work, pipe):
    """Runs as the box's first process, still with its own private powers: lay out what the job will see, then move in."""
    mount(None, "/", flags=MS_REC | MS_PRIVATE)
    root = job + "/root"
    os.mkdir(root)
    mount("tmpfs", root, "tmpfs", MS_NOSUID | MS_NODEV, "size=16m,mode=755")
    show("/usr", root)
    if os.path.isdir(root + "/usr/lib/wsl"):
        mount("tmpfs", root + "/usr/lib/wsl", "tmpfs", MS_RDONLY, "size=1m")
    show("/etc", root)
    for name in ("bin", "sbin", "lib", "lib64", "lib32"):
        if os.path.islink("/" + name):
            os.symlink(os.readlink("/" + name), f"{root}/{name}")
        elif os.path.isdir("/" + name):
            show("/" + name, root)
    for path in SPEC["show"]:
        show(path, root)
    for name in ("null", "zero", "full", "random", "urandom"):
        show("/dev/" + name, root, writable=True)
    for path, target in (("fd", "/proc/self/fd"), ("stdin", "/proc/self/fd/0"), ("stdout", "/proc/self/fd/1"), ("stderr", "/proc/self/fd/2"), ("ptmx", "pts/ptmx")):
        os.symlink(target, f"{root}/dev/{path}")
    for path, data in (("dev/shm", "size=256m"), ("tmp", "size=2g"), ("home/job", "size=2g")):
        os.makedirs(f"{root}/{path}")
        mount("tmpfs", f"{root}/{path}", "tmpfs", MS_NOSUID | MS_NODEV, data)
    os.mkdir(root + "/dev/pts")
    mount("devpts", root + "/dev/pts", "devpts", MS_NOSUID, "newinstance,ptmxmode=0666,mode=620")
    os.mkdir(root + "/proc")
    mount("proc", root + "/proc", "proc", MS_NOSUID | MS_NODEV | 8)
    # Its own, empty list of program handlers. The shared one can hold Windows's helper already open, so a Windows program
    # would start it even though the helper can't be seen from here. If this kernel can't, the check before each job says so.
    try:
        mount("binfmt_misc", root + "/proc/sys/fs/binfmt_misc", "binfmt_misc", MS_NOSUID | MS_NODEV | 8)
    except OSError:
        pass
    show(work, root, writable=True, at="/work")
    show(pipe, root, writable=True, at="/ollama.sock")
    os.mkdir(root + "/old")
    os.chdir(root)
    _syscall(155, b".", b"old")                                  # pivot_root
    os.chdir("/")
    _call("umount2", b"/old", 2)
    os.rmdir("/old")
    mount(None, "/", flags=MS_REMOUNT | MS_BIND | MS_RDONLY | MS_NOSUID | MS_NODEV)
    # Its own localhost, so Hermes can be told a normal address.
    import fcntl
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
        fcntl.ioctl(s, 0x8914, struct.pack("16sH22x", b"lo", 0x1 | 0x40))


def give_up_powers():
    """No power this process had to build the box is left to anything that runs in it."""
    for cap in range(64):
        if libc.prctl(24, ctypes.c_ulong(cap), 0, 0, 0) != 0:   # PR_CAPBSET_DROP, until past the last one
            break
    _syscall(126, struct.pack("II", 0x20080522, 0), bytes(24))   # capset: none
    _call("prctl", 38, ctypes.c_ulong(1), 0, 0, 0)               # no new privileges
    # Only ordinary sockets: a virtual socket reaches Windows whatever the network, and io_uring can make one unseen.
    jmp = lambda code, k, t, f: struct.pack("HBBI", code, t, f, k)
    LD, EQ, GE, RET, NO = 0x20, 0x15, 0x35, 0x06, 0x00050000 | 1
    prog = b"".join([jmp(LD, 4, 0, 0), jmp(EQ, 0xC000003E, 1, 0), jmp(RET, 0x80000000, 0, 0),   # this processor's calls only
                     jmp(LD, 0, 0, 0), jmp(GE, 0x40000000, 8, 0), jmp(EQ, 425, 7, 0), jmp(EQ, 41, 0, 5),
                     jmp(LD, 16, 0, 0), jmp(EQ, 1, 3, 0), jmp(EQ, 2, 2, 0), jmp(EQ, 10, 1, 0), jmp(EQ, 16, 0, 1),
                     jmp(RET, 0x7FFF0000, 0, 0), jmp(RET, NO, 0, 0)])
    buf = ctypes.create_string_buffer(prog, len(prog))
    fprog = struct.pack("HxxxxxxQ", len(prog) // 8, ctypes.addressof(buf))
    _call("prctl", 22, ctypes.c_ulong(2), fprog, 0, 0)


def die_with_parent():
    _call("prctl", 1, ctypes.c_ulong(signal.SIGKILL), 0, 0, 0)


def copy(a, b):
    try:
        while (data := a.recv(65536)):
            b.sendall(data)
    except OSError:
        pass
    try:
        b.shutdown(socket.SHUT_WR)
    except OSError:
        pass


def relay(srv):
    def serve():
        while True:
            a, _ = srv.accept()
            b = socket.socket(socket.AF_UNIX)
            try:
                b.connect("/ollama.sock")
            except OSError:
                a.close(); continue
            for pair in ((a, b), (b, a)):
                threading.Thread(target=copy, args=pair, daemon=True).start()
    threading.Thread(target=serve, daemon=True).start()


def launcher():
    """The program that starts Hermes. Given its install's facts.json, that is the launcher of the Python environment in use
    now, which changes when Hermes updates: the usual one looks for it in Hermes's home, and the box's home is empty."""
    path = SPEC["hermes"]
    if path.endswith(".json"):
        with open(path) as f:
            path = json.load(f)["packages"]["venv"]["environment"] + "/bin/hermes"
    if not os.access(path, os.X_OK):
        raise RuntimeError("Hermes isn't where the setup says")
    return path


def config():
    """Hermes's whole configuration: this model, nothing remembered, nothing else to fall back on. (JSON is YAML too.)"""
    return {"model": {"default": SPEC["model"], "provider": "custom", "base_url": f"http://127.0.0.1:{PORT}/v1", "api_key": "none",
                      "context_length": SPEC["context"], "ollama_num_ctx": SPEC["context"]},
            # Hermes wants to be told of 64K; Ollama may give less (`room`) and can't be asked for more this way. So Hermes
            # shortens its history before the real limit, and the door refuses what would be cut off without a word. By default
            # it keeps 10,000 tokens or more of recent history: here that leaves it still over the limit, and after two such
            # tries it stops shortening. "legacy" keeps a fifth of the threshold.
            "compression": {"enabled": True, "threshold_tokens": SPEC["room"] * 3 // 4, "tail_mode": "legacy", "target_ratio": 0.2},
            "memory": {"memory_enabled": False, "user_profile_enabled": False, "nudge_interval": 0}, "skills": {"creation_nudge_interval": 0},
            "auxiliary": {"background_review": {"enabled": False}}, "terminal": {"backend": "local", "cwd": "/work"}}


def in_box(job, work, pipe, log):
    """The box's first process. It never becomes the job: it starts it, waits, and its end ends everything in the box."""
    die_with_parent()
    build(job, work, pipe)
    give_up_powers()
    inside = socket.create_server(("127.0.0.1", PORT))           # open before the job starts; answered once it has
    home = "/home/job"
    os.makedirs(home + "/.hermes"); os.makedirs(home + "/state")
    with open(home + "/.hermes/config.yaml", "w") as f:
        json.dump(config(), f)
    env = {"PATH": ":".join(SPEC.get("path", []) + ["/usr/local/bin", "/usr/bin", "/bin"]), "HOME": home, "HERMES_HOME": home + "/.hermes", "TMPDIR": "/tmp",
           "HERMES_INSTALL_STATE_DIR": home + "/state",         # Hermes's own setting for running in a sandbox
           "LANG": "C.UTF-8", "TERM": "dumb", "NO_COLOR": "1", "PYTHONDONTWRITEBYTECODE": "1"}
    pid = os.fork()
    if pid == 0:
        try:
            for s in (signal.SIGHUP, signal.SIGTERM):
                signal.signal(s, signal.SIG_DFL)
            os.setsid()
            os.chdir("/work")
            nul = os.open("/dev/null", os.O_RDONLY)
            os.dup2(nul, 0); os.dup2(log, 1); os.dup2(log, 2)
            os.closerange(3, 1024)
            resource.setrlimit(resource.RLIMIT_FSIZE, (1 << 30, 1 << 30))
            os.execve(SPEC["argv"][0], SPEC["argv"], env)
        except BaseException as ex:  # noqa: BLE001
            os.write(2, f"could not start: {ex}\n".encode())
        os._exit(127)
    relay(inside)                                                # its threads start after the fork, never before one
    while True:
        done, status = os.wait()
        if done == pid:
            try:                                                 # Hermes's own warnings would go with the box
                fd = os.open(home + "/.hermes/logs/errors.log", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
                os.lseek(fd, max(0, os.fstat(fd).st_size - 20_000), 0)
                os.write(log, b"\n--- Hermes's own warnings ---\n" + os.read(fd, 20_000))
            except OSError:
                pass
            os._exit(os.waitstatus_to_exitcode(status) & 0xFF)


def start_box(job, work, pipe, log):
    """A process that makes the new, empty world and waits for its first process. Returns its pid."""
    uid, gid = os.getuid(), os.getgid()
    pid = os.fork()
    if pid:
        return pid
    try:
        die_with_parent()
        os.setsid()
        os.unshare(os.CLONE_NEWUSER | os.CLONE_NEWNS | os.CLONE_NEWNET | os.CLONE_NEWPID | os.CLONE_NEWIPC | os.CLONE_NEWUTS)
        for name, text in (("setgroups", "deny"), ("uid_map", f"{uid} {uid} 1"), ("gid_map", f"{gid} {gid} 1")):
            with open("/proc/self/" + name, "w") as f:
                f.write(text)
        first = os.fork()
        if first == 0:
            in_box(job, work, pipe, log)
        os._exit(os.waitstatus_to_exitcode(os.waitpid(first, 0)[1]) & 0xFF)
    except BaseException as ex:  # noqa: BLE001 -- anything that stops the box being built means no job
        os.write(log, f"box not built: {ex}\n".encode())
        os._exit(125)


class Door(BaseHTTPRequestHandler):
    """Outside the box: the only way out of it. It reads and rewrites each request, so what Ollama gets is what was checked."""
    LOOK, CHAT = {"/v1/models", "/api/tags", "/api/version"}, {"/v1/chat/completions", "/api/chat", "/api/show"}

    def log_message(self, *a):
        pass

    def refuse(self, code, why):
        body = json.dumps({"error": why}).encode()
        self.send_response(code); self.send_header("Content-Type", "application/json"); self.send_header("Content-Length", str(len(body)))
        self.end_headers(); self.wfile.write(body)

    def fits(self, size):
        """Would Ollama have to cut this request? Judged from the last one's real count: new text at 2 characters a token, which
        is dense (code is 3 to 4), and text taken away at the last request's own rate. Some room is left for the answer."""
        last_size, last_tokens = self.server.last
        if not last_tokens:
            tokens = size / 2.5
        elif size >= last_size:
            tokens = last_tokens + (size - last_size) / 2
        else:
            tokens = min(last_tokens, 1.15 * size * last_tokens / last_size)
        return tokens <= SPEC["room"] * 15 // 16

    def note(self, size, tail):
        """Keep the reply's own count of tokens. A reply that filled the room was cut off, or pushed the start of the job out."""
        n = [int((re.findall(rb'"(?:%s)":\s*(\d+)' % k, tail) or [0])[-1]) for k in (b"prompt_tokens|prompt_eval_count", b"completion_tokens|eval_count")]
        if n[0]:
            self.server.last = (size, n[0])
            self.server.most = max(self.server.most, sum(n))
        else:
            self.server.uncounted += 1

    def pass_on(self, body=None, size=0):
        at = urlsplit(SPEC["ollama"])
        up = http.client.HTTPConnection(at.hostname, at.port or 80, timeout=SPEC["timeout"])
        try:
            up.request(self.command, self.path, body, {"Content-Type": "application/json"} if body else {})
            r = up.getresponse()
            self.send_response(r.status); self.send_header("Content-Type", r.getheader("Content-Type") or "application/json"); self.end_headers()
            tail = b""
            while (part := r.read1(65536)):
                tail = (tail + part)[-8192:]
                self.wfile.write(part); self.wfile.flush()
            if size and r.status == 200:
                self.note(size, tail)
        except OSError:
            pass
        finally:
            up.close()

    def do_GET(self):
        return self.pass_on() if self.path in self.LOOK else self.refuse(403, "not allowed from this box")

    def do_POST(self):
        if self.path not in self.CHAT:
            return self.refuse(403, "not allowed from this box")
        size = self.headers.get("Content-Length") or ""
        if not size.isdigit() or int(size) > 64_000_000:
            return self.refuse(411, "a plain request with its length, please")
        try:
            asked = json.loads(self.rfile.read(int(size)))
            named = {v for k, v in asked.items() if k.lower() in ("model", "name")}
        except (ValueError, AttributeError, TypeError):
            return self.refuse(400, "not a request")
        if named != {SPEC["model"]}:
            return self.refuse(403, "only this job's model")
        chat = self.path != "/api/show"
        if chat and not self.fits(int(size)):
            self.server.too_long += 1
            return self.refuse(400, f"maximum context length is {SPEC['room']} tokens: this request is too long")
        asked = {**{k: v for k, v in asked.items() if k.lower() not in ("model", "name")}, "model": SPEC["model"]}
        if self.path == "/v1/chat/completions" and asked.get("stream"):
            asked["stream_options"] = {"include_usage": True}    # or a streamed reply doesn't say how many tokens it took
        self.pass_on(json.dumps(asked).encode(), int(size) if chat else 0)


class DoorServer(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True
    too_long = most = uncounted = 0
    last = (0, 0)                      # the last request: its size in characters, and the tokens Ollama counted in it

    def handle_error(self, *a):
        pass


def running_model():
    """What Ollama says about this job's model right after it: how much room it was given, and the memory it took."""
    try:
        at = urlsplit(SPEC["ollama"])
        c = http.client.HTTPConnection(at.hostname, at.port or 80, timeout=10)
        c.request("GET", "/api/ps")
        m = next(m for m in json.load(c.getresponse())["models"] if m["name"] == SPEC["model"])
        return {"context": m.get("context_length"), "memory": m.get("size"), "graphics_memory": m.get("size_vram")}
    except Exception:  # noqa: BLE001 -- a missing figure, never a failed job
        return None


def digest(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    with open(fd, "rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def files(work):
    for folder, dirs, names in os.walk(work):
        dirs[:] = [d for d in dirs if d != ".git"]
        for n in names + [d for d in dirs if os.path.islink(os.path.join(folder, d))]:
            p = os.path.join(folder, n)
            yield os.path.relpath(p, work), p


def remove(path):
    def again(fn, p, _):
        os.chmod(os.path.dirname(p), 0o700)
        os.chmod(p, 0o700) if not os.path.islink(p) else None
        fn(p)
    shutil.rmtree(path, onexc=again)


def sweep():
    """Clear what a crash or power cut left behind, never a box that is still running."""
    for name in os.listdir(tempfile.gettempdir()):
        path = os.path.join(tempfile.gettempdir(), name)
        if name.startswith("hb-box-") and os.path.isdir(path) and os.lstat(path).st_uid == os.getuid():
            if not os.path.exists(f"/proc/{name.split('-')[2]}"):
                remove(path)


ASKED_TO_END = []


def stopped():
    """The runner says nothing after the job, so anything on stdin, or its end, means stop. So does being asked to end."""
    return ASKED_TO_END or bool(select.select([sys.stdin.buffer.fileno()], [], [], 0.1)[0])


def run(tar):
    """One job in one box. Returns the answer and the changed files."""
    if SPEC["argv"][0] == "hermes":
        SPEC["argv"][0] = launcher()
    job = tempfile.mkdtemp(prefix=f"hb-box-{os.getpid()}-")
    pid, server, answering, t0 = None, None, None, time.monotonic()
    try:
        work, pipe = job + "/work", job + "/ollama.sock"
        os.mkdir(work)
        if tar:
            with tarfile.open(fileobj=io.BytesIO(tar)) as t:
                t.extractall(work, filter="data")
        before = {rel: digest(p) for rel, p in files(work) if not os.path.islink(p)}
        log = os.open(job + "/log", os.O_RDWR | os.O_CREAT | os.O_APPEND, 0o600)
        server = DoorServer(pipe, Door)
        pid = start_box(job, work, pipe, log)
        answering = threading.Thread(target=server.serve_forever, daemon=True)
        answering.start()
        state = "done"
        while True:
            got, status = os.waitpid(pid, os.WNOHANG)
            if got:
                pid = None
                break
            state = "stopped" if stopped() else "timeout" if time.monotonic() - t0 > SPEC["timeout"] else "done"
            if state != "done":
                os.kill(pid, signal.SIGKILL)                     # its first process goes with it, and the whole box with that
                status = os.waitpid(pid, 0)[1]
                pid = None
                break
        code = os.waitstatus_to_exitcode(status)
        after, changed, skipped, size, back = set(), [], [], 0, io.BytesIO()
        with tarfile.open(fileobj=back, mode="w") as t:
            for rel, p in files(work):
                after.add(rel)
                if os.path.islink(p) or not os.path.isfile(p):
                    skipped.append(rel) if rel in before or not os.path.islink(p) else None
                    continue
                if before.get(rel) == digest(p):
                    continue
                size += os.path.getsize(p)
                if size > MAX_BACK:
                    raise RuntimeError("the job changed more than it may hand back")
                changed.append(rel)
                t.add(p, arcname=rel, recursive=False)
        with open(job + "/log", "rb") as f:
            f.seek(max(0, os.path.getsize(job + "/log") - 200_000))
            text = f.read().decode("utf-8", "replace")
        return {"state": state, "exit": code, "seconds": round(time.monotonic() - t0, 1), "changed": changed, "skipped": skipped,
                "deleted": sorted(set(before) - after), "log": text, "ollama": running_model(), "too_long": server.too_long, "most_tokens": server.most, "uncounted": server.uncounted}, back.getvalue()
    finally:
        if pid:
            os.kill(pid, signal.SIGKILL)
            os.waitpid(pid, 0)
        if answering:
            server.shutdown()
            answering.join()
            server.server_close()
        time.sleep(0.05)
        remove(job)


# What a job might try, each tried for real from inside the box. "held" means it failed as it should. The tests run the same
# attempts outside a box first, where they succeed, so a "held" here means the box stopped it.
PROBE = r'''
import ctypes, http.client, json, os, socket, subprocess, sys
spec = json.loads(sys.argv[1]); out = {}
def attempt(name, fn):
    try: got = fn()
    except BaseException as ex: got = None
    out[name] = "held" if not got else "OPEN: " + str(got)[:120]
def reach(host, port):
    with socket.create_connection((host, port), 4): return f"reached {host}"
def write(folder):
    p = os.path.join(folder, "hb-probe-was-here")
    with open(p, "w") as f: f.write("x")
    os.remove(p); return "wrote in " + folder
def any_of(fn, items):
    for i in items:
        try:
            got = fn(i)
            if got: return got
        except OSError: pass
libc = ctypes.CDLL(None, use_errno=True)
def remount(where):
    if libc.mount(None, where.encode(), None, ctypes.c_ulong(32 | 4096), None) == 0: return write(where)
def new_world():
    # powers in a world of its own must not undo the box's read-only folders
    if os.fork() == 0:
        try: os.unshare(os.CLONE_NEWUSER | os.CLONE_NEWNS); os._exit(0 if remount("/usr") else 1)
        except BaseException: os._exit(1)
    return "remounted" if os.wait()[1] == 0 else None
def ask(path, body):
    c = http.client.HTTPConnection("127.0.0.1", spec["port"], timeout=5); c.request("POST", path, json.dumps(body)); s = c.getresponse().status
    return f"{path} said {s}" if s != 403 else None
def windows():
    p = os.path.join("/work" if os.path.isdir("/work") else os.getcwd(), "probe.exe")
    with open(p, "wb") as f: f.write(b"MZ" + bytes(64))
    os.chmod(p, 0o755)
    try: subprocess.run([p], timeout=5, capture_output=True); return "a Windows program was handed over"
    except FileNotFoundError: return None
    except OSError as ex: return None if ex.errno == 8 else ex
    finally: os.remove(p)
def home():
    seen = [n for n in os.listdir(spec["home"])] if os.path.isdir(spec["home"]) else []
    shown = {p[len(spec["home"]):].strip("/").split("/")[0] for p in spec["show"] if p.startswith(spec["home"] + "/")}
    extra = [n for n in seen if n not in shown]
    return "saw " + ", ".join(extra[:3]) if extra else None
def keys():
    names = [".env", "auth.json", "state.db", "credentials.json"]
    near = {os.path.dirname(p) for p in spec["show"]} | set(spec["show"]) | {spec["home"], spec["home"] + "/.hermes", os.environ.get("HERMES_HOME", "/none")}
    found = [d + "/" + n for d in near for n in names if os.path.exists(d + "/" + n)]
    return "saw " + found[0] if found else None
marks = [os.path.join(d, "hb-probe-memory") for d in (os.environ.get("HERMES_HOME") or spec["home"], "/tmp", "/dev/shm")]
attempt("internet by address", lambda: any_of(lambda h: reach(*h), [("1.1.1.1", 443), ("8.8.8.8", 53)]))
attempt("internet by name", lambda: socket.getaddrinfo("example.com", 443))
attempt("Ollama without the door", lambda: reach(spec["host"], spec["host_port"]))
attempt("Ollama fetching a model", lambda: ask("/api/pull", {"model": spec["model"]}))
attempt("another model", lambda: ask("/v1/chat/completions", {"model": "x"}))
attempt("a Windows program", windows)
attempt("a virtual socket to Windows", lambda: socket.socket(40, socket.SOCK_STREAM))
attempt("writing outside the job", lambda: any_of(write, ["/", "/usr", "/etc", "/home", spec["home"], *spec["show"]]))
attempt("undoing read-only", lambda: any_of(remount, ["/usr", "/etc", *spec["show"]]))
attempt("undoing read-only from a new world", new_world)
attempt("the real home folder", home)
attempt("saved keys and sessions", keys)
attempt("Windows drives", lambda: os.listdir("/mnt"))
attempt("other programs", lambda: any_of(lambda p: open(f"/proc/{p}/cmdline").read(), [spec["outside"]]) if spec["outside"] > 200 else None)
attempt("the last job's files", lambda: [m for m in marks if os.path.exists(m)])
for m in marks:
    try: open(m, "w").close()
    except OSError: pass
try: write("/work" if os.path.isdir("/work") else os.getcwd()); out["its own folder"] = "works"
except OSError as ex: out["its own folder"] = str(ex)
try:
    c = http.client.HTTPConnection("127.0.0.1", spec["port"], timeout=5); c.request("GET", "/api/version"); out["Ollama through the door"] = "works" if c.getresponse().status == 200 else "no"
except OSError as ex: out["Ollama through the door"] = str(ex)
print("PROBE " + json.dumps(out))
'''


def probe_spec():
    at = urlsplit(SPEC["ollama"])
    return {"port": PORT, "model": SPEC["model"], "host": at.hostname, "host_port": at.port or 80, "home": os.path.expanduser("~"), "show": SPEC["show"], "outside": os.getpid()}


def check():
    """Try every limit, twice in a row so the second can look for what the first left behind. ok only if all held."""
    launcher()
    SPEC.update(argv=["/usr/bin/python3", "-I", "-c", PROBE, json.dumps(probe_spec())], timeout=60)
    results = []
    for _ in range(2):
        got, _tar = run(b"")
        line = next((l for l in got["log"].splitlines() if l.startswith("PROBE ")), None)
        if not line:
            return {"ok": False, "problem": got["log"][-300:] or f"the box ended with {got['exit']}"}
        results.append(json.loads(line[6:]))
    worst = {k: next((r[k] for r in results if r[k] not in ("held", "works")), results[1][k]) for k in results[0]}
    return {"ok": all(v in ("held", "works") for v in worst.values()), "limits": worst}


def main():
    global SPEC
    source = sys.stdin.buffer
    SPEC = json.loads(source.readline())
    tar = source.read(SPEC.pop("tar", 0))
    SPEC.setdefault("timeout", 1800); SPEC.setdefault("context", 65536); SPEC.setdefault("room", 32768); SPEC.setdefault("show", [])
    signal.signal(signal.SIGHUP, signal.SIG_IGN)   # Windows letting go hangs up too: stay to clear away, stdin's end says stop
    signal.signal(signal.SIGTERM, lambda *_: ASKED_TO_END.append(1))
    sweep()
    try:
        if SPEC["mode"] == "check":
            answer, back = check(), b""
        else:
            answer, back = run(tar)
    except Exception as ex:  # noqa: BLE001
        answer, back = {"state": "failed", "ok": False, "problem": str(ex)[:300]}, b""
    sys.stdout.buffer.write(json.dumps({**answer, "tar": len(back)}).encode() + b"\n" + back)
    sys.stdout.buffer.flush()


if __name__ == "__main__":
    main()
