"""Does POST /kill abort ONE job and leave the runner serving?

The defect this proves fixed: /kill used to write C:\\HB\\STOP and os._exit(0) the whole process. Aborting a
single job therefore killed the runner, left nothing listening on :8128, and left the scheduled task still
reporting State=Running -- a failure with no symptom until somebody noticed a dead port. Observed live on
2026-11-11 while stopping hb-FUS-168-b.

This runs a SECOND runner against a throwaway HB_HOME on a loopback port, so the live runner on
its own address and the real C:\\HB are never touched. The aider step is a stub that sleeps, so nothing
reaches the GPU.

  python -I -B test_kill_abort.py

Exit 0 if every assertion holds, 1 otherwise. Prints one line per check.
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
RUNNER = os.path.join(HERE, "hb_runner.py")
PORT = int(os.environ.get("HB_TEST_PORT", "8129"))
BASE = "http://127.0.0.1:%d" % PORT
KEY = "test-key-not-a-secret"

results = []


def check(name, ok, detail=""):
    results.append((name, ok, detail))
    print(("  PASS  " if ok else "  FAIL  ") + name + ((" -- " + str(detail)) if detail else ""))
    return ok


def req(path, method="GET", body=None, timeout=20, key=KEY):
    data = json.dumps(body).encode() if body is not None else None
    r = urllib.request.Request(BASE + path, data=data, method=method)
    r.add_header("X-Runner-Key", key)
    if data:
        r.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(r, timeout=timeout) as fh:
            return fh.status, json.loads(fh.read() or b"{}")
    except urllib.error.HTTPError as ex:
        try:
            return ex.code, json.loads(ex.read() or b"{}")
        except Exception:
            return ex.code, {}


def wait_for(predicate, timeout=60, interval=0.5):
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            if predicate():
                return True
        except Exception:
            pass
        time.sleep(interval)
    return False


def make_bundle(root):
    """A one-commit repo on branch hb-base, bundled. No remote, no history."""
    repo = os.path.join(root, "repo")
    os.makedirs(repo)
    env = dict(os.environ, GIT_AUTHOR_NAME="t", GIT_AUTHOR_EMAIL="t@localhost",
               GIT_COMMITTER_NAME="t", GIT_COMMITTER_EMAIL="t@localhost")

    def g(*a):
        return subprocess.run(["git", "-C", repo, *a], capture_output=True, text=True, env=env, timeout=60)

    subprocess.run(["git", "init", "-q", "-b", "hb-base", repo], capture_output=True, timeout=60)
    with open(os.path.join(repo, "target.txt"), "w") as fh:
        fh.write("original\n")
    g("add", "-A")
    g("-c", "user.name=t", "-c", "user.email=t@localhost", "commit", "-q", "-m", "base")
    bundle = os.path.join(root, "dummy.bundle")
    g("bundle", "create", bundle, "hb-base")
    return bundle


def make_stub(root):
    """Stands in for aider: sleeps long enough that the abort lands mid-step."""
    stub = os.path.join(root, "aider_stub.py")
    with open(stub, "w") as fh:
        fh.write("import sys, time\nprint('stub aider started', flush=True)\ntime.sleep(600)\n")
    cmd = os.path.join(root, "aider_stub.cmd")
    with open(cmd, "w") as fh:
        fh.write('@echo off\r\n"%s" -I -B "%s" %%*\r\n' % (sys.executable, stub))
    return cmd


def main():
    root = tempfile.mkdtemp(prefix="hb-killtest-")
    hb_home = os.path.join(root, "HB")
    os.makedirs(os.path.join(hb_home, "jobs"))
    with open(os.path.join(hb_home, "runner.key"), "w") as fh:
        fh.write("HB_RUNNER_KEY=" + KEY + "\n")
    bundle = make_bundle(root)
    stub = make_stub(root)

    env = dict(os.environ, HB_HOME=hb_home, HB_PORT=str(PORT), HB_BIND_IP="127.0.0.1",
               HB_AIDER=stub, HB_TASK_NAME="HB-Test-Task-Does-Not-Exist")
    log = open(os.path.join(root, "runner.log"), "w")
    proc = subprocess.Popen([sys.executable, "-I", "-B", RUNNER], env=env, stdout=log,
                            stderr=subprocess.STDOUT, cwd=root)
    print("runner pid %d on %s, HB_HOME=%s" % (proc.pid, BASE, hb_home))
    try:
        print("\n1. runner comes up")
        up = wait_for(lambda: req("/health")[0] == 200, timeout=45)
        if not check("health answers before the kill", up):
            return 1

        print("\n2. a job is queued and starts running")
        code, out = req("/run", "POST", {
            "ticket": "killtest-1",
            "source": "file:///" + bundle.replace("\\", "/"),
            "base": "hb-base", "branch": "hb/killtest-1",
            "files": ["target.txt"], "out_of_scope": [],
            "goal": "this job exists only to be aborted",
            "test_cmd": "python -c pass",
        })
        check("POST /run accepted", code == 200 and out.get("state") in ("queued", "running"), out)
        running = wait_for(lambda: req("/health")[1].get("running") == "killtest-1", timeout=90)
        if not check("job reports as running", running):
            return 1

        print("\n3. POST /kill aborts the JOB")
        code, out = req("/kill", "POST", {"job": "killtest-1"})
        check("kill returns aborting, scope job", code == 200 and out.get("state") == "aborting"
              and out.get("scope") == "job", out)

        print("\n4. THE POINT OF THIS TEST: the runner is still serving")
        time.sleep(3)                                  # the old code exited one second after replying
        still_up = False
        for _ in range(3):
            if req("/health")[0] == 200:
                still_up = True
                break
            time.sleep(2)
        check("/health still answers after the kill", still_up)
        check("runner process is still alive", proc.poll() is None,
              "exit code %s" % proc.poll())
        check("no STOP file was written", not os.path.exists(os.path.join(hb_home, "STOP")))

        print("\n5. the job finalises as aborted, not as a failed patch")
        done = wait_for(lambda: req("/status/killtest-1")[1].get("state") not in ("running", "queued"),
                        timeout=60)
        state = req("/status/killtest-1")[1].get("state")
        check("job left the running state", done, state)
        check("job state is 'aborted'", state == "aborted", state)
        rpath = os.path.join(hb_home, "jobs", "killtest-1", "receipt.md")
        check("a receipt was still written", os.path.exists(rpath))
        if os.path.exists(rpath):
            txt = open(rpath, encoding="utf-8").read()
            check("receipt says aborted", "state: aborted" in txt)

        print("\n6. the runner still accepts work afterwards")
        check("/health reports idle", req("/health")[1].get("running") is None,
              req("/health")[1].get("running"))

        print("\n6b. a kill DURING the model step tree-kills the child (the path that matters)")
        # Case 3 above aborted during an early step, so the flag retired the job at a checkpoint and no
        # child was killed. This case waits until the stub is actually running before killing, which is
        # what happens when a real aider run is stopped -- and it is the branch that has to tree-kill,
        # because aider leaves children that outlive it.
        code, out = req("/run", "POST", {
            "ticket": "killtest-2",
            "source": "file:///" + bundle.replace("\\", "/"),
            "base": "hb-base", "branch": "hb/killtest-2",
            "files": ["target.txt"], "out_of_scope": [],
            "goal": "aborted mid-model-step",
            "test_cmd": "python -c pass",
        })
        check("second job accepted", code == 200, out)
        alog = os.path.join(hb_home, "jobs", "killtest-2", "aider.log")

        def stub_started():
            return os.path.exists(alog) and "stub aider started" in open(alog, errors="replace").read()

        started = wait_for(stub_started, timeout=120)
        if check("stub model step is actually running", started):
            code, out = req("/kill", "POST", {"job": "killtest-2"})
            check("kill reports the child tree was killed",
                  code == 200 and out.get("detail") == "child tree killed", out)
            time.sleep(3)
            check("/health answers after a mid-step kill", req("/health")[0] == 200)
            check("runner alive after a mid-step kill", proc.poll() is None)
            done2 = wait_for(
                lambda: req("/status/killtest-2")[1].get("state") not in ("running", "queued"),
                timeout=90)
            s2 = req("/status/killtest-2")[1].get("state")
            check("second job also finalises as aborted", done2 and s2 == "aborted", s2)
            check("runner is idle again", req("/health")[1].get("running") is None)

        print("\n7. a job-scope kill with nothing running is refused, not a service stop")
        code, out = req("/kill", "POST", {})
        check("returns 409 rather than stopping the runner", code == 409, out)
        check("/health STILL answers", req("/health")[0] == 200)
        check("runner STILL alive", proc.poll() is None)

        print("\n8. an explicit runner stop still works")
        code, out = req("/kill", "POST", {"scope": "runner"})
        check("kill scope runner returns stopping", code == 200 and out.get("state") == "stopping", out)
        gone = wait_for(lambda: proc.poll() is not None, timeout=30)
        check("runner process exited", gone, "poll=%s" % proc.poll())
    finally:
        if proc.poll() is None:
            try:
                subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"], capture_output=True,
                               timeout=30)
            except Exception:
                pass
        log.close()
        time.sleep(1)
        shutil.rmtree(root, ignore_errors=True)

    failed = [n for n, ok, _ in results if not ok]
    print("\n%d checks, %d passed, %d failed" % (len(results), len(results) - len(failed), len(failed)))
    for n in failed:
        print("  FAILED: " + n)
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
