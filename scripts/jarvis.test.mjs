import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

const REPO_ROOT = resolve(import.meta.dirname, '..');

function runPythonTest(script) {
  const out = execFileSync('python3', ['-c', script], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  });
  return JSON.parse(out.trim());
}

// The screen's server needs fastapi, which GitHub's test machine doesn't have: those tests say they were skipped.
const SCREEN_SKIP = (() => {
  try {
    execFileSync('python3', ['-c', 'import fastapi, httpx, yaml, uvicorn, multipart'], { stdio: 'ignore' });
    return false;
  } catch {
    return 'needs fastapi, httpx, pyyaml, uvicorn and python-multipart';
  }
})();

test('jarvis-guard brain_control: resolves Claude & Gemini, rejects unknown brains, preserves prefix', () => {
  const res = runPythonTest(`
import json, sys
sys.path.insert(0, "jarvis/plugins/jarvis-guard")
from brain_control import resolve_brain, parse_switch_intent, unknown_brain_refusal, ensure_brain_prefix

c = resolve_brain("claude")
g = resolve_brain("gemini-4-hydrogen")
bad = resolve_brain("gemini-99-madeup")
i1 = parse_switch_intent("Switch to Gemini and tell me what is waiting on me")
i2 = parse_switch_intent("Switch to BananaBrain")
i3 = parse_switch_intent("What is waiting on me?")
i4 = parse_switch_intent("Use the board tools to check STA-143")
i5 = parse_switch_intent("Switch to the Gemini brain")
i6 = parse_switch_intent("Switch to your Claude brain")
i7 = parse_switch_intent("Move to the next card")
i8 = parse_switch_intent("Switch to plain English")
i9 = parse_switch_intent("Switch to Astra")
i10 = parse_switch_intent("Move your brain to Gemini")
refusal = unknown_brain_refusal("BananaBrain", "Claude")
prefixed = ensure_brain_prefix("Your dog is Baxter.", "Gemini")
kept = ensure_brain_prefix("Gemini: Your dog is Baxter.", "Gemini")

print(json.dumps({
    "claude_provider": c.provider,
    "gemini_provider": g.provider,
    "bad": bad is None,
    "i1": [i1.requested, i1.brain.key if i1.brain else None, i1.trailing_text],
    "i2": [i2.requested, i2.brain is None, i2.raw_target],
    "i3": i3.requested,
    "i4": i4.requested,
    "i5": [i5.requested, i5.brain.key if i5.brain else None],
    "i6": [i6.requested, i6.brain.key if i6.brain else None],
    "i7": i7.requested,
    "i8": i8.requested,
    "i9": [i9.requested, i9.brain is None, i9.raw_target],
    "i10": [i10.requested, i10.brain.key if i10.brain else None],
    "refusal": refusal,
    "prefixed": prefixed,
    "kept": kept,
}))
`);

  assert.equal(res.claude_provider, 'claude-subscription-directsdk-experimental');
  assert.equal(res.gemini_provider, 'google-ai-ultra');
  assert.equal(res.bad, true);
  assert.deepEqual(res.i1, [true, 'gemini', 'tell me what is waiting on me']);
  assert.deepEqual(res.i2, [true, true, 'BananaBrain']);
  assert.equal(res.i3, false);
  assert.equal(res.i4, false);
  assert.deepEqual(res.i5, [true, 'gemini']);
  assert.deepEqual(res.i6, [true, 'claude']);
  assert.equal(res.i7, false);
  assert.equal(res.i8, false);
  assert.deepEqual(res.i9, [true, true, 'Astra']);
  assert.deepEqual(res.i10, [true, 'gemini']);
  assert.match(res.refusal, /Claude.*BananaBrain/);
  assert.equal(res.prefixed, 'Gemini: Your dog is Baxter.');
  assert.equal(res.kept, 'Gemini: Your dog is Baxter.');
});

test('jarvis-guard policy: allows read-only board/memory/todo/clarify/jarvis tools, blocks shell/file/write', () => {
  const res = runPythonTest(`
import json, sys
sys.path.insert(0, "jarvis/plugins/jarvis-guard")
from policy import check_tool_allowed

allowed = [check_tool_allowed(t)[0] for t in (
    "mcp__staple__list_cards", "mcp__staple__read_card", "mcp__staple__waiting_approvals",
    "memory", "todo", "clarify", "jarvis_usage_today", "jarvis_switch_brain", "jarvis_status"
)]
blocked = [check_tool_allowed(t)[0] for t in (
    "terminal", "execute_code", "read_file", "write_file", "browser_exec",
    "computer_use", "mcp__staple__create_card", "mcp__staple__update_card"
)]
print(json.dumps({"allowed": allowed, "blocked": blocked}))
`);

  assert.ok(res.allowed.every(Boolean));
  assert.ok(res.blocked.every((v) => v === false));
});

test('jarvis-guard usage_guard: tracks JSONL usage, refuses paid routes and caps', () => {
  const res = runPythonTest(`
import json, sys, tempfile, time
from pathlib import Path
sys.path.insert(0, "jarvis/plugins/jarvis-guard")
from usage_guard import append_usage_event, daily_usage, check_budget_and_route, utc_day_str

with tempfile.TemporaryDirectory() as d:
    td = Path(d)
    log = td / "usage.jsonl"
    today = utc_day_str()
    append_usage_event(log, {
        "ts": time.time(), "day_utc": today, "model": "claude-sonnet-5-5",
        "input_tokens": 1000, "cache_read_tokens": 9000, "cache_write_tokens": 500, "output_tokens": 200
    })
    summary = daily_usage(log, day=today)
    ok_sub, _ = check_budget_and_route(
        provider="claude-subscription-directsdk-experimental",
        model="claude-sonnet-5-5",
        summary=summary,
        daily_call_limit=5,
        daily_equiv_usd_limit=4.0,
    )
    ok_paid, paid_msg = check_budget_and_route(
        provider="openrouter",
        model="openai/gpt-5",
        summary=summary,
    )
    ok_cap, cap_msg = check_budget_and_route(
        provider="google-ai-ultra",
        model="gemini-4-hydrogen",
        summary=summary,
        daily_call_limit=1,
    )
    print(json.dumps({
        "calls": summary.calls,
        "equiv_gt_0": summary.equiv_usd > 0,
        "ok_sub": ok_sub,
        "ok_paid": ok_paid,
        "paid_msg": paid_msg,
        "ok_cap": ok_cap,
        "cap_msg": cap_msg,
    }))
`);

  assert.equal(res.calls, 1);
  assert.equal(res.equiv_gt_0, true);
  assert.equal(res.ok_sub, true);
  assert.equal(res.ok_paid, false);
  assert.match(res.paid_msg, /paid route/i);
  assert.equal(res.ok_cap, false);
  assert.match(res.cap_msg, /cap reached/i);
});

test('jarvis profile_config: enforces compaction, no fallback, disabled tools, aliases, and preserves secrets/endpoints', () => {
  const res = runPythonTest(`
import json, sys
sys.path.insert(0, "jarvis")
from profile_config import apply_jarvis_profile_settings

initial = {
    "mcp_servers": {"staple": {"url": "http://127.0.0.1:8461/mcp", "headers": {"Authorization": "Bearer \${STAPLE_READ_TOKEN}"}}},
    "tts": {"provider": "openai", "openai": {"base_url": "http://127.0.0.1:8463/v1", "voice": "jarvis"}},
    "fallback_providers": [{"provider": "openrouter", "model": "openai/gpt-5"}],
}
out = apply_jarvis_profile_settings(initial)
print(json.dumps({
    "fallback": out["fallback_providers"],
    "threshold_tokens": out["compression"]["threshold_tokens"],
    "auto_update": out["plugins"]["auto_update_check_hours"],
    "has_jarvis_guard": "jarvis-guard" in out["plugins"]["enabled"],
    "aliases": sorted(out["model_aliases"].keys()),
    "tool_search": out["tools"]["tool_search"]["enabled"],
    "staple_url": out["mcp_servers"]["staple"]["url"],
    "tts_voice": out["tts"]["openai"]["voice"],
    "terminal_disabled": "terminal" in out["agent"]["disabled_toolsets"],
    "bg_review": out["auxiliary"]["background_review"]["enabled"],
}))
`);

  assert.deepEqual(res.fallback, []);
  assert.equal(res.threshold_tokens, 40000);
  assert.equal(res.auto_update, 0);
  assert.equal(res.has_jarvis_guard, true);
  assert.deepEqual(res.aliases, ['claude', 'gemini', 'hydrogen', 'sonnet']);
  assert.equal(res.tool_search, 'off');
  assert.equal(res.staple_url, 'http://127.0.0.1:8461/mcp');
  assert.equal(res.tts_voice, 'jarvis');
  assert.equal(res.terminal_disabled, true);
  assert.equal(res.bg_review, false);
});

test('jarvis voice_client: splits complete spoken sentences cleanly', () => {
  const res = runPythonTest(`
import json, sys
sys.path.insert(0, "jarvis")
from voice_client import split_ready_sentences

ready, tail = split_ready_sentences("Claude: STA-143 is waiting on Stark. Next item is", min_len=12)
ready_end, tail_end = split_ready_sentences("Claude: Ready.", min_len=12)
ready_num, tail_num = split_ready_sentences("Version 1.", min_len=12)
print(json.dumps({"ready": ready, "tail": tail, "ready_end": ready_end, "tail_end": tail_end, "ready_num": ready_num, "tail_num": tail_num}))
`);
  assert.deepEqual(res.ready, ['Claude: STA-143 is waiting on Stark.']);
  assert.equal(res.tail, 'Next item is');
  assert.deepEqual(res.ready_end, ['Claude: Ready.']);
  assert.equal(res.tail_end, '');
  assert.deepEqual(res.ready_num, []);
  assert.equal(res.tail_num, 'Version 1.');
});

test('jarvis voice_client: interrupt check fails when agent does not stop and passes only when both stop', () => {
  const res = runPythonTest(`
import json, sys, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
sys.path.insert(0, "jarvis")
import voice_client

class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args): pass
    def do_POST(self):
        self.rfile.read(int(self.headers.get("Content-Length", "0")))
        self.send_response(200)
        self.send_header("Content-Type", "application/octet-stream")
        self.end_headers()
        for _ in range(10):
            try:
                self.wfile.write(b"\\x00" * 4096)
                self.wfile.flush()
                time.sleep(0.05)
            except OSError:
                break

srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
t = threading.Thread(target=srv.serve_forever, daemon=True)
t.start()
base = f"http://127.0.0.1:{srv.server_port}/v1"

class BrokenAgent:
    provider = "p"
    model = "m"
    def interrupt(self, reason=""): pass
    def run_conversation(self, msg, conversation_history=None, stream_callback=None):
        for s in ("First sentence here. ", "Second sentence here. ", "Third sentence here."):
            stream_callback(s)
            time.sleep(0.08)
        return {"final_response": "First sentence here. Second sentence here. Third sentence here.", "interrupted": False}

class StoppingAgent:
    provider = "p"
    model = "m"
    def __init__(self): self.ev = threading.Event()
    def interrupt(self, reason=""): self.ev.set()
    def run_conversation(self, msg, conversation_history=None, stream_callback=None):
        stream_callback("First sentence here. ")
        stopped = self.ev.wait(timeout=1.0)
        return {"final_response": "First sentence here.", "interrupted": bool(stopped)}

try:
    m_broken = voice_client.run_spoken_turn(
        BrokenAgent(), "x.wav",
        transcribe_fn=lambda p: {"success": True, "transcript": "tell a story"},
        tts_base_url=base, interrupt_after_first_audio=True,
    )
    m_ok = voice_client.run_spoken_turn(
        StoppingAgent(), "x.wav",
        transcribe_fn=lambda p: {"success": True, "transcript": "tell a story"},
        tts_base_url=base, interrupt_after_first_audio=True,
    )
finally:
    srv.shutdown()

print(json.dumps({
    "broken": [m_broken.interrupted, m_broken.agent_stopped, m_broken.tts_stopped],
    "ok": [m_ok.interrupted, m_ok.agent_stopped, m_ok.tts_stopped],
}))
`);
  assert.deepEqual(res.broken, [false, false, true]);
  assert.deepEqual(res.ok, [true, true, true]);
});

test('jarvis-guard brain_control: ignores Use STA-143 and Switch to my notes in the Brain', () => {
  const res = runPythonTest(`
import json, sys
sys.path.insert(0, "jarvis/plugins/jarvis-guard")
from brain_control import parse_switch_intent

i_card = parse_switch_intent("Use STA-143")
i_notes = parse_switch_intent("Switch to my notes in the Brain")
i_gem = parse_switch_intent("Switch to the Gemini brain")
print(json.dumps({
    "card": i_card.requested,
    "notes": i_notes.requested,
    "gem": [i_gem.requested, i_gem.brain.key if i_gem.brain else None],
}))
`);
  assert.equal(res.card, false);
  assert.equal(res.notes, false);
  assert.deepEqual(res.gem, [true, 'gemini']);
});

test('jarvis-guard character: dials, serious mode, honesty fixed, and non-repeating fresh lines', () => {
  const res = runPythonTest(`
import json, sys, tempfile
from pathlib import Path
sys.path.insert(0, "jarvis/plugins/jarvis-guard")
from character import (
    build_character_directive, is_serious_context, load_character_state,
    parse_dial_command, pick_fresh_line, set_dial
)

with tempfile.TemporaryDirectory() as d:
    p = Path(d) / "dials.json"
    ok_h, d1, _ = set_dial(p, "humour", 120)
    ok_hon, _, hon_msg = set_dial(p, "honesty", 10)
    parsed = parse_dial_command("Set bluntness to 85")
    ser1 = is_serious_context("I got bad news about the hospital invoice")
    ser2 = is_serious_context("What cards are in review?")
    l1 = pick_fresh_line(p)
    l2 = pick_fresh_line(p)
    directive_ser = build_character_directive(d1, serious=True, fresh_line=l1)
    print(json.dumps({
        "ok_h": ok_h, "humour": d1["humour"],
        "ok_hon": ok_hon, "hon_msg": hon_msg,
        "parsed": list(parsed) if parsed else None,
        "ser1": ser1, "ser2": ser2,
        "distinct_lines": l1 != l2,
        "directive_ser": directive_ser,
    }))
`);
  assert.equal(res.ok_h, true);
  assert.equal(res.humour, 100);
  assert.equal(res.ok_hon, false);
  assert.equal(res.hon_msg.includes('honesty'), true);
  assert.deepEqual(res.parsed, ['bluntness', 85]);
  assert.equal(res.ser1, true);
  assert.equal(res.ser2, false);
  assert.equal(res.distinct_lines, true);
  assert.equal(res.directive_ser.includes('humour=0/100 (SERIOUS MODE ON: zero jokes)'), true);
});

test('jarvis gui: private bind enforcement, zero external URLs, state/board/dial endpoints', { skip: SCREEN_SKIP }, () => {
  const res = runPythonTest(`
import json, sys, tempfile
from pathlib import Path
from fastapi.testclient import TestClient
sys.path.insert(0, "jarvis")
from gui.server import create_app, is_private_bind_host

html = Path("jarvis/gui/index.html").read_text(encoding="utf-8")
import re
ext_urls = [u for u in re.findall(r'''https?://[^\\s"'<>]+''', html) if u != "http://www.w3.org/2000/svg"]

with tempfile.TemporaryDirectory() as d:
    td = Path(d)
    def fake_board(tool, args):
        if tool == "waiting_approvals": return []
        if tool == "list_cards": return [{"identifier": "STA-174", "title": "JARVIS GUI"}]
        if tool == "read_card": return {"identifier": args["card"], "title": "JARVIS GUI", "description": "Read-only test"}
        return {}

    app = create_app(hermes_home=td, board_caller=fake_board)
    client = TestClient(app)
    r_idx = client.get("/")
    r_state = client.get("/jarvis-api/state").json()
    r_dial = client.post("/jarvis-api/dials", json={"dial": "humour", "value": 55}).json()
    r_sw_bad = client.post("/jarvis-api/check-switch", json={"text": "Switch to Astra-9", "current": "Claude"}).json()
    r_sw_card = client.post("/jarvis-api/check-switch", json={"text": "Use STA-143", "current": "Claude"}).json()
    r_card = client.get("/jarvis-api/card/STA-174").json()
    r_brain = client.get("/jarvis-api/brain").json()
    print(json.dumps({
        "priv_loopback": is_private_bind_host("127.0.0.1"),
        "priv_tailnet": is_private_bind_host("100.88.12.34"),
        "priv_public": is_private_bind_host("0.0.0.0"),
        "ext_urls": ext_urls,
        "idx_ok": r_idx.status_code == 200 and "JARVIS" in r_idx.text,
        "voice": r_state["voice"],
        "dial_val": r_dial["dials"]["humour"],
        "sw_bad_allowed": r_sw_bad["allowed"],
        "sw_card_req": r_sw_card["switch_requested"],
        "card_id": r_card["card"]["identifier"],
        "brain_conn": r_brain["connected"],
        "brain_idx": r_brain["local_index"],
    }))
`);
  assert.equal(res.priv_loopback, true);
  assert.equal(res.priv_tailnet, true);
  assert.equal(res.priv_public, false);
  assert.deepEqual(res.ext_urls, []);
  assert.equal(res.idx_ok, true);
  assert.equal(res.voice, 'Jarvis Voice 1 (local)');
  assert.equal(res.dial_val, 55);
  assert.equal(res.sw_bad_allowed, false);
  assert.equal(res.sw_card_req, false);
  assert.equal(res.card_id, 'STA-174');
  assert.equal(res.brain_conn, false);
  assert.equal(res.brain_idx, false);
});

test('jarvis voice_client: spoken replies cap at ~15s + Shall I go on', () => {
  const res = runPythonTest(`
import json, sys, tempfile, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
sys.path.insert(0, "jarvis")
import voice_client

long_answer = (
    "Claude: STA-186 is about the weekly plan and is owned by Marley. "
    "STA-187 covers shared memory across Gen 3 agents and is owned by Pax. "
    "STA-188 tracks the Staple Brain work assigned to Keel. "
    "STA-117 holds the original Brain RAG card in progress. "
    "STA-133 and STA-116 are Android app items waiting in review."
)
spoken, rem = voice_client.summarize_for_speech(long_answer, max_sentences=3, max_chars=240)
short_spoken, short_rem = voice_client.summarize_for_speech("Claude: Nothing is waiting on you.", max_sentences=3, max_chars=240)

spoken_chunks = []
class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args): pass
    def do_POST(self):
        raw = self.rfile.read(int(self.headers.get("Content-Length", "0")))
        spoken_chunks.append(json.loads(raw.decode())["input"])
        self.send_response(200)
        self.send_header("Content-Type", "application/octet-stream")
        self.end_headers()
        self.wfile.write(b"\\x00" * 1024)

srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
threading.Thread(target=srv.serve_forever, daemon=True).start()
base = f"http://127.0.0.1:{srv.server_port}/v1"

class LongAgent:
    provider = "p"
    model = "m"
    def interrupt(self, reason=""): pass
    def run_conversation(self, msg, conversation_history=None, stream_callback=None):
        for part in [
            "Claude: STA-186 is owned by Marley. ",
            "STA-187 is owned by Pax. ",
            "STA-188 is owned by Keel. ",
            "STA-117 is owned by Marley too. ",
            "STA-133 is in review now. ",
        ]:
            stream_callback(part)
        return {"final_response": long_answer, "interrupted": False}

try:
    m = voice_client.run_spoken_turn(
        LongAgent(), "x.wav",
        transcribe_fn=lambda p: {"success": True, "transcript": "what is on the board"},
        tts_base_url=base,
    )
finally:
    srv.shutdown()

print(json.dumps({
    "spoken": spoken,
    "has_rem": bool(rem),
    "short_spoken": short_spoken,
    "short_rem": short_rem,
    "turn_has_more": m.has_more_spoken,
    "turn_full_kept": ("STA-133" in m.response_text),
    "tts_offered_go_on": ("Shall I go on?" in " ".join(spoken_chunks)),
    "tts_stopped_before_5th": ("STA-133" not in " ".join(spoken_chunks)),
}))
`);
  assert.equal(res.spoken.endsWith('Shall I go on?'), true);
  assert.equal(res.has_rem, true);
  assert.equal(res.short_spoken, 'Claude: Nothing is waiting on you.');
  assert.equal(res.short_rem, '');
  assert.equal(res.turn_has_more, true);
  assert.equal(res.turn_full_kept, true);
  assert.equal(res.tts_offered_go_on, true);
  assert.equal(res.tts_stopped_before_5th, true);
});

test('jarvis gui: 200-call daily limit + reset show plainly, and long answers are planned for short speech', { skip: SCREEN_SKIP }, () => {
  const res = runPythonTest(`
import json, sys, tempfile
from pathlib import Path
from fastapi.testclient import TestClient
sys.path.insert(0, "jarvis")
from gui.server import create_app

long_answer = "One card is waiting. Two are in review. Three are in progress. Four are in the backlog."
with tempfile.TemporaryDirectory() as d:
    td = Path(d)
    p = td / "plugin-data" / "jarvis-guard" / "usage.jsonl"
    p.parent.mkdir(parents=True, exist_ok=True)
    from datetime import datetime, timezone
    day = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    lines = [json.dumps({"day_utc": day, "model": "claude-sonnet-5-5", "input_tokens": 10, "output_tokens": 5}) for _ in range(200)]
    p.write_text("\\n".join(lines) + "\\n", encoding="utf-8")
    app = create_app(hermes_home=td)
    client = TestClient(app)
    st = client.get("/jarvis-api/state").json()
    plan = client.post("/jarvis-api/voice/tts-plan", json={"text": long_answer}).json()

print(json.dumps({
    "limit_reached": st["usage"]["limit_reached"],
    "limit_calls": st["usage"]["calls"],
    "limit_msg": st["usage"]["limit_message"],
    "reset_label": st["usage"]["reset_label"],
    "plan_has_more": plan["has_more"],
}))
`);
  assert.equal(res.limit_reached, true);
  assert.equal(res.limit_calls, 200);
  assert.equal(res.limit_msg.includes('200'), true);
  assert.equal(res.reset_label.includes('00:00 UTC'), true);
  assert.equal(res.plan_has_more, true);
});

test('jarvis-guard brain_control: "Switch brain to Gemini" still switches, and GPT-5 is refused, not read as a card', () => {
  const res = runPythonTest(`
import json, sys
sys.path.insert(0, "jarvis/plugins/jarvis-guard")
from brain_control import parse_switch_intent

def seen(text):
    i = parse_switch_intent(text)
    return [i.requested, i.brain.key if i.brain else None]
print(json.dumps([seen(t) for t in ["Switch brain to Gemini", "use GPT-5", "Switch to GPT-5", "switch model to gpt-5", "use sta-143", "Switch to STA-143"]]))
`);
  assert.deepEqual(res, [[true, 'gemini'], [true, null], [true, null], [true, null], [false, null], [false, null]]);
});
