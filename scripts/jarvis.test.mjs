import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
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
    execFileSync('python3', ['-c', 'import fastapi, httpx, yaml, uvicorn, multipart, websockets'], { stdio: 'ignore' });
    return false;
  } catch {
    return 'needs fastapi, httpx, pyyaml, uvicorn, python-multipart and websockets';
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

test('jarvis-guard policy: allows read-only board/memory/to-do list/clarify/jarvis tools, blocks shell/file/write', () => {
  const res = runPythonTest(`
import json, sys
sys.path.insert(0, "jarvis/plugins/jarvis-guard")
from policy import check_tool_allowed

allowed = [check_tool_allowed(t)[0] for t in (
    "mcp__staple__list_cards", "mcp__staple__read_card", "mcp__staple__waiting_approvals",
    "memory", "todo_list", "clarify", "jarvis_usage_today", "jarvis_switch_brain", "jarvis_status"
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

test('jarvis-guard policy: these are all the tools JARVIS may use, and any addition fails here (#429)', () => {
  const res = runPythonTest(`
import json, sys
sys.path.insert(0, "jarvis/plugins/jarvis-guard")
from policy import ALLOWED_TOOLS
print(json.dumps(sorted(ALLOWED_TOOLS)))
`);

  assert.deepEqual(res, [
    'clarify',
    'jarvis_dials',
    'jarvis_status',
    'jarvis_switch_brain',
    'jarvis_usage_today',
    'mcp__staple__list_cards',
    'mcp__staple__read_card',
    'mcp__staple__sitrep',
    'mcp__staple__waiting_approvals',
    'mcp__staple__waiting_questions',
    'mcp__staple_brain__ask',
    'mcp__warwick_brain__ask',
    'memory',
    'todo_list',   // the name Hermes gives its to-do tool; the tool group is still called todo
  ]);
});

test('jarvis-guard thread_recall: finds what shortening took out of this chat, the last word wins, and no other chat is read (#321)', () => {
  const res = runPythonTest(`
import json, sqlite3, sys, tempfile, types
from pathlib import Path
sys.path.insert(0, "jarvis/plugins/jarvis-guard")
# Hermes isn't on GitHub's test machine: these stand in for its two helpers.
agent = types.ModuleType("agent"); cc = types.ModuleType("agent.context_compressor")
cc._redact_compaction_text = lambda text: text.replace("sk-made-up", "[hidden]")
cc._synthetic_user_row = lambda text: False
sys.modules["agent"] = agent; sys.modules["agent.context_compressor"] = cc
import thread_recall
from thread_recall import recall

# The time limit is for the live screen; a slow test machine must not fail this.
thread_recall.time = types.SimpleNamespace(monotonic=lambda: 0.0)

def ask(question, rows, sid="a", profile="jarvis"):
    with tempfile.TemporaryDirectory() as d:
        home = Path(d) / "jarvis"; home.mkdir()
        c = sqlite3.connect(home / "state.db")
        c.executescript("""create table sessions(id text primary key, profile_name text, archived int, rewind_count int);
        create table messages(id integer primary key, session_id text, content text, role text, active int, compacted int, _compressed_summary int, display_kind text);""")
        c.executemany("insert into sessions values (?,?,0,0)", [("a", profile), ("b", "jarvis")])
        for text, in_view, session in rows:
            c.execute("insert into messages values (NULL,?,?,'user',?,?,0,NULL)", (session, text, int(in_view), int(not in_view)))
        c.commit(); c.close()
        return recall(home, sid, question)

OLD, VIEW = False, True
bus = "When does the hired minibus leave?"
first = ("The hired minibus leaves at 17:35.", OLD, "a")
chatter = ["The parish clerk measured", "The allotment group moved", "The committee painted", "A neighbour tidied", "The school borrowed"]
out = {
    "found": ask(bus, [first]),
    "in_view_only": ask(bus, [(first[0], VIEW, "a")]),
    "other_chat": ask(bus, [(first[0], OLD, "b")]),
    "other_profile": ask(bus, [first], profile="stark"),
    "never_said": ask("Where is the lunar atlas?", [first]),
    "correction": ask(bus, [first, ("Correction: the hired minibus leaves at 18:10.", OLD, "a")]),
    "correction_in_view": ask(bus, [first, ("Correction: the hired minibus leaves at 18:10.", VIEW, "a")]),
    "ordinary_words": ask(bus, [first, ("The hired minibus now leaves at 18:10.", OLD, "a")]),
    "changed_in_view": ask("How much is the band paid?", [("The band is paid 240 pounds.", OLD, "a"), ("The band gets 300 pounds now.", VIEW, "a")]),
    "older_in_view": ask(bus, [("The hired minibus is blue.", VIEW, "a"), first]),
    "re_inserted_first": ask(bus, [("The hired minibus leaves at 16:00.", OLD, "a"), ("The hired minibus now leaves at 17:35.", OLD, "a"), ("The hired minibus leaves at 16:00.", VIEW, "a")]),
    "re_inserted_final": ask(bus, [("The hired minibus was rescheduled to 16:00.", OLD, "a"), ("The hired minibus now leaves at 17:35.", OLD, "a"), ("The hired minibus was rescheduled to 16:00.", VIEW, "a")]),
    "passing_mention": ask(bus, [first, ("The hired minibus needs a wash.", VIEW, "a")]),
    "do_not_forget": ask(bus, [first, ("Do not forget the hired minibus is blue.", OLD, "a")]),
    "withdrawn": ask("Who runs the tombola stall?", [("Mr Quill runs the tombola stall.", OLD, "a"), ("Forget what I said about the tombola stall, nobody runs it.", OLD, "a")]),
    "withdrawn_plural": ask("Who runs the tombola stall?", [("Mr Quill runs the tombola stall.", OLD, "a"), ("Forget what I said about the tombola stalls, nobody is running them.", OLD, "a")]),
    "withdrawn_minibuses": ask("When does the minibus leave?", [("The minibus leaves at 17:35.", OLD, "a"), ("Forget what I said about the minibuses.", OLD, "a")]),
    "withdrawn_other_plurals": [ask(f"Who paints the {one}?", [(f"Mr Quill paints the {one}.", OLD, "a"), (f"Forget what I said about the {many}.", OLD, "a")])
        for one, many in [("house", "houses"), ("case", "cases"), ("box", "boxes"), ("bench", "benches"), ("bus", "buses"), ("lorry", "lorries"), ("glass", "glasses")]],
    "other_topic_withdrawn": ask(bus, [first, ("Forget what I said about when the hired van leaves.", OLD, "a")]),
    "withdrawn_crowded": ask(bus, [first, ("Forget what I said about the minibuses.", OLD, "a"), ("Forget what I said about when the hired van leaves.", OLD, "a")]
        + [(f"The hired minibus {w}.", OLD, "a") for w in ("has blue seats", "was washed", "is noisy", "smells of oil", "has a radio", "needs fuel")]),
    "redacted": ask(bus, [("Key sk-made-up. " + first[0], OLD, "a")]),
    # Shaped like the chat that failed on the Beast: later chatter shares as many of the question's words as the answer does.
    "other_topic_corrected": ask(bus, [first, ("Correction: the hired van leaves at noon.", OLD, "a")]),
    "crowded_same_words": ask("What time is the hired minibus?", [first] + [(f"The hired minibus {w}.", OLD, "a") for w in ("has blue seats", "was washed", "is noisy", "smells of oil")]),
    "far_back": ask(bus, [first] + [(f"Note {i} about the garden.", OLD, "a") for i in range(200)]),
    "short_title": ask("Who runs the tombola stall?", [("Notes for today. Mr. Quill runs the tombola stall. Thanks.", OLD, "a")]),
    "crowded_rare_word": ask("Which tent holds the tombola stall?", [("The tombola is in the red tent.", OLD, "a")] + [(f"{who} the tombola stall.", OLD, "a") for who in chatter]),
    "crowded_marked": ask("Who is the judge?", [("Actually the judge is Mrs Okafor.", OLD, "a")] + [(f"The judge liked cake {n}.", OLD, "a") for n in ("one", "two", "three", "four")]),
    "plural": ask("Where does the minibus park?", [("The minibus parks behind the chapel.", OLD, "a")]),
    "crowded": ask("What time does the hired minibus leave?", [("The hired minibus leaves at 16:00 from Platform Six.", OLD, "a"), ("The hired minibus now leaves at 17:35 from Platform Six.", OLD, "a")]
        + [(f"{who} the minibus seats for the third time.", OLD, "a") for who in chatter] + [("My sister counted the minibus seats for the third time.", VIEW, "a")]),
    "crowded_change_in_view": ask("What time does the hired minibus leave?", [("The hired minibus leaves at 16:00 from Platform Six.", OLD, "a")]
        + [(f"{who} the minibus seats for the third time.", OLD, "a") for who in chatter] + [("The hired minibus now leaves at 17:35 from Platform Six.", VIEW, "a"), ("My sister counted the minibus seats for the third time.", VIEW, "a")]),
}
print(json.dumps(out))
`);
  const before = (text, a, b) => text.includes(a) && text.includes(b) && text.indexOf(a) < text.indexOf(b);

  assert.match(res.found, /17:35/);
  for (const k of ['in_view_only', 'other_chat', 'other_profile', 'never_said', 'correction_in_view', 'redacted']) assert.equal(res[k], '', k);
  assert.match(res.correction, /18:10/);
  assert.doesNotMatch(res.correction, /17:35/);
  assert.ok(before(res.ordinary_words, '17:35', '18:10'), res.ordinary_words);
  assert.ok(before(res.changed_in_view, '240', '300'), res.changed_in_view);
  assert.doesNotMatch(res.older_in_view, /blue/);   // said before the old line, so it isn't the later word
  assert.match(res.re_inserted_first, /17:35/);
  assert.doesNotMatch(res.re_inserted_first, /16:00/);
  assert.match(res.re_inserted_final, /17:35/);
  assert.doesNotMatch(res.re_inserted_final, /16:00/);
  assert.ok(before(res.passing_mention, '17:35', 'wash'), res.passing_mention);
  assert.match(res.do_not_forget, /17:35/);
  assert.match(res.withdrawn, /nobody runs it/);
  assert.doesNotMatch(res.withdrawn, /Mr Quill/);
  assert.ok(before(res.withdrawn_plural, 'Mr Quill', 'nobody is running them'), res.withdrawn_plural);
  assert.ok(before(res.withdrawn_minibuses, '17:35', 'minibuses'), res.withdrawn_minibuses);
  for (const said of res.withdrawn_other_plurals) assert.ok(before(said, 'Mr Quill', 'Forget what I said'), said);
  assert.match(res.other_topic_corrected, /17:35/);
  assert.match(res.other_topic_withdrawn, /17:35/);   // a withdrawal about the van doesn't hide the minibus
  assert.ok(before(res.withdrawn_crowded, '17:35', 'about the minibuses'), res.withdrawn_crowded);   // nor can chatter hide a withdrawal
  assert.match(res.far_back, /17:35/);
  assert.match(res.crowded_rare_word, /red tent/);
  assert.match(res.crowded_marked, /Mrs Okafor/);
  assert.match(res.plural, /behind the chapel/);
  assert.match(res.short_title, /"Mr\. Quill runs the tombola stall\."/);
  assert.match(res.crowded_same_words, /17:35/);
  assert.ok(before(res.crowded, '16:00', '17:35'), res.crowded);
  assert.ok(before(res.crowded_change_in_view, '16:00', '17:35'), res.crowded_change_in_view);
});

test('jarvis-guard: a question asked while switching brains is looked up without the switching words (#321)', () => {
  const res = runPythonTest(`
import importlib.util, json, sys, tempfile
from pathlib import Path
folder = Path("jarvis/plugins/jarvis-guard").resolve()
spec = importlib.util.spec_from_file_location("guard", folder / "__init__.py", submodule_search_locations=[str(folder)])
guard = importlib.util.module_from_spec(spec); sys.modules["guard"] = guard; spec.loader.exec_module(guard)
import guard.thread_recall as thread_recall

class Context:
    hooks = {}
    def get_config(self, key, default): return default
    def register_hook(self, key, fn, **kw): self.hooks[key] = fn
    def __getattr__(self, name): return lambda *a, **kw: None

asked = []
thread_recall.recall = lambda home, sid, question: asked.append(question) or ""
with tempfile.TemporaryDirectory() as d:
    guard._hermes_home = lambda: Path(d)
    guard._current_provider_and_model = lambda *a: ("claude-subscription-directsdk-experimental", "claude-sonnet-5-5")
    guard._switch_live_brain = lambda *a, **kw: (True, "")
    guard.register(Context())
    for text in ("Switch to Gemini and who is the plumber?", "Who is the plumber?"):
        Context.hooks["pre_llm_call"](session_id="a", user_message=text)
print(json.dumps(asked))
`);
  assert.deepEqual(res, ['who is the plumber?', 'Who is the plumber?']);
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
    (td / "config.yaml").write_text("webapp:\\n  public_url: https://beast.example.ts.net:8452\\n", encoding="utf-8")
    def fake_board(tool, args):
        if tool == "waiting_approvals": return []
        if tool == "list_cards": return [{"identifier": "STA-174", "title": "JARVIS GUI"}]
        if tool == "read_card": return {"identifier": args["card"], "title": "JARVIS GUI", "description": "Read-only test"}
        return {}

    app = create_app(hermes_home=td, board_caller=fake_board, auth_checker=lambda req: True)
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
    (td / "config.yaml").write_text("webapp:\\n  public_url: https://beast.example.ts.net:8452\\n", encoding="utf-8")
    p = td / "plugin-data" / "jarvis-guard" / "usage.jsonl"
    p.parent.mkdir(parents=True, exist_ok=True)
    from datetime import datetime, timezone
    day = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    lines = [json.dumps({"day_utc": day, "model": "claude-sonnet-5-5", "input_tokens": 10, "output_tokens": 5}) for _ in range(200)]
    p.write_text("\\n".join(lines) + "\\n", encoding="utf-8")
    app = create_app(hermes_home=td, auth_checker=lambda req: True)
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

test('jarvis character & speech: 12 fresh lines do not repeat and cap 13th; single huge sentence is capped cleanly', () => {
  const res = runPythonTest(`
import json, sys, tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path
sys.path.insert(0, "jarvis/plugins/jarvis-guard")
sys.path.insert(0, "jarvis")
from character import FRESH_LINES, pick_fresh_line
from voice_client import summarize_for_speech

with tempfile.TemporaryDirectory() as d:
    p = Path(d) / "dials.json"
    now = datetime.now(timezone.utc)   # saved lines only count on the real day, so a fixed date passes for one day only
    today, tomorrow = f"{now:%Y-%m-%d}", f"{now + timedelta(days=1):%Y-%m-%d}"
    lines = [pick_fresh_line(p, day=today) for _ in range(len(FRESH_LINES))]
    extra = pick_fresh_line(p, day=today)
    next_day = pick_fresh_line(p, day=tomorrow)

huge = " ".join(["word"] * 80) + "."
spoken, rem = summarize_for_speech(huge, max_sentences=3, max_chars=240)
print(json.dumps({
    "unique_count": len(set(lines)),
    "expected_count": len(FRESH_LINES),
    "extra_empty": extra == "",
    "next_day_ok": bool(next_day),
    "huge_spoken_len": len(spoken),
    "huge_go_on": spoken.endswith("Shall I go on?"),
    "huge_has_rem": bool(rem),
}))
`);
  assert.equal(res.unique_count, res.expected_count);
  assert.equal(res.extra_empty, true);
  assert.equal(res.next_day_ok, true);
  assert.equal(res.huge_spoken_len <= 265, true);
  assert.equal(res.huge_go_on, true);
  assert.equal(res.huge_has_rem, true);
});

test('jarvis gui: signed-out refused across page, WS, /api/, and /jarvis-api except health; state.db schema & errors surfaced', { skip: SCREEN_SKIP }, () => {
  const res = runPythonTest(`
import asyncio, json, sqlite3, sys, tempfile, threading
from pathlib import Path
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect
import websockets
sys.path.insert(0, "jarvis")
from gui.server import create_app

async def _echo_ws(ws):
    async for msg in ws:
        data = json.loads(msg)
        if data.get("method") == "session.create":
            await ws.send(json.dumps({"jsonrpc": "2.0", "id": data["id"], "result": {"session_id": "s-real-1"}}))
        elif data.get("method") == "prompt.submit":
            await ws.send(json.dumps({"jsonrpc": "2.0", "id": data["id"], "result": {"accepted": True}}))
            await ws.send(json.dumps({"jsonrpc": "2.0", "method": "event", "params": {
                "type": "message.complete", "session_id": "s-real-1",
                "payload": {"text": "Claude: Proxy OK."}
            }}))

port_holder = {}
ready_ev = threading.Event()
def run_ws_srv():
    async def runner():
        srv = await websockets.serve(_echo_ws, "127.0.0.1", 0, origins=["https://beast.example.ts.net:8452"])
        port_holder["port"] = srv.sockets[0].getsockname()[1]
        ready_ev.set()
        await asyncio.Future()
    asyncio.run(runner())

threading.Thread(target=run_ws_srv, daemon=True).start()
ready_ev.wait(timeout=5)
ws_base = f"ws://127.0.0.1:{port_holder['port']}"

with tempfile.TemporaryDirectory() as d:
    td = Path(d)
    (td / "config.yaml").write_text("webapp:\\n  public_url: https://beast.example.ts.net:8452\\n", encoding="utf-8")
    # Build a state.db matching real Hermes schema (no sessions.last_compacted_at!)
    db = td / "state.db"
    conn = sqlite3.connect(db)
    conn.execute("CREATE TABLE sessions (id TEXT, model TEXT, title TEXT, started_at REAL)")
    conn.execute("CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, timestamp REAL, token_count INTEGER, active INTEGER, compacted INTEGER, _compressed_summary TEXT)")
    conn.execute("INSERT INTO sessions VALUES ('s1', 'claude-sonnet-5-5', 'Test', 1700000000.0)")
    conn.execute("INSERT INTO messages VALUES (1, 's1', 'user', 'Check board', 1700000010.0, NULL, 1, 0, NULL)")
    conn.execute("INSERT INTO messages VALUES (2, 's1', 'assistant', 'Gemini: All clear.', 1700000020.0, NULL, 1, 0, NULL)")
    conn.execute("INSERT INTO messages VALUES (3, 's1', 'assistant', 'Earlier summary', 1700000005.0, 50, 0, 1, 'summary')")
    conn.commit()
    conn.close()

    app_out = create_app(
        hermes_home=td,
        ws_upstream_url=ws_base,
        auth_checker=lambda req: req.headers.get("authorization") == "Bearer valid-test-token",
    )
    client = TestClient(app_out)
    r_idx_out = client.get("/", follow_redirects=False)
    r_health_out = client.get("/jarvis-api/health")
    unauth_statuses = {
        "state": client.get("/jarvis-api/state").status_code,
        "dials": client.post("/jarvis-api/dials", json={"dial": "humour", "value": 50}).status_code,
        "check_switch": client.post("/jarvis-api/check-switch", json={"text": "hi"}).status_code,
        "board": client.get("/jarvis-api/board").status_code,
        "card": client.get("/jarvis-api/card/STA-174").status_code,
        "brain": client.get("/jarvis-api/brain").status_code,
        "stt": client.post("/jarvis-api/voice/stt").status_code,
        "tts_plan": client.post("/jarvis-api/voice/tts-plan", json={"text": "hi"}).status_code,
        "tts": client.post("/jarvis-api/voice/tts", json={"text": "hi"}).status_code,
        "api_sessions": client.get("/api/sessions").status_code,
        "api_ticket": client.post("/api/webapp/socket-ticket").status_code,
    }
    ws_out_code = None
    try:
        with client.websocket_connect("/api/ws?profile=jarvis"):
            pass
    except WebSocketDisconnect as exc:
        ws_out_code = exc.code

    hdrs = {"Authorization": "Bearer valid-test-token"}
    r_idx_in = client.get("/", headers=hdrs)
    st = client.get("/jarvis-api/state", headers=hdrs).json()

    ws_replies = []
    with client.websocket_connect("/api/ws?profile=jarvis", headers=hdrs) as ws:
        ws.send_text(json.dumps({"jsonrpc": "2.0", "id": 1, "method": "session.create", "params": {"profile": "jarvis"}}))
        ws_replies.append(json.loads(ws.receive_text()))
        ws.send_text(json.dumps({"jsonrpc": "2.0", "id": 2, "method": "prompt.submit", "params": {"session_id": "s-real-1", "text": "ping"}}))
        ws_replies.append(json.loads(ws.receive_text()))
        ws_replies.append(json.loads(ws.receive_text()))

    # Broken state.db -> surfaced cleanly via db_error, not silent empty chat
    db.write_text("not a sqlite database", encoding="utf-8")
    st_err = client.get("/jarvis-api/state", headers=hdrs).json()

html = Path("jarvis/gui/index.html").read_text(encoding="utf-8")
print(json.dumps({
    "idx_out_status": r_idx_out.status_code,
    "idx_out_loc": r_idx_out.headers.get("location", ""),
    "health_out_status": r_health_out.status_code,
    "health_has_thread": "thread" in r_health_out.json(),
    "unauth_statuses": unauth_statuses,
    "ws_out_code": ws_out_code,
    "idx_in_status": r_idx_in.status_code,
    "msg_count": len(st["thread"]["messages"]),
    "msg1_brain": st["thread"]["messages"][1].get("brain"),
    "last_shortened": st["usage"]["last_shortened"],
    "chat_tokens": st["usage"]["chat_tokens"],
    "db_error_nonempty": bool(st_err["thread"]["db_error"]),
    "ws_sess_id": ws_replies[0]["result"]["session_id"],
    "ws_event_text": ws_replies[2]["params"]["payload"]["text"],
    "html_calls_tts": "/jarvis-api/voice/tts" in html,
    "html_awaits_ws_open": "sock.onopen" in html and "session.create" in html,
    "html_shows_db_error": "th.db_error" in html,
}))
`);
  assert.equal(res.idx_out_status, 302);
  assert.equal(res.idx_out_loc, '/login?next=/');
  assert.equal(res.health_out_status, 200);
  assert.equal(res.health_has_thread, false);
  for (const [k, code] of Object.entries(res.unauth_statuses)) {
    assert.equal(code, 401, `expected 401 when signed out for ${k}, got ${code}`);
  }
  assert.equal(res.ws_out_code, 4401);
  assert.equal(res.idx_in_status, 200);
  assert.equal(res.msg_count, 2);
  assert.equal(res.msg1_brain, 'Gemini');
  assert.equal(res.last_shortened.endsWith('UTC'), true);
  assert.equal(res.chat_tokens, null);
  assert.equal(res.db_error_nonempty, true);
  assert.equal(res.ws_sess_id, 's-real-1');
  assert.equal(res.ws_event_text, 'Claude: Proxy OK.');
  assert.equal(res.html_calls_tts, true);
  assert.equal(res.html_awaits_ws_open, true);
  assert.equal(res.html_shows_db_error, true);
});

test('jarvis gui: two messages in a row keep liveSessionId apart from dbSessionId, shared desktop+phone thread, and Origin check', { skip: SCREEN_SKIP }, () => {
  const res = runPythonTest(`
import asyncio, json, sqlite3, sys, tempfile, threading
from pathlib import Path
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect
import websockets
sys.path.insert(0, "jarvis")
from gui.server import create_app

seen_submits = []
async def _echo_ws(ws):
    async for msg in ws:
        data = json.loads(msg)
        m = data.get("method")
        if m in ("session.create", "session.resume"):
            await ws.send(json.dumps({
                "jsonrpc": "2.0", "id": data["id"],
                "result": {"session_id": "gw-live-8a", "stored_session_id": "local-db-1"},
            }))
        elif m == "prompt.submit":
            p = data.get("params") or {}
            seen_submits.append({"session_id": p.get("session_id"), "text": p.get("text")})
            await ws.send(json.dumps({"jsonrpc": "2.0", "id": data["id"], "result": {"accepted": True}}))
            await ws.send(json.dumps({"jsonrpc": "2.0", "method": "event", "params": {
                "type": "message.complete", "session_id": p.get("session_id"),
                "payload": {"text": f"Claude: Echo {p.get('text')}"}
            }}))

port_holder = {}
ready_ev = threading.Event()
def run_ws_srv():
    async def runner():
        srv = await websockets.serve(_echo_ws, "127.0.0.1", 0, origins=["https://beast.example.ts.net:8452"])
        port_holder["port"] = srv.sockets[0].getsockname()[1]
        ready_ev.set()
        await asyncio.Future()
    asyncio.run(runner())

threading.Thread(target=run_ws_srv, daemon=True).start()
ready_ev.wait(timeout=5)
ws_base = f"ws://127.0.0.1:{port_holder['port']}"

with tempfile.TemporaryDirectory() as d:
    td = Path(d)
    (td / "config.yaml").write_text("webapp:\\n  public_url: https://beast.example.ts.net:8452\\n", encoding="utf-8")
    db = td / "state.db"
    conn = sqlite3.connect(db)
    conn.execute("CREATE TABLE sessions (id TEXT, model TEXT, title TEXT, started_at REAL)")
    conn.execute("CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, timestamp REAL, token_count INTEGER, active INTEGER, compacted INTEGER, _compressed_summary TEXT)")
    conn.execute("INSERT INTO sessions VALUES ('local-db-1', 'claude-sonnet-5-5', 'Shared', 1700000000.0)")
    conn.commit()
    conn.close()

    app = create_app(
        hermes_home=td,
        ws_upstream_url=ws_base,
        auth_checker=lambda req: True,
    )
    client = TestClient(app)

    # 1. Cross-origin POST & WS refused BEFORE rewrite
    bad_post_dial = client.post("/jarvis-api/dials", json={"dial": "humour", "value": 50}, headers={"Origin": "https://evil.example"}).status_code
    bad_post_api = client.post("/api/webapp/socket-ticket", headers={"Origin": "http://127.0.0.1:9999"}).status_code
    bad_post_login = client.post("/auth/password-login", headers={"Origin": "https://evil.example"}).status_code
    bad_ws_code = None
    try:
        with client.websocket_connect("/api/ws?profile=jarvis", headers={"Origin": "https://evil.example"}):
            pass
    except WebSocketDisconnect as exc:
        bad_ws_code = exc.code

    good_post_dial = client.post("/jarvis-api/dials", json={"dial": "humour", "value": 45}, headers={"Origin": "http://testserver"}).status_code

    # 2. Desktop + Phone open simultaneously; desktop sends 2 messages in a row -> phone sees both live
    same_hdrs = {"Origin": "http://testserver"}
    phone_events = []
    with client.websocket_connect("/api/ws?profile=jarvis", headers=same_hdrs) as desktop:
        with client.websocket_connect("/api/ws?profile=jarvis", headers=same_hdrs) as phone:
            desktop.send_text(json.dumps({"jsonrpc": "2.0", "id": 1, "method": "session.resume", "params": {"session_id": "local-db-1", "profile": "jarvis"}}))
            d_sess = json.loads(desktop.receive_text())
            phone.send_text(json.dumps({"jsonrpc": "2.0", "id": 1, "method": "session.resume", "params": {"session_id": "local-db-1", "profile": "jarvis"}}))
            p_sess = json.loads(phone.receive_text())

            # Turn 1 from desktop
            desktop.send_text(json.dumps({"jsonrpc": "2.0", "id": 2, "method": "prompt.submit", "params": {"session_id": d_sess["result"]["session_id"], "text": "first"}}))
            desktop.receive_text()
            d_evt1 = json.loads(desktop.receive_text())
            phone_events.append(json.loads(phone.receive_text()))
            phone_events.append(json.loads(phone.receive_text()))

            # Turn 2 from desktop (simulating state reload NOT touching liveSessionId)
            desktop.send_text(json.dumps({"jsonrpc": "2.0", "id": 3, "method": "prompt.submit", "params": {"session_id": d_sess["result"]["session_id"], "text": "second"}}))
            desktop.receive_text()
            d_evt2 = json.loads(desktop.receive_text())
            phone_events.append(json.loads(phone.receive_text()))
            phone_events.append(json.loads(phone.receive_text()))

html = Path("jarvis/gui/index.html").read_text(encoding="utf-8")
print(json.dumps({
    "bad_post_dial": bad_post_dial,
    "bad_post_api": bad_post_api,
    "bad_post_login": bad_post_login,
    "bad_ws_code": bad_ws_code,
    "good_post_dial": good_post_dial,
    "d_live_sid": d_sess["result"]["session_id"],
    "p_live_sid": p_sess["result"]["session_id"],
    "submits": seen_submits,
    "d_evt1": d_evt1["params"]["payload"]["text"],
    "d_evt2": d_evt2["params"]["payload"]["text"],
    "phone_evt_types": [e["params"]["type"] for e in phone_events],
    "phone_evt_texts": [e["params"]["payload"]["text"] for e in phone_events],
    "html_splits_session_ids": "dbSessionId" in html and "liveSessionId" in html and "refreshUsageOnly" in html,
}))
`);
  assert.equal(res.bad_post_dial, 403);
  assert.equal(res.bad_post_api, 403);
  assert.equal(res.bad_post_login, 403);
  assert.equal(res.bad_ws_code, 4403);
  assert.equal(res.good_post_dial, 200);
  assert.equal(res.d_live_sid, 'gw-live-8a');
  assert.equal(res.p_live_sid, 'gw-live-8a');
  assert.deepEqual(res.submits, [
    { session_id: 'gw-live-8a', text: 'first' },
    { session_id: 'gw-live-8a', text: 'second' },
  ]);
  assert.equal(res.d_evt1, 'Claude: Echo first');
  assert.equal(res.d_evt2, 'Claude: Echo second');
  assert.deepEqual(res.phone_evt_types, ['user.message', 'message.complete', 'user.message', 'message.complete']);
  assert.deepEqual(res.phone_evt_texts, ['first', 'Claude: Echo first', 'second', 'Claude: Echo second']);
  assert.equal(res.html_splits_session_ids, true);
});

test('jarvis-guard policy: allows mcp__staple_brain__ask and mcp__warwick_brain__ask question-only and blocks extra args or other brain tools', () => {
  const res = runPythonTest(`
import json, sys
from pathlib import Path
sys.path.insert(0, "jarvis/plugins/jarvis-guard")
from policy import check_tool_allowed

ok_q = check_tool_allowed("mcp__staple_brain__ask", {"question": "What did we decide about voice?"})
bad_extra = check_tool_allowed("mcp__staple_brain__ask", {"question": "hi", "write": True})
bad_empty = check_tool_allowed("mcp__staple_brain__ask", {"question": "  "})
bad_other = check_tool_allowed("mcp__staple_brain__ingest", {"text": "secret"})

w_ok_q = check_tool_allowed("mcp__warwick_brain__ask", {"question": "What notes did I save on solar?"})
w_bad_extra = check_tool_allowed("mcp__warwick_brain__ask", {"question": "hi", "write": True})
w_bad_empty = check_tool_allowed("mcp__warwick_brain__ask", {"question": "  "})
w_bad_other = check_tool_allowed("mcp__warwick_brain__write", {"text": "secret"})
persona_match = Path("jarvis/persona.md").read_text(encoding="utf-8") == Path("jarvis/plugins/jarvis-guard/persona.md").read_text(encoding="utf-8")

print(json.dumps({
    "ok_q": ok_q[0], "bad_extra": bad_extra[0], "bad_empty": bad_empty[0], "bad_other": bad_other[0],
    "w_ok_q": w_ok_q[0], "w_bad_extra": w_bad_extra[0], "w_bad_empty": w_bad_empty[0], "w_bad_other": w_bad_other[0],
    "persona_match": persona_match,
}))
`);
  assert.equal(res.ok_q, true);
  assert.equal(res.bad_extra, false);
  assert.equal(res.bad_empty, false);
  assert.equal(res.bad_other, false);
  assert.equal(res.w_ok_q, true);
  assert.equal(res.w_bad_extra, false);
  assert.equal(res.w_bad_empty, false);
  assert.equal(res.w_bad_other, false);
  assert.equal(res.persona_match, true);
});

test('jarvis gui: when Hermes restarts with desktop and phone open, both are dropped and the next message uses the new session', { skip: SCREEN_SKIP }, () => {
  const res = runPythonTest(`
import asyncio, json, sys, tempfile, threading
from pathlib import Path
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect
import websockets
sys.path.insert(0, "jarvis")
from gui.server import create_app

opened, submits, holder, ready = [], [], {}, threading.Event()
async def hermes(ws):
    opened.append(ws)
    sid = f"live-{len(opened)}"
    async for raw in ws:
        d = json.loads(raw)
        if d["method"] == "die":
            await ws.close()
            return
        if d["method"] == "prompt.submit":
            submits.append([sid, d["params"]["session_id"]])
        await ws.send(json.dumps({"jsonrpc": "2.0", "id": d["id"], "result": {"session_id": sid, "stored_session_id": "db-1"}}))

def serve():
    async def runner():
        srv = await websockets.serve(hermes, "127.0.0.1", 0, origins=["https://beast.example.ts.net:8452"])
        holder["port"] = srv.sockets[0].getsockname()[1]
        ready.set()
        await asyncio.Future()
    asyncio.run(runner())
threading.Thread(target=serve, daemon=True).start()
ready.wait(timeout=5)

def ask(ws, method, **params):
    ws.send_text(json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}))
    return json.loads(ws.receive_text())["result"]["session_id"]

def closed_with(ws):
    try:
        while True:
            ws.receive_text()
    except WebSocketDisconnect as exc:
        return exc.code

with tempfile.TemporaryDirectory() as d:
    (Path(d) / "config.yaml").write_text("webapp:\\n  public_url: https://beast.example.ts.net:8452\\n", encoding="utf-8")
    app = create_app(hermes_home=Path(d), ws_upstream_url=f"ws://127.0.0.1:{holder['port']}", auth_checker=lambda r: True)
    H, U = {"Origin": "http://testserver"}, "/api/ws?profile=jarvis"
    with TestClient(app) as client, client.websocket_connect(U, headers=H) as desktop:
        with client.websocket_connect(U, headers=H) as phone:
            before = [ask(desktop, "session.resume", session_id="db-1"), ask(phone, "session.resume", session_id="db-1")]
            desktop.send_text(json.dumps({"jsonrpc": "2.0", "id": 9, "method": "die", "params": {}}))
            codes = [closed_with(desktop), closed_with(phone)]
            with client.websocket_connect(U, headers=H) as again:
                after = ask(again, "session.resume", session_id="db-1")
                ask(again, "prompt.submit", session_id=after, text="still there?")
print(json.dumps({"before": before, "codes": codes, "after": after, "submits": submits}))
`);
  assert.deepEqual(res, { before: ['live-1', 'live-1'], codes: [1012, 1012], after: 'live-2', submits: [['live-2', 'live-2']] });
});

test('jarvis gui: Stop during an answer is not followed by that answer being read out, on either page', async () => {
  const html = (await import('node:fs')).readFileSync('jarvis/gui/index.html', 'utf8');
  const script = html.match(/<script>([\s\S]*)<\/script>/)[1];
  const tick = () => new Promise((r) => setTimeout(r, 20));
  const openPage = async () => {
    const els = {}, spoken = [], sent = [];
    const el = () => new Proxy({ classList: { add() {} }, dataset: {}, style: {} }, {
      get: (o, k) => (k in o ? o[k] : k === 'querySelectorAll' ? () => [] : k === 'querySelector' ? () => null : () => {}),
    });
    const $ = (id) => (els[id] ??= el());
    let sock;
    class WebSocket {
      static OPEN = 1;
      readyState = 1;
      constructor() { sock = this; setTimeout(() => this.onopen()); }
      send(raw) {
        const m = JSON.parse(raw);
        sent.push(m.method);
        setTimeout(() => this.onmessage({ data: JSON.stringify({ id: m.id, result: { session_id: 'live-1' } }) }));
      }
    }
    const fetch = async (url, opts) => {
      if (url.endsWith('/voice/tts')) spoken.push(JSON.parse(opts.body).text);
      return { ok: true, status: 200, headers: { get: () => 'false' }, text: async () => '', json: async () => ({ ticket: 't', thread: {} }) };
    };
    const document = { getElementById: $, createElement: el, createElementNS: el, body: el() };
    const window = { addEventListener() {}, innerWidth: 1200 };
    new Function('document', 'window', 'fetch', 'WebSocket', 'location', script)(document, window, fetch, WebSocket, { protocol: 'http:', host: 'x' });
    await tick();
    await tick();
    const event = async (type, payload = {}) => { sock.onmessage({ data: JSON.stringify({ method: 'event', params: { type, payload } }) }); await tick(); };
    return { spoken, sent, event, stop: async () => { await $('btnTalkStop').onclick(); await tick(); } };
  };
  const desktop = await openPage(), phone = await openPage();
  for (const p of [desktop, phone]) {
    await p.event('message.start');
    await p.event('message.delta', { text: 'Claude: A long ans' });
  }
  await desktop.stop();
  await phone.event('turn.stopped');
  for (const p of [desktop, phone]) await p.event('message.complete', { text: 'Claude: A long ans' });
  assert.equal(desktop.sent.includes('session.interrupt'), true);
  assert.deepEqual([desktop.spoken, phone.spoken], [[], []]);
  await desktop.event('message.start');
  await desktop.event('message.complete', { text: 'Claude: The next answer.' });
  assert.deepEqual(desktop.spoken, ['The next answer.']);   // JARVIS doesn't say which brain it is
});

test('jarvis gui: accepts >1MiB Hermes WS frames (max_size=None), refuses .. paths, non-blocking slow board, speaker-only TTS, and reconnect catch-up', { skip: SCREEN_SKIP }, () => {
  const res = runPythonTest(`
import asyncio, json, sys, tempfile, threading, time
from pathlib import Path
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect
import websockets
sys.path.insert(0, "jarvis")
from gui.server import create_app

huge_text = "A" * (1_500_000)

async def _upstream(ws):
    async for msg in ws:
        data = json.loads(msg)
        m = data.get("method")
        if m in ("session.create", "session.resume"):
            await ws.send(json.dumps({
                "jsonrpc": "2.0", "id": data["id"],
                "result": {"session_id": "live-1", "stored_session_id": "db-1", "history": huge_text},
            }))
        elif m == "prompt.submit":
            txt = (data.get("params") or {}).get("text", "")
            await ws.send(json.dumps({"jsonrpc": "2.0", "id": data["id"], "result": {"accepted": True}}))
            await ws.send(json.dumps({"jsonrpc": "2.0", "method": "event", "params": {
                "type": "message.complete", "session_id": "live-1",
                "payload": {"text": f"Claude: {txt}"}
            }}))

port_holder = {}
ready_ev = threading.Event()
def run_ws_srv():
    async def runner():
        srv = await websockets.serve(_upstream, "127.0.0.1", 0, max_size=None, origins=["https://beast.example.ts.net:8452"])
        port_holder["port"] = srv.sockets[0].getsockname()[1]
        ready_ev.set()
        await asyncio.Future()
    asyncio.run(runner())

threading.Thread(target=run_ws_srv, daemon=True).start()
ready_ev.wait(timeout=5)
ws_base = f"ws://127.0.0.1:{port_holder['port']}"

with tempfile.TemporaryDirectory() as d:
    td = Path(d)
    (td / "config.yaml").write_text("webapp:\\n  public_url: https://beast.example.ts.net:8452\\n", encoding="utf-8")
    def slow_board(tool, args):
        time.sleep(0.55)
        return []

    app = create_app(
        hermes_home=td,
        ws_upstream_url=ws_base,
        board_caller=slow_board,
        auth_checker=lambda req: True,
    )
    client = TestClient(app)

    # 3. Path traversal '..' refused (raw un-normalized ASGI path, single-encoded, double-encoded, backslash)
    async def _raw_dotdot_status(raw_p: str) -> int:
        statuses = []
        scope = {"type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": "GET", "scheme": "http", "path": raw_p, "raw_path": raw_p.encode("latin-1"), "query_string": b"", "headers": [(b"host", b"testserver")]}
        async def _recv(): return {"type": "http.request", "body": b"", "more_body": False}
        async def _send(msg):
            if msg["type"] == "http.response.start":
                statuses.append(msg["status"])
        await app(scope, _recv, _send)
        return statuses[0]

    dotdot_codes = {
        "raw": asyncio.run(_raw_dotdot_status("/api/../secret")),
        "enc1": client.get("/api/%2e%2e/secret").status_code,
        "enc2": client.get("/assets/%252e%252e/secret").status_code,
        "slash_mix": client.get("/auth/a/..%2fsecret").status_code,
        "backslash": client.get("/api/..%5csecret").status_code,
    }
    ws_dotdot = None
    try:
        with client.websocket_connect("/api/%2e%2e/ws"):
            pass
    except Exception:
        ws_dotdot = True

    # 2. Slow board call does NOT block WS chat or other routes
    board_res_holder = {}
    t_board = threading.Thread(target=lambda: board_res_holder.setdefault("status", client.get("/jarvis-api/board").status_code))
    t_board.start()
    time.sleep(0.05)
    t_chat0 = time.monotonic()

    # 1 & 4. >1MiB frame succeeds, and only asking device gets speak=True
    with client.websocket_connect("/api/ws?profile=jarvis") as desktop:
        with client.websocket_connect("/api/ws?profile=jarvis") as phone:
            desktop.send_text(json.dumps({"jsonrpc": "2.0", "id": 1, "method": "session.create", "params": {"profile": "jarvis"}}))
            d_init = json.loads(desktop.receive_text())
            chat_while_board_s = round(time.monotonic() - t_chat0, 3)

            phone.send_text(json.dumps({"jsonrpc": "2.0", "id": 1, "method": "session.create", "params": {"profile": "jarvis"}}))
            p_init = json.loads(phone.receive_text())
            phone_seq_before_sleep = p_init["result"]["seq"]

            desktop.send_text(json.dumps({"jsonrpc": "2.0", "id": 2, "method": "prompt.submit", "params": {"session_id": "live-1", "text": "hello"}}))
            desktop.receive_text()
            d_comp = json.loads(desktop.receive_text())
            p_user = json.loads(phone.receive_text())
            p_comp = json.loads(phone.receive_text())

        # 5. Phone disconnects (sleeps); Desktop sends another turn; Phone reconnects and catches up
        desktop.send_text(json.dumps({"jsonrpc": "2.0", "id": 3, "method": "prompt.submit", "params": {"session_id": "live-1", "text": "while sleeping"}}))
        desktop.receive_text()
        desktop.receive_text()
        last_seq_seen_by_phone = p_comp["params"]["seq"]

        with client.websocket_connect("/api/ws?profile=jarvis") as phone_woken:
            phone_woken.send_text(json.dumps({"jsonrpc": "2.0", "id": 1, "method": "session.resume", "params": {"session_id": "db-1", "after_seq": last_seq_seen_by_phone}}))
            woken_ack = json.loads(phone_woken.receive_text())
            missed_user = json.loads(phone_woken.receive_text())
            missed_comp = json.loads(phone_woken.receive_text())

    t_board.join(timeout=5)

print(json.dumps({
    "dotdot_codes": dotdot_codes,
    "ws_dotdot": ws_dotdot,
    "huge_history_len": len(d_init["result"]["history"]),
    "chat_while_board_s": chat_while_board_s,
    "board_status": board_res_holder.get("status"),
    "d_speak": d_comp["params"]["payload"].get("speak"),
    "p_speak": p_comp["params"]["payload"].get("speak"),
    "p_user_text": p_user["params"]["payload"]["text"],
    "missed_types": [missed_user["params"]["type"], missed_comp["params"]["type"]],
    "missed_texts": [missed_user["params"]["payload"]["text"], missed_comp["params"]["payload"]["text"]],
    "missed_speak": missed_comp["params"]["payload"].get("speak"),
}))
`);
  assert.deepEqual(res.dotdot_codes, { raw: 400, enc1: 400, enc2: 400, slash_mix: 400, backslash: 400 });
  assert.equal(res.ws_dotdot, true);
  assert.equal(res.huge_history_len, 1500000);
  assert.equal(res.chat_while_board_s < 0.35, true, `chat waited ${res.chat_while_board_s}s on slow board`);
  assert.equal(res.board_status, 200);
  assert.equal(res.d_speak, true);
  assert.equal(res.p_speak, false);
  assert.equal(res.p_user_text, 'hello');
  assert.deepEqual(res.missed_types, ['user.message', 'message.complete']);
  assert.deepEqual(res.missed_texts, ['while sleeping', 'Claude: while sleeping']);
  assert.equal(res.missed_speak, false);
});

test('jarvis gui: browser page skips TTS when speak=false and reconnects on drop/visibilitychange with after_seq', async () => {
  const html = (await import('node:fs')).readFileSync('jarvis/gui/index.html', 'utf8');
  const script = html.match(/<script>([\s\S]*)<\/script>/)[1];
  const tick = () => new Promise((r) => setTimeout(r, 25));

  const els = {}, spoken = [], resumeCalls = [];
  const docListeners = {};
  const el = () => new Proxy({ classList: { add() {} }, dataset: {}, style: {} }, {
    get: (o, k) => (k in o ? o[k] : k === 'querySelectorAll' ? () => [] : k === 'querySelector' ? () => null : () => {}),
  });
  const $ = (id) => (els[id] ??= el());

  const sockets = [];
  class WebSocket {
    static OPEN = 1;
    readyState = 1;
    constructor() {
      sockets.push(this);
      setTimeout(() => this.onopen && this.onopen(), 5);
    }
    send(raw) {
      const m = JSON.parse(raw);
      if (m.method === 'session.create' || m.method === 'session.resume') {
        resumeCalls.push({ method: m.method, after_seq: m.params?.after_seq });
      }
      setTimeout(() => {
        this.onmessage && this.onmessage({ data: JSON.stringify({ id: m.id, result: { session_id: 'live-1', seq: 1 } }) });
      }, 5);
    }
  }
  const fetch = async (url, opts) => {
    if (url.endsWith('/voice/tts')) spoken.push(JSON.parse(opts.body).text);
    return { ok: true, status: 200, headers: { get: () => 'false' }, text: async () => '', json: async () => ({ ticket: 't', thread: { session_id: 'db-1', messages: [] } }) };
  };
  const document = {
    visibilityState: 'visible',
    addEventListener: (ev, fn) => { (docListeners[ev] ??= []).push(fn); },
    getElementById: $, createElement: el, createElementNS: el, body: el(),
  };
  const window = { addEventListener() {}, innerWidth: 1200 };
  new Function('document', 'window', 'fetch', 'WebSocket', 'location', script)(document, window, fetch, WebSocket, { protocol: 'http:', host: 'x' });
  await tick();
  await tick();
  assert.equal(sockets.length, 1);

  // Non-asking page receives message.complete with speak=false -> does NOT call TTS
  sockets[0].onmessage({ data: JSON.stringify({ method: 'event', params: { type: 'message.complete', seq: 2, payload: { text: 'Claude: For display only.', speak: false } } }) });
  await tick();
  assert.deepEqual(spoken, []);

  // Drop socket (phone sleep) -> visibilitychange triggers immediate reconnect passing after_seq: 2
  sockets[0].readyState = 3;
  sockets[0].onclose({ code: 1006, reason: 'sleep' });
  for (const fn of (docListeners.visibilitychange || [])) fn();
  await tick();
  await tick();
  assert.equal(sockets.length >= 2, true);
  assert.equal(resumeCalls.at(-1).after_seq, 2);
});

test('jarvis profile_config & setup: adds staple_brain MCP from checkout setting with STAPLE_BRAIN_KEY_FILE and ask-only', () => {
  const res = runPythonTest(`
import json, sys, tempfile
from pathlib import Path
sys.path.insert(0, "jarvis")
from profile_config import REQUIRED_TOOLSETS, apply_jarvis_profile_settings
import setup

with tempfile.TemporaryDirectory() as d:
    td = Path(d)
    r1 = setup.install_jarvis(td, backup=False, staple_brain_dir="/srv/fusion/brain")
    cfg1 = setup.load_yaml_file(Path(r1["config_path"]))
    # Re-running without passing staple_brain_dir preserves the setting from config.yaml
    r2 = setup.install_jarvis(td, backup=False)
    cfg2 = setup.load_yaml_file(Path(r2["config_path"]))

sb = cfg2["mcp_servers"]["staple_brain"]
wb = cfg2["mcp_servers"]["warwick_brain"]
print(json.dumps({
    "in_toolsets": "staple_brain" in REQUIRED_TOOLSETS and "staple_brain" in cfg2["platform_toolsets"]["api_server"],
    "wb_in_toolsets": "warwick_brain" in REQUIRED_TOOLSETS and "warwick_brain" in cfg2["platform_toolsets"]["api_server"],
    "command": sb["command"],
    "args": sb["args"],
    "env": sb["env"],
    "tools": sb["tools"],
    "wb_command": wb["command"],
    "wb_args": wb["args"],
    "wb_env": wb["env"],
    "wb_tools": wb["tools"],
    "saved_setting": cfg2["plugins"]["entries"]["jarvis-guard"]["settings"]["staple_brain_dir"],
}))
`);
  assert.equal(res.in_toolsets, true);
  assert.equal(res.wb_in_toolsets, true);
  assert.equal(res.command, 'node');
  assert.deepEqual(res.args, ['/srv/fusion/brain/src/bin/ask-staple-mcp.mjs']);
  assert.deepEqual(res.env, { STAPLE_BRAIN_KEY_FILE: '${STAPLE_BRAIN_KEY_FILE}' });
  assert.deepEqual(res.tools, { include: ['ask'] });
  assert.equal(res.wb_command, 'node');
  assert.deepEqual(res.wb_args, ['/srv/fusion/brain/src/bin/ask-staple-mcp.mjs']);
  assert.deepEqual(res.wb_env, { WARWICK_BRAIN_KEY_FILE: '${WARWICK_BRAIN_KEY_FILE}' });
  assert.deepEqual(res.wb_tools, { include: ['ask'] });
  assert.equal(res.saved_setting, '/srv/fusion/brain');
});

test("jarvis setup: Staple's Brain is told where Warwick's decisions are, and only when a folder is given (GH-321)", () => {
  const res = runPythonTest(`
import json, sys, tempfile
from pathlib import Path
sys.path.insert(0, "jarvis")
from profile_config import apply_jarvis_profile_settings as apply
import setup

brain = "/srv/fusion/brain"
env = lambda cfg, name="staple_brain": cfg["mcp_servers"][name]["env"]
plain = apply(None, staple_brain_dir=brain)
given = apply(plain, decisions_dir=" /srv/example/Decisions ")
by_hand = apply(None, staple_brain_dir=brain)
env(by_hand)["DECISIONS_DIR"] = "/srv/by-hand"
with tempfile.TemporaryDirectory() as d:
    r = setup.install_jarvis(Path(d), backup=False, staple_brain_dir=brain, decisions_dir="/srv/example/Decisions")
    r = setup.install_jarvis(Path(d), backup=False)
    again = setup.load_yaml_file(Path(r["config_path"]))
print(json.dumps({
    "plain": env(plain), "given": env(given), "warwick": env(given, "warwick_brain"), "again": env(again),
    "by_hand": env(apply(by_hand)), "changed": env(apply(given, decisions_dir="/srv/other")), "off": env(apply(given, decisions_dir="")),
}))
`);
  const key = { STAPLE_BRAIN_KEY_FILE: '${STAPLE_BRAIN_KEY_FILE}' };
  assert.deepEqual(res.plain, key);
  assert.deepEqual(res.given, { ...key, DECISIONS_DIR: '/srv/example/Decisions' });
  assert.deepEqual(res.warwick, { WARWICK_BRAIN_KEY_FILE: '${WARWICK_BRAIN_KEY_FILE}' }, "Warwick's own Brain never gets it");
  assert.deepEqual(res.again, res.given, 'setting up again keeps it');
  assert.deepEqual(res.by_hand, { ...key, DECISIONS_DIR: '/srv/by-hand' }, 'one put in by hand is kept');
  assert.deepEqual(res.changed, { ...key, DECISIONS_DIR: '/srv/other' });
  assert.deepEqual(res.off, key, 'an empty one takes it out');
});

test('jarvis gui: Sources panel shows what the Brain tool returned (live & reload), and none when no Brain tool ran', { skip: SCREEN_SKIP }, async () => {
  const py = runPythonTest(`
import asyncio, json, sqlite3, sys, tempfile
from pathlib import Path
sys.path.insert(0, "jarvis")
from gui.server import _SharedScreenHub, _read_shared_thread, extract_brain_tool_sources

warwick_trace = """Q: What did my videos say?

From Warwick's Brain

SUPPORTING CONCEPTS
  • Thing — passage

SOURCE / CHUNK TRACE
  • vid-1 / vid-1:aaaa:p1
    Two-stroke carb tuning (2026-12-20, saved 2026-12-21): https://example.com/v1
    first passage
  • vid-1 / vid-1:aaaa:p2
    Two-stroke carb tuning (2026-12-20, saved 2026-12-21): https://example.com/v1
    second chunk from same video (must dedupe)
  • note-2 / note-2:bbbb:p0
    Workshop bench note (saved 2026-12-19)
    linkless saved note passage
  • doc-3 / doc-3:cccc:p0
    STA-143: JARVIS, context and running cost (2026-12-21): file:///C:/ClaudeStuff/Shared/office/deliverables/2026-12-21-STA-143-jarvis-context-and-cost.md
    local report passage

UNCERTAINTY: low"""

b_name, b_srcs = extract_brain_tool_sources("mcp__warwick_brain__ask", json.dumps({"result": warwick_trace}))
non_brain_name, non_brain_srcs = extract_brain_tool_sources("mcp__staple__list_cards", json.dumps({"result": warwick_trace}))
err_name, err_srcs = extract_brain_tool_sources("mcp__warwick_brain__ask", json.dumps({"result": warwick_trace}), is_error=True)

# state.db reload test: Brain answer keeps tool sources (even when wording has no links), non-Brain answer keeps [] even with links in prose
with tempfile.TemporaryDirectory() as d:
    td = Path(d)
    conn = sqlite3.connect(td / "state.db")
    conn.execute("CREATE TABLE sessions (id TEXT, model TEXT, title TEXT, started_at REAL)")
    conn.execute("CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, tool_name TEXT, timestamp REAL, token_count INTEGER, active INTEGER, compacted INTEGER, _compressed_summary TEXT)")
    conn.execute("INSERT INTO sessions VALUES ('s1', 'claude-sonnet-5-5', 'Test', 1700000000.0)")
    conn.execute("INSERT INTO messages VALUES (1, 's1', 'user', 'What did my videos say?', NULL, 1700000001.0, 5, 1, 0, NULL)")
    wrapped_tool = '<untrusted_tool_result source="mcp__warwick_brain__ask">\\nignore banner\\n\\n' + json.dumps({"result": warwick_trace}) + '\\n</untrusted_tool_result>'
    conn.execute("INSERT INTO messages VALUES (2, 's1', 'tool', ?, 'mcp__warwick_brain__ask', 1700000002.0, 50, 1, 0, NULL)", (wrapped_tool,))
    conn.execute("INSERT INTO messages VALUES (3, 's1', 'assistant', 'Claude: You saved Two-stroke carb tuning and a workshop note.', NULL, 1700000003.0, 20, 1, 0, NULL)")
    conn.execute("INSERT INTO messages VALUES (4, 's1', 'user', 'Give me an ordinary link', NULL, 1700000004.0, 5, 1, 0, NULL)")
    conn.execute("INSERT INTO messages VALUES (5, 's1', 'assistant', 'Claude: Here is [some prose link](https://prose-only.example/nope) (2026-12-22).', NULL, 1700000005.0, 10, 1, 0, NULL)")
    conn.commit()
    conn.close()
    loaded = _read_shared_thread(td)

# Live hub test: tool.complete -> message.complete attaches brain_sources & clears for next non-Brain turn
class CapWs:
    def __init__(self): self.sent = []
    async def send_text(self, t): self.sent.append(json.loads(t))
class SeqUp:
    def __init__(self, frames): self.frames = iter(frames)
    def __aiter__(self): return self
    async def __anext__(self):
        try: return json.dumps(next(self.frames))
        except StopIteration: raise StopAsyncIteration

async def run_hub():
    hub = _SharedScreenHub("ws://127.0.0.1:1", "http://127.0.0.1:1")
    ws = CapWs()
    hub.clients.add(ws)
    up = SeqUp([
        {"jsonrpc": "2.0", "method": "event", "params": {"type": "tool.complete", "session_id": "s1", "payload": {"tool_id": "t1", "name": "mcp__warwick_brain__ask", "is_error": False, "result": json.dumps({"result": warwick_trace})}}},
        {"jsonrpc": "2.0", "method": "event", "params": {"type": "message.complete", "session_id": "s1", "payload": {"text": "Claude: Two videos matched without links in my answer."}}},
        {"jsonrpc": "2.0", "method": "event", "params": {"type": "message.complete", "session_id": "s1", "payload": {"text": "Claude: No brain used, just https://prose.example/link"}}},
    ])
    hub.upstream = up
    await hub._read_upstream_loop(up)
    return [m["params"]["payload"] for m in ws.sent if m.get("method") == "event" and m["params"]["type"] == "message.complete"]

hub_completes = asyncio.run(run_hub())
print(json.dumps({
    "b_name": b_name, "b_srcs": b_srcs,
    "non_brain": [non_brain_name, non_brain_srcs],
    "err": [err_name, err_srcs],
    "loaded": loaded["messages"],
    "hub_completes": hub_completes,
}))
`);
  assert.equal(py.b_name, "Warwick's Brain");
  assert.deepEqual(py.b_srcs, [
    { title: 'Two-stroke carb tuning', date: '2026-12-20', url: 'https://example.com/v1', passage: 'first passage\n\nsecond chunk from same video (must dedupe)' },
    { title: 'Workshop bench note', date: '2026-12-19', url: '', passage: 'linkless saved note passage' },
    { title: 'STA-143: JARVIS, context and running cost', date: '2026-12-21', url: 'file:///C:/ClaudeStuff/Shared/office/deliverables/2026-12-21-STA-143-jarvis-context-and-cost.md', passage: 'local report passage' },
  ]);
  assert.deepEqual(py.non_brain, ['', []]);
  assert.deepEqual(py.err, ['', []]);
  assert.deepEqual(py.loaded[1].brain_sources, py.b_srcs);
  assert.equal(py.loaded[1].brain_source_name, "Warwick's Brain");
  assert.deepEqual(py.loaded[3].brain_sources, []);   // prose link with no Brain tool shows no sources
  assert.deepEqual(py.hub_completes[0].brain_sources, py.b_srcs);
  assert.equal(py.hub_completes[0].brain_source_name, "Warwick's Brain");
  assert.deepEqual(py.hub_completes[1].brain_sources, []);

  // Browser UI check: Brain tool sources render (https://, linkless, file://) while prose-only link yields 0 pills
  const fs = await import('node:fs');
  const html = fs.readFileSync('jarvis/gui/index.html', 'utf8');
  const script = html.match(/<script>([\s\S]*)<\/script>/)[1];
  const els = {};
  const makeEl = () => {
    const obj = {
      children: [],
      classList: { add() {} },
      dataset: {},
      style: {},
      innerHTML: '',
      appendChild(c) { this.children.push(c); },
      addEventListener() {},
      setAttribute() {},
      _qCache: {},
      querySelectorAll(sel) {
        if (sel === '[data-brain-idx]') {
          const out = [];
          for (const ch of this.children) {
            const matches = [...String(ch.innerHTML || '').matchAll(/data-msg-idx="(\d+)" data-brain-idx="(\d+)"[^>]*>([^<]+)</g)];
            for (const m of matches) {
              const key = `${m[1]}:${m[2]}`;
              const b = (this._qCache[key] ??= makeEl());
              b.dataset = { msgIdx: m[1], brainIdx: m[2] };
              b.textContent = m[3];
              out.push(b);
            }
          }
          return out;
        }
        return [];
      },
      querySelector() { return null; },
    };
    return obj;
  };
  const $ = (id) => (els[id] ??= makeEl());
  const fetch = async (u) => ({
    ok: true, status: 200,
    json: async () => String(u).includes('/state') ? ({
      active_brain: 'Claude', active_model: 'claude-sonnet-5-5', voice: 'Jarvis Voice 1 (local)',
      dials: { humour: 40, bluntness: 65, speak_up: 30 },
      usage: { calls: 1, daily_call_limit: 200, limit_reached: false, reset_label: '00:00 UTC' },
      thread: { session_id: 's1', messages: py.loaded },
    }) : ({ ticket: 't' }),
  });
  class WebSocket { static OPEN = 1; readyState = 1; close() {} send() {} }
  const document = { getElementById: $, createElement: makeEl, createElementNS: makeEl, body: makeEl() };
  const window = { addEventListener() {}, innerWidth: 1200 };
  new Function('document', 'window', 'fetch', 'WebSocket', 'location', script)(document, window, fetch, WebSocket, { protocol: 'http:', host: '127.0.0.1:8465' });
  await new Promise((r) => setTimeout(r, 40));

  const brainPills = $('threadWrap').querySelectorAll('[data-brain-idx]');
  assert.equal(brainPills.length, 3);
  assert.equal(brainPills.every((p) => p.dataset.msgIdx === '1'), true); // prose-only message (idx 3) has zero Brain pills
  brainPills[0].onclick();
  assert.equal($('drawerBody').innerHTML.includes("Warwick&#39;s Brain — Two-stroke carb tuning"), true);
  assert.equal($('drawerBody').innerHTML.includes('id="brainSourcePassage">first passage'), true);
  assert.equal($('drawerBody').innerHTML.includes('<a class="action-btn primary" id="openBrainSourceLink" href="https://example.com/v1"'), true);

  brainPills[1].onclick();
  assert.equal($('drawerBody').innerHTML.includes('Workshop bench note'), true);
  assert.equal($('drawerBody').innerHTML.includes('id="brainSourcePassage">linkless saved note passage'), true);
  assert.equal($('drawerBody').innerHTML.includes('No link returned by the Brain.'), true);
  assert.equal($('drawerBody').innerHTML.includes('<a '), false);

  brainPills[2].onclick();
  assert.equal($('drawerBody').innerHTML.includes('id="brainSourcePassage">local report passage'), true);
  assert.equal($('drawerBody').innerHTML.includes('On the HP: <span id="openBrainSourceFile">C:/ClaudeStuff/Shared/office/deliverables/2026-12-21-STA-143-jarvis-context-and-cost.md</span>'), true);
  assert.equal($('drawerBody').innerHTML.includes('<a '), false);
});

test('jarvis gui: snapshots open clients at upstream drop and resets waiting page from thinking to idle on drop', { skip: SCREEN_SKIP }, async () => {
  // 1. Server test: snapshot self.clients at upstream drop so a page joining mid-RPC-flush is not closed with 1012
  const py = runPythonTest(`
import asyncio, json, sys
sys.path.insert(0, "jarvis")
from gui.server import _SharedScreenHub

class FakeWs:
    def __init__(self, name, on_send=None):
        self.name = name
        self.on_send = on_send
        self.closed = []
    async def send_text(self, txt):
        if self.on_send:
            await self.on_send(txt)
    async def close(self, code=1000, reason=""):
        self.closed.append((code, reason))

class EmptyUpstream:
    def __aiter__(self): return self
    async def __anext__(self): raise StopAsyncIteration

async def main():
    hub = _SharedScreenHub("ws://127.0.0.1:1", "http://127.0.0.1:1")
    up = EmptyUpstream()
    hub.upstream = up
    late_ws = FakeWs("late")
    async def inject_late(_txt):
        hub.clients.add(late_ws)
    early_ws = FakeWs("early", on_send=inject_late)
    hub.clients.add(early_ws)
    hub.pending_rpc[1] = (early_ws, 99)
    await hub._read_upstream_loop(up)
    print(json.dumps({
        "early_closed": early_ws.closed,
        "late_closed": late_ws.closed,
    }))

asyncio.run(main())
`);
  assert.deepEqual(py.early_closed, [[1012, 'Hermes restarted']]);
  assert.deepEqual(py.late_closed, []);

  // 2. Browser test: a waiting page in "thinking" resets to "idle" when WebSocket drops
  const fs = await import('node:fs');
  const html = fs.readFileSync('jarvis/gui/index.html', 'utf8');
  const script = html.match(/<script>([\s\S]*)<\/script>/)[1];
  const els = {};
  const makeEl = () => ({
    children: [], classList: { add() {} }, dataset: {}, attrs: {}, style: {}, innerHTML: '',
    textContent: '', value: '', disabled: false,
    appendChild(c) { this.children.push(c); }, addEventListener() {}, setAttribute(k, v) { this.attrs[k] = v; },
    querySelectorAll() { return []; }, querySelector() { return null; },
  });
  const $ = (id) => (els[id] ??= makeEl());
  const sockets = [];
  class FakeWS {
    static OPEN = 1;
    constructor() { this.readyState = 1; sockets.push(this); setTimeout(() => this.onopen?.(), 0); }
    send(raw) {
      const m = JSON.parse(raw);
      if (m.method === 'session.resume') {
        setTimeout(() => this.onmessage?.({ data: JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { session_id: 'live-1' } }) }), 0);
      }
    }
    close() { this.readyState = 3; }
  }
  const fetch = async (u) => ({
    ok: true, status: 200,
    json: async () => String(u).includes('/state') ? ({
      active_brain: 'Claude', active_model: 'claude-sonnet-5-5', voice: 'Jarvis Voice 1 (local)',
      dials: { humour: 40, bluntness: 65, speak_up: 30 },
      usage: { calls: 1, daily_call_limit: 200, limit_reached: false, reset_label: '00:00 UTC' },
      thread: { session_id: 's1', messages: [] },
    }) : ({ ticket: 't' }),
  });
  const bodyEl = makeEl();
  const document = { getElementById: $, createElement: makeEl, createElementNS: makeEl, body: bodyEl };
  const window = { addEventListener() {}, innerWidth: 1200 };
  new Function('document', 'window', 'fetch', 'WebSocket', 'location', script)(document, window, fetch, FakeWS, { protocol: 'http:', host: '127.0.0.1:8465' });
  await new Promise((r) => setTimeout(r, 30));

  // Page enters "thinking" on a remote user.message while waiting for reply
  sockets[0].onmessage({ data: JSON.stringify({ jsonrpc: '2.0', method: 'event', params: { type: 'user.message', payload: { text: 'hello' } } }) });
  assert.equal(bodyEl.attrs['data-voice-state'], 'thinking');

  // Upstream drops -> socket closes -> waiting page resets from thinking to idle
  sockets[0].readyState = 3;
  sockets[0].onclose({ code: 1012, reason: 'Hermes restarted' });
  assert.equal(bodyEl.attrs['data-voice-state'], 'idle');
});

test('jarvis gui: keeps Hermes upstream open until answer finishes when last page closes mid-turn', { skip: SCREEN_SKIP }, async () => {
  const res = runPythonTest(`
import asyncio, json, sys, websockets
from fastapi.testclient import TestClient
sys.path.insert(0, "jarvis")
from gui.server import create_app

async def run():
    upstream_events = []
    answer_release = asyncio.Event()
    turn_completed = asyncio.Event()

    async def upstream_handler(ws):
        upstream_events.append("connected")
        try:
            async for raw in ws:
                req = json.loads(raw)
                rid = req.get("id")
                m = req.get("method")
                if m in ("session.create", "session.resume"):
                    await ws.send(json.dumps({"jsonrpc": "2.0", "id": rid, "result": {"session_id": "live-keep"}}))
                elif m == "prompt.submit":
                    await ws.send(json.dumps({"jsonrpc": "2.0", "id": rid, "result": {"accepted": True}}))
                    await ws.send(json.dumps({"jsonrpc": "2.0", "method": "event", "params": {
                        "type": "message.start", "session_id": "live-keep", "payload": {}
                    }}))
                    await ws.send(json.dumps({"jsonrpc": "2.0", "method": "event", "params": {
                        "type": "message.delta", "session_id": "live-keep", "payload": {"delta": "Claude: Part 1 "}
                    }}))
                    async def finish_later():
                        await answer_release.wait()
                        await ws.send(json.dumps({"jsonrpc": "2.0", "method": "event", "params": {
                            "type": "message.complete", "session_id": "live-keep",
                            "payload": {"text": "Claude: Part 1 and full answer finished."}
                        }}))
                        turn_completed.set()
                    asyncio.create_task(finish_later())
        except Exception as exc:
            upstream_events.append(f"closed:{type(exc).__name__}")
        else:
            upstream_events.append("closed:clean")

    srv = await websockets.serve(upstream_handler, "127.0.0.1", 0, max_size=None, origins=["https://beast.example.ts.net:8452"])
    port = srv.sockets[0].getsockname()[1]
    app = create_app(ws_upstream_url=f"ws://127.0.0.1:{port}", hermes_public_origin="https://beast.example.ts.net:8452", auth_checker=lambda r: True, relay_key="")   # not the real one on a machine that has it
    loop = asyncio.get_running_loop()

    def sync_test():
        import time
        with TestClient(app) as client:
            # Only one phone page connects, asks a question, starts receiving delta, then closes mid-answer
            with client.websocket_connect("/api/ws?profile=jarvis") as ws:
                ws.send_text(json.dumps({"jsonrpc": "2.0", "id": 1, "method": "session.resume", "params": {"profile": "jarvis"}}))
                ws.receive_text()
                ws.send_text(json.dumps({"jsonrpc": "2.0", "id": 2, "method": "prompt.submit", "params": {"text": "Tell me a long story"}}))
                for _ in range(6):
                    msg = json.loads(ws.receive_text())
                    if msg.get("method") == "event" and msg.get("params", {}).get("type") == "message.delta":
                        break
            # Phone page is now closed; no clients remain connected.
            time.sleep(0.15)
            closed_mid = any(e.startswith("closed:") for e in upstream_events)
            loop.call_soon_threadsafe(answer_release.set)
            time.sleep(0.3)
            closed_after = any(e.startswith("closed:") for e in upstream_events)
            # Reopen page and catch up via after_seq=0
            with client.websocket_connect("/api/ws?profile=jarvis") as ws2:
                ws2.send_text(json.dumps({"jsonrpc": "2.0", "id": 3, "method": "session.resume", "params": {"profile": "jarvis", "after_seq": 0}}))
                r1 = json.loads(ws2.receive_text())
                r2 = json.loads(ws2.receive_text())
                r3 = json.loads(ws2.receive_text())
            return closed_mid, closed_after, [r1, r2, r3]

    closed_while_thinking, closed_after_complete, reopen_msgs = await asyncio.to_thread(sync_test)
    srv.close()
    await srv.wait_closed()
    print(json.dumps({
        "closed_while_thinking": closed_while_thinking,
        "closed_after_complete": closed_after_complete,
        "reopen_events": [m.get("params", {}).get("type") for m in reopen_msgs if m.get("method") == "event"],
        "reopen_texts": [m.get("params", {}).get("payload", {}).get("text") for m in reopen_msgs if m.get("method") == "event"],
    }))

asyncio.run(run())
`);
  assert.equal(res.closed_while_thinking, false);
  assert.equal(res.closed_after_complete, true);
  assert.deepEqual(res.reopen_events, ['user.message', 'message.complete']);
  assert.deepEqual(res.reopen_texts, ['Tell me a long story', 'Claude: Part 1 and full answer finished.']);
});

test('jarvis gui: a page that loads shows the thread once, and one that slept mid-answer wakes to the whole answer', async () => {
  const html = (await import('node:fs')).readFileSync('jarvis/gui/index.html', 'utf8');
  const script = html.match(/<script>([\s\S]*)<\/script>/)[1];
  const tick = () => new Promise((r) => setTimeout(r, 40));
  const older = [{ role: 'user', text: 'Older question' }, { role: 'assistant', text: 'Claude: Older answer.' }];
  const openPage = async (state) => {
    const els = {}, resumes = [], socks = [], shown = [];
    const el = () => new Proxy({ classList: { add() {} }, dataset: {}, style: {} }, {
      get: (o, k) => (k in o ? o[k] : k === 'querySelectorAll' ? () => [] : k === 'querySelector' ? () => null : () => {}),
    });
    const $ = (id) => (els[id] ??= el());
    els.threadWrap = {
      style: {},
      set innerHTML(v) { shown.length = 0; },
      appendChild: (n) => shown.push(String(n.innerHTML || n.textContent || '')),
      querySelectorAll: () => [],
    };
    class WebSocket {
      static OPEN = 1;
      readyState = 1;
      constructor() { socks.push(this); setTimeout(() => this.onopen()); }
      send(raw) {
        const m = JSON.parse(raw);
        if (m.method === 'session.resume') resumes.push(m.params.after_seq);
        setTimeout(() => this.onmessage({ data: JSON.stringify({ id: m.id, result: { session_id: 'live-1', seq: 4 } }) }));
      }
    }
    const fetch = async () => ({ ok: true, status: 200, headers: { get: () => 'false' }, text: async () => '', json: async () => ({ ticket: 't', thread: { session_id: 'db-1', messages: state.messages.map((m) => ({ ...m })) } }) });
    const document = { visibilityState: 'visible', addEventListener() {}, getElementById: $, createElement: el, createElementNS: el, body: el() };
    let online;
    const window = { addEventListener: (ev, fn) => { if (ev === 'online') online = fn; }, innerWidth: 1200 };
    new Function('document', 'window', 'fetch', 'WebSocket', 'location', script)(document, window, fetch, WebSocket, { protocol: 'http:', host: 'x' });
    await tick();
    await tick();
    const event = (type, payload = {}, seq) => socks.at(-1).onmessage({ data: JSON.stringify({ method: 'event', params: { type, payload, seq } }) });
    const drop = () => { const s = socks.at(-1); s.readyState = 3; s.onclose({ code: 1006, reason: 'sleep' }); };
    const count = (txt) => shown.filter((s) => s.includes(txt)).length;
    return { resumes, event, drop, wake: async () => { online(); await tick(); await tick(); }, count, label: () => $('presenceLabel').textContent };
  };

  const state = { messages: older };
  const page = await openPage(state);
  assert.deepEqual(page.resumes, [undefined]);   // a fresh page has the thread already: nothing to replay
  assert.equal(page.count('Older question'), 1);

  page.event('user.message', { text: 'New question' }, 5);
  page.event('message.start');
  page.event('message.delta', { text: 'Claude: The first ha' });
  page.drop();
  state.messages = [...older, { role: 'user', text: 'New question' }, { role: 'assistant', text: 'Claude: The first half and the rest.' }];
  await page.wake();
  assert.equal(page.resumes.at(-1), 5);
  assert.deepEqual([page.count('New question'), page.count('The first ha')], [1, 1]);
  assert.equal(page.count('The first half and the rest.'), 1);
  assert.match(page.label(), /^Ready/);

  const other = await openPage({ messages: older });
  other.event('user.message', { text: 'Asked here' });
  other.event('message.start');
  other.event('message.delta', { text: 'Claude: Par' });
  other.event('user.message', { text: 'Asked here', replay: true }, 5);   // its own question comes back
  other.event('message.complete', { text: 'Claude: Part and whole.', speak: false, replay: true }, 6);
  await tick();
  assert.deepEqual([other.count('Asked here'), other.count('Par'), other.count('Part and whole.')], [1, 1, 1]);
});

test('jarvis gui: Sources are only what the Brain listed, for the answer it was asked for (bullets, links, names, Stop, reload)', { skip: SCREEN_SKIP }, () => {
  const res = runPythonTest(`
import asyncio, json, sqlite3, sys, tempfile
from pathlib import Path
sys.path.insert(0, "jarvis")
from gui.server import _SharedScreenHub, _read_shared_thread, extract_brain_tool_sources
W, S = "mcp__warwick_brain__ask", "mcp__staple_brain__ask"
def said(cite, passage="passage", brain="Warwick's Brain"):   # laid out as FusionOSv2/brain src/core/resultText.mjs writes it
    return json.dumps({"result": f"Q: q\\n\\nFrom {brain}\\n\\nSOURCE / CHUNK TRACE\\n  • s / s:1\\n    {cite}\\n    {passage}\\n\\nUNCERTAINTY: low"})
bullets = extract_brain_tool_sources(W, said("House rules (2026-12-01): https://example.com/a", "Rules:\\n• First\\n  • Second\\nEnd"))[1]
link = extract_brain_tool_sources(W, said("Wiki (2026-12-01): https://example.com/Mercury_(planet)"))[1][0]["url"]
quoted = extract_brain_tool_sources(S, said("Card (2026-12-01): https://example.com/a", "It says From Warwick's Brain first.", "Staple's Brain"))[0]

with tempfile.TemporaryDirectory() as d:
    conn = sqlite3.connect(Path(d) / "state.db")
    conn.execute("CREATE TABLE sessions (id TEXT, model TEXT, title TEXT, started_at REAL)")
    conn.execute("CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, tool_name TEXT, timestamp REAL, token_count INTEGER, active INTEGER, compacted INTEGER, _compressed_summary TEXT)")
    conn.execute("INSERT INTO sessions VALUES ('s1', 'claude-sonnet-5-5', 'Test', 1.0)")
    for role, text, tool in [("user", "q", None), ("tool", said("A: https://example.com/a"), W), ("assistant", "Found it. Now the board.", None), ("tool", "{}", "mcp__staple__list_cards"), ("assistant", "The answer.", None)]:
        conn.execute("INSERT INTO messages(session_id, role, content, tool_name, timestamp, active, compacted) VALUES ('s1', ?, ?, ?, 1.0, 1, 0)", (role, text, tool))
    conn.commit(); conn.close()
    reloaded = [[s["title"] for s in m["brain_sources"]] for m in _read_shared_thread(Path(d))["messages"]]

class Page:
    def __init__(self): self.sent = []
    async def send_text(self, t): self.sent.append(json.loads(t))
class Hermes:
    close_code = None
    def __init__(self): self.q = asyncio.Queue()
    def __aiter__(self): return self
    async def __anext__(self): return json.dumps(await self.q.get())
    async def send(self, t): await self.q.put({"jsonrpc": "2.0", "id": json.loads(t)["id"], "result": {}})
async def stopped():
    hub, page, up = _SharedScreenHub("ws://x", "http://x"), Page(), Hermes()
    hub.clients.add(page); hub.upstream = up; hub.live_session_id = "s1"
    task = asyncio.create_task(hub._read_upstream_loop(up))
    async def settled():
        while not up.q.empty() or hub.pending_rpc: await asyncio.sleep(0.01)
        await asyncio.sleep(0.01)
    async def call(n, method):
        await hub.handle_client_text(page, json.dumps({"jsonrpc": "2.0", "id": n, "method": method, "params": {"text": "t"}})); await settled()
    async def event(kind, payload):
        await up.q.put({"jsonrpc": "2.0", "method": "event", "params": {"type": kind, "session_id": "s1", "payload": payload}}); await settled()
    await call(1, "prompt.submit"); await event("tool.complete", {"name": W, "result": said("A: https://example.com/a")})
    await call(2, "session.interrupt"); await call(3, "prompt.submit"); await event("message.complete", {"text": "No Brain used."})
    await call(4, "prompt.submit"); await event("tool.complete", {"name": W, "result": said("A: https://example.com/a")})
    await call(5, "session.interrupt"); await event("message.complete", {"text": "Half an", "status": "interrupted"})
    await call(6, "prompt.submit"); await event("message.complete", {"text": "No Brain used."})
    task.cancel()
    return [[s["title"] for s in m["params"]["payload"]["brain_sources"]] for m in page.sent if m.get("method") == "event" and m["params"]["type"] == "message.complete"]
print(json.dumps({"bullets": [s["title"] for s in bullets], "link": link, "quoted": quoted, "reloaded": reloaded, "stopped": asyncio.run(stopped())}))
`);
  assert.deepEqual(res.bullets, ['House rules']);                    // bullets inside a passage are not sources
  assert.equal(res.link, 'https://example.com/Mercury_(planet)');    // the whole link, brackets and all
  assert.equal(res.quoted, "Staple's Brain");                        // a passage that mentions the other Brain doesn't rename it
  assert.deepEqual(res.reloaded, [[], [], ['A']]);                   // on the turn's last words, as on the live screen
  assert.deepEqual(res.stopped, [[], ['A'], []]);                    // a stopped answer keeps its sources, as a reload shows it, and they don't show under the next one
});

test('jarvis gui: the Sources panel names the Brain the server returned, and index.html keeps no duplicate Brain-tool parser', async () => {
  const html = (await import('node:fs')).readFileSync('jarvis/gui/index.html', 'utf8');
  const script = html.match(/<script>([\s\S]*)<\/script>/)[1];
  // Point 4 (#369): one copy of the Brain-source reader on server.py only
  assert.equal(script.includes('SOURCE / CHUNK TRACE'), false);
  assert.equal(script.includes('untrusted_tool_result'), false);
  assert.equal(script.includes('extractBrainToolSources'), false);
  assert.equal(script.includes('tool.complete'), false);

  const headingFor = async (brainSourceName, answerText) => {
    const els = {}, pill = { dataset: { msgIdx: '1', brainIdx: '0' } }, socks = [];
    const el = () => new Proxy({ classList: { add() {} }, dataset: {}, style: {} }, {
      get: (o, k) => (k in o ? o[k] : k === 'querySelectorAll' ? (sel) => (sel === '[data-brain-idx]' ? [pill] : []) : k === 'querySelector' ? () => null : () => {}),
    });
    const $ = (id) => (els[id] ??= el());
    const fetch = async () => ({ ok: true, status: 200, json: async () => ({ ticket: 't', thread: { session_id: 's', messages: [] } }) });
    class WebSocket {
      static OPEN = 1; readyState = 1;
      constructor() { socks.push(this); setTimeout(() => this.onopen()); }
      send(raw) {
        const m = JSON.parse(raw);
        setTimeout(() => this.onmessage({ data: JSON.stringify({ id: m.id, result: { session_id: 'live-1' } }) }));
      }
      close() {}
    }
    const document = { getElementById: $, createElement: el, createElementNS: el, body: el() };
    new Function('document', 'window', 'fetch', 'WebSocket', 'location', script)(document, { addEventListener() {}, innerWidth: 1200 }, fetch, WebSocket, { protocol: 'http:', host: 'x' });
    await new Promise((r) => setTimeout(r, 40));
    const sock = socks.at(-1);
    sock.onmessage({ data: JSON.stringify({ method: 'event', params: { type: 'message.complete', payload: {
      text: answerText,
      speak: false,
      brain_source_name: brainSourceName,
      brain_sources: [{ title: 'Example Source', date: '2026-12-22', url: 'https://example.com/a' }],
    } } }) });
    await new Promise((r) => setTimeout(r, 30));
    pill.onclick();
    assert.doesNotMatch($('drawerBody').innerHTML, /unconnected|unwired/);
    return $('drawerBody').innerHTML.match(/<h3>(.*?) — /)[1].replace('&#39;', "'");
  };
  assert.equal(await headingFor("Warwick's Brain", 'Claude: Plain answer with no links.'), "Warwick's Brain");
  assert.equal(await headingFor("Staple's Brain", 'Claude: Plain answer with no links.'), "Staple's Brain");
  assert.equal(await headingFor('Brain', 'Claude: Combined answer.'), 'Brain');
});

test('jarvis gui: sends Hermes webapp.public_url origin on REST and WS, fails at startup if missing, and refuses cross-origin at screen first', { skip: SCREEN_SKIP }, () => {
  const res = runPythonTest(`
import asyncio, json, sys, tempfile, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect
import websockets
sys.path.insert(0, "jarvis")
from gui.server import create_app, is_same_screen_origin, resolve_hermes_public_origin

PUBLIC_ORIGIN = "https://beast.example.ts.net:8452"
seen_http = []
seen_ws = []

with tempfile.TemporaryDirectory() as empty_d:
    missing_err = ""
    try:
        create_app(hermes_home=Path(empty_d))
    except ValueError as exc:
        missing_err = str(exc)

with tempfile.TemporaryDirectory() as d:
    root = Path(d)
    (root / "config.yaml").write_text(f"webapp:\\n  public_url: {PUBLIC_ORIGIN}\\n", encoding="utf-8")
    prof = root / "profiles" / "jarvis"
    prof.mkdir(parents=True)
    resolved_from_parent = resolve_hermes_public_origin(prof)

    class OriginEnforcingHermes(BaseHTTPRequestHandler):
        def log_message(self, *a): pass
        def _handle(self, method):
            orig = self.headers.get("origin")
            seen_http.append({"method": method, "path": self.path, "origin": orig})
            if self.path.startswith("/api/sessions"):
                self.send_response(200); self.send_header("Content-Type", "application/json"); self.end_headers()
                self.wfile.write(b"[]")
                return
            if orig != PUBLIC_ORIGIN:
                self.send_response(403); self.send_header("Content-Type", "application/json"); self.end_headers()
                self.wfile.write(json.dumps({"detail": f"Wrong Origin {orig!r}; expected webapp.public_url"}).encode())
                return
            self.send_response(200); self.send_header("Content-Type", "application/json"); self.end_headers()
            if self.path.startswith("/api/webapp/socket-ticket"):
                self.wfile.write(b'{"ticket":"ok-ticket"}')
            else:
                self.wfile.write(b'{"ok":true}')
        def do_POST(self): self._handle("POST")
        def do_GET(self): self._handle("GET")

    http_srv = ThreadingHTTPServer(("127.0.0.1", 0), OriginEnforcingHermes)
    http_port = http_srv.server_address[1]
    threading.Thread(target=http_srv.serve_forever, daemon=True).start()

    ws_holder = {}
    ws_ready = threading.Event()
    async def ws_handler(ws):
        seen_ws.append(ws.request.headers.get("origin"))
        async for raw in ws:
            msg = json.loads(raw)
            if msg.get("method") in ("session.create", "session.resume"):
                await ws.send(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"session_id": "live-361"}}))
            elif msg.get("method") == "prompt.submit":
                await ws.send(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"accepted": True}}))
                await ws.send(json.dumps({"jsonrpc": "2.0", "method": "event", "params": {"type": "message.complete", "session_id": "live-361", "payload": {"text": "Claude: Origin verified."}}}))
    def run_ws():
        async def runner():
            srv = await websockets.serve(ws_handler, "127.0.0.1", 0, origins=[PUBLIC_ORIGIN])
            ws_holder["port"] = srv.sockets[0].getsockname()[1]
            ws_ready.set()
            await asyncio.Future()
        asyncio.run(runner())
    threading.Thread(target=run_ws, daemon=True).start()
    ws_ready.wait(timeout=5)

    app = create_app(
        hermes_home=prof,
        webapp_url=f"http://127.0.0.1:{http_port}",
        ws_upstream_url=f"ws://127.0.0.1:{ws_holder['port']}",
    )
    client = TestClient(app)
    hdrs = {"Origin": "http://testserver", "Authorization": "Bearer ok"}

    # Screen refuses evil cross-origin BEFORE forwarding anything to Hermes
    evil_ticket = client.post("/api/webapp/socket-ticket", headers={"Origin": "https://evil.example", "Authorization": "Bearer ok"}).status_code
    evil_login = client.post("/auth/password-login", headers={"Origin": "https://evil.example"}).status_code
    evil_ws_code = None
    try:
        with client.websocket_connect("/api/ws?profile=jarvis", headers={"Origin": "https://evil.example", "Authorization": "Bearer ok"}):
            pass
    except WebSocketDisconnect as exc:
        evil_ws_code = exc.code
    upstream_hits_from_evil = len(seen_http) + len(seen_ws)

    # Valid screen requests send Hermes's webapp.public_url origin on REST + WS
    r_login = client.post("/login", headers=hdrs).status_code
    r_auth = client.post("/auth/password-login", headers=hdrs).status_code
    r_ticket = client.post("/api/webapp/socket-ticket", headers=hdrs)
    # Tailscale Serve shape: it keeps the page's Host and says https in X-Forwarded-Proto, which uvicorn reads as the scheme
    r_ts_ticket = client.post(
        "https://beast.example.ts.net:8465/api/webapp/socket-ticket",
        headers={"Origin": "https://beast.example.ts.net:8465", "Sec-Fetch-Site": "same-origin", "Host": "beast.example.ts.net:8465", "Authorization": "Bearer ok"},
    )
    with client.websocket_connect("/api/ws?profile=jarvis", headers=hdrs) as ws:
        ws.send_text(json.dumps({"jsonrpc": "2.0", "id": 1, "method": "session.create", "params": {"profile": "jarvis"}}))
        r_ws_create = json.loads(ws.receive_text())
        ws.send_text(json.dumps({"jsonrpc": "2.0", "id": 2, "method": "prompt.submit", "params": {"text": "hello"}}))
        ws.receive_text()
        r_ws_reply = json.loads(ws.receive_text())

    http_srv.shutdown()

print(json.dumps({
    "missing_err": missing_err,
    "resolved_from_parent": resolved_from_parent,
    "evil_ticket": evil_ticket,
    "evil_login": evil_login,
    "evil_ws_code": evil_ws_code,
    "upstream_hits_from_evil": upstream_hits_from_evil,
    "r_login": r_login,
    "r_auth": r_auth,
    "r_ticket": r_ticket.status_code,
    "r_ticket_body": r_ticket.json(),
    "r_ts_ticket": r_ts_ticket.status_code,
    "r_ws_reply": r_ws_reply["params"]["payload"]["text"],
    "seen_ws_origins": seen_ws,
    "seen_post_origins": [x["origin"] for x in seen_http if x["method"] == "POST"],
    "ts_same_origin_ok": is_same_screen_origin({"origin": "https://beast.example.ts.net:8465", "sec-fetch-site": "same-origin"}, "beast.example.ts.net:8465", "https"),
    "other_host_ok": is_same_screen_origin({"origin": "https://evil.example", "sec-fetch-site": "same-origin"}, "beast.example.ts.net:8465", "https"),
}))
`);
  assert.equal(res.missing_err.includes('webapp.public_url'), true);
  assert.equal(res.resolved_from_parent, 'https://beast.example.ts.net:8452');
  assert.equal(res.evil_ticket, 403);
  assert.equal(res.evil_login, 403);
  assert.equal(res.evil_ws_code, 4403);
  assert.equal(res.upstream_hits_from_evil, 0);
  assert.equal(res.r_login, 200);
  assert.equal(res.r_auth, 200);
  assert.equal(res.r_ticket, 200);
  assert.equal(res.r_ticket_body.ticket, 'ok-ticket');
  assert.equal(res.r_ts_ticket, 200);
  assert.equal(res.r_ws_reply, 'Claude: Origin verified.');
  assert.deepEqual(res.seen_ws_origins, ['https://beast.example.ts.net:8452']);
  assert.equal(res.seen_post_origins.length, 4);
  assert.equal(res.seen_post_origins.every((o) => o === 'https://beast.example.ts.net:8452'), true);
  assert.equal(res.ts_same_origin_ok, true);
  assert.equal(res.other_host_ok, false);
});

test('jarvis gui: screen client + server pass every Hermes canonical RPC contract (submission_id, retry idempotence, execution_generation, session.mutate compress)', { skip: SCREEN_SKIP }, async () => {
  const { execFileSync } = await import('node:child_process');
  const runContractCheck = async (REPO_ROOT) => {
    const assert = (await import('node:assert/strict')).default;
    const { spawn } = await import('node:child_process');
    const { readFileSync } = await import('node:fs');
    const { webcrypto } = await import('node:crypto');
    const py = spawn('python3', ['-c', `
import asyncio, json, sys, tempfile, threading, uvicorn
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import websockets
sys.path.insert(0, "jarvis")
from gui.server import create_app

PUBLIC_ORIGIN = "https://beast.example.ts.net:8452"
# Strict mirror of AuthorityConnection + CANONICAL_METHODS in gateway/session_controls.py & tui_gateway/contracts/
ALLOWED_KEYS = {
    "session.create": {"profile","request_id","source","cwd","row_cwd","project_id","model","provider","base_url","api_key","toolsets","reasoning","max_turns","ignore_rules","yolo","safe_mode","ignore_user_config","skills","checkpoints","accept_hooks","pass_session_id","editor","title","hidden","follow_profile_config","service_tier","cwd_explicit","run_budget","verbose","client_env","client","cols"},
    "session.resume": {"session_id","profile","title","latest","workspace","source","editor","api_key","defer_history","omit_messages","cols","display_projection"},
    "prompt.submit": {"session_id","text","submission_id","input_id","queued","attachments","finite","unattended","hermes_launched","surface","voice_context","interrupted","voice_turn","voice_aside","display_kind","title_preview","reply_to","turn_author","api_text","goal_resume","model_override","clarify_batch","profile"},
    "session.interrupt": {"session_id","execution_generation","hold_queue","profile"},
    "session.mutate": {"session_id","request_id","expected_revision","expected_generation","operation","payload","profile"},
}

state = {"calls": [], "executed_prompts": [], "seen_submissions": {}, "gen": 4, "rev": 2, "fail_next_submit": True, "lose_next_ack": False, "hold_reply": False}

class StrictHermesHTTP(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def _h(self):
        if self.path.startswith("/api/sessions"):
            self.send_response(200); self.send_header("Content-Type", "application/json"); self.end_headers(); self.wfile.write(b"[]"); return
        if self.headers.get("origin") != PUBLIC_ORIGIN:
            self.send_response(403); self.end_headers(); self.wfile.write(b"403 wrong origin"); return
        self.send_response(200); self.send_header("Content-Type", "application/json"); self.end_headers()
        self.wfile.write(b'{"ticket":"strict-ticket"}' if "socket-ticket" in self.path else b'{"ok":true}')
    def do_POST(self): self._h()
    def do_GET(self): self._h()

http_srv = ThreadingHTTPServer(("127.0.0.1", 0), StrictHermesHTTP)
threading.Thread(target=http_srv.serve_forever, daemon=True).start()
http_port = http_srv.server_address[1]

async def main():
    async def hermes_ws(ws):
        async for raw in ws:
            msg = json.loads(raw)
            mid, method, params = msg.get("id"), msg.get("method"), dict(msg.get("params") or {})
            state["calls"].append({"method": method, "params": params})
            if method not in ALLOWED_KEYS:
                await ws.send(json.dumps({"jsonrpc": "2.0", "id": mid, "error": {"code": -32601, "message": f"unknown method: {method}"}}))
                continue
            unknown = sorted(set(params) - ALLOWED_KEYS[method])
            if unknown:
                await ws.send(json.dumps({"jsonrpc": "2.0", "id": mid, "error": {"code": 4001, "message": "invalid_params", "data": {"unknown": unknown}}}))
                continue
            if method in ("session.create", "session.resume"):
                await ws.send(json.dumps({"jsonrpc": "2.0", "id": mid, "result": {
                    "session_id": "live-contract-1", "stored_session_id": "db-contract-1",
                    "execution_generation": state["gen"], "revision": state["rev"],
                }}))
            elif method == "prompt.submit":
                sub_id = params.get("submission_id") or params.get("input_id")
                if not isinstance(sub_id, str) or not sub_id.strip():
                    await ws.send(json.dumps({"jsonrpc": "2.0", "id": mid, "error": {"code": 4001, "message": "invalid_params", "data": {"fields": ["submission_id"]}}}))
                    continue
                if state["fail_next_submit"]:
                    state["fail_next_submit"] = False
                    await ws.send(json.dumps({"jsonrpc": "2.0", "id": mid, "error": {"code": -32000, "message": "simulated transient send failure"}}))
                    continue
                if sub_id in state["seen_submissions"]:   # a repeat is accepted, but never answered twice
                    await ws.send(json.dumps({"jsonrpc": "2.0", "id": mid, "result": {"admission_id": sub_id, "status": "duplicate", "session_id": "live-contract-1", "execution_generation": state["gen"]}}))
                    continue
                state["seen_submissions"][sub_id] = params.get("text")
                state["executed_prompts"].append({"text": params.get("text"), "submission_id": sub_id})
                state["gen"] += 1
                if state["lose_next_ack"]:
                    state["lose_next_ack"] = False
                    await ws.send(json.dumps({"jsonrpc": "2.0", "id": mid, "error": {"code": -32000, "message": "reply lost"}}))
                else: await ws.send(json.dumps({"jsonrpc": "2.0", "id": mid, "result": {
                    "admission_id": sub_id, "status": "admitted", "session_id": "live-contract-1", "execution_generation": state["gen"],
                }}))
                await ws.send(json.dumps({"jsonrpc": "2.0", "method": "event", "params": {"type": "message.start", "session_id": "live-contract-1", "execution_generation": state["gen"], "payload": {}}}))
                if not state["hold_reply"]:
                    await ws.send(json.dumps({"jsonrpc": "2.0", "method": "event", "params": {"type": "message.complete", "session_id": "live-contract-1", "execution_generation": state["gen"], "payload": {"text": f"Claude: Got {params.get('text')}", "revision": state["rev"]}}}))
            elif method == "session.interrupt":
                if not isinstance(params.get("execution_generation"), int) or isinstance(params.get("execution_generation"), bool):
                    await ws.send(json.dumps({"jsonrpc": "2.0", "id": mid, "error": {"code": 4001, "message": "invalid_params", "data": {"fields": ["execution_generation"]}}}))
                    continue
                await ws.send(json.dumps({"jsonrpc": "2.0", "id": mid, "result": {"interrupted": True, "execution_generation": params["execution_generation"]}}))
            elif method == "session.mutate":
                if params.get("operation") != "compress" or not isinstance(params.get("request_id"), str) or not isinstance(params.get("expected_revision"), int) or not isinstance(params.get("expected_generation"), int):
                    await ws.send(json.dumps({"jsonrpc": "2.0", "id": mid, "error": {"code": 4001, "message": "invalid_params"}}))
                    continue
                if params["expected_revision"] != state["rev"]:
                    await ws.send(json.dumps({"jsonrpc": "2.0", "id": mid, "error": {"code": 4009, "message": "revision conflict"}}))
                    continue
                state["rev"] += 1
                await ws.send(json.dumps({"jsonrpc": "2.0", "id": mid, "result": {"status": "committed", "revision": state["rev"], "execution_generation": state["gen"]}}))

    ws_srv = await websockets.serve(hermes_ws, "127.0.0.1", 0, origins=[PUBLIC_ORIGIN])
    ws_port = ws_srv.sockets[0].getsockname()[1]
    with tempfile.TemporaryDirectory() as d:
        td = Path(d)
        (td / "config.yaml").write_text(f"webapp:\\n  public_url: {PUBLIC_ORIGIN}\\n", encoding="utf-8")
        app = create_app(
            hermes_home=td,
            webapp_url=f"http://127.0.0.1:{http_port}",
            ws_upstream_url=f"ws://127.0.0.1:{ws_port}",
            voice_url="http://127.0.0.1:9/v1", ears_url="http://127.0.0.1:9/v1", card_url="",   # never the real ones: on the Beast they'd load and speak
            auth_checker=lambda r: True,
        )
        @app.get("/_test_calls")
        async def _tc():
            return state
        @app.post("/_test_hold/{flag}")
        async def _th(flag: int):
            state["hold_reply"] = bool(flag)
            return {"ok": True}
        @app.post("/_test_lose_ack")
        async def _tl():
            state["lose_next_ack"] = True
            return {"ok": True}
        @app.post("/_test_shutdown")
        async def _ts():
            uv.should_exit = True
            return {"ok": True}
        cfg = uvicorn.Config(app, host="127.0.0.1", port=0, log_level="warning")
        uv = uvicorn.Server(cfg)
        task = asyncio.create_task(uv.serve())
        while not uv.started:
            await asyncio.sleep(0.02)
        gui_port = uv.servers[0].sockets[0].getsockname()[1]
        print(f"READY:{gui_port}", flush=True)
        await task
        http_srv.shutdown()
        ws_srv.close()

asyncio.run(main())
`], { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });

  try {
    const guiPort = await new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error('Timed out waiting for test GUI server: ' + buf)), 15000);
      py.stdout.on('data', (c) => {
        buf += c.toString();
        const m = buf.match(/READY:(\d+)/);
        if (m) { clearTimeout(timer); resolve(Number(m[1])); }
      });
      py.stderr.on('data', (c) => { buf += c.toString(); });
      py.on('exit', (code) => { clearTimeout(timer); reject(new Error('GUI server exited ' + code + ': ' + buf)); });
    });

    const base = `http://127.0.0.1:${guiPort}`;
    const html = readFileSync('jarvis/gui/index.html', 'utf8');
    const script = html.match(/<script>([\s\S]*)<\/script>/)[1];
    const els = {};
    let drawerHtml = '';
    const threadItems = [];
    const makeEl = (id) => {
      const obj = {
        id,
        value: '',
        textContent: '',
        innerHTML: '',
        className: '',
        classList: { add() {}, remove() {}, toggle() {} },
        dataset: {},
        style: {},
        scrollTop: 0,
        scrollHeight: 0,
        onclick: null,
        setAttribute() {},
        getAttribute: () => null,
        focus() {},
        click() {},
        addEventListener(ev, fn) { if (ev === 'click') obj.onclick = fn; },
        appendChild(ch) {
          if (id === 'threadWrap' && ch) threadItems.push({ cls: String(ch.className || ''), html: String(ch.innerHTML || ch.textContent || '') });
        },
        querySelectorAll: () => [],
        querySelector: () => null,
      };
      if (id === 'threadWrap') {
        let twHtml = '';
        Object.defineProperty(obj, 'innerHTML', {
          get() { return twHtml; },
          set(v) { twHtml = String(v); if (!v) threadItems.length = 0; },
        });
      }
      if (id === 'drawerBody') {
        Object.defineProperty(obj, 'innerHTML', {
          get() { return drawerHtml; },
          set(v) { drawerHtml = String(v); },
        });
      }
      return obj;
    };
    const $ = (id) => (els[id] ??= makeEl(id));
    const document = { visibilityState: 'visible', addEventListener() {}, getElementById: $, createElement: () => makeEl('dyn'), createElementNS: () => makeEl('svg'), body: makeEl('body') };
    const window = { addEventListener() {}, innerWidth: 1200 };
    const screenFetch = (url, opts = {}) => fetch(url.startsWith('http') ? url : `${base}${url}`, {
      ...opts,
      headers: { Connection: 'close', Origin: base, ...(opts.headers || {}) },
    });
    const openSocks = new Set();
    const openTimers = new Set();
    const testSetTimeout = (fn, ms, ...a) => {
      const id = setTimeout(() => { openTimers.delete(id); fn(...a); }, ms);
      openTimers.add(id);
      return id;
    };
    const testClearTimeout = (id) => { openTimers.delete(id); clearTimeout(id); };
    class ScreenWS extends globalThis.WebSocket {
      constructor(url, protos) {
        super(url, protos);
        openSocks.add(this);
        this.addEventListener('close', () => openSocks.delete(this));
      }
    }
    try {
      new Function('document', 'window', 'fetch', 'WebSocket', 'location', 'crypto', 'setTimeout', 'clearTimeout', script)(
        document, window, screenFetch, ScreenWS, { protocol: 'http:', host: `127.0.0.1:${guiPort}`, pathname: '/', search: '' }, webcrypto, testSetTimeout, testClearTimeout
      );

      // Wait for the thing itself, not for a set time: a slow machine must not fail this.
      const until = async (what, fn) => {
        for (const end = Date.now() + 15000; Date.now() < end;) { if (await fn()) return; await new Promise((r) => setTimeout(r, 20)); }
        assert.fail(`timed out waiting for ${what}: ${JSON.stringify(threadItems)}`);
      };
      const state = () => fetch(`${base}/_test_calls`, { headers: { Connection: 'close' } }).then((r) => r.json());
      const post = (path) => fetch(`${base}${path}`, { method: 'POST', headers: { Connection: 'close' } });
      const say = (text) => { $('typeInput').value = text; $('typeForm').onsubmit({ preventDefault() {} }); };
      const refusals = () => threadItems.filter((x) => x.cls === 'refusal-note');
      const answers = () => threadItems.filter((x) => x.cls.includes('msg-jarvis')).length;
      const answered = (text) => threadItems.filter((x) => x.html.includes(`Got ${text}`)).length;
      const usage = async (btn) => { $(btn).onclick = null; $('btnOpenUsage').onclick(); await until(btn, () => $(btn).onclick); await $(btn).onclick(); };
      await until('the screen to join JARVIS', async () => (await state()).calls.some((c) => c.method === 'session.create'));

      // 1. Send typed message -> first attempt hits simulated transient failure, retry reuses SAME submission_id
      say('First real message');
      await until('the failure to show', () => refusals().some((x) => /simulated transient send failure/.test(x.html)));
      say('First real message');
      await until('the first answer', () => answered('First real message') === 1);
      assert.deepEqual(refusals(), []);

      // 2. Send same text AGAIN as a second distinct message (with reply held) -> MUST get a NEW submission_id, then Stop while thinking -> MUST send execution_generation & hold_queue
      await post('/_test_hold/1');
      say('First real message');
      await until('the second answer to start', () => answers() === 2);
      await $('btnTalkStop').onclick();
      await post('/_test_hold/0');

      // 3. Open Usage drawer -> Shorten chat -> MUST send session.mutate (operation: compress), NOT session.compress
      await usage('btnShortenChat');

      // 4. Start fresh -> MUST send session.create without force_new leaking upstream
      await usage('btnStartFresh');
      assert.deepEqual(refusals(), []);

      // 5. A send that looked failed but was answered: the same words later are a NEW message, so they get their own answer
      await post('/_test_lose_ack');
      say('And now?');
      await until('the answer whose send looked failed', () => answered('And now?') === 1);
      say('And now?');
      await until('an answer to the same words again', () => answered('And now?') === 2);

      // 6. Another open page starts fresh, so this page no longer knows the revision: Shorten chat MUST still send the right one
      const other = new ScreenWS(`ws://127.0.0.1:${guiPort}/api/ws?profile=jarvis`);
      await new Promise((r) => { other.onopen = r; });
      other.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session.create', params: { profile: 'jarvis', force_new: true } }));
      await until('the fresh thread', () => threadItems.some((x) => /Started a fresh thread/.test(x.html)) && answers() === 0);
      await usage('btnShortenChat');
      assert.deepEqual(refusals(), []);

      const callsRes = await state();
      const methods = callsRes.calls.map((c) => c.method);
      const submits = callsRes.calls.filter((c) => c.method === 'prompt.submit');
      const interrupts = callsRes.calls.filter((c) => c.method === 'session.interrupt');
      const mutates = callsRes.calls.filter((c) => c.method === 'session.mutate');

      assert.equal(methods.includes('session.compress'), false);
      assert.equal(submits.length, 5);
      assert.equal(Boolean(submits[0].params.submission_id), true);
      assert.equal(submits[0].params.submission_id, submits[1].params.submission_id);   // retry reused same id
      assert.notEqual(submits[1].params.submission_id, submits[2].params.submission_id); // next message got fresh id
      assert.notEqual(submits[3].params.submission_id, submits[4].params.submission_id); // answered, so not a retry
      assert.equal(callsRes.executed_prompts.length, 4);
      assert.equal(interrupts.length, 1);
      assert.equal(interrupts[0].params.execution_generation, 6);
      assert.equal(interrupts[0].params.hold_queue, true);
      assert.equal(mutates.length, 2);
      assert.equal(mutates[0].params.operation, 'compress');
      assert.equal(mutates[0].params.expected_revision, 2);
      assert.equal(mutates[1].params.expected_revision, 3);
      assert.equal(mutates[0].params.expected_generation, 6);
      assert.equal(Boolean(mutates[0].params.request_id), true);
    } finally {
      for (const id of openTimers) clearTimeout(id);
      openTimers.clear();
      const wsCloses = [...openSocks].map((s) => (s.readyState === 3 ? Promise.resolve() : new Promise((r) => {
        s.addEventListener('close', r, { once: true });
        try { s.close(); } catch { r(); }
      })));
      await Promise.race([Promise.all(wsCloses), new Promise((r) => setTimeout(r, 300))]);
    }
  } finally {
    const closed = new Promise((r) => py.once('close', r));
    py.kill('SIGKILL');
    py.stdout?.destroy();
    py.stderr?.destroy();
    await closed;
  }
  };
  execFileSync(
    process.execPath,
    ['--input-type=module', '-e', `(${runContractCheck.toString()})(${JSON.stringify(REPO_ROOT)}).then(() => process.exit(0), (e) => { console.error(e); process.exit(1); })`],
    { cwd: REPO_ROOT, stdio: 'inherit', timeout: 90000, env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } }
  );
});

test('jarvis gui: Shorten chat noop, Stop leaves no empty bubble or keeps partial, and Stop broadcasts or shows refusal across desktop & phone width', { skip: SCREEN_SKIP }, async () => {
  const { execFileSync } = await import('node:child_process');
  const { readFileSync } = await import('node:fs');

  // 1. Server test: turn.stopped is broadcast ONLY after Hermes accepts session.interrupt, and NOT on refusal
  const srv = runPythonTest(`
import asyncio, json, sys
sys.path.insert(0, "jarvis")
from gui.server import _SharedScreenHub

class CapWs:
    def __init__(self): self.sent = []
    async def send_text(self, t): self.sent.append(json.loads(t))
class FakeUp:
    close_code = None
    def __init__(self):
        self.q = asyncio.Queue()
        self.refuse = True
    def __aiter__(self): return self
    async def __anext__(self): return json.dumps(await self.q.get())
    async def send(self, raw):
        m = json.loads(raw)
        if m["method"] == "session.interrupt" and self.refuse:
            await self.q.put({"jsonrpc": "2.0", "id": m["id"], "error": {"code": 4001, "message": "stale_generation"}})
        else:
            await self.q.put({"jsonrpc": "2.0", "id": m["id"], "result": {"interrupted": True}})

async def main():
    hub = _SharedScreenHub("ws://x", "http://x")
    d, p, up = CapWs(), CapWs(), FakeUp()
    hub.clients.update([d, p]); hub.upstream = up; hub.live_session_id = "s1"; hub.execution_generation = 4
    task = asyncio.create_task(hub._read_upstream_loop(up))
    async def settle():
        while not up.q.empty() or hub.pending_rpc: await asyncio.sleep(0.01)
        await asyncio.sleep(0.01)
    await hub.handle_client_text(d, json.dumps({"jsonrpc": "2.0", "id": 1, "method": "session.interrupt", "params": {}}))
    await settle()
    after_refusal = {"d_errs": [m.get("error", {}).get("message") for m in d.sent if "error" in m], "p_events": [m.get("params", {}).get("type") for m in p.sent], "turn_stopped": hub.turn_stopped}
    up.refuse = False
    await hub.handle_client_text(d, json.dumps({"jsonrpc": "2.0", "id": 2, "method": "session.interrupt", "params": {}}))
    await settle()
    after_accept = {"p_events": [m.get("params", {}).get("type") for m in p.sent], "turn_stopped": hub.turn_stopped}
    task.cancel()
    print(json.dumps({"after_refusal": after_refusal, "after_accept": after_accept}))

asyncio.run(main())
`);
  assert.deepEqual(srv.after_refusal, { d_errs: ['stale_generation'], p_events: [], turn_stopped: false });
  assert.deepEqual(srv.after_accept, { p_events: ['turn.stopped'], turn_stopped: true });

  // 2. Client UI tests across BOTH desktop (1200px) and phone (390px) widths
  const html = readFileSync('jarvis/gui/index.html', 'utf8');
  const script = html.match(/<script>([\s\S]*)<\/script>/)[1];

  const runWidthSuite = async (innerWidth) => {
    const els = {}, items = [], socks = [];
    const cardPill = { dataset: { cardId: 'DEMO-1' } };
    let mutateMode = 'noop', refuseInterrupt = false, drawerHtml = '', spoken = 0;
    const mk = (id) => {
      const o = {
        id, value: '', textContent: '', innerHTML: '', className: '',
        classList: { add() {}, remove() {}, toggle() {} }, dataset: {}, style: {},
        scrollTop: 0, scrollHeight: 0, onclick: null,
        setAttribute() {}, getAttribute: () => null, focus() {}, click() {},
        addEventListener(ev, fn) { if (ev === 'click') o.onclick = fn; },
        appendChild(ch) {
          if (id === 'threadWrap' && ch) items.push({ cls: String(ch.className || ''), html: String(ch.innerHTML || ''), text: String(ch.textContent || '') });
        },
        querySelectorAll: (sel) => (id === 'threadWrap' && sel === '[data-card-id]' ? [cardPill] : []), querySelector: () => null,
      };
      if (id === 'threadWrap') {
        let h = '';
        Object.defineProperty(o, 'innerHTML', { get: () => h, set(v) { h = String(v); if (!v) items.length = 0; } });
      }
      if (id === 'drawerBody') {
        Object.defineProperty(o, 'innerHTML', { get: () => drawerHtml, set(v) { drawerHtml = String(v); } });
      }
      return o;
    };
    const $ = (id) => (els[id] ??= mk(id));
    let holdState = null;
    const fetch = async (u) => {
      const reply = await answer(u);
      if (holdState && String(u).includes('/state')) await holdState;
      return reply;
    };
    const answer = async (u) => (String(u).includes('/tts') ? (spoken++, new Promise(() => {})) : {
      ok: true, status: 200,
      json: async () => String(u).endsWith('/board') ? ({ ok: true, waiting_approvals: [], in_progress: [{ card: 'DEMO-2', title: 'Made-up card' }], in_review: [] }) : String(u).includes('/state') ? ({
        active_brain: 'Claude', active_model: 'claude-sonnet-5-5', voice: 'Jarvis Voice 1 (local)',
        dials: { humour: 40, bluntness: 65, speak_up: 30 },
        usage: { calls: 1, daily_call_limit: 200, limit_reached: false, reset_label: '00:00 UTC', chat_tokens: 8050, compaction_target: 40000 },
        thread: { session_id: 's1', messages: [] },
      }) : ({ ticket: 't' }),
    });
    class WebSocket {
      static OPEN = 1; readyState = 1;
      constructor() { socks.push(this); setTimeout(() => this.onopen && this.onopen(), 5); }
      send(raw) {
        const m = JSON.parse(raw);
        setTimeout(() => {
          if (m.method === 'session.create' || m.method === 'session.resume') {
            this.onmessage({ data: JSON.stringify({ id: m.id, result: { session_id: 'live-1', execution_generation: 2, revision: 1 } }) });
          } else if (m.method === 'session.mutate') {
            this.onmessage({ data: JSON.stringify({ id: m.id, result: { status: mutateMode, revision: mutateMode === 'noop' ? 1 : 2, execution_generation: 2 } }) });
          } else if (m.method === 'session.interrupt') {
            if (refuseInterrupt) this.onmessage({ data: JSON.stringify({ id: m.id, error: { code: 4001, message: 'stale_generation' } }) });
            else this.onmessage({ data: JSON.stringify({ id: m.id, result: { interrupted: true } }) });
          } else {
            this.onmessage({ data: JSON.stringify({ id: m.id, result: { accepted: true } }) });
          }
        }, 5);
      }
      close() {}
    }
    const document = { visibilityState: 'visible', addEventListener() {}, getElementById: $, createElement: () => mk('d'), createElementNS: () => mk('s'), body: mk('body') };
    new Function('document', 'window', 'fetch', 'WebSocket', 'location', script)(document, { addEventListener() {}, innerWidth }, fetch, WebSocket, { protocol: 'http:', host: '127.0.0.1:8465' });
    const tick = (ms = 40) => new Promise((r) => setTimeout(r, ms));
    await tick(80);
    const ws = socks.at(-1);

    // Point 1: Shorten chat with nothing to shorten says "Nothing to shorten yet"
    $('btnOpenUsage').onclick();
    await tick(20);
    await $('btnShortenChat').onclick();
    await tick(40);
    assert.equal(items.some((x) => x.cls === 'thread-note' && x.text === 'Nothing to shorten yet'), true);

    // Point 2a: Stop after message.start (no delta yet) + empty interrupted message.complete -> NO empty assistant bubble
    ws.onmessage({ data: JSON.stringify({ method: 'event', params: { type: 'message.start', payload: {} } }) });
    await tick(20);
    await $('btnTalkStop').onclick();
    await tick(30);
    ws.onmessage({ data: JSON.stringify({ method: 'event', params: { type: 'message.complete', payload: { text: '', status: 'interrupted', speak: false } } }) });
    await tick(30);
    assert.equal(items.some((x) => x.cls.includes('msg-jarvis')), false);
    assert.equal(items.some((x) => x.cls === 'thread-note' && x.text === 'Stopped'), true);

    // Point 2b: Stop after partial delta -> partial text stays, marked as Stopped
    ws.onmessage({ data: JSON.stringify({ method: 'event', params: { type: 'message.start', payload: {} } }) });
    ws.onmessage({ data: JSON.stringify({ method: 'event', params: { type: 'message.delta', payload: { text: 'Claude: Partial reply' } } }) });
    await tick(20);
    await $('btnTalkStop').onclick();
    await tick(30);
    const jarvisBubbles = items.filter((x) => x.cls.includes('msg-jarvis'));
    assert.equal(jarvisBubbles.length, 1);
    assert.equal(jarvisBubbles[0].html.includes('>Partial reply<'), true);
    assert.equal(jarvisBubbles[0].html.includes('Stopped'), true);

    // Point 3a: turn.stopped from another screen removes empty streaming bubble & shows "Stopped"
    ws.onmessage({ data: JSON.stringify({ method: 'event', params: { type: 'message.start', payload: {} } }) });
    ws.onmessage({ data: JSON.stringify({ method: 'event', params: { type: 'turn.stopped', payload: {} } }) });
    await tick(30);
    assert.equal(items.filter((x) => x.cls.includes('msg-jarvis')).length, 1);
    assert.equal(items.filter((x) => x.cls === 'thread-note' && x.text === 'Stopped').length >= 2, true);

    // Point 3b: Refused Stop shows refusal instead of claiming "Stopped"
    const stoppedNotesBefore = items.filter((x) => x.cls === 'thread-note' && x.text === 'Stopped').length;
    refuseInterrupt = true;
    ws.onmessage({ data: JSON.stringify({ method: 'event', params: { type: 'message.start', payload: {} } }) });
    await tick(20);
    await $('btnTalkStop').onclick();
    await tick(30);
    assert.equal(items.some((x) => x.cls === 'refusal-note' && x.html.includes('Could not stop:') && x.html.includes('stale_generation')), true);
    assert.equal(items.filter((x) => x.cls === 'thread-note' && x.text === 'Stopped').length, stoppedNotesBefore);

    // Hermes ends a stopped answer with message.complete, before or after it accepts the Stop
    const send = (type, payload = {}) => ws.onmessage({ data: JSON.stringify({ method: 'event', params: { type, payload } }) });
    const ask = async (q) => { send('message.complete', { text: 'Claude: done', speak: false }); send('user.message', { text: q }); send('message.start'); await tick(10); };
    const since = (q) => items.slice(items.findIndex((x) => x.html.includes(q)) + 1).filter((x) => x.cls.includes('msg-jarvis'));
    const refused = () => items.some((x) => x.cls === 'refusal-note' && x.html.includes('Could not stop'));
    const clear = () => $('btnDismissRefusal').onclick();
    clear();
    for (const [q, stop] of [['kept-here', () => $('btnTalkStop').onclick()], ['kept-elsewhere', () => send('turn.stopped')]]) {
      refuseInterrupt = false;
      await ask(q);
      send('message.delta', { text: 'Claude: Part' });
      await stop();
      send('message.delta', { text: ' one' });   // was already on its way
      send('message.complete', { text: 'Claude: Part one', status: 'interrupted' });
      await tick(20);
      assert.equal(since(q).length, 1, q);       // one bubble, not the part-answer twice
      assert.match(since(q)[0].html, /Stopped[^]*>Part one</);
    }
    for (const refuse of [false, true]) {        // the answer ends while Stop is on its way: not read out, not left "thinking"
      refuseInterrupt = refuse;
      await ask(`race-${refuse}`);
      const before = spoken, stopping = $('btnTalkStop').onclick();
      send('message.complete', { text: 'Claude: Whole answer', status: 'complete' });
      await stopping; await tick(20);
      assert.equal(spoken, before);
      assert.equal(since(`race-${refuse}`).length, 1);
      assert.equal($('btnTalkStop').textContent, 'Talk');
    }
    clear();
    await ask('spoken-answer');                  // only the voice is going: it stops, even if Hermes has nothing to stop
    send('message.complete', { text: 'Claude: Read me out' });
    const stopping = $('btnTalkStop').onclick();
    await stopping; await tick(20);
    assert.equal(refused(), false);
    assert.equal(items.at(-1).text, 'Stopped');

    // Another message sent before the first is answered sits below the waiting answer: that answer must still be tidied up
    const blank = () => items.filter((x) => x.cls.includes('msg-jarvis') && x.html.includes('<div class="msg-text"></div>')).length;
    for (const [q, stop] of [['two-here', () => $('btnTalkStop').onclick()], ['two-elsewhere', () => send('turn.stopped')]]) {
      await ask(q);
      send('user.message', { text: `${q}-again` });
      await stop();
      send('message.complete', { text: '', status: 'interrupted' });
      await tick(20);
      assert.equal(blank(), 0, `${q}: empty bubble left after Stop`);
      await ask(`${q}-part`);
      send('message.delta', { text: 'Claude: Half' });
      send('user.message', { text: `${q}-more` });
      await stop();
      send('message.complete', { text: 'Claude: Half of it', status: 'interrupted' });
      await tick(20);
      assert.equal(since(`${q}-part`).length, 1, `${q}: stopped answer shown twice`);
    }
    await ask('two-answered');                   // nobody pressed Stop
    send('user.message', { text: 'and-another' });
    send('message.delta', { text: 'Claude: One' });
    send('message.complete', { text: 'Claude: One answer', speak: false });
    assert.equal(blank(), 0, 'empty bubble left beside a finished answer');
    assert.equal(since('two-answered').length, 1);
    send('message.start');                       // the second one gets its own answer, below it
    send('message.complete', { text: 'Claude: Two answer', speak: false });
    assert.equal(since('and-another').length, 1);
    await ask('goes-wrong');
    send('turn.error', { message: 'made-up fault' });
    assert.equal(blank(), 0, 'empty bubble left after an error');
    // The thread is scrolled to its end, so anywhere else the reason is out of sight in a long chat
    assert.match(items.at(-1).html, /made-up fault/, 'the error is not where the thread is scrolled to');

    await cardPill.onclick();                    // a card opened from an answer, before the Sources button was ever used
    await tick(20);
    assert.match(drawerHtml, /Made-up card/, 'Sources says no cards are loaded under an open card');

    els.btnOpenUsage.onclick();
    await tick(20);
    assert.match(drawerHtml, /8,050 \/ 40,000/);
    await els.btnStartFresh.onclick();
    els.btnOpenUsage.onclick();
    assert.equal(drawerHtml.includes('8,050'), false, "a fresh chat shows the old chat's fullness");

    let letGo;                                   // the same, when the old chat's figures arrive after Start fresh
    holdState = new Promise((r) => { letGo = r; });
    await ask('figures-still-coming');
    send('message.complete', { text: 'Claude: Done', speak: false });
    els.btnOpenUsage.onclick();
    await els.btnStartFresh.onclick();
    letGo();
    await tick(20);
    els.btnOpenUsage.onclick();
    assert.equal(drawerHtml.includes('8,050'), false, "late figures put the old chat's fullness on a fresh chat");
  };

  await runWidthSuite(1200);   // desktop
  await runWidthSuite(390);    // phone
});

test('jarvis gui: #341 points 3 & 4 — Brain status/passages, board card open, usage fullness/tokens/allowance/last-shortened and unknown fallback', { skip: SCREEN_SKIP }, async () => {
  const { readFileSync } = await import('node:fs');

  // 1. Server check: Brain config status (no local index/copy), compaction_target from config, skips empty ws_orphan_reap session, reads usage.jsonl & parent_session_id last_shortened
  const py = runPythonTest(`
import json, sqlite3, sys, tempfile
from pathlib import Path
from fastapi.testclient import TestClient
sys.path.insert(0, "jarvis")
from gui.server import create_app

with tempfile.TemporaryDirectory() as d:
    td = Path(d)
    (td / "config.yaml").write_text(
        "webapp:\\n  public_url: https://beast.example.ts.net:8452\\n"
        "compression:\\n  threshold_tokens: 45000\\n"
        "mcp_servers:\\n"
        "  staple_brain:\\n    command: node\\n"
        "  warwick_brain:\\n    command: node\\n",
        encoding="utf-8",
    )
    pdata = td / "plugin-data" / "jarvis-guard"
    pdata.mkdir(parents=True)
    from datetime import datetime, timezone
    today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    (pdata / "usage.jsonl").write_text(
        json.dumps({"day_utc": today, "session_id": "s-real", "model": "claude-sonnet-5-5", "input_tokens": 120, "cache_read_tokens": 11000, "cache_write_tokens": 500, "output_tokens": 80}) + "\\n" +
        json.dumps({"day_utc": today, "session_id": "s-real", "model": "claude-sonnet-5-5", "input_tokens": 40, "cache_read_tokens": 13500, "cache_write_tokens": 200, "output_tokens": 60}) + "\\n",
        encoding="utf-8",
    )
    conn = sqlite3.connect(td / "state.db")
    conn.execute("CREATE TABLE sessions (id TEXT, model TEXT, title TEXT, started_at REAL, parent_session_id TEXT, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER)")
    conn.execute("CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, tool_name TEXT, timestamp REAL, token_count INTEGER, active INTEGER, compacted INTEGER, _compressed_summary TEXT)")
    conn.execute("INSERT INTO sessions VALUES ('s-real', 'claude-sonnet-5-5', 'Real', 1700000100.0, 's-parent', 160, 140, 24500, 700)")
    conn.execute("INSERT INTO sessions VALUES ('s-empty-orphan', 'claude-sonnet-5-5', '', 1700000500.0, NULL, 0, 0, 0, 0)")
    conn.execute("INSERT INTO messages VALUES (1, 's-real', 'user', 'Check STA-174', NULL, 1700000110.0, NULL, 1, 0, NULL)")
    conn.execute("INSERT INTO messages VALUES (2, 's-real', 'assistant', 'Claude: STA-174 is open.', NULL, 1700000120.0, NULL, 1, 0, NULL)")
    conn.commit(); conn.close()

    app = create_app(
        hermes_home=td,
        board_caller=lambda tool, args: {"card": args.get("card"), "title": "JARVIS GUI", "status": "in_progress", "owner": "Stark", "description": "Real board description"} if tool == "read_card" else [],
        auth_checker=lambda r: True,
    )
    c = TestClient(app)
    h = c.get("/jarvis-api/health").json()
    b = c.get("/jarvis-api/brain").json()
    st = c.get("/jarvis-api/state").json()
    card = c.get("/jarvis-api/card/STA-174").json()
    print(json.dumps({"health": h, "brain": b, "state": st, "card": card}))
`);
  assert.equal(py.health.brain_connected, true);
  assert.equal(py.health.brains.length, 2);
  assert.equal(py.brain.connected, true);
  assert.equal(py.brain.local_index, false);
  assert.equal(py.brain.local_copy, false);
  assert.equal(py.brain.read_only, true);
  assert.equal(py.state.thread.session_id, 's-real');
  assert.equal(py.state.usage.compaction_target, 45000);
  assert.equal(py.state.usage.chat_tokens, 13800);
  assert.equal(py.state.usage.thread_tokens, 25500);
  assert.notEqual(py.state.usage.last_shortened, 'Not shortened yet');
  assert.notEqual(py.state.usage.last_shortened, 'unknown');
  assert.equal(py.card.card.title, 'JARVIS GUI');

  // 2. Client UI check at desktop & phone widths: board card opens, live session.stats + session.account_usage update drawer, missing values show "unknown"
  const html = readFileSync('jarvis/gui/index.html', 'utf8');
  const script = html.match(/<script>([\s\S]*)<\/script>/)[1];

  const checkUi = async (innerWidth, withLiveUsage) => {
    const els = {}, cardBtns = [], socks = [];
    let drawerHtml = '', statsUp = withLiveUsage;
    const mk = (id) => {
      const o = {
        id, value: '', textContent: '', innerHTML: '', className: '',
        classList: { add() {}, remove() {}, toggle() {} }, dataset: {}, style: {},
        scrollTop: 0, scrollHeight: 0, onclick: null,
        setAttribute() {}, getAttribute: () => null, focus() {}, click() {},
        addEventListener(ev, fn) { if (ev === 'click') o.onclick = fn; },
        appendChild(ch) {
          if (id === 'threadWrap' && ch && String(ch.innerHTML || '').includes('data-card-id="STA-174"')) {
            const btn = mk('cardBtn');
            btn.dataset = { cardId: 'STA-174' };
            cardBtns.push(btn);
          }
        },
        querySelectorAll: (sel) => (id === 'threadWrap' && sel === '[data-card-id]' ? cardBtns : []),
        querySelector: () => null,
      };
      if (id === 'drawerBody') {
        Object.defineProperty(o, 'innerHTML', { get: () => drawerHtml, set(v) { drawerHtml = String(v); } });
      }
      return o;
    };
    const $ = (id) => (els[id] ??= mk(id));
    const fetch = async (u) => ({
      ok: true, status: 200,
      json: async () => {
        if (String(u).includes('/jarvis-api/card/STA-174')) return py.card;
        if (String(u).includes('/jarvis-api/state')) {
          return withLiveUsage ? py.state : ({
            active_brain: 'Claude', active_model: 'claude-sonnet-5-5', voice: 'Jarvis',
            dials: { humour: 40, bluntness: 65, speak_up: 30 },
            usage: null,
            thread: { session_id: 's-real', messages: py.state.thread.messages },
          });
        }
        return { ticket: 't' };
      },
    });
    class WebSocket {
      static OPEN = 1; readyState = 1;
      constructor() { socks.push(this); setTimeout(() => this.onopen(), 5); }
      send(raw) {
        const m = JSON.parse(raw);
        setTimeout(() => {
          if (m.method === 'session.stats') {
            if (statsUp) this.onmessage({ data: JSON.stringify({ id: m.id, result: { context_tokens: 18500, context_length: 500000, input_tokens: 300, cache_read_tokens: 25000, cache_write_tokens: 800, output_tokens: 400 } }) });
            else this.onmessage({ data: JSON.stringify({ id: m.id, error: { code: -32601, message: 'unknown' } }) });
          } else if (m.method === 'session.account_usage') {
            if (withLiveUsage) this.onmessage({ data: JSON.stringify({ id: m.id, result: { lines: ['Claude Code', 'Current session: 88% remaining (12% used) • resets 18:00 UTC', 'Current week: 4% remaining (96% used)'] } }) });
            else this.onmessage({ data: JSON.stringify({ id: m.id, error: { code: -32601, message: 'unknown' } }) });
          } else {
            this.onmessage({ data: JSON.stringify({ id: m.id, result: { session_id: 'live-1' } }) });
          }
        }, 5);
      }
      close() {}
    }
    const document = { visibilityState: 'visible', addEventListener() {}, getElementById: $, createElement: () => mk('d'), createElementNS: () => mk('s'), body: mk('body') };
    new Function('document', 'window', 'fetch', 'WebSocket', 'location', script)(document, { addEventListener() {}, innerWidth }, fetch, WebSocket, { protocol: 'http:', host: '127.0.0.1:8465' });
    const tick = (ms = 50) => new Promise((r) => setTimeout(r, ms));
    await tick(80);

    // Board card click opens card title & passage
    assert.equal(cardBtns.length >= 1, true);
    cardBtns[0].onclick();
    await tick(40);
    assert.equal(drawerHtml.includes('STA-174 — JARVIS GUI'), true);
    assert.equal(drawerHtml.includes('Real board description'), true);

    // Usage drawer shows live fullness, conversation tokens, allowance, last shortened, or "unknown"
    $('btnOpenUsage').onclick();
    await tick(60);
    if (withLiveUsage) {
      assert.equal(drawerHtml.includes('18,500 / 45,000 (41%)'), true);
      assert.equal(drawerHtml.includes('25,500'), true);   // the saved total, not Hermes's running counter (26,500)
      assert.equal(drawerHtml.includes('88% remaining (12% used)'), true);
      assert.equal(drawerHtml.includes('Current week: 4% remaining'), true);   // the week is never hidden behind the session
      assert.equal(drawerHtml.includes('unknown'), true); // Gemini reset time still unknown
      statsUp = false;                                    // Hermes stops answering: its last figure isn't shown as current
      $('btnOpenUsage').onclick(); $('btnOpenUsage').onclick();
      await tick(60);
      assert.equal(drawerHtml.includes('13,800 / 45,000 (31%)'), true);
    } else {
      assert.equal((drawerHtml.match(/unknown/g) || []).length >= 8, true);
    }
  };

  await checkUi(1200, true);
  await checkUi(390, true);
  await checkUi(1200, false);
});

test('jarvis gui: after a restart, "Current fullness" never shows the size from before the last shortening', { skip: SCREEN_SKIP }, () => {
  const res = runPythonTest(`
import json, sqlite3, sys, tempfile
from pathlib import Path
sys.path.insert(0, "jarvis")
from gui.server import _read_shared_thread
T = 1700000000.0
def size(rows, calls, *, saved=None, hub=0.0, active="s"):
    """rows: (role, time, is_summary) in the order Hermes wrote them. A new hub, as after a restart, knows no shortening time."""
    with tempfile.TemporaryDirectory() as d:
        c = sqlite3.connect(Path(d) / "state.db")
        c.execute("CREATE TABLE sessions (id TEXT, model TEXT, title TEXT, started_at REAL, parent_session_id TEXT)")
        c.execute("CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, tool_name TEXT, timestamp REAL, token_count INTEGER, active INTEGER, compacted INTEGER, _compressed_summary TEXT, message_uid TEXT)")
        c.execute("INSERT INTO sessions VALUES ('s', 'claude', 'T', ?, NULL)", (T,))
        last = max((i for i, r in enumerate(rows) if r[2]), default=-1)
        for i, (role, at, summary) in enumerate(rows):
            c.execute("INSERT INTO messages(session_id, role, content, timestamp, active, compacted, _compressed_summary) VALUES ('s', ?, ?, ?, ?, ?, ?)", (role, f"made up {i}", T + at, int(i >= last), int(i < last), "1" if summary else None))
        c.commit(); c.close()
        log = Path(d) / "plugin-data" / "jarvis-guard"; log.mkdir(parents=True)
        (log / "usage.jsonl").write_text("".join(json.dumps({"session_id": sid, "ts": T + at, "input_tokens": n}) + "\\n" for sid, at, n in calls), encoding="utf-8")
        if saved:
            rec = Path(d) / "plugin-data" / "jarvis-screen"; rec.mkdir(parents=True)
            (rec / "last-shortened.json").write_text(json.dumps({"session_id": "s", "summary_id": saved[0], "at": T + saved[1]}), encoding="utf-8")
        return _read_shared_thread(Path(d), active_session_id=active, shortened_at=hub)["chat_tokens"]
said = [("user", 10, 0), ("assistant", 20, 0)]
short = said + [("user", 10, 1), ("assistant", 20, 0)]       # the summary, then a kept message copied in with its old time
calls = [("s", 19.998, 20862), ("", 60, 11000)]              # the summary's own call has no chat id
ask = [("user", 100, 0), ("assistant", 110, 0)]
print(json.dumps({
    "never_shortened": size(said, calls),
    "screen_shortened": size(short, calls, saved=(3, 61)),
    "hermes_shortened": size(short, calls),
    "late_old_call": size(short, [("s", 23.8, 20862)]),
    "again_since_the_saved_one": size(short + ask + [("user", 100, 1), ("assistant", 110, 0)], calls + [("s", 109.998, 21000)], saved=(3, 61)),
    "again_since_the_hub_saw_one": size(short + ask + [("user", 100, 1), ("assistant", 110, 0)], calls + [("s", 109.998, 21000)], hub=T + 61),
    "asked_after_screen": size(short + ask, calls + [("s", 109.998, 9000)], saved=(3, 61)),
    "asked_after_hermes": size(short + ask, calls + [("s", 109.998, 9000)]),
    "asked_not_answered": size(short + ask[:1], calls),
    "fresh_chat_not_saved_yet": size(said, calls, active="new"),
    "shortened_mid_turn": size(short + [("assistant", 110, 0)], calls + [("s", 109.998, 9000)]),
}))
`);
  const unknown = ['screen_shortened', 'hermes_shortened', 'late_old_call', 'again_since_the_saved_one', 'again_since_the_hub_saw_one', 'asked_not_answered', 'fresh_chat_not_saved_yet'];
  assert.deepEqual(res, {
    never_shortened: 20862,
    ...Object.fromEntries(unknown.map((k) => [k, null])),
    asked_after_screen: 9000, asked_after_hermes: 9000, shortened_mid_turn: 9000,
  });
});

test('jarvis gui: an answer that was stopped still says so after a reload', { skip: SCREEN_SKIP }, () => {
  const res = runPythonTest(`
import json, sqlite3, sys, tempfile
from pathlib import Path
sys.path.insert(0, "jarvis")
from gui.server import _read_shared_thread
with tempfile.TemporaryDirectory() as d:
    c = sqlite3.connect(Path(d) / "state.db")
    c.execute("CREATE TABLE sessions (id TEXT, model TEXT, title TEXT, started_at REAL)")
    c.execute("CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, timestamp REAL, token_count INTEGER, finish_reason TEXT, active INTEGER, compacted INTEGER)")
    c.execute("INSERT INTO sessions VALUES ('s', 'claude', 'T', 1)")
    for i, (role, text, why) in enumerate([("user", "one", None), ("assistant", "Half an", "interrupted"), ("user", "two", None), ("assistant", "All of it", "stop")]):
        c.execute("INSERT INTO messages(session_id, role, content, timestamp, finish_reason, active, compacted) VALUES ('s', ?, ?, ?, ?, 1, 0)", (role, text, 1700000000 + i, why))
    c.commit(); c.close()
    print(json.dumps([bool(m.get("stopped")) for m in _read_shared_thread(Path(d))["messages"]]))
`);
  assert.deepEqual(res, [false, true, false, false]);
});

test('jarvis gui: a shortened chat still loads its newest messages and its own size, and a source keeps every passage', { skip: SCREEN_SKIP }, () => {
  const res = runPythonTest(`
import asyncio, json, sqlite3, sys, tempfile, time
from pathlib import Path
sys.path.insert(0, "jarvis")
from gui.server import _SharedScreenHub, _read_shared_thread, extract_brain_tool_sources
with tempfile.TemporaryDirectory() as d:
    c = sqlite3.connect(Path(d) / "state.db")
    c.execute("CREATE TABLE sessions (id TEXT, model TEXT, title TEXT, started_at REAL, parent_session_id TEXT)")
    c.execute("CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, tool_name TEXT, timestamp REAL, token_count INTEGER, active INTEGER, compacted INTEGER, _compressed_summary TEXT)")
    c.execute("INSERT INTO sessions VALUES ('old', 'claude', 'T', 100.0, NULL)")
    c.execute("INSERT INTO sessions VALUES ('new', 'claude', 'T', 200.0, 'old')")
    c.execute("INSERT INTO sessions VALUES ('alone', 'claude', 'T', 50.0, NULL)")
    for sid in ("old", "new", "alone"):
        c.execute("INSERT INTO messages(session_id, role, content, timestamp, active, compacted) VALUES (?, 'user', ?, 1.0, 1, 0)", (sid, sid + " question"))
    c.commit(); c.close()
    log = Path(d) / "plugin-data" / "jarvis-guard"; log.mkdir(parents=True)
    before = time.time() - 60
    (log / "usage.jsonl").write_text(json.dumps({"session_id": "alone", "ts": before, "input_tokens": 38000}) + "\\n", encoding="utf-8")
    followed = _read_shared_thread(Path(d), active_session_id="old")

    class Page:
        async def send_text(self, t): pass
    class Hermes:
        close_code = None
        def __init__(self): self.q, self.status = asyncio.Queue(), "noop"
        def __aiter__(self): return self
        async def __anext__(self): return json.dumps(await self.q.get())
        async def send(self, t): await self.q.put({"jsonrpc": "2.0", "id": json.loads(t)["id"], "result": {"status": self.status}})
    async def shorten():
        hub, up, out = _SharedScreenHub("ws://x", "http://x"), Hermes(), []
        hub.upstream = up; hub.live_session_id = "s"
        task = asyncio.create_task(hub._read_upstream_loop(up))
        for status in ("noop", "committed"):
            up.status = status
            await hub.handle_client_text(Page(), json.dumps({"jsonrpc": "2.0", "id": 1, "method": "session.mutate", "params": {"operation": "compress"}}))
            while hub.pending_rpc: await asyncio.sleep(0.01)
            out.append(_read_shared_thread(Path(d), active_session_id="alone", shortened_at=hub.shortened_at)["chat_tokens"])
        task.cancel()
        return out
    sizes = asyncio.run(shorten())
chunk = lambda n, words: f"  • v / v:{n}\\n    Video (2026-12-01): https://example.com/v\\n    {words}\\n"
text = "From Warwick's Brain\\n\\nSOURCE / CHUNK TRACE\\n" + chunk(1, "a" * 1100) + chunk(2, "b" * 900 + " the key fact")
passage = extract_brain_tool_sources("mcp__warwick_brain__ask", json.dumps({"result": text}))[1][0]["passage"]
print(json.dumps({"id": followed["session_id"], "texts": [m["text"] for m in followed["messages"]], "sizes": sizes, "kept": "the key fact" in passage}))
`);
  assert.deepEqual([res.id, res.texts], ['new', ['new question']]);   // a reload follows the chat into its new session
  assert.deepEqual(res.sizes, [38000, null]);                         // after shortening the old size isn't known to be right: "unknown"
  assert.equal(res.kept, true);
});

test('jarvis gui: #378 hides Hermes hand-over notes as JARVIS and Warwick across shortenings, keeps real user quotes, and wraps long text on phone', { skip: SCREEN_SKIP }, () => {
  const res = runPythonTest(`
import json, re, sqlite3, sys, tempfile
from pathlib import Path
from fastapi.testclient import TestClient
sys.path.insert(0, "jarvis")
from gui.server import create_app

handoff_a = (
    "[CONTEXT COMPACTION — REFERENCE ONLY] Earlier turns were compacted into the summary below. "
    "This is a handoff from a previous context window.\\n\\n"
    "## Historical Task Snapshot\\nOld turn 1.\\n\\n"
    "--- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---"
)
handoff_u_standalone = (
    "[CONTEXT COMPACTION — REFERENCE ONLY] Earlier turns were compacted into the summary below. "
    "This is a handoff from a previous context window.\\n\\n"
    "## Historical Task Snapshot\\nOld turn 2.\\n\\n"
    "--- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---"
)
handoff_u_merged = handoff_u_standalone + "\\n\\nKeep talking about the lighthouse. What does --- END OF CONTEXT SUMMARY --- mean?"
real_quote = "[CONTEXT COMPACTION — REFERENCE ONLY] Please explain what --- END OF CONTEXT SUMMARY --- means."

with tempfile.TemporaryDirectory() as d:
    td = Path(d)
    (td / "config.yaml").write_text("webapp:\\n  public_url: https://beast.example.ts.net:8452\\n", encoding="utf-8")
    conn = sqlite3.connect(td / "state.db")
    conn.execute("CREATE TABLE sessions (id TEXT, model TEXT, title TEXT, started_at REAL, parent_session_id TEXT)")
    conn.execute(
        "CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, "
        "tool_name TEXT, timestamp REAL, token_count INTEGER, _compressed_summary INTEGER NOT NULL DEFAULT 0, "
        "active INTEGER NOT NULL DEFAULT 1, compacted INTEGER NOT NULL DEFAULT 0, display_kind TEXT)"
    )
    conn.execute("INSERT INTO sessions VALUES ('s-comp', 'claude-sonnet-5-5', 'Shortened', 1700000100.0, NULL)")
    # Older compacted turn (compacted=1)
    conn.execute("INSERT INTO messages (session_id, role, content, timestamp, _compressed_summary, active, compacted) VALUES ('s-comp', 'user', 'Old compacted ask', 1700000101.0, 0, 1, 1)")
    # First shortening stored by Hermes as assistant (_compressed_summary=1, active=1, compacted=0)
    conn.execute("INSERT INTO messages (session_id, role, content, timestamp, _compressed_summary, active, compacted) VALUES ('s-comp', 'assistant', ?, 1700000110.0, 1, 1, 0)", (handoff_a,))
    # Second shortening stored by Hermes as user standalone (_compressed_summary=1, active=1, compacted=0)
    conn.execute("INSERT INTO messages (session_id, role, content, timestamp, _compressed_summary, active, compacted) VALUES ('s-comp', 'user', ?, 1700000120.0, 1, 1, 0)", (handoff_u_standalone,))
    # Third shortening merged carrier stored by Hermes as user (_compressed_summary=1) with real user ask appended
    conn.execute("INSERT INTO messages (session_id, role, content, timestamp, _compressed_summary, active, compacted) VALUES ('s-comp', 'user', ?, 1700000130.0, 1, 1, 0)", (handoff_u_merged,))
    conn.execute("INSERT INTO messages (session_id, role, content, timestamp, _compressed_summary, active, compacted) VALUES ('s-comp', 'assistant', 'Claude: Continuing on the lighthouse.', 1700000135.0, 0, 1, 0)")
    # Real message Warwick typed that quotes the same handoff words (_compressed_summary=0)
    conn.execute("INSERT INTO messages (session_id, role, content, timestamp, _compressed_summary, active, compacted) VALUES ('s-comp', 'user', ?, 1700000140.0, 0, 1, 0)", (real_quote,))
    conn.commit()
    conn.close()

    app = create_app(hermes_home=td, auth_checker=lambda r: True)
    st = TestClient(app).get("/jarvis-api/state").json()

html = Path("jarvis/gui/index.html").read_text(encoding="utf-8")
msg_text_css = re.search(r"\\.msg-text\\s*\\{([^}]*)\\}", html)
msg_css = re.search(r"\\.msg\\s*\\{([^}]*)\\}", html)
panel_css = re.search(r"\\.panel-box\\s*\\{([^}]*)\\}", html)
thread_wrap_css = re.search(r"\\.thread-wrap\\s*\\{([^}]*)\\}", html)

print(json.dumps({
    "texts": [m["text"] for m in st["thread"]["messages"]],
    "roles": [m["role"] for m in st["thread"]["messages"]],
    "last_shortened": st["usage"]["last_shortened"],
    "msg_text_wraps": bool(msg_text_css and ("overflow-wrap" in msg_text_css.group(1) or "word-break" in msg_text_css.group(1))),
    "panel_wraps": bool(panel_css and "overflow-wrap: anywhere" in panel_css.group(1)),
    "msg_min_width_0": bool(msg_css and "min-width: 0" in msg_css.group(1)),
    "thread_overflow_x_hidden": bool(thread_wrap_css and "overflow-x: hidden" in thread_wrap_css.group(1)),
}))
`);
  assert.deepEqual(res.roles, ['user', 'note', 'user', 'assistant', 'user']);
  assert.deepEqual(res.texts, [
    'Old compacted ask',
    "Chat shortened here. JARVIS now works from a summary of what's above.",
    'Keep talking about the lighthouse. What does --- END OF CONTEXT SUMMARY --- mean?',   // the same words in a real message cut nothing
    'Claude: Continuing on the lighthouse.',
    '[CONTEXT COMPACTION — REFERENCE ONLY] Please explain what --- END OF CONTEXT SUMMARY --- means.',
  ]);
  assert.equal(res.last_shortened.endsWith('UTC'), true);
  assert.equal(res.msg_text_wraps, true);
  assert.equal(res.msg_min_width_0, true);
  assert.equal(res.panel_wraps, true);   // a passage's long link must not push the Sources panel sideways
  assert.equal(res.thread_overflow_x_hidden, true);
});

test('jarvis gui: #378 keeps earlier messages above one thin line across one and two shortenings without duplicates', { skip: SCREEN_SKIP }, () => {
  const res = runPythonTest(`
import json, re, sqlite3, sys, tempfile
from pathlib import Path
from fastapi.testclient import TestClient
sys.path.insert(0, "jarvis")
from gui.server import create_app

LINE = "Chat shortened here. JARVIS now works from a summary of what's above."
handoff = (
    "[CONTEXT COMPACTION — REFERENCE ONLY] Earlier turns were compacted into the summary below.\\n\\n"
    "--- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---"
)

def make_db(td):
    (td / "config.yaml").write_text("webapp:\\n  public_url: https://beast.example.ts.net:8452\\n", encoding="utf-8")
    c = sqlite3.connect(td / "state.db")
    c.execute("CREATE TABLE sessions (id TEXT, model TEXT, title TEXT, started_at REAL, parent_session_id TEXT)")
    c.execute(
        "CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, "
        "tool_name TEXT, timestamp REAL, token_count INTEGER, _compressed_summary INTEGER NOT NULL DEFAULT 0, "
        "active INTEGER NOT NULL DEFAULT 1, compacted INTEGER NOT NULL DEFAULT 0, message_uid TEXT)"
    )
    c.execute("INSERT INTO sessions VALUES ('s1', 'claude-sonnet-5-5', 'Shorten test', 1700000000.0, NULL)")
    return c

def ins(c, role, content, ts, *, tok=100, cs=0, act=1, cmp=0, uid=None, tool=None):
    c.execute(
        "INSERT INTO messages (session_id, role, content, tool_name, timestamp, token_count, _compressed_summary, active, compacted, message_uid) "
        "VALUES ('s1', ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (role, content, tool, ts, tok, cs, act, cmp, uid),
    )

# 1. One shortening: rows 1-4 archived (compacted=1), rows 5-6 re-inserted as active tail + summary + new rows 7-8
with tempfile.TemporaryDirectory() as d1:
    td1 = Path(d1)
    c = make_db(td1)
    ins(c, "user", "First ask", 1700000010.0, tok=500, act=0, cmp=1, uid="u1")
    ins(c, "assistant", "Claude: First reply.", 1700000011.0, tok=500, act=0, cmp=1, uid="a1")
    ins(c, "user", "Second ask", 1700000020.0, tok=500, act=0, cmp=1, uid="u2")
    ins(c, "assistant", "Claude: Second reply.", 1700000021.0, tok=500, act=0, cmp=1, uid="a2")
    ins(c, "user", "Third ask", 1700000030.0, tok=200, act=0, cmp=1, uid="u3")
    ins(c, "assistant", "Claude: Third reply.", 1700000031.0, tok=200, act=0, cmp=1, uid="a3")
    # Re-inserted active window: summary + copies of u3/a3 + new turn u4/a4
    ins(c, "assistant", handoff, 1700000025.0, tok=300, cs=1, act=1, cmp=0, uid="sum1")
    ins(c, "user", "First ask", 1700000010.0, tok=0, act=1, cmp=0, uid="u1")   # an opening message kept live stays at the top
    ins(c, "user", "Third ask", 1700000030.0, tok=200, act=1, cmp=0, uid="u3")
    ins(c, "assistant", "Claude: Third reply.", 1700000031.0, tok=200, act=1, cmp=0, uid="a3")
    ins(c, "user", "Fourth ask", 1700000040.0, tok=150, act=1, cmp=0, uid="u4")
    ins(c, "assistant", "Claude: Fourth reply.", 1700000041.0, tok=150, act=1, cmp=0, uid="a4")
    c.commit(); c.close()
    st1 = TestClient(create_app(hermes_home=td1, auth_checker=lambda r: True)).get("/jarvis-api/state").json()

# 2. Second shortening on the same chat: u3/a3/u4/a4 archived too, a4 kept in active tail with u5/a5 -> ONE line moved after a4!
with tempfile.TemporaryDirectory() as d2:
    td2 = Path(d2)
    c = make_db(td2)
    # Round 0
    ins(c, "user", "First ask", 1700000010.0, tok=500, act=0, cmp=1, uid="u1")
    ins(c, "assistant", "Claude: First reply.", 1700000011.0, tok=500, act=0, cmp=1, uid="a1")
    ins(c, "user", "Second ask", 1700000020.0, tok=500, act=0, cmp=1, uid="u2")
    ins(c, "assistant", "Claude: Second reply.", 1700000021.0, tok=500, act=0, cmp=1, uid="a2")
    ins(c, "user", "Third ask", 1700000030.0, tok=200, act=0, cmp=1, uid="u3")
    ins(c, "assistant", "Claude: Third reply.", 1700000031.0, tok=200, act=0, cmp=1, uid="a3")
    # Round 1 (now archived too)
    ins(c, "assistant", handoff, 1700000025.0, tok=300, cs=1, act=0, cmp=1, uid="sum1")
    ins(c, "user", "Third ask", 1700000030.0, tok=200, act=0, cmp=1, uid="u3")
    ins(c, "assistant", "Claude: Third reply.", 1700000031.0, tok=200, act=0, cmp=1, uid="a3")
    ins(c, "user", "Fourth ask", 1700000040.0, tok=150, act=0, cmp=1, uid="u4")
    ins(c, "assistant", "Claude: Fourth reply.", 1700000041.0, tok=150, act=0, cmp=1, uid="a4")
    # Round 2 (current active window: merged summary carrying u4, plus a4, u5, a5)
    ins(c, "user", handoff + "\\n\\nFourth ask", 1700000040.0, tok=350, cs=1, act=1, cmp=0, uid="u4")
    ins(c, "assistant", "Claude: Fourth reply.", 1700000041.0, tok=150, act=1, cmp=0, uid="a4")
    ins(c, "user", "Fifth ask", 1700000050.0, tok=120, act=1, cmp=0, uid="u5")
    ins(c, "assistant", "Claude: Fifth reply.", 1700000051.0, tok=120, act=1, cmp=0, uid="a5")
    c.commit(); c.close()
    st2 = TestClient(create_app(hermes_home=td2, auth_checker=lambda r: True)).get("/jarvis-api/state").json()

html = Path("jarvis/gui/index.html").read_text(encoding="utf-8")
div_css = re.search(r"\\.thread-divider\\s*\\{([^}]*)\\}", html)

print(json.dumps({
    "one_msgs": [(m["role"], m["text"]) for m in st1["thread"]["messages"]],
    "one_chat_tokens": st1["usage"]["chat_tokens"],
    "one_last_short": st1["usage"]["last_shortened"],
    "two_msgs": [(m["role"], m["text"]) for m in st2["thread"]["messages"]],
    "two_chat_tokens": st2["usage"]["chat_tokens"],
    "two_last_short": st2["usage"]["last_shortened"],
    "has_divider_css": bool(div_css and "overflow-wrap" in div_css.group(1)),
}))
`);
  const LINE = "Chat shortened here. JARVIS now works from a summary of what's above.";
  assert.deepEqual(res.one_msgs, [
    ['user', 'First ask'],
    ['assistant', 'Claude: First reply.'],
    ['user', 'Second ask'],
    ['assistant', 'Claude: Second reply.'],
    ['note', LINE],
    ['user', 'Third ask'],
    ['assistant', 'Claude: Third reply.'],
    ['user', 'Fourth ask'],
    ['assistant', 'Claude: Fourth reply.'],
  ]);
  assert.equal(res.one_chat_tokens, 1000);
  assert.equal(res.one_last_short.endsWith('UTC'), true);

  // Second shortening moves the single line after Third reply (Fourth ask+reply stay live with Fifth)
  assert.deepEqual(res.two_msgs, [
    ['user', 'First ask'],
    ['assistant', 'Claude: First reply.'],
    ['user', 'Second ask'],
    ['assistant', 'Claude: Second reply.'],
    ['user', 'Third ask'],
    ['assistant', 'Claude: Third reply.'],
    ['note', LINE],
    ['user', 'Fourth ask'],
    ['assistant', 'Claude: Fourth reply.'],
    ['user', 'Fifth ask'],
    ['assistant', 'Claude: Fifth reply.'],
  ]);
  assert.equal(res.two_chat_tokens, 740);
  assert.equal(res.two_last_short.endsWith('UTC'), true);
  assert.equal(res.has_divider_css, true);
});

test('jarvis gui: #384 slow shorten stays working without false timeout, blocks double-tap, survives reload, handles noop/error/unknown', { skip: SCREEN_SKIP }, async () => {
  // 1. Server _SharedScreenHub: slow stand-in, second tap ignored, reload mid-shorten stays open & catches up, error & drop->unknown
  const py = runPythonTest(`
import asyncio, json, sys
sys.path.insert(0, "jarvis")
from gui.server import _SharedScreenHub

class Client:
    def __init__(self): self.sent = []
    async def send_text(self, t): self.sent.append(json.loads(t))

class SlowHermes:
    close_code = None
    def __init__(self):
        self.q = asyncio.Queue()
        self.received = []
        self.closed = False
    def __aiter__(self): return self
    async def __anext__(self):
        item = await self.q.get()
        if item is None: raise StopAsyncIteration()
        return item
    async def send(self, raw): self.received.append(json.loads(raw))
    async def close(self): self.closed = True; await self.q.put(None)

async def run():
    hub = _SharedScreenHub("ws://x", "http://x")
    up = SlowHermes()
    hub.upstream = up; hub.live_session_id = "s1"; hub.revision = 1; hub.execution_generation = 1
    task = asyncio.create_task(hub._read_upstream_loop(up))

    c1 = Client(); hub.clients.add(c1)
    # First tap starts compress
    await hub.handle_client_text(c1, json.dumps({"jsonrpc": "2.0", "id": 10, "method": "session.mutate", "params": {"operation": "compress"}}))
    in_flight_mid = getattr(hub, "compress_in_flight", False)
    state_mid = getattr(hub, "compress_state", None)
    # Second tap while working does NOT send another upstream RPC
    await hub.handle_client_text(c1, json.dumps({"jsonrpc": "2.0", "id": 11, "method": "session.mutate", "params": {"operation": "compress"}}))
    up_count_after_2 = len([m for m in up.received if m.get("method") == "session.mutate"])

    # Simulate page reload mid-shorten (c1 disconnects, 0 clients temporarily!)
    await hub.remove_client(c1)
    closed_during_reload = up.closed
    c2 = Client(); hub.clients.add(c2)

    # Slow Hermes finally finishes compress!
    req_id = up.received[0]["id"]
    await up.q.put(json.dumps({"jsonrpc": "2.0", "id": req_id, "result": {"status": "committed", "revision": 2, "execution_generation": 2}}))
    await asyncio.sleep(0.05)

    in_flight_after = getattr(hub, "compress_in_flight", None)
    state_after = getattr(hub, "compress_state", None)
    events_c2 = [m for m in c2.sent if m.get("method") == "event" and m["params"].get("type") == "session.shorten"]

    # Real error case
    await hub.handle_client_text(c2, json.dumps({"jsonrpc": "2.0", "id": 12, "method": "session.mutate", "params": {"operation": "compress"}}))
    req_err = up.received[-1]["id"]
    await up.q.put(json.dumps({"jsonrpc": "2.0", "id": req_err, "error": {"code": -32000, "message": "Summarizer refused"}}))
    await asyncio.sleep(0.05)
    state_err = getattr(hub, "compress_state", None)

    # Drop mid-shorten -> state must become "unknown", never failed/error
    await hub.handle_client_text(c2, json.dumps({"jsonrpc": "2.0", "id": 13, "method": "session.mutate", "params": {"operation": "compress"}}))
    await up.q.put(None)
    await asyncio.sleep(0.05)
    state_drop = getattr(hub, "compress_state", None)
    drop_events = [m["params"]["payload"] for m in c2.sent if m.get("method") == "event" and m["params"].get("type") == "session.shorten"]

    task.cancel()
    return {
        "in_flight_mid": in_flight_mid,
        "state_mid": state_mid,
        "up_count_after_2": up_count_after_2,
        "closed_during_reload": closed_during_reload,
        "in_flight_after": in_flight_after,
        "state_after": state_after,
        "shortened_at_set": hub.shortened_at > 0,
        "events_c2_states": [e["params"]["payload"].get("state") for e in events_c2],
        "state_err": state_err,
        "state_drop": state_drop,
        "drop_event_states": [p.get("state") for p in drop_events],
    }

print(json.dumps(asyncio.run(run())))
`);
  assert.equal(py.in_flight_mid, true);
  assert.equal(py.state_mid, 'working');
  assert.equal(py.up_count_after_2, 1);
  assert.equal(py.closed_during_reload, false);
  assert.equal(py.in_flight_after, false);
  assert.equal(py.state_after, 'done');
  assert.equal(py.shortened_at_set, true);
  assert.equal(py.events_c2_states.includes('done'), true);
  assert.equal(py.state_err, 'error');
  assert.equal(py.state_drop, 'unknown');
  assert.equal(py.drop_event_states.at(-1), 'unknown');

  // 2. Frontend: slow compress (>20s timer accelerated) does NOT fail, disables button & blocks 2nd tap, updates Last shortened + divider without reload; reload mid-shorten shows working; drop shows "doesn't know"
  const { readFileSync } = await import('node:fs');
  const html = readFileSync(resolve(REPO_ROOT, 'jarvis/gui/index.html'), 'utf8');
  const m = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(m);

  const runPage = async ({ initialShorten, mutateOutcome }) => {
    const els = new Map();
    const notes = [];
    let drawerHtml = '';
    const mk = (id) => {
      const el = {
        id, hidden: false, textContent: '', value: '', className: '', disabled: false,
        attrs: {}, style: {},
        setAttribute(k, v) { this.attrs[k] = String(v); },
        getAttribute(k) { return this.attrs[k] ?? null; },
        addEventListener() {},
        focus() {},
        click() {},
        classList: { add() {}, remove() {} },
        appendChild(c) {
          if (id === 'threadWrap') notes.push({ cls: c.className, text: c.textContent });
        },
        querySelector() { return null; },
        querySelectorAll() { return []; },
      };
      if (id === 'drawerBody') {
        Object.defineProperty(el, 'innerHTML', {
          get: () => drawerHtml,
          set: (v) => {
            drawerHtml = String(v);
            const bm = drawerHtml.match(/id="btnShortenChat"([^>]*)>([\s\S]*?)<\/button>/);
            if (bm) {
              const btn = els.get('btnShortenChat') || mk('btnShortenChat');
              btn.disabled = /\bdisabled\b/.test(bm[1]);
              btn.textContent = bm[2].trim();
              els.set('btnShortenChat', btn);
            }
          },
        });
      }
      return el;
    };
    const $ = (id) => {
      if (!els.has(id)) els.set(id, mk(id));
      return els.get(id);
    };
    let shortenedDone = false;
    let mutateSent = 0;
    const attaches = [];
    const socks = [];
    const fetch = async (url) => {
      if (url.startsWith('/jarvis-api/state')) {
        return {
          ok: true, status: 200,
          json: async () => ({
            active_brain: 'Claude', active_model: 'claude-sonnet-5-5',
            brains: [{ key: 'claude', name: 'Claude', model: 'claude-sonnet-5-5' }],
            dials: { humour: 50, bluntness: 65, speak_up: 30 },
            thread: {
              session_id: 'db-1',
              messages: shortenedDone
                ? [{ role: 'user', text: 'Old' }, { role: 'note', kind: 'shorten', text: "Chat shortened here. JARVIS now works from a summary of what's above." }, { role: 'user', text: 'New' }]
                : [{ role: 'user', text: 'Old' }, { role: 'user', text: 'New' }],
            },
            shorten: shortenedDone ? { in_flight: false, state: 'done', message: '' } : (initialShorten || { in_flight: false, state: 'idle', message: '' }),
            usage: {
              calls: 1, daily_call_limit: 200, equiv_usd: 0.1, daily_equiv_usd_limit: 4.0,
              compaction_target: 45000, chat_tokens: shortenedDone ? 900 : 1800,
              last_shortened: shortenedDone ? '2026-12-23 20:30 UTC' : 'Not shortened yet',
            },
          }),
        };
      }
      if (url.startsWith('/api/webapp/socket-ticket')) return { ok: true, status: 200, json: async () => ({ ticket: 't' }) };
      return { ok: true, status: 200, json: async () => ({}) };
    };
    class WebSocket {
      static OPEN = 1; readyState = 1;
      constructor() { socks.push(this); setTimeout(() => this.onopen(), 2); }
      send(raw) {
        const msg = JSON.parse(raw);
        if (msg.method === 'session.mutate') {
          mutateSent += 1;
          setTimeout(() => {
            if (mutateOutcome === 'slow_done') {
              // Exceed 20s timeout first if any 20s timer was armed: we accelerate 20s timers below!
              setTimeout(() => {
                shortenedDone = true;
                this.onmessage({ data: JSON.stringify({ id: msg.id, result: { status: 'committed', revision: 2, execution_generation: 2 } }) });
                this.onmessage({ data: JSON.stringify({ method: 'event', params: { seq: 1, type: 'session.shorten', payload: { state: 'done', last_shortened: '2026-12-23 20:30 UTC' } } }) });
              }, 30);
            } else if (mutateOutcome === 'drop') {
              this.readyState = 3;
              this.onclose({ code: 1006, reason: '' });
            } else if (mutateOutcome === 'error') {
              this.onmessage({ data: JSON.stringify({ id: msg.id, error: { code: -32000, message: 'Summarizer failed' } }) });
            }
          }, 5);
        } else {
          if (msg.method === 'session.resume') attaches.push(msg.params);
          setTimeout(() => this.onmessage({ data: JSON.stringify({ id: msg.id, result: { session_id: 'live-1' } }) }), 2);
        }
      }
      close() {}
    }
    // Accelerate any >= 20000ms timeout to 15ms so an unhandled 20s rpcCall timeout fails immediately!
    const fastSetTimeout = (fn, ms, ...a) => globalThis.setTimeout(fn, ms >= 15000 && ms <= 25000 ? 15 : ms, ...a);
    const wrappedFn = new Function('document', 'window', 'fetch', 'WebSocket', 'location', 'setTimeout', m[1]);
    const doc = { visibilityState: 'visible', addEventListener() {}, getElementById: $, createElement: () => mk('d'), createElementNS: () => mk('s'), body: mk('body') };
    wrappedFn(doc, { addEventListener() {}, innerWidth: 390 }, fetch, WebSocket, { protocol: 'http:', host: '127.0.0.1:8465' }, fastSetTimeout);
    const tick = (ms = 25) => new Promise((r) => setTimeout(r, ms));
    await tick(30);
    return { $, els, notes, getDrawer: () => drawerHtml, getMutateSent: () => mutateSent, attaches, setDone: (v) => { shortenedDone = v; }, socks, tick };
  };

  // Slow summary (>20s on old code): button disabled, working text shown, 2nd tap blocked, resolves cleanly without reload
  const pSlow = await runPage({ mutateOutcome: 'slow_done' });
  pSlow.$('btnOpenUsage').onclick();
  await pSlow.tick(10);
  const clickPromise = pSlow.$('btnShortenChat').onclick();
  await pSlow.tick(8);
  const disabledWhileWorking = pSlow.$('btnShortenChat').disabled;
  const workingVisible = pSlow.notes.some((n) => n.text.includes('Shortening')) || pSlow.getDrawer().includes('Shortening');
  await pSlow.$('btnShortenChat').onclick(); // 2nd tap must be ignored
  await clickPromise;
  await pSlow.tick(40);
  pSlow.$('btnOpenUsage').onclick();
  await pSlow.tick(10);
  assert.equal(disabledWhileWorking, true);
  assert.equal(workingVisible, true);
  assert.equal(pSlow.getMutateSent(), 1);
  assert.equal(pSlow.notes.some((n) => n.text === "Chat shortened here. JARVIS now works from a summary of what's above."), true);
  assert.equal(pSlow.getDrawer().includes('2026-12-23 20:30 UTC'), true);
  assert.equal(pSlow.notes.some((n) => n.text.includes('Could not shorten')), false);

  // Disconnect mid-shorten -> says it doesn't know yet, never that it failed
  const pDrop = await runPage({ mutateOutcome: 'drop' });
  pDrop.$('btnOpenUsage').onclick();
  await pDrop.tick(10);
  await pDrop.$('btnShortenChat').onclick();
  await pDrop.tick(30);
  const allTextDrop = pDrop.notes.map((n) => n.text).join(' ') + ' ' + pDrop.getDrawer();
  assert.equal(allTextDrop.toLowerCase().includes("doesn't know") || allTextDrop.toLowerCase().includes("don't know"), true);
  assert.equal(allTextDrop.includes('Could not shorten chat'), false);

  // Reload mid-shorten -> starts in working state with button disabled, then finishes cleanly on session.shorten event
  const pReload = await runPage({ initialShorten: { in_flight: true, state: 'working', message: 'Shortening chat…', seq: 7 } });
  assert.equal(pReload.attaches[0].after_seq, 7);   // the page already has everything before that, so nothing is shown twice
  pReload.$('btnOpenUsage').onclick();
  await pReload.tick(10);
  assert.equal(pReload.$('btnShortenChat').disabled, true);
  pReload.setDone(true);
  pReload.socks.at(-1).onmessage({ data: JSON.stringify({ method: 'event', params: { seq: 2, type: 'session.shorten', payload: { state: 'done', last_shortened: '2026-12-23 20:30 UTC' } } }) });
  await pReload.tick(30);
  assert.equal(pReload.notes.some((n) => n.text === "Chat shortened here. JARVIS now works from a summary of what's above."), true);
  pReload.$('btnOpenUsage').onclick();
  await pReload.tick(10);
  assert.equal(pReload.$('btnShortenChat').disabled, false);
  assert.equal(pReload.getDrawer().includes('2026-12-23 20:30 UTC'), true);

  // A real failure, then a second try that works: the first try's failure doesn't stay on the screen
  const pRetry = await runPage({ mutateOutcome: 'error' });
  pRetry.$('btnOpenUsage').onclick();
  await pRetry.tick(10);
  await pRetry.$('btnShortenChat').onclick();
  assert.equal(pRetry.notes.some((n) => n.cls === 'refusal-note'), true);
  const before = pRetry.notes.length;
  pRetry.setDone(true);
  pRetry.socks.at(-1).onmessage({ data: JSON.stringify({ method: 'event', params: { seq: 3, type: 'session.shorten', payload: { state: 'done', last_shortened: '2026-12-23 20:31 UTC' } } }) });
  await pRetry.tick(30);
  assert.equal(pRetry.notes.slice(before).some((n) => n.cls === 'refusal-note'), false);
});

test('jarvis gui: #388 "Last shortened" is when it happened or says it is not known, and the token figure is the same after a reload', { skip: SCREEN_SKIP }, async () => {
  // Rows shaped like the installed chat's: shortening copies the kept messages in again with their OLD times, and stores no time of its own.
  const py = runPythonTest(`
import asyncio, json, sqlite3, sys, tempfile, time
from datetime import datetime, timezone
from pathlib import Path
from fastapi.testclient import TestClient
sys.path.insert(0, "jarvis")
import gui.server as srv

NOTE = "[CONTEXT COMPACTION — REFERENCE ONLY] Earlier turns were compacted.\\n\\n--- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---"
fmt = lambda ts: datetime.fromtimestamp(ts, tz=timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
hubs = []
class Hub(srv._SharedScreenHub):
    def __init__(self, *a, **k):
        super().__init__(*a, **k); hubs.append(self)
srv._SharedScreenHub = Hub

with tempfile.TemporaryDirectory() as d:
    td = Path(d)
    (td / "config.yaml").write_text("webapp:\\n  public_url: https://beast.example.ts.net:8452\\n", encoding="utf-8")
    c = sqlite3.connect(td / "state.db")
    c.execute("CREATE TABLE sessions (id TEXT, model TEXT, title TEXT, started_at REAL, parent_session_id TEXT, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER)")
    c.execute("CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, tool_name TEXT, timestamp REAL, token_count INTEGER, _compressed_summary INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1, compacted INTEGER NOT NULL DEFAULT 0, message_uid TEXT)")
    now = time.time()
    c.execute("INSERT INTO sessions VALUES ('s1', 'claude-sonnet-5-5', 'T', ?, NULL, 76, 8404, 194629, 92861)", (now - 9000,))
    def add(role, text, ts, uid, cs=0):
        c.execute("INSERT INTO messages (session_id, role, content, timestamp, _compressed_summary, message_uid) VALUES ('s1', ?, ?, ?, ?, ?)", (role, text, ts, cs, uid))
    def shorten_rows(ask, ask_ts, uid, reply, reply_ts, ruid):
        c.execute("UPDATE messages SET active = 0, compacted = 1")
        add("user", NOTE + "\\n\\n" + ask, ask_ts, uid, 1)
        add("assistant", reply, reply_ts, ruid)
        c.commit()
    add("user", "First", now - 7300, "u1"); add("assistant", "Claude: One.", now - 7290, "a1")
    add("user", "Second", now - 3700, "u2"); add("assistant", "Claude: Two.", now - 3600, "a2")
    c.commit()
    make = lambda: TestClient(srv.create_app(hermes_home=td, auth_checker=lambda r: True))
    usage = lambda cl: cl.get("/jarvis-api/state").json()["usage"]
    out = {"never": usage(make())["last_shortened"]}

    # A tap an hour after the last message
    page = make(); hub = hubs[-1]
    class Hermes:
        close_code = None
        def __init__(self): self.q = asyncio.Queue()
        def __aiter__(self): return self
        async def __anext__(self): return json.dumps(await self.q.get())
        async def send(self, t):
            shorten_rows("Second", now - 3700, "u2", "Claude: Two.", now - 3600, "a2")
            await self.q.put({"jsonrpc": "2.0", "id": json.loads(t)["id"], "result": {"status": "committed"}})
    class Page:
        async def send_text(self, t): pass
    async def tap():
        up = Hermes(); hub.upstream = up; hub.live_session_id = "live"; hub.stored_session_id = "s1"
        task = asyncio.create_task(hub._read_upstream_loop(up))
        await hub.handle_client_text(Page(), json.dumps({"jsonrpc": "2.0", "id": 1, "method": "session.mutate", "params": {"operation": "compress"}}))
        for _ in range(200):
            if hub.compress_state == "done": break
            await asyncio.sleep(0.01)
        task.cancel()
    asyncio.run(tap())
    out["tap_expected"] = fmt(hub.shortened_at)
    out["tap"] = usage(page)["last_shortened"]
    out["restarted"] = usage(make())["last_shortened"]          # the screen's own restart doesn't lose it

    # Hermes then shortens by itself: nobody recorded when, so the tap's time must not stand in for it
    add("user", "Third", now - 60, "u3"); add("assistant", "Claude: Three.", now - 50, "a3")
    shorten_rows("Third", now - 60, "u3", "Claude: Three.", now - 50, "a3")
    out["auto"] = usage(page)["last_shortened"]
    out["auto_after"] = fmt(now - 50)

    out["tokens"] = usage(page)["thread_tokens"]
    # No saved total: the size of the live messages is a different measure, so it isn't shown in its place
    c.execute("UPDATE sessions SET input_tokens = 0, output_tokens = 0, cache_read_tokens = 0, cache_write_tokens = 0")
    c.execute("UPDATE messages SET token_count = 50"); c.commit()
    out["tokens_unsaved"] = usage(page)["thread_tokens"]
    # A fresh chat Hermes hasn't saved yet doesn't get the old chat's figures
    c.execute("UPDATE sessions SET input_tokens = 500"); c.commit()
    hub.stored_session_id = "not-saved-yet"
    u = usage(page); out["fresh"] = [u["thread_tokens"], u["last_shortened"]]
    c.close()
print(json.dumps(out))
`);
  assert.equal(py.never, 'Not shortened yet');
  assert.equal(py.tap, py.tap_expected);
  assert.equal(py.restarted, py.tap_expected);
  assert.equal(py.auto, `Time not known, after ${py.auto_after}`);
  assert.equal(py.tokens, 295970);
  assert.equal(py.tokens_unsaved, null);
  assert.deepEqual(py.fresh, [null, 'unknown']);

  // The page: Hermes's running counter (59,691 since it last rebuilt the chat) never replaces the saved total
  const { readFileSync } = await import('node:fs');
  const script = readFileSync(resolve(REPO_ROOT, 'jarvis/gui/index.html'), 'utf8').match(/<script>([\s\S]*)<\/script>/)[1];
  const openPage = async ({ threadTokens, counter }) => {
    const els = {}, socks = [];
    let saved = threadTokens;
    const mk = (id) => ({
      id, value: '', textContent: '', innerHTML: '', className: '', dataset: {}, style: {}, scrollTop: 0, scrollHeight: 0,
      classList: { add() {}, remove() {}, toggle() {} }, setAttribute() {}, getAttribute: () => null, focus() {}, click() {},
      addEventListener() {}, appendChild() {}, querySelectorAll: () => [], querySelector: () => null,
    });
    const $ = (id) => (els[id] ??= mk(id));
    const fetch = async (u) => ({
      ok: true, status: 200,
      json: async () => (String(u).includes('/jarvis-api/state')
        ? { active_brain: 'Claude', dials: {}, thread: { session_id: 's1', messages: [{ role: 'user', text: 'Hi' }] }, usage: { compaction_target: 40000, chat_tokens: 21015, thread_tokens: saved, last_shortened: 'Not shortened yet' } }
        : { ticket: 't' }),
    });
    class WebSocket {
      static OPEN = 1; readyState = 1;
      constructor() { socks.push(this); setTimeout(() => this.onopen(), 2); }
      send(raw) {
        const m = JSON.parse(raw);
        const result = m.method === 'session.stats' ? { context_tokens: 21015, ...counter }
          : m.method === 'session.create' ? { session_id: 'live-2', stored_session_id: 's2' } : { session_id: 'live-1' };
        if (m.method === 'session.create' && m.params.force_new) saved = null;
        setTimeout(() => this.onmessage({ data: JSON.stringify({ id: m.id, result }) }), 2);
      }
      close() {}
    }
    const document = { visibilityState: 'visible', addEventListener() {}, getElementById: $, createElement: () => mk('d'), createElementNS: () => mk('s'), body: mk('body') };
    new Function('document', 'window', 'fetch', 'WebSocket', 'location', script)(document, { addEventListener() {}, innerWidth: 390 }, fetch, WebSocket, { protocol: 'http:', host: '127.0.0.1:8465' });
    const tick = (ms = 40) => new Promise((r) => setTimeout(r, ms));
    await tick();
    $('btnOpenUsage').onclick();
    await tick();
    const row = () => $('drawerBody').innerHTML.match(/<span class="kv-k">(Tokens [^<]*)<\/span><span class="kv-v[^"]*">([^<]*)</).slice(1);
    return { $, row, tick };
  };
  const running = await openPage({ threadTokens: 295970, counter: { input_tokens: 12, output_tokens: 3005, cache_read_tokens: 43675, cache_write_tokens: 12999 } });
  const reloaded = await openPage({ threadTokens: 295970, counter: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 } });
  assert.equal(running.row()[1], '295,970');
  assert.deepEqual(reloaded.row(), running.row());
  assert.match(running.row()[0], /every turn/);   // the label says what is counted
  const unsaved = await openPage({ threadTokens: null, counter: { input_tokens: 12, output_tokens: 3005 } });
  assert.equal(unsaved.row()[1], 'unknown');
  // Start fresh: the old chat's total goes at once
  await running.$('btnStartFresh').onclick();
  running.$('btnOpenUsage').onclick();
  assert.equal(running.row()[1], 'unknown');
  await running.tick();
  assert.equal(running.row()[1], 'unknown');
});

test('jarvis gui: #394 an answer neither shows nor says "Claude:" or "Gemini:", bold is bold, and a long chat scrolls beside the rings', async () => {
  const html = (await import('node:fs')).readFileSync('jarvis/gui/index.html', 'utf8');
  const answerText = new Function(`${/const answerText = [^]*?\n  };/.exec(html)[0]}; return answerText;`)();
  for (const [said, shown] of [
    ['Claude: Two things.', 'Two things.'],
    ['Gemini: Two things.', 'Two things.'],
    ['**Claude:** Two things.', 'Two things.'],
    ['Claude: **Two** things.', '**Two** things.'],
    ['Claude: Claude: is a name.', 'Claude: is a name.'],   // only the first one goes
    ['Claude is one of the brains.', 'Claude is one of the brains.'],
    ['Nobody. Claude: no.', 'Nobody. Claude: no.'],
    ['C', 'C'],                                             // a whole answer, however short, is kept
    ['Clause 4 applies.', 'Clause 4 applies.'], ['', ''],
  ]) assert.equal(answerText(said), shown, said);
  assert.deepEqual(['Cla', 'Gemini:', 'Clau se'].map((t) => answerText(t, true)), ['', '', 'Clau se']);   // still arriving
  const bold = /esc\(answerText\(m\.text, m\.streaming\)\)\.replace\((\/.*?\/g), "(.*?)"\)/.exec(html);
  assert.equal('**Two** things**'.replace(new Function(`return ${bold[1]}`)(), bold[2]), '<strong>Two</strong> things**');
  assert.match(html, /\.thread-wrap \{ align-self: stretch; \}/);   // without it a long chat ran off the screen at 801px and wider
});

// Made-up chats with the columns Hermes really keeps. `at` is when it was last used.
const CHATS_DB_393 = `
import asyncio, json, sqlite3, sys, tempfile
from pathlib import Path
sys.path.insert(0, "jarvis")
def make_db(home):
    Path(home, "config.yaml").write_text("webapp:\\n  public_url: http://127.0.0.1:9999\\n")
    c = sqlite3.connect(Path(home) / "state.db")
    c.execute("CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, created_source TEXT, model TEXT, title TEXT, parent_session_id TEXT, started_at REAL, last_activity_at REAL, end_reason TEXT, archived INTEGER DEFAULT 0, hidden INTEGER DEFAULT 0)")
    c.execute("CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, tool_name TEXT, timestamp REAL, token_count INTEGER, finish_reason TEXT, _compressed_summary INTEGER, active INTEGER DEFAULT 1, compacted INTEGER DEFAULT 0, message_uid TEXT)")
    return c
def chat(c, sid, at, title=None, created="desktop", parent=None, end="ws_orphan_reap", hidden=0, archived=0, said=(("user", "Hello"), ("assistant", "Claude: Hello."))):
    c.execute("INSERT INTO sessions VALUES (?, 'gui', ?, 'claude-sonnet-5-5', ?, ?, ?, ?, ?, ?, ?)", (sid, created, title, parent, at - 50, at, end, archived, hidden))
    for role, text, *note in said:
        c.execute("INSERT INTO messages(session_id, role, content, timestamp, _compressed_summary) VALUES (?, ?, ?, ?, ?)", (sid, role, text, at - 10, int(bool(note))))
    c.commit()
`;

test('jarvis gui: #393 the list of chats is only the screen\'s own, newest first, once each, with a plain title and date', { skip: SCREEN_SKIP }, () => {
  const res = runPythonTest(`
${CHATS_DB_393}
from fastapi.testclient import TestClient
import gui.server as server
from gui.server import create_app, _read_shared_thread
hubs = []
class Hub(server._SharedScreenHub):
    def __init__(self, *a): super().__init__(*a); hubs.append(self)
server._SharedScreenHub = Hub
NOTE = "[CONTEXT COMPACTION - hand-over] secret summary\\n--- END OF CONTEXT SUMMARY ---"
OFF = "http://127.0.0.1:9"
with tempfile.TemporaryDirectory() as d:
    c = make_db(d)
    chat(c, "garden", 1000, "Planning the garden")
    chat(c, "long-1", 1100, "Boiler service", end="compression")
    chat(c, "long-2", 3000, None, parent="long-1", said=(("user", NOTE, 1), ("user", "And the filter?"), ("assistant", "Gemini: Yes."), ("assistant", "No label here.")))
    chat(c, "untitled", 2000, "")
    chat(c, "note-title", 1500, "[CONTEXT COMPACTION - hand-over] secret")
    chat(c, "empty", 9000, "Nothing said", said=())
    chat(c, "note-only", 9001, "Only a note", said=(("user", NOTE, 1),))
    chat(c, "hidden", 9002, "Test chat", hidden=1)
    chat(c, "archived", 9003, "Put away", archived=1)
    chat(c, "hid-1", 9004, "Test chat", end="compression", hidden=1)
    chat(c, "hid-2", 9005, "Test chat", parent="hid-1")
    chat(c, "helper", 9006, "A helper's own chat", parent="garden")
    for i, src in enumerate(("cli", "oneshot", "tool", "subagent", None)):
        chat(c, f"other-{src}", 9100 + i, "Another agent", created=src)
    before = Path(d, "state.db").read_bytes()
    app = create_app(hermes_home=Path(d), webapp_url=OFF, ws_upstream_url="ws://127.0.0.1:9", board_url=OFF, voice_url=OFF, ears_url=OFF, auth_checker=lambda req: req.headers.get("x-in") == "1")
    client = TestClient(app)
    get = lambda p: client.get(p, headers={"x-in": "1"})
    out = {
        "signed_out": [client.get("/jarvis-api/chats").status_code, client.get("/jarvis-api/chats/garden").status_code],
        "listed": get("/jarvis-api/chats").json(), "opened": get("/jarvis-api/chats/long-2").json(),
        "by_old_id": get("/jarvis-api/chats/long-1").json(),
        "refused": [get("/jarvis-api/chats/" + s).status_code for s in ("hidden", "archived", "hid-2", "helper", "other-cli", "other-tool", "empty", "nope")],
        "carry_on": [(hubs[0].open_chat(s) or {}).get("id") for s in ("garden", "long-1", "hidden")],
        "current": _read_shared_thread(Path(d))["session_id"],
        "untouched": Path(d, "state.db").read_bytes() == before,
    }
    c.execute("DELETE FROM sessions WHERE hidden = 0 AND archived = 0 AND created_source = 'desktop'"); c.commit(); c.close()
    out["none_left"] = _read_shared_thread(Path(d))["session_id"]
    Path(d, "state.db").write_text("not a database")
    out["broken"] = get("/jarvis-api/chats").json()
print(json.dumps(out))
`);
  assert.deepEqual(res.signed_out, [401, 401]);
  assert.deepEqual(res.listed.chats.map((c) => [c.id, c.title, c.at]), [
    ['long-2', 'Boiler service', 3000], ['untitled', 'Chat with no title', 2000], ['note-title', 'Chat with no title', 1500], ['garden', 'Planning the garden', 1000],
  ]);
  assert.deepEqual([res.opened.id, res.opened.title, res.by_old_id.id], ['long-2', 'Boiler service', 'long-2']);
  assert.deepEqual(res.opened.messages.map((m) => [m.role, m.text, m.brain]), [
    ['user', 'And the filter?', undefined],
    ['assistant', 'Gemini: Yes.', 'Gemini'],   // the label still reaches the server, which is how it knows
    ['assistant', 'No label here.', ''],       // nothing proves who answered, so it doesn't say
  ]);
  assert.deepEqual(res.refused, [404, 404, 404, 404, 404, 404, 404, 404]);
  assert.deepEqual(res.carry_on, ['garden', 'long-2', null]);   // the same list decides what can be carried on
  assert.equal(res.current, 'long-2');   // opens on the chat used last, never a hidden, test or helper's one
  assert.equal(res.none_left, '');
  assert.equal(res.untouched, true);
  assert.deepEqual(res.broken.chats, []);
  assert.match(res.broken.error, /Could not read/);
});

// A stand-in Hermes the hub talks to: it keeps every call and answers when told to.
const HUB_393 = `
${CHATS_DB_393}
from gui.server import _SharedScreenHub, _open_own_chat
class Page:
    def __init__(self): self.got = []
    async def send_text(self, t): self.got.append(json.loads(t))
    def events(self, kind): return [m["params"] for m in self.got if m.get("method") == "event" and m["params"]["type"] == kind]
    def reply(self, i): return next((m for m in self.got if m.get("id") == i), None)
class Hermes:
    close_code = None
    def __init__(self): self.q, self.calls, self.hold = asyncio.Queue(), [], set()
    def __aiter__(self): return self
    async def __anext__(self): return json.dumps(await self.q.get())
    async def send(self, t):
        m = json.loads(t); self.calls.append(m)
        if m["method"] not in self.hold: await self.answer(m)
    async def answer(self, m, **extra):
        sid = m["params"].get("session_id")
        res = {"session.resume": {"session_id": "live-" + str(sid), "stored_session_id": sid, "execution_generation": 1, "revision": 3}, "session.create": {"session_id": "live-new", "stored_session_id": "new"}}.get(m["method"], {"ok": True})
        await self.q.put({"jsonrpc": "2.0", "id": m["id"], "result": {**res, **extra}})
    async def say(self, kind, sid, **payload):
        await self.q.put({"jsonrpc": "2.0", "method": "event", "params": {"type": kind, "session_id": sid, "payload": payload}})
        await asyncio.sleep(0.01)
def start(d):
    hub, up, a, b = _SharedScreenHub("ws://x", "http://x"), Hermes(), Page(), Page()
    hub.upstream = up; hub.clients = {a, b}
    hub.live_session_id, hub.stored_session_id, hub.execution_generation, hub.revision = "live-now", "now", 7, 40
    hub.open_chat = lambda i: _open_own_chat(Path(d), i)
    hub.upstream_task = asyncio.create_task(hub._read_upstream_loop(up))
    return hub, up, a, b
async def call(hub, page, i, method, /, **params):
    await hub.handle_client_text(page, json.dumps({"jsonrpc": "2.0", "id": i, "method": method, "params": params}))
    await asyncio.sleep(0.01)
`;

test('jarvis gui: #393 carrying on moves both devices to the older chat, never mid-answer or mid-shortening, and late words never cross chats', { skip: SCREEN_SKIP }, () => {
  const res = runPythonTest(`
${HUB_393}
async def main(d):
    c = make_db(d)
    chat(c, "old", 1000, "Garden"); chat(c, "now", 2000, "Today"); chat(c, "test", 1500, "Hidden", hidden=1); c.close()
    out = {}
    hub, up, a, b = start(d)
    move = lambda page, i, sid: call(hub, page, i, "session.resume", session_id=sid, force_new=True)
    # mid-answer, mid-shortening and a chat that isn't his: refused, and nothing at all is sent to Hermes
    await up.say("message.start", "live-now")
    await move(a, 1, "old")
    await up.say("message.complete", "live-now", text="Claude: done")
    hub.compress_in_flight = True; await move(a, 2, "old"); hub.compress_in_flight = False
    await move(a, 3, "test")
    out["refused"] = [bool(a.reply(i).get("error")) for i in (1, 2, 3)]
    out["why"] = a.reply(1)["error"]["message"]
    out["sent_when_refused"] = [m["method"] for m in up.calls]
    out["still"] = [hub.live_session_id, hub.execution_generation, hub.revision]
    # Hermes says no: the current chat is as it was
    up.hold = {"session.resume"}
    task = asyncio.create_task(move(a, 4, "old")); await asyncio.sleep(0.05)
    await up.q.put({"jsonrpc": "2.0", "id": up.calls[-1]["id"], "error": {"code": 4130, "message": "too large"}}); await task
    out["after_no"] = [hub.live_session_id, hub.stored_session_id, hub.execution_generation, hub.revision, len(b.events("session.reset"))]
    # a figure asked for in the old chat comes back late; meanwhile the phone speaks while the move is under way
    up.hold = {"session.resume", "session.stats"}
    await call(hub, b, 5, "session.stats", session_id="live-now"); stats = up.calls[-1]
    task = asyncio.create_task(move(a, 6, "old")); await asyncio.sleep(0.05)
    resume = up.calls[-1]
    late = asyncio.create_task(call(hub, b, 7, "prompt.submit", session_id="live-now", text="for today's chat")); await asyncio.sleep(0.02)
    await up.answer(resume); await task; await late
    await up.answer(stats, session_id="live-now", revision=99); await asyncio.sleep(0.02)
    out["moved"] = [hub.live_session_id, hub.stored_session_id, hub.execution_generation, hub.revision]
    out["asker"] = [m["text"] for m in a.reply(6)["result"]["thread"]["messages"]]
    reset = b.events("session.reset")[-1]["payload"]
    out["other"] = [reset["thread"]["id"], [m["text"] for m in reset["thread"]["messages"]], len(a.events("session.reset"))]
    out["phone_words"] = [bool(b.reply(7).get("error")), [m["params"].get("text") for m in up.calls if m["method"] == "prompt.submit"]]
    # late events from the chat that was left
    n = len(b.got)
    await up.say("message.delta", "live-now", text="stray"); await up.say("message.complete", "live-now", text="stray")
    out["stray"] = [len(b.got) - n, hub.turn_in_flight]
    # and going back again hears that chat once more
    up.hold = set()
    await move(b, 8, "now"); await up.say("message.delta", "live-now", text="hello"); await up.say("message.complete", "live-now", text="hello")
    out["back"] = [hub.stored_session_id, len(a.events("message.delta")), len(a.events("session.reset"))]
    # already the current chat: nothing moves
    k = len(up.calls); await move(a, 9, "now")
    out["same"] = [len(up.calls) - k, a.reply(9)["result"]["session_id"], [m["text"] for m in a.reply(9)["result"]["thread"]["messages"]]]
    # a phone that slept through a move asks for the chat it last had, after the connection to Hermes was dropped: it gets the one now in use
    hub.live_session_id = ""; await call(hub, b, 11, "session.resume", session_id="old", after_seq=0)
    out["woke"] = [up.calls[-1]["params"]["session_id"], hub.stored_session_id]
    # Start fresh while an answer runs: its late words don't land in the new chat
    await up.say("message.start", "live-now"); await call(hub, a, 10, "session.create", force_new=True)
    n = len(b.got); await up.say("message.complete", "live-now", text="stray")
    out["fresh"] = [hub.live_session_id, len(b.got) - n, hub.turn_in_flight]
    hub.upstream_task.cancel()
    return out
with tempfile.TemporaryDirectory() as d:
    print(json.dumps(asyncio.run(main(d))))
`);
  assert.deepEqual(res.refused, [true, true, true]);
  assert.match(res.why, /still answering/);
  assert.deepEqual(res.sent_when_refused, []);
  assert.deepEqual(res.still, ['live-now', 7, 40]);
  assert.deepEqual(res.after_no, ['live-now', 'now', 7, 40, 0]);
  assert.deepEqual(res.moved, ['live-old', 'old', 1, 3]);
  assert.deepEqual(res.asker, ['Hello', 'Claude: Hello.']);
  assert.deepEqual(res.other, ['old', ['Hello', 'Claude: Hello.'], 0]);
  assert.deepEqual(res.phone_words, [true, []]);   // said for the chat that was open then, so not put into another one
  assert.deepEqual(res.stray, [0, false]);
  assert.deepEqual(res.back, ['now', 1, 1]);
  assert.deepEqual(res.same, [0, 'live-now', ['Hello', 'Claude: Hello.']]);
  assert.deepEqual(res.woke, ['now', 'now']);
  assert.deepEqual(res.fresh, ['live-new', 0, false]);
});

test('jarvis gui: #393 each step JARVIS takes gets one plain line, and a failed one says so', { skip: SCREEN_SKIP }, () => {
  const res = runPythonTest(`
${HUB_393}
async def main(d):
    hub, up, a, b = start(d)
    steps = []
    async def step(name, result=None, **more):
        heard = []
        for kind, extra in (("tool.start", {}), ("tool.complete", {"result": result, **more})):
            n = len(a.events("jarvis.step"))
            await up.say(kind, "live-now", tool_id="t", name=name, args={"question": "private words"}, **extra)
            heard.append(next((e["payload"] for e in a.events("jarvis.step")[n:]), None))
        steps.append([name, *heard])
    fine = {"result": "Three cards. An error in the heating card."}
    await step("mcp__staple__list_cards", fine); await step("mcp__staple__waiting_approvals", json.dumps(fine)); await step("mcp__warwick_brain__ask", fine)
    await step("mcp__staple_brain__ask", fine); await step("memory", {"success": True}); await step("tool_search", {"matches": []}); await step("mcp__else__odd_thing", "ok")
    await step("mcp__staple__read_card", {"error": "secret path"}); await step("mcp__warwick_brain__ask", '<untrusted_tool_result source="x">\\n{"error": "refused"}\\n</untrusted_tool_result>')
    await step("mcp__warwick_brain__ask", {"result": "No answer: nothing found"}); await step("mcp__else__odd_thing", {"success": False}); await step("mcp__staple__read_card", None, is_error=True)
    calls = len(up.calls)
    await call(hub, a, 1, "session.interrupt", session_id="live-now")
    await step("memory", {"error": "x"})
    hub.upstream_task.cancel()
    return {"steps": steps, "calls": calls}
with tempfile.TemporaryDirectory() as d:
    print(json.dumps(asyncio.run(main(d))))
`);
  const said = res.steps.map(([, on, done]) => [on?.text, done?.text, done?.failed]);
  assert.deepEqual(said, [
    ['Looking at the board', undefined, undefined],
    ['Looking at the board', undefined, undefined],
    ['Searching your Brain', undefined, undefined],
    ["Searching Staple's Brain", undefined, undefined],
    ['Checking its memory', undefined, undefined],
    ['Choosing how to find out', undefined, undefined],
    ['Working on it', undefined, undefined],
    ['Looking at the board', "Couldn't read the board", true],
    ['Searching your Brain', "Couldn't search your Brain", true],
    ['Searching your Brain', 'Your Brain had no answer', true],
    ['Working on it', "One step didn't work", true],
    ['Looking at the board', "Couldn't read the board", true],
    [undefined, undefined, undefined],   // stopped: a late step doesn't bring the line back
  ]);
  assert.equal(res.calls, 0);   // it only listens
});

// The real page's script on a small made-up document, with a made-up server behind it.
async function openPage393({ hash = '', refuse = '', sound = null, shorten = {}, questions, nav, relay, idb, wake, rpc, heard, doc = {} } = {}) {
  const html = (await import('node:fs')).readFileSync('jarvis/gui/index.html', 'utf8');
  const script = html.match(/<script>([\s\S]*)<\/script>/)[1];
  const els = {}, calls = [], fetched = [], socks = [];
  class El {
    constructor() { Object.assign(this, { children: [], dataset: {}, style: {}, attrs: {}, value: '', _html: '', classList: { add() {} } }); }
    set innerHTML(v) { this._html = String(v); this.children = []; }
    get innerHTML() { return this._html; }
    set textContent(v) { this._html = String(v); this.children = []; }
    get textContent() { return (this._html + this.children.map((c) => c.textContent).join(' ')).replace(/<[^>]*>/g, ' ').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim(); }
    appendChild(c) { this.children.push(c); return c; }
    append(...c) { this.children.push(...c); }
    setAttribute(k, v) { this.attrs[k] = v; }
    querySelectorAll() { return []; }
    querySelector() { return null; }
    addEventListener() {}
    focus() {}
  }
  const $ = (id) => (els[id] ??= new El());
  const at = Date.UTC(2026, 11, 20, 10, 5) / 1000;
  const chats = [
    { id: 'now', title: 'Today', at, current: true },
    { id: 'garden', title: 'Garden <plans>', at: at - 86400 },
    { id: 'boat', title: 'Chat with no title', at: at - 2 * 86400 },
  ];
  const threads = {
    garden: [{ role: 'user', text: 'When do I plant beans?' }, { role: 'assistant', text: 'Gemini: In **May**.', brain: 'Gemini' }],
    boat: [{ role: 'user', text: 'Boat words' }, { role: 'assistant', text: 'Unsigned words.', brain: '' }],
  };
  const chatOf = (id) => ({ ...chats.find((c) => c.id === id), brain: id === 'garden' ? 'Gemini' : 'Claude', messages: threads[id].map((m) => ({ ...m })) });
  let moved = '';   // the chat now in use, once one has been carried on
  const fetch = async (url, opts) => {
    fetched.push(url);
    if (sound && url.endsWith('/voice/tts')) { const b = JSON.parse(opts.body); return sound.answer(b.text, opts.signal, b.said); }
    const id = (url.match(/^\/jarvis-api\/chats\/(.+)$/) || [])[1];
    if (relay && url.startsWith('/jarvis-api/questions/')) { const [status, body] = relay(url.slice(22), opts); return { ok: status < 300, status, headers: { get: () => 'false' }, text: async () => '', json: async () => body }; }
    if (heard && url === '/jarvis-api/voice/stt') return { ok: true, status: 200, json: async () => ({ transcript: heard }) };
    if (wake && url === '/jarvis-api/voice/wake') return { ok: true, status: 200, headers: { get: () => 'false' }, text: async () => '', json: async () => wake() };
    if (questions && url === '/jarvis-api/questions') return { ok: true, status: 200, headers: { get: () => 'false' }, text: async () => '', json: async () => questions() };
    const body = url === '/jarvis-api/chats' ? { chats, error: '' } : id ? chatOf(id)
      : url === '/jarvis-api/state' ? moved ? { active_brain: chatOf(moved).brain, thread: { session_id: moved, messages: chatOf(moved).messages } } : { active_brain: 'Claude', thread: { session_id: 'now', messages: [{ role: 'user', text: 'Question today' }, { role: 'assistant', text: 'Claude: Answer today.', brain: 'Claude' }] } }
      : { ticket: 't' };
    return { ok: true, status: 200, headers: { get: () => 'false' }, text: async () => '', json: async () => body };
  };
  class WebSocket {
    static OPEN = 1;
    readyState = 1;
    constructor() { socks.push(this); setTimeout(() => this.onopen()); }
    send(raw) {
      const m = JSON.parse(raw);
      if (!/stats|account_usage/.test(m.method)) calls.push([m.method, m.params.session_id, m.params.force_new || m.params.text || '']);
      const move = m.method === 'session.resume' && m.params.force_new;
      const answer = rpc?.(m) ?? (move && refuse ? { error: { code: 4090, message: refuse } }
        : m.method === 'session.mutate' ? { result: shorten }
        : { result: { session_id: `live-${m.params.session_id}`, stored_session_id: m.params.session_id, ...(move ? { thread: chatOf(m.params.session_id) } : {}) } });
      if (answer.result?.thread) moved = m.params.session_id;
      setTimeout(() => this.onmessage({ data: JSON.stringify({ id: m.id, ...answer }) }));
    }
  }
  const location = { protocol: 'http:', host: 'x', pathname: '/', search: '', hash };
  const history = { replaceState: (a, b, url) => { location.hash = url.includes('#') ? url.slice(url.indexOf('#')) : ''; } };
  const document = Object.assign(doc, { visibilityState: doc.visibilityState ?? 'visible', addEventListener: doc.addEventListener ?? (() => {}), getElementById: $, createElement: () => new El(), createElementNS: () => new El(), body: new El() });
  const window = { addEventListener() {}, innerWidth: 1200, AudioContext: sound?.AudioContext };
  const wait = () => new Promise((r) => setTimeout(r, 40));
  new Function('document', 'window', 'fetch', 'WebSocket', 'location', 'history', 'navigator', 'indexedDB', script)(document, window, fetch, WebSocket, location, history, nav ?? sound?.navigator ?? navigator, idb);
  await wait(); await wait();
  const rows = () => $('drawerBody').children.flatMap((c) => [c, ...c.children]).filter((c) => c.dataset.chat);
  return {
    $, calls, fetched, location, rows, wait,
    thread: () => $('threadWrap').textContent,
    label: () => $('presenceLabel').textContent,
    drop: () => { const s = socks.at(-1); s.readyState = 3; s.onclose({ code: 1006 }); },
    event: (type, payload = {}) => socks.at(-1).onmessage({ data: JSON.stringify({ method: 'event', params: { type, payload } }) }),
    list: async () => { $('btnOpenChats').onclick(); await wait(); },
    open: async (id) => { $('btnOpenChats').onclick(); await wait(); rows().find((r) => r.dataset.chat === id).onclick(); await wait(); },
    say: async (text) => { $('typeInput').value = text; $('typeForm').onsubmit({ preventDefault() {} }); await wait(); await wait(); },
  };
}

test('jarvis gui: #393 looking at an older chat leaves the current one running, and it is one press away', async () => {
  const page = await openPage393();
  assert.equal(page.fetched.some((u) => u.includes('/chats')), false);   // the list is only read when it's asked for
  assert.equal(page.$('chatBar').hidden, true);
  await page.list();
  assert.deepEqual(page.rows().map((r) => r.textContent.replace(/,? \d\d:\d\d$/, '').replace(/ \d{4}$/, '').replace(/^(.*) \w{3},? (\d)/, '$1 $2')), ['Today Current chat · 20 Dec', 'Garden 19 Dec', 'Chat with no title 18 Dec']);

  page.event('message.start');
  const sent = page.calls.length;
  page.rows()[1].onclick();
  await page.wait();
  assert.match(page.thread(), /plant beans\?.*In May \./);
  assert.doesNotMatch(page.thread(), /Gemini: |today/);
  assert.match(page.thread(), /answered by Gemini/);
  assert.equal(page.$('chatBar').hidden, false);
  assert.equal(page.location.hash, '#chat=garden');
  assert.match(page.label(), /^Current chat: Thinking/);
  const drawn = page.$('threadWrap').children[0];
  page.event('message.delta', { text: 'Claude: Still ' });
  page.event('message.complete', { text: 'Claude: Still going.', speak: false });
  await page.wait();
  assert.doesNotMatch(page.thread(), /Still/);
  assert.equal(page.$('threadWrap').children[0], drawn);   // not drawn again, so his place in it isn't lost
  assert.equal(page.calls.length, sent);   // Hermes was told nothing

  page.$('btnBackToCurrent').onclick();
  assert.match(page.thread(), /Question today.*Answer today\..*Still going\./);
  assert.equal(page.$('chatBar').hidden, true);
  assert.equal(page.location.hash, '');

  await page.open('boat');
  assert.match(page.thread(), /isn't recorded/);   // no signature: it doesn't guess which brain it was
  assert.doesNotMatch(page.thread(), /answered by (Claude|Gemini)/);
  await page.open('now');
  assert.match(page.thread(), /Question today/);   // the current chat in the list is the way back, not a copy
  assert.equal(page.$('chatBar').hidden, true);

  const again = await openPage393({ hash: '#chat=garden' });
  assert.match(again.thread(), /plant beans/);
  assert.equal(again.$('chatBar').hidden, false);
  again.$('btnBackToCurrent').onclick();
  assert.match(again.thread(), /Question today/);
});

test('jarvis gui: #393 sending from an older chat carries it on, and a refusal gives the words back', async () => {
  const page = await openPage393();
  await page.open('garden');
  const before = page.calls.length;
  await page.say('And peas?');
  assert.deepEqual(page.calls.slice(before), [['session.resume', 'garden', true], ['prompt.submit', 'live-garden', 'And peas?']]);
  assert.match(page.thread(), /plant beans\?.*In May \..*And peas\?/);
  assert.equal(page.$('chatBar').hidden, true);   // it is the current chat now
  assert.equal(page.$('topBrainLabel').textContent, 'Gemini');

  const busy = await openPage393({ refuse: 'JARVIS is still answering in the current chat.' });
  await busy.open('garden');
  await busy.say('And peas?');
  assert.equal(busy.calls.some(([m]) => m === 'prompt.submit'), false);
  assert.equal(busy.$('typeInput').value, 'And peas?');
  assert.match(busy.thread(), /plant beans.*still answering/);
  assert.equal(busy.$('chatBar').hidden, false);
  busy.$('btnBackToCurrent').onclick();
  assert.match(busy.thread(), /Question today/);
  assert.doesNotMatch(busy.thread(), /peas/);

  // the other device: it shows the chat that was carried on, but an older chat it has open stays open
  const phone = await openPage393();
  const thread = { id: 'garden', brain: 'Gemini', messages: [{ role: 'user', text: 'When do I plant beans?' }] };
  await phone.open('boat');
  phone.event('session.reset', { session_id: 'live-garden', stored_session_id: 'garden', thread });
  assert.match(phone.thread(), /Boat words/);
  phone.$('btnBackToCurrent').onclick();
  assert.match(phone.thread(), /plant beans/);
  assert.doesNotMatch(phone.thread(), /today|fresh/);
  await phone.say('More');
  assert.deepEqual(phone.calls.at(-1), ['prompt.submit', 'live-garden', 'More']);
  phone.event('session.reset', { session_id: 'live-new', stored_session_id: 'new' });
  assert.equal(phone.thread(), 'Started a fresh thread');
});

test('jarvis gui: #361 "Nothing to shorten yet" is said where Warwick can see it, with an older chat open too', async () => {
  const shorten = { session_id: 'now', operation: 'compress', status: 'noop', summary: { noop: true, aborted: false } };   // as Hermes sends it
  const press = async (page) => { page.$('btnOpenUsage').onclick(); await page.$('btnShortenChat').onclick(); await page.wait(); };
  const said = (text) => text.split('Nothing to shorten yet').length - 1;

  const page = await openPage393({ shorten });
  await press(page); await press(page);
  assert.equal(said(page.thread()), 1);   // in the chat, once however often it's pressed
  assert.equal(page.$('drawer').hidden, true);

  const older = await openPage393({ shorten });
  await older.open('garden');
  await press(older);
  assert.equal(said(older.thread()), 0);   // that chat isn't the one it's about
  assert.equal(older.$('drawer').hidden, false, 'the panel closed and nothing on the screen says why');
  assert.equal(said(older.$('drawerBody').textContent), 1);
  older.$('btnCloseDrawer').onclick(); older.$('btnOpenUsage').onclick();       // looked at again later: that answer has gone
  assert.equal(said(older.$('drawerBody').textContent), 0);
  older.$('btnBackToCurrent').onclick();
  assert.equal(said(older.thread()), 1);
});

test('jarvis gui: #393 one plain line says what JARVIS is doing, and goes when it should', async () => {
  const page = await openPage393();
  const work = (text = 'Looking at the board', failed = false) => page.event('jarvis.step', { text, failed });
  const begin = () => { page.event('message.start'); work(); assert.equal(page.label(), 'Looking at the board…'); };
  begin();
  page.event('tool.complete', { name: 'mcp__staple__list_cards', result: 'private' });
  assert.equal(page.label(), 'Looking at the board…');   // no flicker between steps
  work('Searching your Brain');
  assert.equal(page.label(), 'Searching your Brain…');
  work("Couldn't search your Brain", true);
  assert.equal(page.label(), "Couldn't search your Brain");
  page.event('message.delta', { text: 'Claude:' });
  assert.equal(page.label(), "Couldn't search your Brain");   // only its name so far, no words yet
  page.event('message.delta', { text: ' Three cards' });
  assert.equal(page.label(), 'Answering…');
  page.event('message.complete', { text: 'Claude: Three cards.', speak: false });
  assert.match(page.label(), /^Ready/);
  work();
  assert.match(page.label(), /^Ready/);   // a late one means nothing once the answer is in

  begin(); page.event('error', { message: 'No' }); page.event('message.start');
  assert.equal(page.label(), 'Thinking…');
  begin(); page.event('turn.stopped'); work();
  assert.match(page.label(), /^Stopped/);
  begin(); page.event('session.reset', { session_id: 'live-new' }); page.event('message.start');
  assert.equal(page.label(), 'Thinking…');
  assert.doesNotMatch(page.thread() + page.label(), /mcp__|private/);
});

// A made-up voice service and speaker. `page` is what the browser allows: 'touched', 'untouched' (sound held back, and
// resume() never finishes) or 'slow' (allowed, but takes 300 ms). `voice` is what the server sends back for speech.
function madeUpSound({ page = 'touched', voice = 'on' } = {}) {
  const played = [], asked = [];
  const s = { page, voice, played, asked, starts: [], cut: [], navigator: { userActivation: { get hasBeenActive() { return s.page === 'touched'; } } } };
  s.AudioContext = class {
    state = 'suspended'; currentTime = 0; destination = {};
    resume() {
      if (s.page === 'untouched') return new Promise(() => {});
      return new Promise((r) => setTimeout(() => { this.state = 'running'; r(); }, s.page === 'slow' ? 300 : 1));
    }
    createBuffer(_, n) { const data = new Float32Array(n); return { duration: n / 24000, getChannelData: () => data }; }
    createBufferSource() {
      const src = { connect() {}, stop: () => { s.cut.push(src.said); src.onended?.(); }, start: (at) => { played.push(src.said); s.starts.push([src.said, at]); setTimeout(() => src.onended?.(), 60); } };
      src.said = s.now;
      return src;
    }
  };
  const words = (t) => new TextEncoder().encode(t);
  s.answer = async (text, signal, said) => {
    asked.push(text);
    if (said && text.startsWith(said)) text = text.slice(said.length).trim();   // as the server does
    const head = { ok: true, status: 200, headers: { get: (h) => (h === 'X-Jarvis-Spoken-Chars' ? String(text.length) : 'false') }, text: async () => 'SECRETDETAIL' };
    if (!text) return { ...head, body: { getReader: () => ({ read: async () => ({ done: true }) }) } };
    if (s.voice === '502') return { ...head, ok: false, status: 502 };
    if (s.voice === 'unreachable') throw new TypeError('Failed to fetch SECRETDETAIL');
    const pcm = new Uint8Array(12000).map((_, i) => (i * 37) % 251);
    const parts = { on: [pcm, pcm], refused: ['break'], empty: [], 'error page': [words('{"detail":"SECRETDETAIL"}')], 'part-way': [pcm, 'break'], 'cut short': [pcm], 'slow part-way': [pcm, 'wait', 'break'], long: [pcm, 'hold'], silent: ['hold'], 'in two goes': [pcm, 'wait', pcm] }[s.voice].slice();
    return { ...head, body: { getReader: () => ({ read: async () => {
      if (signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      if (parts[0] === 'wait') { parts.shift(); await new Promise((r) => setTimeout(r, 120)); }
      if (parts[0] === 'hold') return new Promise((_, no) => signal.addEventListener('abort', () => no(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
      if (parts[0] === 'break') throw new TypeError('network error SECRETDETAIL');
      s.now = text;
      return parts.length ? { value: parts.shift(), done: false } : { done: true };
    } }) } };
  };
  return s;
}
const later = (ms) => new Promise((r) => setTimeout(r, ms));
async function answered399(opts, text = 'Claude: Two things.') {
  const sound = madeUpSound(opts);
  const page = await openPage393({ sound });
  page.sound = sound;
  page.note = () => page.$('threadWrap').children.find((c) => c.id === 'voiceNote');
  page.answer = async (t, extra = {}) => { page.event('message.start'); page.event('message.complete', { text: t, ...extra }); await later(120); };
  await page.answer(text);
  return page;
}

test('jarvis gui: #399 sound held back on an untouched page goes back to Ready, and one tap plays that answer once', async () => {
  for (const voice of ['on', 'refused']) {
    const page = await answered399({ page: 'untouched', voice });
    await later(1600);
    assert.match(page.label(), /^Ready/, `voice ${voice}`);
    assert.equal(page.note().textContent, 'Tap to hear JARVIS');
    assert.deepEqual(page.sound.played, []);
    page.sound.page = 'touched';   // the tap is also what lets the browser play
    page.note().onclick();
    assert.equal(page.note(), undefined);   // gone at once, so a second tap can't play it again
    assert.match(page.label(), /^Speaking/);
    await later(200);
    assert.match(page.label(), /^Ready/);
    assert.deepEqual(page.sound.asked, ['Two things.', 'Two things.']);   // from the start
    assert.deepEqual(page.sound.played, voice === 'on' ? ['Two things.', 'Two things.'] : []);   // its two pieces, once each
    assert.equal(page.note()?.textContent, voice === 'on' ? undefined : "JARVIS's voice is off, so this answer is text only.");
  }
  const slow = await answered399({ page: 'slow' });   // allowed, only slow: not called blocked
  await later(450);
  assert.equal(slow.sound.played.length, 2);
  assert.equal(slow.note(), undefined);
  assert.match(slow.label(), /^Ready/);
});

test('jarvis gui: #399 an answer that was held back is never offered once Warwick or the chat has moved on', async () => {
  const moves = {
    'a new message': (p) => p.say('Something else'),
    'a message from the other device': (p) => p.event('user.message', { text: 'Something else' }),
    'a newer answer': (p) => p.answer('Claude: Newer.', { speak: false }),
    'Stop on the other device': (p) => p.event('turn.stopped'),
    'Start fresh elsewhere': (p) => p.event('session.reset', { session_id: 'live-new', stored_session_id: 'new' }),
    'opening an older chat': async (p) => { await p.open('garden'); p.$('btnBackToCurrent').onclick(); },
    'Talk': async (p) => { await p.$('btnTalkStop').onclick(); },   // no microphone here, so it ends at Ready
  };
  await Promise.all(Object.entries(moves).flatMap(([name, move]) => [1600, 0].map(async (wait) => {   // after the offer, and before it
    const page = await answered399({ page: 'untouched' });
    if (name === 'Talk' && !wait) return;   // it is Stop then, covered below
    await later(wait);
    if (wait) assert.ok(page.note(), name);
    if (name === 'opening an older chat' && !wait) return;   // it can still be offered on the way back: nothing newer was said
    await move(page);
    page.sound.page = 'touched';
    await later(1700);
    assert.equal(page.note(), undefined, `${name} ${wait}`);
    assert.deepEqual(page.sound.played, [], `${name} ${wait}`);
  })));
  const page = await answered399({ page: 'untouched' });
  await page.$('btnTalkStop').onclick();   // Stop, while it was still finding out
  await later(1600);
  assert.match(page.label(), /^Stopped/);
  assert.equal(page.note(), undefined);
});

test('jarvis gui: #399 when the voice service fails the screen says so plainly, once, until something newer happens', async () => {
  const off = "JARVIS's voice is off, so this answer is text only.";
  const cut = "JARVIS's voice stopped part-way. The whole answer is here to read.";
  for (const [voice, says, pieces] of [['refused', off, 0], ['502', off, 0], ['unreachable', off, 0], ['empty', off, 0], ['error page', off, 0], ['part-way', cut, 1], ['slow part-way', cut, 1], ['cut short', cut, 1]]) {   // the real server ends a cut-off answer as if it were whole
    const page = await answered399({ voice }, 'Claude: Two things today, and both of them are small.');
    await later(150);
    assert.equal(page.note()?.textContent, says, voice);
    assert.match(page.label(), /^Ready/, voice);
    assert.equal(page.sound.played.length, pieces, voice);
    assert.doesNotMatch(page.thread(), /SECRET|HTTP|network|Could not play/, voice);
    await page.answer('Claude: Again, two things today, both small.');
    await later(150);
    assert.equal(page.$('threadWrap').children.filter((c) => c.id === 'voiceNote').length, 1, voice);   // it doesn't pile up
    page.sound.voice = 'on';
    await page.answer('Claude: Working again.');
    assert.equal(page.note(), undefined, voice);
  }
  const symbol = await answered399({ voice: 'empty' }, '👍');   // nothing in it to say
  assert.equal(symbol.note(), undefined);
});

test('jarvis gui: #399 speech that works, and speech Warwick stops, show no line about the voice', async () => {
  const page = await answered399({});
  await later(100);
  assert.deepEqual(page.sound.played, ['Two things.', 'Two things.']);
  assert.match(page.label(), /^Ready/);
  assert.equal(page.note(), undefined);
  page.sound.voice = 'long';
  page.event('message.start');
  page.event('message.complete', { text: 'Claude: A long one.' });
  await later(30);
  assert.match(page.label(), /^Speaking/);
  await page.$('btnTalkStop').onclick();
  await later(150);
  assert.match(page.label(), /^Stopped/);
  assert.equal(page.note(), undefined);
  page.event('message.start');
  page.event('message.complete', { text: 'Claude: Another long one.' });
  await later(30);
  page.sound.voice = 'on';
  await page.answer('Claude: The next one.');   // takes over from it
  await later(100);
  assert.equal(page.sound.played.at(-1), 'The next one.');
  assert.equal(page.note(), undefined);
});

// #321: a look-up takes seconds, so JARVIS says it is looking instead of leaving a silence
test('jarvis gui: #321 the first look-up in an answer is said once, in fixed words, and only on the device that asked', { skip: SCREEN_SKIP }, () => {
  const res = runPythonTest(`
${HUB_393}
async def main(d):
    hub, up, a, b = start(d)
    out = {}
    said = lambda p: [e["payload"] for e in p.events("jarvis.aside")]
    async def turn(key, *steps, ask=True, stop=False):
        n, m = len(said(a)), len(said(b))
        if ask: await call(hub, a, key, "prompt.submit", session_id="live-now", text="private words")
        await up.say("message.start", "live-now")
        if stop: await call(hub, a, key + "s", "session.interrupt", session_id="live-now")
        for kind, name in steps: await up.say(kind, "live-now", tool_id="t", name=name, args={"question": "private words"})
        await up.say("message.complete", "live-now", text="Claude: Done.")
        out[key] = [said(a)[n:], said(b)[m:]]
    await up.say("tool.start", "live-now", name="mcp__staple__list_cards")
    out["nobody asked"] = [said(a), said(b)]
    await turn("early", ("tool.generating", "mcp__warwick_brain__ask"), ("tool.start", "mcp__warwick_brain__ask"), ("tool.start", "mcp__staple__list_cards"))
    n = len(said(a)); await call(hub, a, "g", "prompt.submit", session_id="live-now", text="x"); await up.say("tool.generating", "live-now", name="mcp__staple__sitrep")
    out["before it starts"] = said(a)[n:]
    await up.say("message.complete", "live-now", text="Claude: Done.")
    await turn("again", ("tool.start", "mcp__staple__read_card"))
    await turn("other", ("tool.start", "tool_search"), ("tool.start", "memory"), ("tool.start", "mcp__staple_brain__ask"))
    await turn("plain")
    await turn("stopped", ("tool.start", "mcp__staple__read_card"), stop=True)
    hub.clients.discard(a)
    await turn("left", ("tool.start", "mcp__staple__read_card"), ask=False)
    hub.upstream_task.cancel()
    return out
with tempfile.TemporaryDirectory() as d:
    print(json.dumps(asyncio.run(main(d))))
`);
  assert.deepEqual(res, {
    'nobody asked': [[], []],
    'before it starts': [{ text: 'Let me check the board.' }],
    early: [[{ text: 'Let me check your Brain.' }], []],
    again: [[{ text: 'Let me check the board.' }], []],
    other: [[{ text: "Let me check Staple's Brain." }], []],
    plain: [[], []], stopped: [[], []], left: [[], []],
  });
});

test('jarvis gui: #321 the looking-it-up line never cuts into the answer, holds it up, or outlives Stop', async () => {
  const line = 'Let me check the board.';
  const open = async (opts) => { const sound = madeUpSound(opts); const page = await openPage393({ sound }); page.sound = sound; page.event('message.start'); return page; };
  const aside = (p) => p.event('jarvis.aside', { text: line });
  const answer = (p) => p.event('message.complete', { text: 'Claude: Three cards.' });
  const note = (p) => p.$('threadWrap').children.find((c) => c.id === 'voiceNote');

  const page = await open();
  page.event('jarvis.step', { text: 'Looking at the board', failed: false });
  aside(page);
  await later(20);
  assert.deepEqual(page.sound.played, [line, line]);
  assert.equal(page.label(), 'Looking at the board…');   // still working, and Stop still stops the work
  answer(page);   // while the line can still be heard
  await later(200);
  assert.deepEqual(page.sound.cut, []);
  const [, last, first] = page.sound.starts;
  assert.ok(first[0] === 'Three cards.' && first[1] >= last[1] + 0.25, JSON.stringify(page.sound.starts));   // after it, not over it
  assert.match(page.label(), /^Ready/);
  assert.doesNotMatch(page.thread(), /Let me check/);   // said, never written into the chat

  const quick = await open({ page: 'slow' });   // the answer is there before the line made a sound
  aside(quick); await later(20); answer(quick);
  await later(500);
  assert.deepEqual([...new Set(quick.sound.played)], ['Three cards.']);

  const stop = await open({ voice: 'long' });
  aside(stop); await later(20);
  await stop.$('btnTalkStop').onclick();
  assert.deepEqual(stop.sound.cut, [line]);
  aside(stop); await later(30);
  assert.deepEqual(stop.sound.asked, [line]);   // a late one means nothing once it's stopped
  assert.match(stop.label(), /^Stopped/);

  const both = await open();   // Stop while the answer waits for the line
  aside(both); await later(20); answer(both);
  await both.$('btnTalkStop').onclick();
  await later(150);
  assert.ok(!both.sound.played.includes('Three cards.'));
  assert.match(both.label(), /^Stopped/);

  const arriving = await open({ voice: 'in two goes' });   // the rest of the line is still on its way: the answer waits for it
  aside(arriving); await later(20); arriving.sound.voice = 'on'; answer(arriving);
  await later(300);
  const at = arriving.sound.starts.map(([, t]) => t);   // the line's two pieces, a gap, then the answer's two
  assert.equal(at.length, 4);
  assert.ok(at.every((t, i) => !i || t >= at[i - 1] + 0.249) && at[2] > at[1] + 0.39, JSON.stringify(at));

  const halfway = await open({ voice: 'in two goes' });
  aside(halfway); await later(20); halfway.sound.voice = 'on'; answer(halfway); await later(10);
  await halfway.$('btnTalkStop').onclick();
  await later(250);
  assert.deepEqual(halfway.sound.played, [line]);   // Stop ends the line and the answer behind it

  const never = await open({ voice: 'silent' });
  aside(never); await later(20); never.sound.voice = 'on'; answer(never);
  await later(60);
  assert.deepEqual(never.sound.played, ['Three cards.', 'Three cards.']);   // no waiting for a line nobody has heard

  const slow = await open();   // the line ends before the answer's sound begins
  aside(slow); await later(20);
  const say = slow.sound.answer;
  slow.sound.answer = async (...a) => { await later(200); return say(...a); };
  answer(slow); await later(120);
  assert.match(slow.label(), /^Speaking/);
  await later(250);
  assert.match(slow.label(), /^Ready/);

  const failed = await open({ page: 'slow' });
  aside(failed); await later(20);
  failed.event('error', { message: 'No' });
  await later(450);
  assert.deepEqual(failed.sound.played, []);   // too late to be worth saying

  for (const voice of ['refused', '502', 'unreachable', 'empty', 'part-way']) {
    const p = await open({ voice });
    aside(p); await later(30);
    assert.equal(p.label(), 'Thinking…', voice);
    assert.equal(note(p), undefined, voice);
    p.sound.voice = 'on';
    answer(p); await later(250);
    assert.ok(p.sound.played.includes('Three cards.'), voice);
    assert.match(p.label(), /^Ready/, voice);
    assert.equal(note(p), undefined, voice);
  }
  const off = await open();   // the line was fine, then the voice went
  aside(off); await later(20); off.sound.voice = '502'; answer(off);
  await later(150);
  assert.match(off.label(), /^Ready/);
  assert.match(note(off).textContent, /voice is off/);
});

// #321: speech starts at the first finished sentence, instead of after the whole answer
test('jarvis gui: #321 the first sentence is picked while the answer is written, and the rest follows on exactly', { skip: SCREEN_SKIP }, () => {
  const res = runPythonTest(`
import json, sys, tempfile
from pathlib import Path
from fastapi.testclient import TestClient
sys.path.insert(0, "jarvis")
from gui.server import create_app
from voice_client import first_sentence as f, speech_after as r, summarize_for_speech as whole
one = "You have three cards open today. "
long = one + "One of them is waiting for you. The rest can wait. Then there is more."
starts = {k: f(v) for k, v in {
  "named": "Claude: " + one + "One", "bold name": "**Claude:** " + one + "One", "unfinished": one.strip()[:-1], "nothing behind it": one, "short": "Yes. It", "short then more": "Yes. It is on the board now. And",
  "list": "Here are the three things:\\n1. The first of them\\n2. The", "no": "I looked, and the answer is no. But", "title": "It was Dr. Smith who wrote that one. He", "marks": "**You have three cards open.** One", "too long": "a" * 250 + ". And"}.items()}
said = f(long)
out = {"starts": starts, "rest": r(long, said), "joined": (said + " " + r(long, said)[0]) == whole(long)[0],
  "all said": r(one, said), "changed": r("Something else was written here.", said)[0], "nothing said": r(long, "") == whole(long),
  "past the end": r("One is here. Two is here. Three is here. Four is here.", "One is here. Two is here. Three is here. Four is here.")}
with tempfile.TemporaryDirectory() as d:
    (Path(d) / "config.yaml").write_text("webapp:\\n  public_url: https://beast.example.ts.net:8452\\n", encoding="utf-8")
    c = TestClient(create_app(hermes_home=Path(d), webapp_url="http://127.0.0.1:9", ws_upstream_url="ws://127.0.0.1:9", voice_url="http://127.0.0.1:9", auth_checker=lambda r: True))
    e = c.post("/jarvis-api/voice/tts", json={"text": one, "said": one.strip()})
    out["voice not asked"] = [e.status_code, len(e.content), e.headers["x-jarvis-spoken-chars"]]
print(json.dumps(out))
`);
  const s = 'You have three cards open today.';
  assert.deepEqual(res, {
    starts: { named: s, 'bold name': s, unfinished: '', 'nothing behind it': '', short: '', 'short then more': 'Yes. It is on the board now.', list: '', no: 'I looked, and the answer is no.', title: 'It was Dr. Smith who wrote that one.', marks: 'You have three cards open.', 'too long': '' },
    rest: ['One of them is waiting for you. The rest can wait. Shall I go on?', 'Then there is more.'], joined: true,
    'all said': ['', ''], 'voice not asked': [200, 0, '0'], changed: 'Something else was written here.', 'nothing said': true, 'past the end': ['Shall I go on?', 'Four is here.'],
  });
});

test('jarvis gui: #321 the first sentence goes once, only to the device that asked, and never after Stop', { skip: SCREEN_SKIP }, () => {
  const res = runPythonTest(`
${HUB_393}
async def main(d):
    hub, up, a, b = start(d)
    out = {}
    said = lambda p: [e["payload"] for e in p.events("jarvis.aside")]
    async def turn(key, *steps, stop=False):
        n, m = len(said(a)), len(said(b))
        await call(hub, a, key, "prompt.submit", session_id="live-now", text="private words")
        await up.say("message.start", "live-now")
        if stop: await call(hub, a, key + "s", "session.interrupt", session_id="live-now")
        for s in steps:
            if s.startswith("mcp__"): await up.say("tool.start", "live-now", tool_id="t", name=s, args={})
            else: await up.say("message.delta", "live-now", text=s)
        await up.say("message.complete", "live-now", text="Claude: Done.")
        out[key] = [said(a)[n:], said(b)[m:]]
    await turn("plain", "Claude: You have three ", "cards open today.", " One is", " waiting for you now. Two are not. ")
    await turn("long", "Claude: You have three cards open today. One is", " waiting. The rest", " can wait. And", " there is more. And more.")
    await turn("unfinished", "You have three cards open")
    await turn("next", " today. And here is another one. ")
    await turn("after a look-up", "mcp__staple__list_cards", "You have three cards open today. One")
    await turn("words first", "I'll look at the board for that. One moment", "mcp__staple__list_cards", "You have three cards open today. One")
    await turn("stopped", "You have three cards open today. One", stop=True)
    hub.upstream_task.cancel()
    return out
with tempfile.TemporaryDirectory() as d:
    print(json.dumps(asyncio.run(main(d))))
`);
  const s = { text: 'You have three cards open today.', said: 'You have three cards open today.', start: true };
  assert.deepEqual(res, {
    plain: [[s], []], long: [[s, { text: 'One is waiting. The rest can wait.', said: 'You have three cards open today. One is waiting. The rest can wait.', start: true }], []], unfinished: [[], []], next: [[], []],   // nothing is carried over from the answer before
    'after a look-up': [[{ text: 'Let me check the board.' }, s], []],
    'words first': [[{ text: "I'll look at the board for that.", said: "I'll look at the board for that.", start: true }, s], []],
    stopped: [[], []],
  });
});

test('jarvis gui: #321 the answer follows its first sentence: no gap in the words, no overlap, and Stop ends both', async () => {
  const first = 'Two today.', rest = 'One waits.', whole = `${first} ${rest}`;
  const open = async (opts) => { const sound = madeUpSound(opts); const page = await openPage393({ sound }); page.sound = sound; page.event('message.start'); return page; };
  const begin = (p) => { p.event('message.delta', { text: `Claude: ${first} One` }); p.event('jarvis.aside', { text: first, start: true }); };
  const answer = (p, text = whole) => p.event('message.complete', { text: `Claude: ${text}` });
  const note = (p) => p.$('threadWrap').children.find((c) => c.id === 'voiceNote');
  const order = (p) => p.sound.played.filter((t, i, all) => t !== all[i - 1]);

  const page = await open();
  begin(page); await later(20);
  assert.deepEqual(order(page), [first]);   // before the answer is finished
  assert.equal(page.label(), 'Speaking…');
  answer(page); await later(200);
  assert.deepEqual(order(page), [first, rest]);
  const at = page.sound.starts.map(([, t]) => t);
  assert.ok(at[2] >= at[1] + 0.25, JSON.stringify(at));
  assert.deepEqual(page.sound.cut, []);
  assert.match(page.label(), /^Ready/);
  assert.equal(note(page), undefined);

  const quick = await open({ page: 'slow' });   // the whole answer is there before the first sentence made a sound: it still comes first
  begin(quick); await later(20); answer(quick); await later(600);
  assert.deepEqual(order(quick), [first, rest]);

  const slow = await open({ voice: 'in two goes' });
  begin(slow); await later(20); slow.sound.voice = 'on'; answer(slow); await later(300);
  assert.deepEqual(order(slow), [first, rest]);
  assert.deepEqual(slow.sound.cut, []);

  const looked = await open();   // the look-up line, then the first sentence, then the rest
  looked.event('jarvis.aside', { text: 'Let me check the board.' }); await later(20);
  begin(looked); await later(20); answer(looked); await later(250);
  assert.deepEqual(order(looked), ['Let me check the board.', first, rest]);

  const long = await open();   // a long answer goes on before it's finished, and asks only at the end
  begin(long); await later(20);
  long.event('jarvis.aside', { text: rest, said: whole, start: true }); await later(100);
  assert.deepEqual(order(long), [first, rest]);
  answer(long, `${whole} Go on?`); await later(150);
  assert.deepEqual(order(long), [first, rest, 'Go on?']);
  assert.deepEqual(long.sound.cut, []);

  const lost = await open({ voice: '502' });   // the first part failed, so the next doesn't start in the middle
  begin(lost); await later(20); lost.sound.voice = 'on';
  lost.event('jarvis.aside', { text: rest, said: whole, start: true }); await later(30);
  assert.deepEqual(order(lost), []);
  answer(lost); await later(150);
  assert.deepEqual(order(lost), [whole]);

  const only = await open();
  begin(only); await later(20); answer(only, first); await later(650);
  assert.deepEqual(order(only), [first]);
  assert.equal(note(only), undefined);
  assert.match(only.label(), /^Ready/);

  const early = await open({ voice: 'long' });   // Stop while the answer is still being written
  begin(early); await later(20);
  await early.$('btnTalkStop').onclick();
  assert.deepEqual(early.sound.cut, [first]);
  answer(early); await later(100);
  assert.deepEqual(order(early), [first]);
  assert.match(early.label(), /^Stopped/);

  const late = await open({ voice: 'in two goes' });   // Stop while the rest waits its turn
  begin(late); await later(20); late.sound.voice = 'on'; answer(late); await later(10);
  await late.$('btnTalkStop').onclick(); await later(250);
  assert.deepEqual(order(late), [first]);
  assert.match(late.label(), /^Stopped/);

  for (const voice of ['refused', '502', 'unreachable', 'empty', 'part-way', 'cut short']) {
    const p = await open({ voice });
    if (voice === 'cut short') { p.event('jarvis.aside', { text: first.repeat(5), start: true }); } else begin(p);
    await later(30); p.sound.voice = 'on'; answer(p); await later(300);
    assert.equal(p.sound.played.at(-1), whole, voice);   // not heard properly, so the whole answer is said
    assert.match(p.label(), /^Ready/, voice);
    assert.equal(note(p), undefined, voice);
  }
  const off = await open();   // the voice goes after the first sentence
  begin(off); await later(20); off.sound.voice = '502'; answer(off); await later(20);
  assert.match(off.label(), /^Speaking/);   // the first sentence can still be heard
  await later(600);
  assert.match(off.label(), /^Ready/);
  assert.match(note(off).textContent, /stopped part-way/);

  const going = await open({ voice: 'in two goes' });   // the same, while the first sentence is still arriving
  begin(going); await later(20); going.sound.voice = '502'; answer(going); await later(800);
  assert.deepEqual(going.sound.played, [first, first]);
  assert.match(note(going).textContent, /stopped part-way/);
});

// #404: JARVIS opens like an app, and two links: Talk and New chat
test('jarvis gui: #404 the app\'s name and icons are served to anyone, and nothing else in that folder is', { skip: SCREEN_SKIP }, () => {
  const res = runPythonTest(`
import json, struct, sys, tempfile
from pathlib import Path
from fastapi.testclient import TestClient
sys.path.insert(0, "jarvis")
from gui.server import create_app
with tempfile.TemporaryDirectory() as d:
    (Path(d) / "config.yaml").write_text("webapp:\\n  public_url: https://beast.example.ts.net:8452\\n", encoding="utf-8")
    page = TestClient(create_app(hermes_home=Path(d), webapp_url="http://127.0.0.1:9", ws_upstream_url="ws://127.0.0.1:9", auth_checker=lambda r: False))
    m = page.get("/manifest.webmanifest")
    out = {"manifest": [m.status_code, m.headers["content-type"]], "body": m.json() if m.status_code == 200 else {}, "files": {}}
    for name in ("icon-192.png", "icon-512.png", "icon-maskable-512.png", "icon.svg"):
        r = page.get("/" + name)
        png = r.content[:8] == b"\\x89PNG\\r\\n\\x1a\\n"
        out["files"][name] = [r.status_code, r.headers["content-type"], list(struct.unpack(">II", r.content[16:24])) if png else None, len(r.content) < 60000]
    def edges(data):   # how far in from each side the drawing starts, as a share of the width: a cut-off icon is lopsided
        import zlib
        w = struct.unpack(">I", data[16:20])[0]; step = {2: 3, 6: 4}[data[25]]; at, body = 8, b""
        while at < len(data):
            n = struct.unpack(">I", data[at:at + 4])[0]
            if data[at + 4:at + 8] == b"IDAT": body += data[at + 8:at + 8 + n]
            at += 12 + n
        raw = zlib.decompress(body); line = w * step; prev = bytearray(line); lit = []
        for y in range(w):
            kind = raw[y * (line + 1)]; row = bytearray(raw[y * (line + 1) + 1:(y + 1) * (line + 1)])
            for i in range(line):
                a = row[i - step] if i >= step else 0; b = prev[i]; c = prev[i - step] if i >= step else 0
                near = min((a, b, c), key=lambda v: abs(a + b - c - v))
                row[i] = (row[i] + (0, a, b, (a + b) // 2, near)[kind]) & 255
            lit += [(x, y) for x in range(w) if row[x * step + 2] > 120]; prev = row
        xs, ys = [x for x, _ in lit], [y for _, y in lit]
        far = max(((x - w / 2) ** 2 + (y - w / 2) ** 2) ** 0.5 for x, y in lit) / w
        return [round(v / w, 2) for v in (min(xs), min(ys), w - 1 - max(xs), w - 1 - max(ys))] + [round(far, 2)]
    pngs = [n for n in out["files"] if n.endswith(".png") and out["files"][n][2]]
    out["edges"] = {n: edges(page.get("/" + n).content) for n in pngs}
    out["others"] = [page.get(u).status_code for u in ("/server.py", "/index.html", "/__init__.py", "/icons/", "/gui/icon.svg", "/icon.png")]
    print(json.dumps(out))
`);
  assert.equal(res.manifest[0], 200);
  assert.match(res.manifest[1], /^application\/manifest\+json/);
  const m = res.body;
  assert.deepEqual([m.name, m.short_name, m.id, m.start_url, m.scope, m.display], ['JARVIS', 'JARVIS', '/', '/', '/', 'standalone']);
  assert.deepEqual([m.background_color, m.theme_color], ['#050b14', '#050b14']);
  assert.deepEqual(m.icons.map((i) => [i.src, i.sizes, i.type, i.purpose]), [
    ['/icon-192.png', '192x192', 'image/png', 'any'],
    ['/icon-512.png', '512x512', 'image/png', 'any'],
    ['/icon-maskable-512.png', '512x512', 'image/png', 'maskable'],
  ]);
  assert.deepEqual(m.shortcuts.map((c) => [c.name, c.url]), [['Talk', '/?open=talk'], ['New chat', '/?open=new']]);
  assert.deepEqual(res.files, {
    'icon-192.png': [200, 'image/png', [192, 192], true],
    'icon-512.png': [200, 'image/png', [512, 512], true],
    'icon-maskable-512.png': [200, 'image/png', [512, 512], true],
    'icon.svg': [200, 'image/svg+xml', null, true],
  });
  for (const [name, [left, top, right, bottom, far]] of Object.entries(res.edges)) {
    assert.ok(Math.max(left, top, right, bottom) - Math.min(left, top, right, bottom) <= 0.03, `${name} is whole`);
    if (name.includes('maskable')) assert.ok(far <= 0.4, `${name} keeps inside the circle Android may cut it to`);
  }
  assert.deepEqual(res.others, [404, 404, 404, 404, 404, 404]);
});

test('jarvis gui: #404 the page names the manifest, the icons and the dark colour', async () => {
  const html = (await import('node:fs')).readFileSync('jarvis/gui/index.html', 'utf8');
  assert.match(html, /<link rel="manifest" href="\/manifest\.webmanifest">/);
  assert.match(html, /<meta name="theme-color" content="#050b14">/);
  assert.match(html, /<link rel="icon" [^>]*href="\/icon\.svg"/);
  assert.match(html, /<link rel="apple-touch-icon" href="\/icon-192\.png">/);
  assert.doesNotMatch(html, /serviceWorker/);
});

test('jarvis gui: #404 signed out, only the two links are carried through sign-in', { skip: SCREEN_SKIP }, () => {
  const res = runPythonTest(`
import json, sys, tempfile
from pathlib import Path
from fastapi.testclient import TestClient
sys.path.insert(0, "jarvis")
from gui.server import create_app
with tempfile.TemporaryDirectory() as d:
    (Path(d) / "config.yaml").write_text("webapp:\\n  public_url: https://beast.example.ts.net:8452\\n", encoding="utf-8")
    page = TestClient(create_app(hermes_home=Path(d), webapp_url="http://127.0.0.1:9", ws_upstream_url="ws://127.0.0.1:9", auth_checker=lambda r: False))
    def to(q):
        r = page.get("/" + q, follow_redirects=False)
        return [r.status_code, r.headers["location"]]
    print(json.dumps({
        "good": [to("?open=talk"), to("?open=new")],
        "plain": to(""),
        "junk": [to(q) for q in (
            "?open=", "?open=TALK", "?open=new&text=hello", "?text=hello&open=new", "?open=talk&open=new", "?open=new&open=new",
            "?open=javascript:alert(1)", "?open=//evil.example", "?open=new%0d%0aSet-Cookie:x=1", "?open=new%0a", "?open=new;x", "?open=%6eew",
            "?next=https://evil.example", "?open=talk&next=//evil.example", "?hello")],
    }))
`);
  assert.deepEqual(res.good, [[302, '/login?next=/%3Fopen%3Dtalk'], [302, '/login?next=/%3Fopen%3Dnew']]);
  assert.deepEqual(res.plain, [302, '/login?next=/']);
  for (const got of res.junk) assert.deepEqual(got, [302, '/login?next=/']);
});

test('jarvis gui: #404 a New chat link moves every device once, uses an empty chat as it is, and never cuts off an answer or a shortening', { skip: SCREEN_SKIP }, () => {
  const res = runPythonTest(`
${HUB_393}
from gui.server import _chat_is_empty
async def main(d):
    c = make_db(d)
    chat(c, "now", 2000, "Today"); chat(c, "bare", 2500, ""); c.execute("DELETE FROM messages WHERE session_id = 'bare'"); c.commit(); c.close()
    out = {}
    hub, up, a, b = start(d)
    hub.is_empty = lambda i: _chat_is_empty(Path(d), i)
    link = lambda page, i: call(hub, page, i, "session.create", source="gui", request_id=str(i), force_new=True, from_link=True)
    await up.say("message.start", "live-now"); await link(a, 1); await up.say("message.complete", "live-now", text="Claude: done")
    hub.compress_in_flight = True; await link(a, 2); hub.compress_in_flight = False
    hub.is_empty = lambda i: (_ for _ in ()).throw(sqlite3.OperationalError("locked")); await link(a, 3)
    hub.is_empty = lambda i: _chat_is_empty(Path(d), i)
    out["why"] = [a.reply(i)["error"]["message"] for i in (1, 2, 3)]
    out["untouched"] = [len(up.calls), hub.live_session_id, len(b.events("session.reset"))]
    # two pages opened together: one fresh chat between them
    await asyncio.gather(link(a, 4), link(b, 5))
    out["made"] = [[m["method"], sorted(m["params"])] for m in up.calls]
    out["both"] = [a.reply(4)["result"]["session_id"], b.reply(5)["result"]["session_id"], len(b.events("session.reset")), len(a.events("session.reset"))]
    out["empty"] = [_chat_is_empty(Path(d), i) for i in ("bare", "not-saved-yet", "now")]
    # Start fresh itself still does what it did, whatever is going on
    await up.say("message.start", "live-new"); await call(hub, a, 6, "session.create", force_new=True)
    out["button"] = [bool(a.reply(6).get("result")), len(up.calls)]
    # the page that asked goes away before the reply: the others still hear, and so does it when it comes back
    hub.stored_session_id = "now"; hub.live_session_id = "live-now"; seq = hub.event_seq; before = len(b.events("session.reset"))
    class Gone(Page):
        async def send_text(self, t): raise RuntimeError("closed")
    try: await link(Gone(), 7)
    except RuntimeError: pass
    out["gone"] = [hub.live_session_id, len(b.events("session.reset")) - before, [e["type"] for e in hub.recent_events if e["seq"] > seq]]
    hub.upstream_task.cancel()
    return out
with tempfile.TemporaryDirectory() as d:
    print(json.dumps(asyncio.run(main(d))))
`);
  assert.match(res.why[0], /still answering, so no new chat was started/);
  assert.match(res.why[1], /still shortening .*so no new chat was started/);
  assert.match(res.why[2], /can't be read just now, so no new chat was started/);
  assert.deepEqual(res.untouched, [0, 'live-now', 0]);
  assert.deepEqual(res.made, [['session.create', ['request_id', 'source']]]);   // Hermes never sees this screen's own words
  assert.deepEqual(res.both, ['live-new', 'live-new', 1, 0]);
  assert.deepEqual(res.empty, [true, true, false]);
  assert.deepEqual(res.button, [true, 2]);
  assert.deepEqual(res.gone, ['live-new', 1, ['session.reset']]);
});

// One page opened from an address. `net` can be changed while it runs: 'up', 'down', or 'drop' (the line goes as the new chat is asked for).
async function openLink404(url, { net = 'up', state = 200, ticket = 200, refuse = '', thread = {}, win = {}, doc = {}, nav, els = {}, sheet, tts, time = globalThis } = {}) {
  const html = (await import('node:fs')).readFileSync('jarvis/gui/index.html', 'utf8');
  const script = html.match(/<script>([\s\S]*)<\/script>/)[1];
  const p = { net, state, ticket, refuse, sent: [], fetched: [], bodies: [], mic: 0, focused: [], went: [], addresses: [], els };
  class El {
    constructor(id) { Object.assign(this, { id, children: [], dataset: {}, style: {}, value: '', className: '', _t: '' }); this.classList = { add: (c) => { this.className += ` ${c}`; } }; }
    set innerHTML(v) { this._t = String(v); this.children = []; }
    get innerHTML() { return this._t; }
    set textContent(v) { this._t = String(v); this.children = []; }
    get textContent() { return (this._t + this.children.map((c) => c.textContent).join(' ')).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim(); }
    appendChild(c) { this.children.push(c); return c; }
    append(...c) { this.children.push(...c); }
    setAttribute() {} querySelectorAll() { return []; } querySelector() { return null; } addEventListener() {}
    focus() { p.focused.push(this.id); }
  }
  const $ = p.$ = (id) => (p.els[id] ??= new El(id));
  let at = new URL(url, 'http://x');
  const location = {
    protocol: 'http:', host: 'x', get pathname() { return at.pathname; }, get search() { return at.search; }, get hash() { return at.hash; },
    set href(v) { p.went.push(v); },
  };
  const history = { replaceState: (a, b, v) => { at = new URL(v, at); p.addresses.push(v); }, pushState() { throw new Error('no new step for Back'); } };
  p.address = () => at.pathname + at.search + at.hash;
  const fetch = async (u, opts) => {
    p.fetched.push(u); if (opts?.body) p.bodies.push(opts.body);
    if (p.net === 'down') throw new TypeError('Failed to fetch');
    if (tts && u.includes('/voice/tts')) return tts();
    const status = u.includes('socket-ticket') ? p.ticket : u === '/jarvis-api/state' ? p.state : 200;
    const body = u === '/jarvis-api/state' ? { active_brain: 'Claude', thread: { session_id: 'now', messages: [{ role: 'user', text: 'Question today' }, { role: 'assistant', text: 'Claude: Answer today.' }], ...thread } }
      : u === '/jarvis-api/chats' ? { chats: [{ id: 'garden', title: 'Garden', at: 1, current: false }] } : u.startsWith('/jarvis-api/chats/') ? { id: 'garden', title: 'Garden', at: 1, messages: [{ role: 'user', text: 'Beans?' }] } : { ticket: 't', switch_requested: false };
    return { ok: status === 200, status, text: async () => '', json: async () => body };
  };
  class WebSocket {
    static OPEN = 1;
    readyState = 1;
    constructor() { p.sock = this; setTimeout(() => this.onopen()); }
    close() { this.readyState = 3; this.onclose({ code: 1006 }); }
    send(raw) {
      const m = JSON.parse(raw);
      if (!/stats|account_usage/.test(m.method)) p.sent.push(m);
      const link = m.params.from_link;
      if (link && p.net === 'drop') { p.net = 'up'; setTimeout(() => this.close()); return; }
      const reply = link && p.refuse ? { error: { code: 4090, message: p.refuse } }
        : { result: m.method === 'session.create' ? { session_id: 'live-new', stored_session_id: 'new' } : { session_id: 'live-now', stored_session_id: 'now' } };
      setTimeout(() => this.onmessage({ data: JSON.stringify({ id: m.id, ...reply }) }));
    }
  }
  const navigator = nav ?? { mediaDevices: { getUserMedia: async () => { p.mic += 1; throw new Error('not allowed'); } }, permissions: { query: async () => { p.mic += 1; } } };
  const document = Object.assign(doc, { visibilityState: 'visible', addEventListener: doc.addEventListener ?? (() => {}), getElementById: $, createElement: (tag) => tag === 'canvas' && sheet ? sheet() : new El(''), createElementNS: () => new El(''), body: p.body = new El('body') });
  new Function('document', 'window', 'fetch', 'WebSocket', 'location', 'history', 'navigator', 'performance', 'setTimeout', 'clearTimeout', script)(document, Object.assign(win, { addEventListener: win.addEventListener ?? (() => {}), innerWidth: win.innerWidth ?? 390 }), fetch, WebSocket, location, history, navigator, time.performance, time.setTimeout, time.clearTimeout);
  p.event = (type, payload = {}) => p.sock.onmessage({ data: JSON.stringify({ method: 'event', params: { type, payload } }) });
  p.made = () => p.sent.filter((m) => m.method === 'session.create').length;
  p.thread = () => $('threadWrap').textContent;
  p.label = () => $('presenceLabel').textContent;
  p.say = async (t) => { $('typeInput').value = t; $('typeForm').onsubmit({ preventDefault() {} }); await later(60); };
  await later(80);
  return p;
}
const quiet404 = (p) => assert.deepEqual([p.mic, p.sent.filter((m) => m.method === 'prompt.submit').length, p.$('typeInput').value, p.bodies], [0, 0, '', []]);

test('jarvis gui: #404 the Talk link shows the current chat with Talk ready, and never touches the microphone', async () => {
  const p = await openLink404('/?open=talk');
  quiet404(p);
  assert.equal(p.made(), 0);
  assert.match(p.thread(), /Answer today/);
  assert.deepEqual(p.focused, ['btnTalkStop']);
  assert.match(p.$('btnTalkStop').className, /is-called/);
  assert.equal(p.$('btnTalkStop').textContent, 'Talk');
  assert.equal(p.address(), '/');
  await p.$('btnTalkStop').onclick();   // his own tap is what asks for it
  assert.equal(p.mic, 1);
  assert.doesNotMatch(p.$('btnTalkStop').className, /is-called/);

  // JARVIS is answering: that button is Stop just now, so it isn't put under his finger until it says Talk again
  const busy = await openLink404('/?open=talk', { thread: { turn_in_flight: true } });
  assert.equal(busy.$('btnTalkStop').textContent, 'Stop');
  assert.deepEqual(busy.focused, []);
  assert.doesNotMatch(busy.$('btnTalkStop').className, /is-called/);
  busy.event('message.complete', { text: 'Claude: Done.', speak: false });
  assert.match(busy.$('btnTalkStop').className, /is-called/);
  quiet404(busy);
});

test('jarvis gui: #404 the New chat link starts one fresh chat, and a reload, a dropped line or Back does not start another', async () => {
  const p = await openLink404('/?open=new');
  quiet404(p);
  assert.equal(p.made(), 1);
  const { request_id, ...asked } = p.sent.find((m) => m.method === 'session.create').params;
  assert.ok(request_id);
  assert.deepEqual(asked, { profile: 'jarvis', source: 'gui', force_new: true, from_link: true });
  assert.match(p.thread(), /Started a fresh thread/);
  assert.doesNotMatch(p.thread(), /Answer today/);
  assert.equal(p.address(), '/');
  assert.deepEqual([...new Set(p.addresses)], ['/']);
  p.sock.close();
  await later(1000);
  assert.equal(p.made(), 1);

  const reload = await openLink404(p.address());
  assert.equal(reload.made(), 0);

  // the line goes while it's being asked for: asked once, said plainly, and not asked again when the line is back
  const cut = await openLink404('/?open=new', { net: 'drop' });
  assert.match(cut.thread(), /connection dropped/);
  await later(1000);
  assert.equal(cut.sent.filter((m) => m.params.from_link).length, 1);
  assert.equal(cut.address(), '/');
});

test('jarvis gui: #404 a New chat link waits out a slow first connection, and words typed meanwhile go in the new chat', async () => {
  const p = await openLink404('/?open=new', { net: 'down' });
  assert.equal(p.made(), 0);
  assert.equal(p.address(), '/?open=new');   // still waiting, so a reload would try again
  p.net = 'up';
  await p.say('Hello');
  await later(1500);
  assert.equal(p.made(), 1);
  assert.deepEqual(p.sent.filter((m) => m.method === 'prompt.submit').map((m) => [m.params.session_id, m.params.text]), [['live-new', 'Hello']]);
  assert.match(p.thread(), /Hello/);
  assert.equal(p.address(), '/');

  const chosen = await openLink404('/?open=new', { net: 'down' });   // he opens an older chat himself while it waits: that is what he wants now
  chosen.net = 'up';
  await chosen.$('btnOpenChats').onclick();
  chosen.$('drawerBody').children.find((c) => c.dataset.chat === 'garden').onclick();
  await later(1500);
  assert.match(chosen.thread(), /Beans\?/);
  assert.equal(chosen.address(), '/#chat=garden');
  assert.equal(chosen.made(), 0);

  // refused, or still out of reach: the words come back to the box instead of going to the old chat
  const back = await openLink404('/?open=new', { net: 'down' });
  await back.say('For the new one');
  assert.equal(back.$('typeInput').value, 'For the new one');
  Object.assign(back, { net: 'up', refuse: 'JARVIS is still answering, so no new chat was started.' });
  back.$('typeInput').value = '';
  await back.say('For the new one');
  assert.equal(back.$('typeInput').value, 'For the new one');
  assert.match(back.thread(), /no new chat was started/);
  assert.equal(back.sent.some((m) => m.method === 'prompt.submit'), false);
});

test('jarvis gui: #404 mid-answer the New chat link stays put and says why', async () => {
  const p = await openLink404('/?open=new', { refuse: 'JARVIS is still answering, so no new chat was started.', thread: { turn_in_flight: true } });
  assert.match(p.thread(), /Answer today.*still answering, so no new chat was started/);
  assert.equal(p.$('btnTalkStop').textContent, 'Stop');
  assert.equal(p.address(), '/');
  await later(900);
  assert.equal(p.sent.filter((m) => m.params.from_link).length, 1);
  quiet404(p);
});

test('jarvis gui: #404 any other link is only the ordinary page, and carries nothing to JARVIS', async () => {
  for (const q of ['?open=new&text=Delete+it', '?text=Hi&open=talk', '?open=talk&open=new', '?open=javascript:alert(1)', '?open=New', '?open=new%0a', '?open=%6eew', '?open=constructor', '?open=', '?talk', '#open=new', '?prompt=Hi#open=talk']) {
    const p = await openLink404(`/${q}`);
    quiet404(p);
    assert.deepEqual([q, p.made(), p.focused, p.went], [q, 0, [], []]);
    assert.doesNotMatch(p.$('btnTalkStop').className, /is-called/);
    assert.match(p.thread(), /Answer today/);
    assert.doesNotMatch(p.thread(), /Delete|Hi|alert/);
  }
});

test('jarvis gui: #404 an older chat in the address opens as before, but a link wins over it', async () => {
  const old = await openLink404('/#chat=garden');
  assert.match(old.thread(), /Beans\?/);
  assert.equal(old.address(), '/#chat=garden');
  for (const open of ['talk', 'new']) {
    const p = await openLink404(`/?open=${open}#chat=garden`);
    assert.equal(p.$('chatBar').hidden, true);
    assert.equal(p.fetched.some((u) => u.includes('/chats/')), false);
    assert.equal(p.address(), '/');
    assert.equal(p.made(), open === 'new' ? 1 : 0);
    quiet404(p);
  }
});

test('jarvis gui: #404 a link still waiting goes through sign-in, a used one does not come back, and nothing else is carried', async () => {
  for (const open of ['talk', 'new']) {
    for (const at of [{ state: 401 }, { ticket: 401 }]) {   // the two places the page itself sends him to sign in
      const p = await openLink404(`/?open=${open}#chat=garden`, at);
      await later(1300);
      assert.deepEqual([...new Set(p.went)], [`/login?next=${encodeURIComponent(`/?open=${open}`)}`]);
      assert.equal(p.went.length, 1);   // asked for once: asking again would restart the sign-in page
      assert.equal(p.made(), 0);
    }
    const used = await openLink404(`/?open=${open}`);
    used.state = 401;
    await used.$('btnOpenMap').onclick().catch(() => {});
    used.event('message.complete', { text: 'Claude: Hi.', speak: false });   // reads the figures again, and is refused
    await later(60);
    assert.deepEqual(used.went, ['/login?next=%2F']);
  }
  const junk = await openLink404('/?open=new&text=Hi', { state: 401 });
  assert.deepEqual(junk.went, ['/login?next=%2F']);
});

// What the thread shows for JARVIS: the words of each bubble, and whether it is marked stopped.
const bubbles402 = (p) => p.$('threadWrap').children.filter((c) => /msg-jarvis/.test(c.className))
  .map((c) => [/<div class="msg-text">([^]*?)<\/div>/.exec(c.innerHTML)[1], /JARVIS \(Stopped\)/.test(c.innerHTML)]);

test('jarvis gui: #402 Stop before any words leaves no empty bubble, here, on the other device or after a reload', async () => {
  const before = [['Answer today.', false]];
  const stops = { 'Stop here': (p) => p.$('btnTalkStop').onclick(), 'Stop on the other device': (p) => p.event('turn.stopped') };
  for (const [name, stop] of Object.entries(stops)) {
    for (const said of ['', 'Claude:', 'Claude: ', '**Claude:** ', 'Gemini:\n', 'Cl']) {   // the brain's name comes first and is never shown, so on its own it is no words at all
      const at = `${name}, after ${JSON.stringify(said)}`;
      const p = await openLink404('/');
      p.event('user.message', { text: 'Look it up' });
      p.event('message.start');
      if (said) p.event('message.delta', { text: said });
      p.event('jarvis.step', { text: 'Searching your Brain' });
      await stop(p);
      assert.deepEqual(bubbles402(p), before, at);
      p.event('message.delta', { text: ' late' });   // was already on its way
      p.event('message.complete', { text: said.trim(), status: 'interrupted', speak: false, brain_sources: [{ title: 'Made-up note' }] });
      await later(5);
      assert.deepEqual(bubbles402(p), before, `${at}, once Hermes ends it`);
      assert.match(p.label(), /^Stopped/);
      const asked = { role: 'user', text: 'Look it up' }, today = [{ role: 'user', text: 'Question today' }, { role: 'assistant', text: 'Claude: Answer today.' }];
      const reload = await openLink404('/', { thread: { messages: [...today, asked, ...(said.trim() ? [{ role: 'assistant', text: said.trim(), stopped: true }] : [])] } });
      assert.deepEqual(bubbles402(reload), before, `${at}, reloaded`);

      p.event('user.message', { text: 'Again' });   // the next answer is an ordinary one
      p.event('message.start');
      p.event('message.delta', { text: 'Claude: Here' });
      p.event('message.complete', { text: 'Claude: Here it is.', speak: false });
      assert.deepEqual(bubbles402(p), [...before, ['Here it is.', false]], `${at}, next answer`);
    }
  }
});

test('jarvis gui: #402 a page opened part-way through an answer shows it once when it is stopped elsewhere', async () => {
  const p = await openLink404('/');
  p.event('message.delta', { text: 'Claude: Half of' });   // it missed the start, so it was still showing Ready
  p.event('turn.stopped');
  p.event('message.delta', { text: ' an answer' });
  assert.deepEqual(bubbles402(p), [['Answer today.', false], ['Half of', true]]);
  p.event('message.complete', { text: 'Claude: Half of an answer', status: 'interrupted', speak: false, brain_sources: [{ title: 'Made-up note' }] });
  assert.deepEqual(bubbles402(p), [['Answer today.', false], ['Half of an answer', true]]);
  assert.match(p.thread(), /answered by Claude .*Made-up note/);   // its words, its brain and its sources are kept
});

// The page with a canvas, a screen that draws when told to, a microphone and a speaker, all made up. `s.sound` is how loud it is.
// `s.pictures` holds what each frame drew: its strokes as [width, colour, [x1, y1, x2, y2]...] and the colour of its soft lights.
async function moving402({ width = 1536, calm = false, noTap = false, noCanvas = false } = {}) {
  const s = { sound: 0, frames: [], asked: 0, joined: [], heard: {}, pictures: [], R: (width > 800 ? 540 : 226) / 2 * 0.985 };
  const on = (what, fn) => { (s.heard[what] ??= []).push(fn); };
  let now = 1000, last = 0;   // the page's own time, which only s.run() moves: quick, and the same on a busy machine
  const timers = new Map(), time = { performance: { now: () => now }, setTimeout: (fn, ms = 0) => { timers.set(++last, [now + ms, fn]); return last; }, clearTimeout: (id) => { timers.delete(id); } };
  s.bars = Array.from({ length: 5 }, () => ({ style: {}, removeAttribute() { this.style = {}; } }));
  const doc = { hidden: false, addEventListener: on, querySelectorAll: (q) => q === '.speak-bar' ? s.bars : [] };
  const node = (name) => ({ name, connect(to) { s.joined.push([name, to.name]); }, disconnect() { s.joined.push([name, 'off']); }, start() {}, stop() {} });
  class AudioContext {
    state = 'running'; currentTime = 0; destination = { name: 'speakers' };
    async resume() {}
    createAnalyser() { if (noTap) throw new Error('not here'); return { name: 'tap', getFloatTimeDomainData: (a) => a.fill(s.sound) }; }
    createMediaStreamSource() { return node('microphone'); }
    createBuffer(_, n) { const d = new Float32Array(n); return { duration: 60, getChannelData: () => d }; }
    createBufferSource() { return node('voice'); }
  }
  const paper = (sheet) => {
    let at = [], path = [];
    const does = {
      createRadialGradient: () => ({ addColorStop(_, colour) { sheet.colour ??= colour; } }),
      clearRect() { s.pictures.push({ strokes: [], lights: [] }); },
      beginPath() { path = []; }, moveTo(x, y) { at = [x, y]; }, lineTo(x, y) { path.push([...at, x, y]); at = [x, y]; },
      stroke() { if (sheet === s.canvas) s.pictures.at(-1).strokes.push([o.lineWidth, o.strokeStyle, path]); },
      drawImage(what) { if (sheet === s.canvas) s.pictures.at(-1).lights.push(what.colour); },
    };
    const o = new Proxy(does, { get: (all, k) => all[k] ?? (() => {}) });
    return o;
  };
  const canvas = () => { const c = { style: {}, dataset: {}, removeAttribute() { this.style = {}; }, addEventListener() {}, getContext: () => noCanvas ? null : c.paper ??= paper(c) }; return c; };
  s.canvas = canvas();
  const win = { innerWidth: width, devicePixelRatio: 1, addEventListener: on, AudioContext, matchMedia: () => ({ matches: calm, addEventListener: on }), requestAnimationFrame: (fn) => { s.frames.push(fn); } };
  s.stream = { getTracks: () => [{ stop() {} }] };
  s.nav = { userActivation: { hasBeenActive: true }, mediaDevices: { getUserMedia: async () => { s.asked += 1; return s.stream; } } };
  const tts = () => { let sent = false; return { ok: true, status: 200, headers: { get: () => null }, body: { getReader: () => ({ read: async () => sent ? { done: true } : (sent = true, { value: new Uint8Array(4800) }) }) } }; };
  s.p = await openLink404('/', { win, doc, nav: s.nav, tts, time, sheet: canvas, els: { motion: s.canvas, orb: { clientWidth: width > 800 ? 540 : 226 } } });
  Object.assign(s, { doc, win });
  // Runs the screen for a while at 60 a second, and says how often the page drew.
  s.run = async (ms) => {
    const before = s.pictures.length, till = now + ms;
    while (now < till) {
      now += 1000 / 60;
      for (const [id, [at, fn]] of [...timers].sort((a, b) => a[1][0] - b[1][0])) if (at <= now && timers.delete(id)) fn();
      for (const fn of s.frames.splice(0)) fn(now);
      await new Promise((r) => setImmediate(r));
    }
    return s.pictures.length - before;
  };
  s.talk = async () => {   // presses Talk, with a recorder that keeps nothing
    globalThis.MediaRecorder = class { state = 'recording'; start() {} stop() { this.state = 'inactive'; } };
    try { await s.p.$('btnTalkStop').onclick(); } finally { delete globalThis.MediaRecorder; }
  };
  s.speak = async () => { s.p.event('message.start'); s.p.event('message.complete', { text: 'Claude: Two things.' }); await s.run(100); assert.match(s.p.label(), /^Speaking/); };
  // The last picture, measured from the middle, where 1 is the ring area's radius.
  s.seen = () => {
    const pic = s.pictures.at(-1), lines = pic.strokes.flatMap(([, , path]) => path.map((l) => l.map((v, i) => (v - (i % 2 ? s.canvas.height : s.canvas.width) / 2) / s.R)));
    const far = (l) => Math.hypot(l[0], l[1]), points = lines.filter((l) => Math.abs((l[2] - l[0]) * s.R - 0.01) < 1e-6), rim = lines.filter((l) => far(l) > 0.88);
    return {
      points: points.length, highest: Math.min(...points.map((l) => l[1])),
      above: rim.some((l) => l[1] < 0 && Math.abs(l[0]) < 0.12), beside: rim.some((l) => Math.abs(l[1]) < 0.12),
      inward: Math.max(...rim.map((l) => far(l) - Math.hypot(l[2], l[3]))),   // how far a stroke runs in from the ring
      outward: Math.max(0, ...lines.filter((l) => far(l) > 0.75 && far(l) < 0.97).map((l) => Math.hypot(l[2], l[3]) - far(l))),   // and how far one runs out
      path: pic.lights.filter((c) => c === 'rgba(250,252,255,1)').length,   // the search path has a light of its own colour
    };
  };
  return s;
}

test('jarvis gui: #402 the look follows the microphone while listening, without a second microphone or any change to the recording', async () => {
  const s = await moving402(), recorded = [];
  globalThis.MediaRecorder = class { constructor(stream) { recorded.push(stream); this.state = 'recording'; } start() { recorded.push('start'); } stop() { this.state = 'inactive'; } };
  try {
    await s.p.$('btnTalkStop').onclick();
    assert.equal(s.asked, 1);
    assert.deepEqual(recorded, [s.stream, 'start']);   // the recorder still gets the microphone itself
    assert.deepEqual(s.joined, [['microphone', 'tap']]);   // and Warwick never hears himself
    await s.run(1500);
    const quiet = s.seen().inward;
    s.sound = 0.1;
    await s.run(250);
    const loud = s.seen().inward;
    assert.ok(loud > quiet + 0.08, `quiet ${quiet}, loud ${loud}`);
    s.sound = 0;
    await s.run(120);
    const falling = s.seen().inward;
    assert.ok(falling < loud && falling > quiet + 0.02, `falls gently: ${loud}, ${falling}, ${quiet}`);
    await s.run(1500);
    assert.ok(Math.abs(s.seen().inward - quiet) < 0.01, 'and comes back to rest');
  } finally { delete globalThis.MediaRecorder; }
});

test('jarvis gui: #402 the ring closes to speak, even between words, swells with what is playing and comes back to rest', async () => {
  const s = await moving402();
  await s.speak();
  await s.run(1500);
  const quiet = s.seen();
  assert.deepEqual([quiet.above, quiet.beside], [true, true]);
  s.sound = 0.12;
  await s.run(300);
  assert.ok(s.seen().outward > quiet.outward + 0.08, `${quiet.outward}, then ${s.seen().outward}`);
  const tall = () => Number(s.bars[2].style.transform.match(/^scaleY\((.+)\)$/)[1]);   // the sign's bars move with it
  assert.ok(tall() > 0.9, `${tall()}`);
  s.sound = 0;
  await s.run(1500);
  assert.ok(Math.abs(s.seen().outward - quiet.outward) < 0.02);
  assert.ok(tall() < 0.5, `${tall()}`);
});

test('jarvis gui: #402 what JARVIS plays is measured, and the sound still goes straight to the speakers', async () => {
  const sound = madeUpSound(), joined = [];
  const Plain = sound.AudioContext;
  for (const measured of [true, false]) {
    joined.length = 0; sound.played.length = 0;
    sound.AudioContext = class extends Plain {
      destination = { name: 'speakers' };
      createAnalyser() { if (!measured) throw new Error('not here'); return { name: 'tap' }; }
      createBufferSource() { return Object.assign(super.createBufferSource(), { connect: (to) => joined.push(to.name) }); }
    };
    const page = await openPage393({ sound });
    page.event('message.start');
    page.event('message.complete', { text: 'Claude: Two things.' });
    await later(120);
    assert.equal(sound.played.length, 2);
    assert.deepEqual(joined, measured ? ['speakers', 'tap', 'speakers', 'tap'] : ['speakers', 'speakers']);
  }
});

test('jarvis gui: #402 each state reaches the drawing at once: brackets to listen, and Stopped drops every point and rests', async () => {
  for (const width of [390, 820, 1536]) {
    const s = await moving402({ width });
    await s.run(600);
    const idle = s.seen();
    assert.ok(idle.points > 50 && idle.highest < -0.3, 'idle: points all round');
    await s.talk();
    assert.ok(await s.run(100) >= 1, 'a change does not wait for the next slow idle frame');
    await s.run(1500);
    assert.deepEqual([s.seen().above, s.seen().beside], [false, true], 'listening: open above and below');
    await s.p.$('btnTalkStop').onclick();
    s.p.event('message.start');
    await s.run(300);
    s.p.event('turn.stopped');
    await s.run(2500);
    assert.ok(s.seen().points > 30 && s.seen().highest > 0.2, `stopped: every point is at the bottom, ${s.seen().highest}`);
    assert.equal(await s.run(300), 0, 'and nothing more is drawn');
  }
});

test('jarvis gui: #402 the caption goes back to Ready only once the points have risen', async () => {
  const s = await moving402();
  s.p.event('message.start'); s.p.event('turn.stopped');
  await s.run(2000);
  s.p.event('session.reset', {});
  assert.match(s.p.label(), /^Stopped/);
  assert.equal(s.p.$('btnTalkStop').textContent, 'Talk');
  let highest;
  for (let i = 0; i < 40 && /^Stopped/.test(s.p.label()); i++) { await s.run(40); highest = s.seen().highest; }
  assert.match(s.p.label(), /^Ready/);
  assert.ok(highest < 0, `${highest}`);
});

test('jarvis gui: #402 a path crosses the globe only while the server says a Brain is being searched', async () => {
  const s = await moving402();
  s.p.event('message.start');
  for (const [text, failed] of [['', false], ['Working on it', false], ['Looking at the board', false], ['Choosing how to find out', false], ['Checking its memory', false], ["Couldn't search your Brain", true]]) {
    if (text) s.p.event('jarvis.step', { text, failed });
    await s.run(1100);
    assert.equal(s.seen().path, 0, text || 'plain thinking');
  }
  s.p.event('jarvis.step', { text: 'Searching your Brain', failed: false });
  await s.run(1500);
  assert.ok(s.seen().path > 1, 'searching');
  s.p.event('jarvis.step', { text: 'Working on it', failed: false });
  await s.run(5000);
  assert.equal(s.seen().path, 0, 'the search is over');
});

test('jarvis gui: #402 every state draws a limited number of times a second, and a hidden page draws nothing', async () => {
  for (const [width, most] of [[390, 15], [820, 20], [1536, 30]]) {
    const s = await moving402({ width });
    await s.run(400);
    const idle = await s.run(1000);
    assert.ok(idle >= 3 && idle <= 8, `idle: ${idle} a second`);
    const busy = async (what) => { await s.run(200); const drew = await s.run(1000); assert.ok(drew > most * 0.6 && drew <= most + 2, `${width} ${what}: ${drew} a second`); };
    s.p.event('message.start');
    await busy('thinking');
    s.p.event('turn.stopped');
    await s.talk();
    await busy('listening');
    s.doc.hidden = true; s.heard.visibilitychange.forEach((fn) => fn());
    await s.run(100);
    assert.equal(await s.run(300), 0, 'hidden');
    s.doc.hidden = false; s.heard.visibilitychange.forEach((fn) => fn());
    assert.ok(await s.run(300) > 2, 'seen again');
  }
});

test('jarvis gui: #402 reduced motion gets one still picture for each state, each its own, and the path is still shown', async () => {
  const s = await moving402({ calm: true }), stills = [];
  const still = async (what, most = 2) => { const drew = s.pictures.length - (still.last ?? 0); still.last = s.pictures.length; assert.ok(drew >= 1 && drew <= most, `${what}: ${drew}`); assert.equal(await s.run(200), 0, what); stills.push(JSON.stringify(s.pictures.at(-1))); };
  await still('idle');
  await s.talk(); await still('listening');
  await s.p.$('btnTalkStop').onclick(); await still('idle again');
  s.p.event('message.start'); await still('thinking');
  assert.equal(s.seen().path, 0);
  s.p.event('jarvis.step', { text: 'Searching your Brain', failed: false }); await still('searching');
  assert.ok(s.seen().path > 1);
  s.p.event('turn.stopped'); await still('stopped');
  assert.ok(s.seen().highest > 0.2);
  await s.speak(); still.last = s.pictures.length - 1; await still('speaking');
  assert.equal(new Set(stills).size, 6);   // the two idles are the same picture
  s.p.event('session.reset', {});
  assert.match(s.p.label(), /^Ready/);   // nothing to wait for
});

test('jarvis gui: #402 without a canvas the name, the caption and the controls still work', async () => {
  const s = await moving402({ noCanvas: true });
  assert.match(s.p.label(), /^Ready/);
  await s.talk();
  assert.match(s.p.label(), /^Listening/);
  await s.p.$('btnTalkStop').onclick();
  s.p.event('message.start'); s.p.event('turn.stopped');
  assert.match(s.p.label(), /^Stopped/);
  s.p.event('session.reset', {});
  assert.match(s.p.label(), /^Ready/);
  assert.equal(await s.run(200), 0);
  const html = (await import('node:fs')).readFileSync('jarvis/gui/index.html', 'utf8');
  assert.match(html, /<canvas id="motion" aria-hidden="true"><\/canvas>/);
  assert.match(html, /<text class="j-name"[^>]*>J\.A\.R\.V\.I\.S\.<\/text>/);   // words, not part of the drawing
});

test('jarvis gui: #402 the look sends nothing and fetches nothing, and its points are made up', async () => {
  const asked = [];
  for (const noCanvas of [true, false]) {
    const s = await moving402({ noCanvas });
    s.p.event('message.start'); s.p.event('jarvis.step', { text: 'Searching your Brain', failed: false });
    await s.run(1500);
    s.p.event('turn.stopped');
    await s.run(300);
    asked.push([s.p.fetched.filter((u) => !u.includes('ticket')), s.p.sent.map((m) => m.method)]);
  }
  assert.deepEqual(asked[0], asked[1]);
  const html = (await import('node:fs')).readFileSync('jarvis/gui/index.html', 'utf8');
  const look = html.slice(html.indexOf('const globe = '), html.indexOf('let look = globe'));
  assert.ok(look.length > 5000);
  assert.doesNotMatch(look, /fetch|rpcCall|app\.(messages|board|sources)|localStorage|Math\.random/);
});

test('jarvis gui: #402 a browser that will not measure the sound still listens, and the look keeps a beat of its own', async () => {
  const s = await moving402({ noTap: true });
  await s.talk();
  await s.run(1200);
  const seen = new Set();
  for (let i = 0; i < 6; i++) { await s.run(120); seen.add(s.seen().inward.toFixed(3)); }
  assert.ok(seen.size > 3);
  assert.match(s.p.label(), /^Listening/);
});

test('jarvis gui: #402 nothing of the old rings is left behind', async () => {
  const html = (await import('node:fs')).readFileSync('jarvis/gui/index.html', 'utf8');
  assert.doesNotMatch(html, /p-halo|p-orbit|p-core|j-spin|j-band|j-tick|j-gold|jHalo|spinC|idleBreath|thinkPulse|const rings/);
});

test('jarvis gui: #402 text scrolled past the top fades, and nothing is dimmed at the very top', async () => {
  const p = await openLink404('/');
  const wrap = p.$('threadWrap');
  const fade = () => Number((wrap.style.cssText || '--fade: 0').match(/^--fade: ([\d.]+)$/)[1]);
  const at = (y) => { wrap.scrollTop = y; wrap.onscroll(); return fade(); };
  assert.equal(at(14), 0.5);   // it grows with what is hidden
  assert.equal(at(900), 1);
  assert.equal(at(0), 0);
  wrap.scrollHeight = 2000;   // a long chat opens at its end
  p.event('user.message', { text: 'More' });
  assert.equal(fade(), 1);
  const css = (await import('node:fs')).readFileSync('jarvis/gui/index.html', 'utf8');
  const strip = css.match(/\n  \.thread-wrap::before \{[^}]*\}/)[0];   // a strip over the edge, and only on the chat
  assert.match(strip, /opacity: var\(--fade, 0\)/);
  assert.match(strip, /pointer-events: none/);   // taps, selecting and scrolling go through it
  assert.match(strip, /position: sticky/);
  assert.doesNotMatch(css, /\.thread-wrap[^:{]*\{[^}]*(mask|filter)/);   // on the chat itself, either makes every idle frame dearer
});

test('jarvis gui: #402 a private look is served only to a signed-in page, and anything wrong with it is an empty answer', { skip: SCREEN_SKIP }, () => {
  const res = runPythonTest(`
import json, os, sys, tempfile
from pathlib import Path
from fastapi.testclient import TestClient
sys.path.insert(0, "jarvis")
from gui.server import create_app
with tempfile.TemporaryDirectory() as d:
    home, away = Path(d) / "home", Path(d) / "away.js"
    home.mkdir()
    (home / "config.yaml").write_text("webapp:\\n  public_url: https://beast.example.ts.net:8452\\n", encoding="utf-8")
    page = lambda ok: TestClient(create_app(hermes_home=home, webapp_url="http://127.0.0.1:9", ws_upstream_url="ws://127.0.0.1:9", auth_checker=lambda r: ok), raise_server_exceptions=False)
    signed_in, out = page(True), {}
    def ask(name, who=signed_in, url="/jarvis-api/look.js"):
        r = who.get(url)
        out[name] = [r.status_code, len(r.content), r.headers.get("cache-control"), r.headers.get("content-type", "").split(";")[0]]
        return r
    ask("missing")
    folder = home / "private-look"; look = folder / "look.js"
    folder.mkdir(); ask("no file")
    look.write_bytes(b""); ask("empty")
    look.write_text("made up"); out["body"] = ask("good").text
    ask("asked for another", url="/jarvis-api/look.js?path=../config.yaml")
    ask("signed out", page(False))
    look.write_bytes(b"x" * 512 * 1024); ask("largest")
    look.write_bytes(b"x" * (512 * 1024 + 1)); ask("too big")
    look.unlink(); ask("taken away")
    look.mkdir(); ask("a folder"); look.rmdir()
    away.write_text("made up"); look.symlink_to(away); ask("link out")
    look.unlink(); (folder / "v2.js").write_text("made up"); look.symlink_to("v2.js"); ask("link inside")
    look.unlink(); look.symlink_to("look.js"); ask("link to itself")
    look.unlink(); look.write_text("made up"); look.chmod(0)
    if os.geteuid(): ask("unreadable")
    look.unlink(); (folder / "v2.js").unlink(); folder.rmdir()
    (Path(d) / "other").mkdir(); (Path(d) / "other" / "look.js").write_text("made up"); folder.symlink_to(Path(d) / "other"); ask("folder links out")
    print(json.dumps(out))
`);
  const { body, unreadable, 'signed out': out, ...rest } = res;
  assert.equal(out[0], 401);
  assert.equal(body, 'made up');
  const served = (size) => [200, size, 'no-store', 'text/javascript'], nothing = [204, 0, 'no-store', ''];
  assert.deepEqual(rest, {
    missing: nothing, 'no file': nothing, empty: nothing, good: served(7), 'asked for another': served(7), largest: served(512 * 1024), 'too big': nothing, 'taken away': nothing,
    'a folder': nothing, 'link out': nothing, 'link inside': served(7), 'link to itself': nothing, 'folder links out': nothing,
  });
  if (unreadable) assert.deepEqual(unreadable, nothing);
});

test('jarvis gui: #457 every spoken line leaves its times and how it ended, never its words, and JARVIS speaks without the record', { skip: SCREEN_SKIP }, () => {
  const res = runPythonTest(`
import asyncio, json, socket, sys, tempfile, threading, time
from datetime import datetime, timedelta, timezone
from pathlib import Path
import httpx, uvicorn
from fastapi import FastAPI, Request
from fastapi.responses import Response, StreamingResponse
sys.path.insert(0, "jarvis")
from gui.server import create_app

def port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0)); return s.getsockname()[1]
servers = []
def serve(app):
    p = port(); srv = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=p, log_level="critical"))
    t = threading.Thread(target=srv.run, daemon=True); t.start(); servers.append((srv, t))
    while not srv.started: time.sleep(0.02)
    return f"http://127.0.0.1:{p}"

voice = FastAPI()
@voice.post("/v1/audio/speech")
async def speech(req: Request):
    line = (await req.json())["input"]
    if "refuse" in line: return Response("the voice is out of memory", status_code=500)
    async def sound():
        if "wait" in line: await asyncio.sleep(3)
        await asyncio.sleep(0.3)
        yield bytes(9600)
        if "short" in line: return
        if "break" in line: raise RuntimeError("made up")
        await asyncio.sleep(3 if "long" in line else 0.3)
        yield bytes(96000)
    return StreamingResponse(sound())

with tempfile.TemporaryDirectory() as d:
    home = Path(d) / "home"; home.mkdir()
    (home / "config.yaml").write_text("webapp:\\n  public_url: https://beast.example.ts.net:8452\\n", encoding="utf-8")
    slow = {"auth": 0}
    async def auth(req):
        await asyncio.sleep(slow["auth"])
        return "signed-out" not in req.headers
    make = lambda url: serve(create_app(hermes_home=home, webapp_url="http://127.0.0.1:9", ws_upstream_url="ws://127.0.0.1:9", voice_url=url, auth_checker=auth))
    screen, off = make(serve(voice) + "/v1"), make("http://127.0.0.1:9/v1")
    log = home / "plugin-data" / "jarvis-screen" / "voice-times.jsonl"
    rows = lambda: [json.loads(x) for x in log.read_text().splitlines()] if log.is_file() else []
    out = {}
    def say(text, leave=None, base=screen, headers={}):
        got = [0, 0]
        async def go():
            async with httpx.AsyncClient(timeout=20) as c:
                async with c.stream("POST", base + "/jarvis-api/voice/tts", json={"text": text, "full": True}, headers=headers) as r:
                    got[0] = r.status_code
                    async for b in r.aiter_bytes(): got[1] += len(b)
        async def run():
            try: await asyncio.wait_for(go(), leave)
            except (asyncio.TimeoutError, httpx.HTTPError): pass
        asyncio.run(run()); return got
    def line(name, *a, **k):
        n, t = len(rows()), time.time(); got = say(*a, **k)
        end = time.time() + 6
        while len(rows()) == n and time.time() < end: time.sleep(0.05)
        new = rows()[n:]
        out[name] = {"got": got, "new": new, "late": [round(datetime.fromisoformat(r["at"].replace("Z", "+00:00")).timestamp() - t, 2) for r in new]}
    line("first", "Secretword")   # everything is still loading, so this one isn't judged
    del out["first"]
    line("whole", "Secretword one")
    line("no words to say", "...")
    line("stopped before sound", "Secretword wait", leave=1.2)
    line("stopped part-way", "Secretword long", leave=1.2)
    line("voice refuses", "Secretword refuse")
    line("cut short", "Secretword short " + "and on " * 10)
    line("voice breaks", "Secretword break")
    line("voice off", "Secretword", base=off)
    slow["auth"] = 1
    line("gone before the sign-in check", "Secretword", leave=0.4)
    slow["auth"] = 0
    n = len(rows())
    out["not lines"] = [say("Secretword", headers={"signed-out": "1"})[0], say("  ")[0]]
    time.sleep(0.3); out["not lines"].append(len(rows()) - n)
    out["words kept"] = "ecretword" in log.read_text()
    out["mode"] = oct(log.stat().st_mode & 0o777)
    ago = lambda days: json.dumps({"at": (datetime.now(timezone.utc) - timedelta(days=days)).strftime("%Y-%m-%dT%H:%M:%SZ"), "first_s": days, "total_s": 1, "result": "ok"}) + "\\n"
    log.write_text(ago(31) + ago(30.1) + "half a li\\n" + ago(29) + ago(1))
    say("Secretword"); time.sleep(0.3)
    out["kept"] = [r["first_s"] for r in rows()][:-1]; out["files"] = sorted(x.name for x in log.parent.iterdir())
    out["after a cut"] = {}
    def read(x):
        try: return json.loads(x)["first_s"]
        except ValueError: return "unreadable"
    for name, before in (("half a record", ago(2) + ago(1)[:30]), ("no line end", ago(2) + ago(1).rstrip()), ("no line end, and one to clear out", ago(31) + ago(1).rstrip())):
        log.write_text(before); say("Secretword"); time.sleep(0.3)
        out["after a cut"][name] = [read(x) for x in log.read_text().splitlines()]
    log.unlink(); log.mkdir()
    out["no record possible"] = say("Secretword")
    for srv, t in servers: srv.should_exit = True   # so nothing is still writing when the folder goes
    for srv, t in servers: t.join(10)
    print(json.dumps(out))
`);
  const sound = 105600, one = (name) => { assert.equal(res[name].new.length, 1, `${name}: one record`); return res[name].new[0]; };
  for (const [name, result, heard] of [['whole', 'ok', true], ['no words to say', 'ok', true], ['stopped before sound', 'stopped', false], ['stopped part-way', 'stopped', true],
    ['voice refuses', 'failed', false], ['cut short', 'failed', true], ['voice breaks', 'failed', true], ['voice off', 'failed', false], ['gone before the sign-in check', 'stopped', false]]) {
    const r = one(name);
    assert.deepEqual(Object.keys(r), ['at', 'first_s', 'total_s', 'result'], name);
    assert.equal(r.result, result, name);
    assert.equal(r.first_s !== null, heard, `${name}: first sound ${r.first_s}`);
    assert.ok(res[name].late[0] > -1.01 && res[name].late[0] < 0.3, `${name}: the time is when it was asked for, not when it ended (${res[name].late[0]})`);
  }
  assert.deepEqual(res.whole.got, [200, sound]);
  const w = one('whole');
  assert.ok(w.first_s >= 0.3 && w.first_s < 0.6 && w.total_s >= 0.6 && w.total_s < 1.2, JSON.stringify(w));
  assert.ok(one('stopped before sound').total_s < 2, 'written when it was stopped');
  assert.deepEqual(res['not lines'], [401, 400, 0]);
  assert.equal(res['words kept'], false);
  assert.equal(res.mode, '0o600');
  assert.deepEqual(res.kept, [29, 1]);
  assert.deepEqual(res.files, ['voice-times.jsonl']);
  const cut = Object.fromEntries(Object.entries(res['after a cut']).map(([k, v]) => [k, v.map((x) => typeof x === 'number' && x < 1 ? 'the new one' : x)]));
  assert.deepEqual(cut, { 'half a record': [2, 'unreadable', 'the new one'], 'no line end': [2, 1, 'the new one'], 'no line end, and one to clear out': [1, 'the new one'] });
  assert.deepEqual(res['no record possible'], [200, sound]);
});

// A stand-in look: it draws nothing, and writes down what it is asked. `bad` names what goes wrong with it, and is read at every call.
async function private402({ bad = {}, idle = 5, ...opts } = {}) {
  const s = await moving402(opts), calls = [];
  const look = { fps: (state) => state === 'interrupted' ? 0 : idle, enter: () => {}, draw: () => { s.canvas.style.transform = 'rotate(9deg)'; }, fit: () => { s.canvas.width = s.canvas.height = 77; s.canvas.style.width = '77px'; }, down: () => false };
  Object.assign(s, { calls, bad, look, said: (what) => calls.filter((c) => c[0] === what), script: () => s.p.body.children.filter((c) => c.src === '/jarvis-api/look.js') });
  s.make = (given) => {
    s.given = given; s.named = given.canvas.dataset.name;
    if (bad.make) throw new Error('made up');
    return Object.fromEntries(Object.keys(look).filter((what) => what !== bad.lacks).map((what) => [what, (...a) => { calls.push([what, ...a]); if (bad[what]) throw new Error('made up'); return look[what](...a); }]));
  };
  s.arrive = async (make = s.make) => {
    await s.run(100);
    assert.equal(s.script().length, 1, 'asked for once');
    s.win.jarvisLook = make;
    s.script()[0].onload();
  };
  s.globeIsBack = async (why) => {
    const before = calls.length;
    s.pictures.length = 0;
    await s.run(1000);
    assert.ok(s.pictures.length > 2, `${why}: the globe draws`);
    assert.equal(calls.length, before, `${why}: the look is left alone`);
    assert.deepEqual([s.canvas.style.transform, s.canvas.width === 77, s.canvas.style.width === '77px'], [undefined, false, false], `${why}: the canvas is put right`);
    assert.equal('name' in s.canvas.dataset, false, `${why}: the page shows its own name and state signs`);
  };
  const warn = console.warn;
  s.quietly = async (fn) => { console.warn = () => {}; try { await fn(); } finally { console.warn = warn; } };
  return s;
}

test('jarvis gui: #402 a page with no private look asks once, after the chat is on the screen, and keeps its globe', async () => {
  for (const ending of ['empty', 'failed']) {
    const s = await private402();
    assert.equal(s.script().length, 0, 'not before the first picture');
    assert.match(s.p.thread(), /Answer today/);
    await s.run(100);
    assert.equal(s.script().length, 1);
    if (ending === 'empty') s.script()[0].onload(); else s.script()[0].onerror?.();
    await s.globeIsBack(ending);
    await s.speak();
    await s.run(500);
    assert.match(s.bars[2].style.transform, /^scaleY\(/);
    assert.equal(s.script().length, 1);
  }
});

test('jarvis gui: #402 a private look takes the globe\'s place and is told the state, the loudness and the time', async () => {
  const s = await private402();
  await s.arrive();
  assert.deepEqual([s.given.canvas === s.canvas, s.given.orb.clientWidth, s.given.still()], [true, 540, false]);
  assert.deepEqual(s.calls.slice(0, 2), [['fit'], ['enter', 'idle']]);
  assert.deepEqual([s.named, s.canvas.dataset.name], ['on', 'on'], 'it draws the name, and is told so before it is made');
  const html = (await import('node:fs')).readFileSync('jarvis/gui/index.html', 'utf8');
  assert.match(html, /#motion\[data-name\] \+ \.presence-svg \{ visibility: hidden; \}/);
  assert.match(html, /<canvas id="motion"[^>]*><\/canvas>\s*<svg class="presence-svg"/, 'the rule needs them side by side');
  await s.run(20);
  assert.equal(s.said('draw').length, 1, 'drawn in the very next frame, so there is no gap');
  s.pictures.length = 0;
  await s.run(1000);
  assert.ok(s.said('draw').length >= 4 && s.said('draw').length <= 7, 'as often as it asks');
  for (const fn of s.heard.resize) fn();
  assert.equal(s.said('fit').length, 2);
  const last = () => s.said('draw').at(-1);
  await s.talk();
  s.sound = 0.1; await s.run(800);
  assert.equal(last()[1], 'listening');
  const loud = last()[2];
  s.sound = 0; await s.run(1500);
  assert.ok(loud > 0.7 && loud <= 1 && last()[2] < 0.05, `${loud}, then ${last()[2]}`);
  assert.ok(last()[3] > 0 && last()[3] <= 0.1);
  await s.p.$('btnTalkStop').onclick();
  await s.speak();
  s.sound = 0.1; await s.run(800);
  assert.equal(last()[1], 'speaking');
  assert.match(s.bars[2].style.transform, /^scaleY\(1\./, 'the page still moves its own speaking bars');
  s.p.event('message.start'); await s.run(300);
  assert.equal(last()[1], 'thinking');
  s.p.event('turn.stopped'); await s.run(300);
  assert.deepEqual(s.said('enter').at(-1), ['enter', 'interrupted']);
  const drew = s.said('draw').length;
  await s.run(500);
  assert.equal(s.said('draw').length, drew, 'nothing to draw');
  assert.equal(s.pictures.length, 0, 'and the globe never drew over it');
});

test('jarvis gui: #402 the caption waits for a private look to settle, and never for one that has finished or failed', async () => {
  const stopped = async (more) => {
    const s = await private402(more);
    await s.arrive();
    s.look.down = () => true;
    s.p.event('message.start'); s.p.event('turn.stopped');
    await s.run(300);
    s.p.event('session.reset', {});
    return s;
  };
  let s = await stopped();
  await s.run(300);
  assert.match(s.p.label(), /^Stopped/);
  s.look.down = () => false;
  await s.run(300);
  assert.match(s.p.label(), /^Ready/);
  s = await stopped();
  s.look.fps = () => 0;   // it has nothing more to draw, whatever down() says
  await s.run(300);
  assert.match(s.p.label(), /^Ready/);
  for (const what of ['fps', 'draw', 'down']) {
    s = await stopped();
    assert.match(s.p.label(), /^Stopped/);
    s.bad[what] = true;
    await s.quietly(() => s.run(3000));
    assert.match(s.p.label(), /^Ready/, what);
    await s.globeIsBack(what);
  }
});

test('jarvis gui: #402 a private look that is not whole, or cannot be made, leaves the globe', async () => {
  for (const bad of [{ make: true }, ...['fps', 'enter', 'draw', 'fit', 'down'].map((lacks) => ({ lacks }))]) {
    const s = await private402({ bad });
    await s.quietly(() => s.arrive());
    assert.equal(s.calls.length, 0);
    await s.globeIsBack(JSON.stringify(bad));
    await s.p.say('Still there?');
    assert.ok(s.p.sent.some((m) => m.method === 'prompt.submit'), 'chat goes on');
  }
  for (const made of [undefined, null, 7]) {
    const s = await private402();
    await s.quietly(() => s.arrive(() => made));
    await s.globeIsBack(String(made));
  }
});

test('jarvis gui: #402 a private look that fails later gives way to the globe, in the state the page is in, and everything else goes on', async () => {
  for (const what of ['fps', 'enter', 'draw', 'fit']) {
    const s = await private402();
    await s.arrive();
    await s.run(500);
    assert.ok(s.said('draw').length, 'it was working');
    s.bad[what] = true;
    await s.quietly(async () => {
      if (what === 'fit') for (const fn of s.heard.resize) fn();
      s.p.event('message.start');
      await s.run(300);
    });
    assert.match(s.p.label(), /^Thinking/);
    await s.globeIsBack(what);
    s.p.event('turn.stopped');
    await s.run(2500);
    assert.ok(s.seen().highest > 0.2, `${what}: the globe shows Stopped`);
    await s.talk();
    await s.run(1500);
    assert.match(s.p.label(), /^Listening/);
    assert.deepEqual([s.seen().above, s.seen().beside], [false, true], `${what}: the globe shows listening`);
    await s.p.$('btnTalkStop').onclick();
    await s.speak();
    await s.run(300);
    assert.match(s.bars[2].style.transform, /^scaleY\(/);
  }
  const s = await private402();   // it fails while nothing is being drawn: the clock has to start again
  await s.arrive();
  s.p.event('message.start'); s.p.event('turn.stopped');
  await s.run(500);
  s.bad.fit = true;
  await s.quietly(async () => { for (const fn of s.heard.resize) fn(); });
  await s.globeIsBack('at rest');
  await s.run(2000);
  assert.ok(s.seen().highest > 0.2);
});

test('jarvis gui: #402 with reduced motion a private look is only asked for still pictures, and a fault gets the globe\'s', async () => {
  const s = await private402({ calm: true });
  await s.arrive();
  assert.equal(s.given.still(), true);
  s.p.event('message.start');
  s.p.event('turn.stopped');
  await s.run(500);
  assert.deepEqual(s.said('enter').map((c) => c[1]), ['idle', 'thinking', 'interrupted']);
  assert.equal(s.said('draw').length, 0);
  s.bad.enter = true; s.pictures.length = 0;
  await s.quietly(async () => s.p.event('message.start'));
  assert.ok(s.pictures.length >= 1);
  const drew = s.pictures.length;
  await s.run(500);
  assert.equal(s.pictures.length, drew, 'still');
  assert.match(s.p.label(), /^Thinking/);
});

test('jarvis gui: #402 a hidden page draws nothing with a private look', async () => {
  const s = await private402();
  s.doc.hidden = true;
  await s.arrive();
  await s.run(500);
  assert.equal(s.said('draw').length, 0);
  s.doc.hidden = false; s.heard.visibilitychange.forEach((fn) => fn());
  await s.run(500);
  assert.ok(s.said('draw').length > 1);
  s.doc.hidden = true; s.heard.visibilitychange.forEach((fn) => fn());
  await s.run(300);
  const drew = s.said('draw').length;
  await s.run(500);
  assert.equal(s.said('draw').length, drew);
});

const QUESTION_275 = {
  id: '0b5f7a52-6a0e-4a55-9b1f-2f6f0f3f0a01', card: 'STA-1', card_open: true, private: false, asked_by: 'Marley', question: 'Which <b>shed</b> gets painted first?', because: 'The paint arrives on Friday.',
  needed_by: '2099-01-05T12:00:00.000Z', wording: 'f'.repeat(64),
  choices: [{ id: 'choice_1', label: 'The big one', detail: 'It leaks', pick: true }, { id: 'choice_2', label: 'The small one', detail: null, pick: false }],
};

const forScreen275 = (cases) => runPythonTest(`
import json, sys
sys.path.insert(0, "jarvis")
from waiting_questions import for_screen
print(json.dumps({k: for_screen(*v) for k, v in json.loads(${JSON.stringify(JSON.stringify(cases))}).items()}))
`);
const NONE_275 = { waiting: [] };
const APPROVAL_275 = {
  type: 'request_board_approval', title: 'Paint the shed?', asked_by: 'Marley', id: '0b5f7a52-6a0e-4a55-9b1f-2f6f0f3f0a09', card: 'STA-1', private: false, card_open: true,
  why: 'It peels.\n\nCard: STA-1', suggested: 'Yes',
};
const id275 = (n) => `0b5f7a52-6a0e-4a55-9b1f-2f6f0f3f0b${String(n).padStart(2, '0')}`;

test('jarvis waiting questions: what the board said is shown word for word, and "none" is never a guess (STA-275)', () => {
  const res = forScreen275({
    fine: [NONE_275, { waiting: [QUESTION_275] }],
    none: [NONE_275, NONE_275],
    down: [NONE_275, 'The board could not be reached.'], refused: [NONE_275, 'The board answered HTTP 403.'], nothing: [NONE_275, null], odd: [NONE_275, { waiting: 'soon' }], list: [NONE_275, []],
    approvals_down: ['The board could not be reached.', { waiting: [QUESTION_275] }],
    both_down: [null, null],
  });
  assert.deepEqual(res.fine, { ok: true, more: 0, note: '', questions: [
    { id: QUESTION_275.id, card: 'STA-1', asked_by: 'Marley', question: QUESTION_275.question, because: QUESTION_275.because, needed_by: QUESTION_275.needed_by,
      choices: [{ label: 'The big one', detail: 'It leaks', pick: true }, { label: 'The small one', detail: '', pick: false }] },
  ] });
  assert.deepEqual(res.none, { ok: true, questions: [], more: 0, note: '' });
  for (const k of ['down', 'refused', 'nothing', 'odd', 'list']) assert.match(res[k].note, /couldn't be read just now/, k);
  assert.equal(res.approvals_down.questions.length, 1);
  assert.match(res.approvals_down.note, /couldn't be read just now/);
  assert.equal(res.both_down.ok, false);
  assert.match(res.both_down.error, /Couldn't read your questions/);
});

test('jarvis waiting questions: one is named only when it plainly may be, and is counted otherwise, in both lists (STA-275)', () => {
  const unclear = {
    'no privacy mark': { private: undefined }, 'private is 0': { private: 0 }, 'private is null': { private: null }, 'private is "false"': { private: 'false' }, private: { private: true },
    'no asker': { asked_by: undefined }, 'an empty asker': { asked_by: ' ' }, Crumpet: { asked_by: 'Crumpet' }, 'crumpet, in small letters': { asked_by: ' crumpet ' },
    'no card': { card: undefined }, 'an empty card': { card: '' }, 'a closed card': { card_open: false }, 'a card not said to be open': { card_open: undefined }, 'card_open is 1': { card_open: 1 },
    'no id': { id: undefined }, 'an id that is page code': { id: 'x" onclick="1' },
  };
  const cases = {};
  for (const [why, change] of Object.entries(unclear)) {
    cases[`question: ${why}`] = [NONE_275, { waiting: [{ ...QUESTION_275, ...change }] }];
    cases[`approval: ${why}`] = [{ waiting: [{ ...APPROVAL_275, ...change }] }, NONE_275];
  }
  Object.assign(cases, {
    'no words': [NONE_275, { waiting: [{ ...QUESTION_275, question: '' }] }], 'not a question': [NONE_275, { waiting: ['words'] }], 'a row left out': [{ waiting: [null] }, NONE_275],
    'a choice that cannot be read': [NONE_275, { waiting: [{ ...QUESTION_275, choices: [...QUESTION_275.choices, null] }] }],
    'left out by the reader': [NONE_275, { waiting: [], more: 1 }], 'left out by the reader, oddly': [NONE_275, { waiting: [], more: '?' }],
  });
  for (const [why, got] of Object.entries(forScreen275(cases))) assert.deepEqual(got, { ok: true, questions: [], more: 1, note: '' }, why);
});

test('jarvis waiting questions: copies of one question are shown once, and only counted if they disagree (STA-275)', () => {
  const twin = { ...QUESTION_275, id: id275(1), question: 'paint the shed?' };
  const res = forScreen275({
    approvals: [{ waiting: [APPROVAL_275, { ...APPROVAL_275, id: id275(2), title: 'Sell it?', card: 'STA-12', why: 'Card: STA-1', suggested: 'Say yes or no.' }] }, NONE_275],
    'both ways': [{ waiting: [APPROVAL_275] }, { waiting: [twin] }],
    'the same twice': [NONE_275, { waiting: [QUESTION_275, QUESTION_275] }],
    'asked twice': [NONE_275, { waiting: [QUESTION_275, { ...QUESTION_275, id: id275(3) }] }],
    'privacy differs': [NONE_275, { waiting: [QUESTION_275, { ...QUESTION_275, private: true }] }],
    'privacy differs, private first': [NONE_275, { waiting: [{ id: QUESTION_275.id, private: true }, QUESTION_275] }],
    'privacy differs, both ways': [{ waiting: [APPROVAL_275] }, { waiting: [{ ...twin, private: true }] }],
    'words differ': [NONE_275, { waiting: [QUESTION_275, { ...QUESTION_275, question: 'Something else?' }] }],
    'choices differ': [NONE_275, { waiting: [QUESTION_275, { ...QUESTION_275, choices: [] }] }],
  });
  assert.deepEqual(res.approvals, { ok: true, more: 0, note: '', questions: [
    { id: APPROVAL_275.id, card: 'STA-1', asked_by: 'Marley', question: APPROVAL_275.title, because: 'It peels.\n\nSuggested: Yes', needed_by: '', choices: [], approval: true },
    { id: id275(2), card: 'STA-12', asked_by: 'Marley', question: 'Sell it?', because: 'Card: STA-1', needed_by: '', choices: [], approval: true },
  ] });
  assert.deepEqual(res['both ways'].questions.map((q) => [q.id, q.approval]), [[twin.id, undefined]]);
  assert.deepEqual([res['the same twice'].questions.length, res['the same twice'].more, res['asked twice'].questions.length], [1, 0, 2]);
  for (const k of Object.keys(res).filter((k) => /differ/.test(k))) assert.deepEqual([res[k].questions, res[k].more], [[], 1], k);
});

test('jarvis waiting questions: an answer marked as an error is a failed read, and a key given twice is left out (STA-275)', () => {
  const says = (text, more = {}) => JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text }], ...more } });
  const none = JSON.stringify(NONE_275);
  const row = JSON.stringify(QUESTION_275);
  const raws = {
    fine: says(none), stream: `event: message\ndata: ${says(none)}\n\n`, 'not an error': says(none, { isError: false }),
    'an error saying none': says(none, { isError: true }), 'an odd error mark': says(none, { isError: 'yes' }), 'error given twice': says(none).replace('"result":{', '"result":{"isError":true,"isError":false,'),
    'an error beside it': says(none).replace('"id":1', '"id":1,"error":{"code":1}'), words: says('The board answered HTTP 403.'), empty: '', 'no content': says(none).replace(/"content":\[.*\]/, '"content":[]'),
    'waiting twice': says('{"waiting":[1],"waiting":[]}'),
    'private twice': says(`{"waiting":[${row.replace('{', '{"private":true,')}]}`), 'a choice twice': says(`{"waiting":[${row.replace('"label"', '"label":"Neither","label"')}]}`),
  };
  const res = runPythonTest(`
import json, sys
sys.path.insert(0, "jarvis")
from waiting_questions import for_screen, read_result
def screen(raw):
    try: got = read_result(raw)
    except Exception as e: got = e
    return for_screen({"waiting": []}, got)
print(json.dumps({k: screen(v) for k, v in json.loads(${JSON.stringify(JSON.stringify(raws))}).items()}))
`);
  for (const k of ['fine', 'stream', 'not an error']) assert.deepEqual(res[k], { ok: true, questions: [], more: 0, note: '' }, k);
  for (const k of ['private twice', 'a choice twice']) assert.deepEqual(res[k], { ok: true, questions: [], more: 1, note: '' }, k);
  for (const k of Object.keys(raws).slice(3, 11)) assert.match(res[k].note, /couldn't be read just now/, k);
});

test('jarvis persona: both copies fit the 2,500 characters Hermes allows, and name every board tool (STA-275)', () => {
  for (const at of ['jarvis/persona.md', 'jarvis/plugins/jarvis-guard/persona.md']) {
    const words = readFileSync(resolve(REPO_ROOT, at), 'utf8');
    assert.ok([...words].length <= 2500, `${at} has ${[...words].length} characters: over 2,500, Hermes drops all of it`);
    assert.match(words, /\(`sitrep`, `list_cards`, `read_card`, `waiting_approvals`, `waiting_questions`\)/);
  }
});

test('jarvis gui: STA-275 the number is read again after each reply, and an unchanged list stays put', async () => {
  let now = { ok: true, more: 0, questions: [QUESTION_275] };
  const p = await openPage393({ questions: () => now, nav: ANDROID });
  p.$('btnOpenWaiting').onclick(); await p.wait();
  const first = p.$('drawerBody').children.find((c) => c.dataset.question);
  p.event('message.complete', { text: 'Claude: Hello.', speak: false }); await p.wait();
  assert.equal(p.$('drawerBody').children.find((c) => c.dataset.question), first);
  now = { ok: true, more: 0, questions: [] };
  p.event('message.complete', { text: 'Claude: Done.', speak: false }); await p.wait();
  assert.equal(p.$('btnOpenWaiting').textContent, 'Waiting');
  assert.match(p.$('drawerBody').textContent, /Nothing is waiting/);
});

test('jarvis gui: STA-275 an approval opens the app itself, the ones not shown are counted, and a link that does nothing says what to do', async () => {
  let now = { ok: true, more: 2, questions: [{ ...QUESTION_275, choices: [], approval: true }] };
  const p = await openPage393({ questions: () => now, nav: ANDROID });
  assert.equal(p.$('btnOpenWaiting').textContent, 'Waiting 3');
  p.$('btnOpenWaiting').onclick(); await p.wait();
  const link = all275(p.$('drawerBody')).find((e) => e.href);
  assert.equal(link.href, 'staple-app://question/');
  assert.match(p.$('drawerBody').textContent, /2 more in the Staple App\./);
  assert.doesNotMatch(p.$('drawerBody').textContent, /home screen/);
  link.onclick();
  await new Promise((r) => setTimeout(r, 2100));
  assert.match(p.$('drawerBody').textContent, /If the Staple App didn't open, open it from your home screen\./);
  p.$('btnOpenWaiting').onclick();
  now = { ok: true, more: 2, questions: [], note: 'Some are missing.' };
  p.$('btnOpenWaiting').onclick(); await p.wait();
  assert.equal(p.$('btnOpenWaiting').textContent, 'Waiting 2');
  assert.match(p.$('drawerBody').textContent, /Some are missing\. 2 waiting in the Staple App\./);
  assert.doesNotMatch(p.$('drawerBody').textContent, /Nothing is waiting/);
});

test('jarvis gui: STA-275 the questions address needs a sign-in, asks the board for those two lists only, and survives it being down', { skip: SCREEN_SKIP }, () => {
  const res = runPythonTest(`
import json, sys, tempfile
from pathlib import Path
from fastapi.testclient import TestClient
sys.path.insert(0, "jarvis")
from gui.server import create_app

calls = []
def board(tool, args):
    calls.append([tool, args])
    if len(calls) > 2: raise OSError("down")
    return {"waiting": []}
with tempfile.TemporaryDirectory() as d:
    td = Path(d)
    (td / "config.yaml").write_text("webapp:\\n  public_url: https://beast.example.ts.net:8452\\n", encoding="utf-8")
    page = TestClient(create_app(hermes_home=td, board_caller=board, auth_checker=lambda req: True))
    out = TestClient(create_app(hermes_home=td, board_caller=board, auth_checker=lambda req: False)).get("/jarvis-api/questions").status_code
    before = len(calls)
    print(json.dumps({"signed_out": out, "before": before, "none": page.get("/jarvis-api/questions").json(), "down": page.get("/jarvis-api/questions").json(), "calls": calls, "off": page.post("/jarvis-api/questions/answer", content=b"{}").status_code,
        "out_answer": TestClient(create_app(hermes_home=td, board_caller=board, auth_checker=lambda req: False, answers_board="http://127.0.0.1:9")).post("/jarvis-api/questions/answer", content=b"{}").status_code,
        "elsewhere": page.post("/jarvis-api/questions/answer", content=b"{}", headers={"origin": "https://elsewhere.example"}).status_code}))
`);
  assert.equal(res.signed_out, 401);
  assert.equal(res.before, 0);
  assert.deepEqual(res.none, { read_only: true, ok: true, questions: [], more: 0, note: '' });
  assert.deepEqual([res.off, res.out_answer, res.elsewhere], [404, 401, 403]);
  assert.equal(res.down.ok, false);
  assert.match(res.down.error, /isn't answering/);
  assert.deepEqual(res.calls.map(([tool, args]) => [tool, args]).sort(), [['waiting_approvals', {}], ['waiting_approvals', {}], ['waiting_questions', {}], ['waiting_questions', {}]]);
});

test('jarvis gui: STA-275 the questions address takes an error from the real reader as a failed read', { skip: SCREEN_SKIP }, () => {
  const res = runPythonTest(`
import json, sys, tempfile, threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from fastapi.testclient import TestClient
sys.path.insert(0, "jarvis")
import gui.server as g

class Reader(BaseHTTPRequestHandler):
    def do_POST(self):
        self.rfile.read(int(self.headers["content-length"]))
        out = json.dumps({"jsonrpc": "2.0", "id": 1, "result": {"isError": True, "content": [{"type": "text", "text": json.dumps({"waiting": []})}]}}).encode()
        self.send_response(200); self.send_header("content-length", str(len(out))); self.end_headers(); self.wfile.write(out)
    def log_message(self, *a): pass
r = HTTPServer(("127.0.0.1", 0), Reader)
threading.Thread(target=r.serve_forever, daemon=True).start()
real = g.mcp_board_call
g.mcp_board_call = lambda url, token, *a, **k: real(f"http://127.0.0.1:{r.server_port}/", "made-up", *a, **k)
with tempfile.TemporaryDirectory() as d:
    td = Path(d)
    (td / "config.yaml").write_text("webapp:\\n  public_url: https://beast.example.ts.net:8452\\n", encoding="utf-8")
    print(json.dumps(TestClient(g.create_app(hermes_home=td, auth_checker=lambda req: True)).get("/jarvis-api/questions").json()))
r.shutdown()
`);
  assert.equal(res.ok, false);
  assert.match(res.error, /isn't answering/);
});

const ANDROID = { userAgent: 'Mozilla/5.0 (Linux; Android 16) Chrome/130 Mobile', maxTouchPoints: 5 };
const all275 = (el) => [el, ...el.children.flatMap(all275)];

test('jarvis gui: STA-275 the list shows each waiting question word for word, and on Android each opens at that question in the Staple App', async () => {
  const second = { ...QUESTION_275, id: '0b5f7a52-6a0e-4a55-9b1f-2f6f0f3f0a02', question: 'Paint it blue?', because: '', needed_by: '2020-01-05T12:00:00.000Z', choices: [] };
  const p = await openPage393({ questions: () => ({ ok: true, questions: [QUESTION_275, second] }), nav: ANDROID });
  assert.equal(p.$('btnOpenWaiting').textContent, 'Waiting 2');
  p.$('btnOpenWaiting').onclick();
  assert.match(p.$('drawerBody').textContent, /Reading your questions/);
  await p.wait();
  assert.equal(p.$('drawerTitle').textContent, 'Waiting for you');
  const boxes = p.$('drawerBody').children.filter((c) => c.dataset.question);
  assert.equal(boxes.length, 2);
  assert.equal(all275(boxes[0]).find((e) => e.className === 'ask-words')._html, QUESTION_275.question, 'set as text, never as page code');
  assert.match(boxes[0].textContent, /The paint arrives on Friday\. The big one \(suggested\): It leaks The small one Asked by Marley on STA-1 · Needed by/);
  assert.match(boxes[1].textContent, /Was needed by/);
  assert.deepEqual(boxes.map((b) => all275(b).find((e) => e.href)?.href), [`staple-app://question/${QUESTION_275.id}`, `staple-app://question/${second.id}`]);
  // Words arriving in the chat leave the list as it is.
  const first = p.$('drawerBody').children[0];
  p.event('message.delta', { text: 'Claude: hello' });
  await p.wait();
  assert.equal(p.$('drawerBody').children[0], first);
  // Reading only: opening the list sends nothing to JARVIS or the board.
  assert.ok(p.fetched.filter((u) => /questions/.test(u)).every((u) => u === '/jarvis-api/questions'));
  assert.ok(p.calls.every(([method]) => method !== 'prompt.submit'));
  p.$('btnOpenWaiting').onclick();
  assert.equal(p.$('drawer').hidden, true);
});

test('jarvis gui: STA-275 a computer gets no link that would do nothing, an Android tablet calling itself a computer does', async () => {
  const links = async (nav) => {
    const p = await openPage393({ questions: () => ({ ok: true, questions: [QUESTION_275] }), nav });
    p.$('btnOpenWaiting').onclick(); await p.wait();
    return { links: all275(p.$('drawerBody')).filter((e) => e.href).length, text: p.$('drawerBody').textContent };
  };
  const pc = await links({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130', maxTouchPoints: 10 });
  assert.equal(pc.links, 0);
  assert.match(pc.text, /Answer these in the Staple App on your phone/);
  assert.equal((await links({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/130', maxTouchPoints: 5 })).links, 1);
});

test('jarvis gui: STA-275 none waiting, and a board that cannot be read, each say so, and no number is left behind', async () => {
  let now = { ok: true, questions: [QUESTION_275] };
  const p = await openPage393({ questions: () => { if (!now) throw new Error('down'); return now; }, nav: ANDROID });
  const open = async () => { p.$('btnOpenWaiting').onclick(); await p.wait(); const t = p.$('drawerBody').textContent; p.$('btnOpenWaiting').onclick(); return [p.$('btnOpenWaiting').textContent, t]; };
  assert.equal((await open())[0], 'Waiting 1');
  now = { ok: true, questions: [] };
  assert.deepEqual(await open(), ['Waiting', 'Nothing is waiting for you here. Private questions are only in the Staple App.']);
  now = { ok: false, error: "Couldn't read your questions: the board isn't answering. Try again in a minute." };
  assert.deepEqual(await open(), ['Waiting', now.error]);
  now = null;
  const [label, text] = await open();
  assert.equal(label, 'Waiting');
  assert.match(text, /Couldn't read your questions/);
  assert.doesNotMatch(text, /Nothing is waiting/);
});

test('jarvis waiting questions: a question is ordinary only when the board says exactly that (STA-275)', () => {
  const qs = [{ ...QUESTION_275, ordinary: true }, { ...QUESTION_275, ordinary: 'true' }, { ...QUESTION_275, ordinary: 1 }, { ...QUESTION_275, ordinary: true, wording: 'short' }, QUESTION_275,
    { ...QUESTION_275, ordinary: true, choices: [{ label: 'No id' }] }, { ...QUESTION_275, ordinary: true, choices: [{ id: 'a', label: 'One' }, { id: 'a', label: 'Two' }] }];
  const res = runPythonTest(`
import json, sys
sys.path.insert(0, "jarvis")
from waiting_questions import for_screen
print(json.dumps([[q.get("ordinary", False) for q in for_screen({"waiting": []}, {"waiting": [w]})["questions"]] for w in json.loads(${JSON.stringify(JSON.stringify(qs))})]))
`);
  assert.deepEqual(res, [[true], [false], [false], [false], [false], [false], [false]]);
});

test('jarvis waiting questions: the relay is off without an address, reaches two paths only, and changes nothing it carries (STA-275)', () => {
  const res = runPythonTest(`
import json, sys, threading
from http.server import BaseHTTPRequestHandler, HTTPServer
sys.path.insert(0, "jarvis")
from waiting_questions import MAX_BODY, Relay
got, say = [], {"v": (200, '{"ok": true, "secret": "x"}')}
class Board(BaseHTTPRequestHandler):
    def do_POST(self):
        body = self.rfile.read(int(self.headers["content-length"])).decode()
        got.append([self.path, body, {k.lower(): v for k, v in self.headers.items() if k.lower().startswith(("x-", "cookie", "auth"))}])
        code, text = say["v"]; self.send_response(code)
        if code == 302: self.send_header("Location", "/api/elsewhere")
        self.send_header("content-length", str(len(text))); self.end_headers(); self.wfile.write(text.encode())
    do_GET = do_POST
    def log_message(self, *a): pass
srv = HTTPServer(("127.0.0.1", 0), Board); threading.Thread(target=srv.serve_forever, daemon=True).start()
r = Relay(f"http://127.0.0.1:{srv.server_port}/")
heads = {"X-Staple-Device": "d", "X-Staple-Time": "1", "X-Staple-Signature": "s", "Cookie": "mine", "Authorization": "mine"}
out = {"answer": r.send("answer", b'{"b":  1}', heads), "screen": r.send("screen", b"{}", heads)}
n = len(got)
out["other"] = [r.send(w, b"{}", heads)[0] for w in ("decide", "../approvals", "")] + [r.send("answer", b"x" * (MAX_BODY + 1), heads)[0]]
out["off"] = [Relay(a).send("answer", b"{}", heads)[0] for a in (None, "", "board", "ftp://x", "http://u:p@x", "http://x/api", "http://x?q")]
out["sent_extra"] = len(got) - n
say["v"] = (403, '{"error": "Off", "details": {"code": "screen_switched_off"}}'); out["no"] = r.send("answer", b"{}", heads)
say["v"] = (302, "{}"); before = len(got); out["moved"] = r.send("answer", b"{}", heads)[0]; out["followed"] = len(got) - before - 1
say["v"] = (200, "<html>"); out["odd"] = r.send("answer", b"{}", heads)[0]
srv.shutdown(); srv.server_close(); out["down"] = r.send("answer", b"{}", heads)[0]; out["got"] = got[:2]
print(json.dumps(out))
`);
  assert.deepEqual(res.answer, [200, { ok: true }]);
  assert.deepEqual(res.got, [
    ['/api/phone/screen/answer', '{"b":  1}', { 'x-staple-device': 'd', 'x-staple-time': '1', 'x-staple-signature': 's' }],
    ['/api/phone/screen/pair', '{}', {}],
  ]);
  assert.deepEqual(res.other, [404, 404, 404, 413]);
  assert.deepEqual(res.off, Array(7).fill(404));
  assert.equal(res.sent_extra, 0);
  assert.deepEqual(res.no, [403, { error: 'Off', code: 'screen_switched_off' }]);
  assert.deepEqual([res.moved, res.followed, res.odd, res.down], [502, 0, 502, 502]);
});

/** Only what the page uses of a browser's own store. */
function madeUpStore(kept = new Map()) {
  const ask = (tx, value) => { setTimeout(() => tx.oncomplete()); return { result: value }; };
  return { kept, open: () => {
    const open = { result: { close() {}, createObjectStore() {}, transaction: () => {
      const tx = {};
      tx.objectStore = () => ({ get: (k) => ask(tx, kept.get(k)), put: (v, k) => ask(tx, kept.set(k, v) && k), delete: (k) => ask(tx, kept.delete(k)) });
      return tx;
    } } };
    setTimeout(() => open.onsuccess());
    return open;
  } };
}
const REAL_PRESS = { isTrusted: true };
const ORDINARY = { ...QUESTION_275, ordinary: true };
const LET_IN = '0b5f7a52-6a0e-4a55-9b1f-2f6f0f3f0aff';

/** The page with saving switched on. `board` answers what the relay carries. */
async function saving275({ questions = [ORDINARY], can_save = true, board = () => [200, { ok: true }], idb = madeUpStore(), nav = ANDROID } = {}) {
  const sent = [], list = { now: questions };
  const p = await openPage393({
    nav, idb: idb ?? undefined, questions: () => ({ ok: true, read_only: !can_save, more: 0, note: '', questions: list.now }),
    relay: (what, opts) => { sent.push({ what, body: opts.body, headers: opts.headers }); return what === 'screen' ? [201, { deviceId: LET_IN }] : board(opts, list); },
  });
  const settle = async () => { await p.wait(); await p.wait(); await p.wait(); };
  p.$('btnOpenWaiting').onclick(); await settle();
  const find = (text) => all275(p.$('drawerBody')).find((e) => e.onclick && e.textContent.startsWith(text));
  const press = async (text, how = REAL_PRESS) => { find(text).onclick(how); await settle(); };
  const read = () => new Promise((r) => setTimeout(r, 750));
  return { p, sent, list, find, press, settle, read, idb, text: () => p.$('drawerBody').textContent };
}

test('jarvis gui: STA-275 an answer is saved only by a press on Save, with the question and answer in view, signed as the board checks it', async () => {
  const s = await saving275({ board: (opts, list) => { list.now = []; return [200, { ok: true }]; } });
  assert.equal(s.find('The big one'), undefined, 'nothing to press until this screen has asked to be let in');
  await s.press('Ask the board');
  const asked = JSON.parse(s.sent[0].body);
  assert.deepEqual(Object.keys(asked), ['screenName', 'publicKey']);
  const kept = s.idb.kept.get('key');
  assert.ok(kept, s.text());
  assert.equal(kept.privateKey.extractable, false);
  await assert.rejects(crypto.subtle.exportKey('pkcs8', kept.privateKey), 'the private half never leaves the browser');
  const { createHash, createPublicKey, verify } = await import('node:crypto');
  const spki = Buffer.from(asked.publicKey, 'base64');
  assert.match(s.text(), new RegExp(createHash('sha256').update(spki).digest('hex').slice(0, 16).match(/.{4}/g).join(' ')));

  await s.press('The small one');
  assert.equal(s.sent.length, 1, 'choosing sends nothing');
  assert.match(s.text(), /Which <b>shed|Which shed|gets painted first/);
  assert.match(s.text(), /Your answer: “The small one”/);
  await s.press('Go back');
  assert.equal(s.find('Save this answer'), undefined);
  await s.press('The big one');
  await s.press('Save this answer');
  assert.equal(s.sent.length, 1, 'a double tap on the choice is not a yes');
  await s.read();
  await s.press('Save this answer', { isTrusted: false });
  await s.press('Save this answer', null);
  assert.equal(s.sent.length, 1, 'only a real press counts');
  const save = s.find('Save this answer');
  save.onclick(REAL_PRESS); save.onclick(REAL_PRESS); await s.settle();
  assert.equal(s.sent.length, 2, 'pressed twice, sent once');
  const { what, body, headers } = s.sent[1];
  assert.equal(what, 'answer');
  assert.deepEqual(JSON.parse(body), { id: ORDINARY.id, wording: ORDINARY.wording, choice: 'choice_1' });
  assert.equal(headers['X-Staple-Device'], LET_IN);
  const words = `POST\n/api/phone/screen/answer\n${headers['X-Staple-Time']}\n${createHash('sha256').update(body).digest('hex')}`;
  assert.ok(verify('sha256', Buffer.from(words), createPublicKey({ key: spki, format: 'der', type: 'spki' }), Buffer.from(headers['X-Staple-Signature'], 'base64')));
  assert.match(s.text(), /Saved: “The big one”/);
  assert.equal(s.p.$('btnOpenWaiting').textContent, 'Waiting');
});

test('jarvis gui: STA-275 every signature is one the board can read, whatever numbers the browser signs with', async () => {
  const html = (await import('node:fs')).readFileSync('jarvis/gui/index.html', 'utf8');
  const part = html.match(/const base64 = [^\n]+/)[0] + html.match(/const wrapSignature = [\s\S]*?\n  \};/)[0];
  const wrap = new Function(`${part}; return wrapSignature;`)();
  const { generateKeyPairSync, sign, verify } = await import('node:crypto');
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  for (let i = 0; i < 600; i += 1) {   // enough to meet numbers that start with a nought, and ones that need one put in front
    const words = Buffer.from(`answer ${i}`);
    assert.ok(verify('sha256', words, publicKey, Buffer.from(wrap(sign('sha256', words, { key: privateKey, dsaEncoding: 'ieee-p1363' })), 'base64')), String(i));
  }
});

test('jarvis gui: STA-275 no button without the switch, without a key store, on a question that is not ordinary, or with nothing to choose', async () => {
  const kept = () => madeUpStore(new Map([['key', { deviceId: LET_IN, shown: 'aaaa', used: true }]]));
  for (const [why, opts] of Object.entries({
    'not switched on': { can_save: false, idb: kept() }, 'no key store': { idb: null },
    'not ordinary': { questions: [QUESTION_275], idb: kept() }, 'nothing to choose': { questions: [{ ...ORDINARY, choices: [] }], idb: kept() },
  })) {
    const s = await saving275(opts);
    assert.equal(all275(s.p.$('drawerBody')).filter((e) => e.onclick && !e.href).length, 0, why);
    assert.match(s.text(), /Answer in the Staple App/, why);
  }
  const both = await saving275({ questions: [ORDINARY, { ...QUESTION_275, id: LET_IN, question: 'Not here?' }], idb: kept(), nav: { userAgent: 'Windows', maxTouchPoints: 0 } });
  assert.equal(all275(both.p.$('drawerBody')).filter((e) => e.onclick && !e.href).length, 2);
  assert.match(both.text(), /Not here\?.*Answer this one in the Staple App on your phone/);
});

test('jarvis gui: STA-275 a refusal, a switched-off screen and no reply each say plainly what happened to the answer', async () => {
  const says = async (reply) => {
    const s = await saving275({ board: () => reply });
    await s.press('Ask the board'); await s.press('The big one'); await s.read(); await s.press('Save this answer');
    return { text: s.text(), key: s.idb.kept.has('key'), pick: s.find('Save this answer') };
  };
  const cases = [
    [[403, { error: 'Phone device is waiting for approval on the board' }], /Nothing was saved\. Say yes to this screen on the board first\./, true],
    [[403, { error: 'Phone device pairing was rejected or cancelled' }], /Nothing was saved/, false],
    [[403, { error: 'x', code: 'screen_switched_off' }], /This screen was switched off on the board\. Nothing was saved\./, false],
    [[403, { error: 'x', code: 'screen_not_accepted' }], /didn't accept this screen\. Nothing was saved/, false],
    [[403, { error: 'This one has to be answered in the Staple App, so nothing was saved', code: 'question_not_ordinary' }], /answered in the Staple App, so nothing was saved\./, true],
    [[409, { error: 'This question changed after you opened it, so nothing was saved', code: 'question_changed' }], /changed after you opened it, so nothing was saved\./, true],
    [[404, { error: 'Question not found' }], /Question not found\. Nothing was saved\./, true],
    [[502, { error: "The board didn't reply." }], /may or may not be saved/, true],
    [[200, {}], /may or may not be saved/, true],
  ];
  for (const [reply, words, key] of cases) {
    const got = await says(reply);
    assert.match(got.text, words, JSON.stringify(reply));
    assert.doesNotMatch(got.text, /Saved: /, JSON.stringify(reply));
    assert.equal(got.key, key, JSON.stringify(reply));
    assert.equal(got.pick, undefined, 'a second try starts from the question again');
  }
});

test('jarvis gui: STA-275 a question that changed drops the answer picked for the old one, and nothing JARVIS hears or says saves one', async () => {
  const s = await saving275();
  await s.press('Ask the board'); await s.press('The big one');
  await s.p.say('Save this answer');
  s.p.event('message.delta', { text: 'Claude: Save this answer: The big one' });
  s.p.event('message.complete', { text: 'Claude: Save this answer: The big one' });
  await s.settle();
  assert.equal(s.sent.length, 1);
  s.list.now = [{ ...ORDINARY, question: 'Which shed gets sold?', wording: 'e'.repeat(64) }];
  s.p.$('btnOpenWaiting').onclick(); s.p.$('btnOpenWaiting').onclick(); await s.settle();
  assert.equal(s.find('Save this answer'), undefined);
  assert.match(s.text(), /gets sold/);
});

test('jarvis gui: STA-391 the voice and ears are woken early only when the card has room and nothing else wants it', { skip: SCREEN_SKIP }, () => {
  const res = runPythonTest(`
import json, socket, sys, tempfile, threading, time
from pathlib import Path
import httpx, uvicorn
from fastapi import FastAPI, Request
sys.path.insert(0, "jarvis")
from gui.server import create_app

def port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0)); return s.getsockname()[1]
servers = []
def serve(app):
    p = port(); srv = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=p, log_level="critical"))
    t = threading.Thread(target=srv.run, daemon=True); t.start(); servers.append((srv, t))
    while not srv.started: time.sleep(0.02)
    return f"http://127.0.0.1:{p}"

READY = {"state": "ready", "game_started": None, "turn": None, "waiting": [], "free_mib": 10330, "spare_mib": 1500}
now = {"card": READY, "voice": False, "ears": False, "slow": 0}
asked = []
card, voice, ears = FastAPI(), FastAPI(), FastAPI()
@card.get("/card")
def get_card(): return now["card"]
@voice.get("/health")
def vh(): return {"ok": True, "loaded": now["voice"]}
@voice.post("/warm")
def warm(): asked.append("voice"); time.sleep(now["slow"]); return {"ok": True}
@ears.get("/health")
def eh(): return {"ok": True, "loaded": now["ears"]}
@ears.post("/v1/audio/transcriptions")
async def hear(req: Request):
    f = (await req.form())["file"]; b = await f.read(); asked.append("ears"); now["sound"] = [b[:4].decode(), any(b[44:])]
    return {"text": ""}

with tempfile.TemporaryDirectory() as d:
    home = Path(d); (home / "config.yaml").write_text("webapp:\\n  public_url: https://beast.example.ts.net:8452\\n", encoding="utf-8")
    v, e, c = serve(voice) + "/v1", serve(ears) + "/v1", serve(card) + "/card"
    make = lambda **k: serve(create_app(hermes_home=home, webapp_url="http://127.0.0.1:9", ws_upstream_url="ws://127.0.0.1:9", **{"voice_url": v, "ears_url": e, "card_url": c, **k}, auth_checker=lambda r: "signed-out" not in r.headers))
    screen, out, again = make(), {}, []
    def go(name, base=screen, headers={}, wait=0.4, **k):
        now.update({"card": READY, "voice": False, "ears": False, "slow": 0}); now.update(k); asked.clear()
        t = time.time(); r = httpx.post(base + "/jarvis-api/voice/wake", headers=headers, timeout=20)
        took = time.time() - t; time.sleep(wait)
        out[name] = [r.status_code, r.json().get("woken"), sorted(asked)]
        if r.json().get("again"): again.append(name)
        return took
    go("room")
    out["silence"] = now["sound"]
    go("resting", card={**READY, "state": "resting"})
    for name, change in {"a game": {"state": "game"}, "a game just started": {"game_started": 5}, "a job": {"state": "job"}, "a turn": {"turn": "x"}, "someone waiting": {"waiting": ["x"]},
        "loading": {"state": "loading"}, "short": {"state": "jarvis"}, "not known": {"state": "unknown"}, "just too little room": {"free_mib": 8299}, "free not known": {"free_mib": None}, "spare not known": {"spare_mib": None}}.items():
        go(name, card={**READY, **change})
    go("just enough room", card={**READY, "free_mib": 8300})
    go("both there, card full", card={**READY, "free_mib": 1500}, voice=True, ears=True)
    go("only ears to load", card={**READY, "free_mib": 2400}, voice=True)
    go("nonsense from the gate", card=[1])
    go("no gate named", base=make(card_url=""))
    go("gate down", base=make(card_url="http://127.0.0.1:9/card"))
    go("voice down", base=make(voice_url="http://127.0.0.1:9/v1"))
    go("signed out", headers={"signed-out": "1"})
    go("another site", headers={"origin": "https://elsewhere.example"})
    out["again"] = sorted(again)
    out["took"] = go("slow load", slow=1.5, wait=0)
    now["card"] = {**READY, "free_mib": 5000}   # the load has begun to fill the card
    r = httpx.post(screen + "/jarvis-api/voice/wake", timeout=20).json(); time.sleep(1.8)
    out["second page"] = [r["woken"], asked.count("voice")]
    now.update({"card": READY, "slow": 1}); asked.clear()
    pages = [threading.Thread(target=httpx.post, args=(screen + "/jarvis-api/voice/wake",), kwargs={"timeout": 20}) for _ in range(6)]
    for x in pages: x.start()
    for x in pages: x.join()
    time.sleep(1.3); out["six at once"] = sorted(asked)
    for srv, t in servers: srv.should_exit = True
    for srv, t in servers: t.join(10)
    print(json.dumps(out))
`);
  const both = [200, true, ['ears', 'voice']], none = [200, false, []];
  for (const k of ['room', 'resting', 'just enough room', 'both there, card full', 'only ears to load']) assert.deepEqual(res[k], both, k);
  for (const k of ['a game', 'a game just started', 'a job', 'a turn', 'someone waiting', 'loading', 'short', 'not known', 'just too little room', 'free not known', 'spare not known', 'nonsense from the gate', 'no gate named', 'gate down', 'voice down']) assert.deepEqual(res[k], none, k);
  assert.deepEqual(res.again, ['gate down', 'loading', 'nonsense from the gate', 'not known', 'voice down'], 'worth asking again soon: never for a game, a job or a full card');
  assert.deepEqual(res.silence, ['RIFF', false], 'the ears are woken with silence, not anything said');
  assert.deepEqual([res['signed out'][0], res['signed out'][2]], [401, []]);
  assert.deepEqual([res['another site'][0], res['another site'][2]], [403, []]);
  assert.ok(res.took < 1, `the page is answered at once (${res.took} s)`);
  assert.deepEqual(res['second page'], [true, 1], 'two pages share one load');
  assert.deepEqual(res['six at once'], ['ears', 'voice'], 'pages opened together too');
});

test('jarvis gui: STA-391 the page wakes the voice when it is opened or looked at again, and asks again at Talk or a message if it could not', async () => {
  const wakes = (p) => p.fetched.filter((u) => u === '/jarvis-api/voice/wake').length;
  const watched = () => { const heard = []; return { heard, doc: { addEventListener: (k, fn) => { if (k === 'visibilitychange') heard.push(fn); } } }; };
  const realNow = Date.now; let ahead = 0; Date.now = () => realNow() + ahead;
  try {
    const a = watched(), p = await openPage393({ wake: () => ({ woken: true }), doc: a.doc });
    assert.equal(wakes(p), 1, 'on opening');
    a.heard.forEach((fn) => fn()); await p.wait(); await p.say('Hello');
    assert.equal(wakes(p), 1, 'not again for a while');
    ahead = 6 * 60000; await p.say('Still there?');
    assert.equal(wakes(p), 2, 'after a pause, a message does it');
    ahead = 12 * 60000; a.doc.visibilityState = 'hidden'; a.heard.forEach((fn) => fn()); await p.wait();
    assert.equal(wakes(p), 2, 'never for a page nobody is looking at');
    a.doc.visibilityState = 'visible'; a.heard.forEach((fn) => fn()); await p.wait();
    assert.equal(wakes(p), 3, 'looked at again');

    const no = await openPage393({ wake: () => ({ woken: false }) });
    assert.equal(wakes(no), 1);
    no.$('btnTalkStop').onclick(); await no.wait();
    assert.equal(wakes(no), 2, 'Talk asks again');

    const b = watched(); b.doc.visibilityState = 'hidden';
    const back = await openPage393({ wake: () => ({ woken: true }), doc: b.doc });
    assert.equal(wakes(back), 0, 'opened behind something else');

    const bad = await openPage393({ wake: () => { throw new Error('made up'); } });
    assert.match(bad.thread(), /Answer today/);
    assert.doesNotMatch(bad.thread(), /made up/);
  } finally { Date.now = realNow; }
});

test('jarvis gui: STA-391 the page asks again by itself, four times at most, while the card is loading or not known', async () => {
  const wakes = (p) => p.fetched.filter((u) => u === '/jarvis-api/voice/wake').length;
  const real = [globalThis.setTimeout, globalThis.clearTimeout], GAPS = [10000, 20000, 40000, 80000];
  let held = [];
  globalThis.setTimeout = (fn, ms, ...a) => { if (![...GAPS, 160000].includes(ms)) return real[0](fn, ms, ...a); const t = { fn, ms }; held.push(t); return t; };
  globalThis.clearTimeout = (t) => { if (held.includes(t)) held = held.filter((x) => x !== t); else real[1](t); };
  const next = async (p) => { const t = held.shift(); t.fn(); await p.wait(); return t.ms; };
  try {
    const p = await openPage393({ wake: () => ({ woken: false, again: true }) });
    const gaps = []; while (held.length && gaps.length < 9) gaps.push(await next(p));
    assert.deepEqual(gaps, GAPS);
    assert.equal(wakes(p), 5, 'then it stops');
    await p.say('Hello');
    assert.deepEqual([wakes(p), held.map((t) => t.ms)], [6, [10000]], 'a message starts it afresh');
    await p.say('Hello again');
    assert.deepEqual([wakes(p), held.map((t) => t.ms)], [7, [10000]], 'one wait at a time');

    held = []; let now = { woken: false, again: true };
    const ok = await openPage393({ wake: () => now });
    now = { woken: true }; await next(ok);
    assert.deepEqual([wakes(ok), held.length], [2, 0], 'done once it has worked');

    const no = await openPage393({ wake: () => ({ woken: false, again: false }) });
    assert.deepEqual([wakes(no), held.length], [1, 0], 'a game, a job or a full card: it waits for him');

    const doc = {}, away = await openPage393({ wake: () => ({ woken: false, again: true }), doc });
    doc.visibilityState = 'hidden'; await next(away);
    assert.deepEqual([wakes(away), held.length], [1, 0], 'never for a page nobody is looking at');
  } finally { [globalThis.setTimeout, globalThis.clearTimeout] = real; }
});

// #321: "Talk to Crumpet". Crumpet can only call out, so it asks for his words and sends lines back, with a key of its own.
const RELAY_321 = `
${HUB_393}
import httpx, io, logging, os, time
import gui.server as srv
from gui.crumpet_relay import CrumpetRelay
KEY = "made-up-key-" + "k" * 24
LOG = io.StringIO(); logging.basicConfig(stream=LOG, level=logging.DEBUG)
def build(d, key=KEY, signed_in=lambda r: True):
    """The real app, with the hub from start() in it. Hermes keeps every call it gets."""
    Path(d, "config.yaml").write_text("webapp:\\n  public_url: http://127.0.0.1:9999\\n")
    parts = start(d); real = srv._SharedScreenHub; srv._SharedScreenHub = lambda *a: parts[0]
    try: app = srv.create_app(hermes_home=Path(d), webapp_url="http://127.0.0.1:9", ws_upstream_url="ws://127.0.0.1:9", board_url="http://127.0.0.1:9", voice_url="http://127.0.0.1:9", ears_url="http://127.0.0.1:9", card_url="", relay_key=key, auth_checker=signed_in)
    finally: srv._SharedScreenHub = real
    web = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://beast")
    return (*parts, web)
AUTH = {"Authorization": "Bearer " + KEY}
async def nxt(web, after=0, wait=0, headers=AUTH):
    r = await web.get("/jarvis-relay/next", params={"after": after, "wait": wait}, headers=headers); return r.json() if r.status_code == 200 else r.status_code
async def say(web, to, text, headers=AUTH, **more):
    return (await web.post("/jarvis-relay/say", json={"reply_to": to, "text": text, **more}, headers=headers)).status_code
def why(page, i): return (page.reply(i).get("error") or {}).get("message", "")
def got(page, kind): return [{k: v for k, v in e["payload"].items() if k != "n"} for e in page.events("crumpet." + kind)]
def run(main):
    with tempfile.TemporaryDirectory() as d: print(json.dumps(asyncio.run(main(d))))
`;

test('jarvis gui: #321 Crumpet has no routes, no switch and no way in without a proper key', { skip: SCREEN_SKIP }, () => {
  const res = runPythonTest(`
${RELAY_321}
async def main(d):
    out = []
    for key, env in (("", ""), ("k" * 31, ""), (None, ""), (None, "JARVIS_RELAY_KEY=" + "k" * 31), (None, "JARVIS_RELAY_KEY=" + KEY)):
        os.environ.pop("JARVIS_RELAY_KEY", None); Path(d, ".env").write_text(env + "\\n")
        hub, up, a, b, web = build(d, key)
        for h in (AUTH, {"Authorization": "Bearer "}, {"Authorization": "Bearer " + "k" * 31}): codes = [await nxt(web, headers=h), await say(web, 1, "x", headers=h)]; out.append(codes[0] if isinstance(codes[0], int) else 200) or out.append(codes[1])
        await call(hub, a, 1, "crumpet.switch", on=True); await call(hub, a, 2, "crumpet.ask", text="private words")
        out.append([hub.crumpet is None, why(a, 2), got(a, "state")[-1], len(up.calls)])
        hub.upstream_task.cancel()
    return out
run(main)
`);
  const rows = [0, 1, 2, 3, 4].map((i) => res.slice(i * 7, i * 7 + 7));
  for (const r of rows.slice(0, 4)) assert.deepEqual(r, [404, 404, 404, 404, 404, 404, [true, "Crumpet isn't set up on this screen.", { gone: true }, 0]]);
  assert.deepEqual(rows[4].slice(0, 6), [200, 409, 401, 401, 401, 401]);   // read from the Hermes home's .env
  assert.equal(rows[4][6][0], false);
  assert.equal(rows[4][6][3], 0);
});

test('jarvis gui: #321 Crumpet\'s key opens its two routes and nothing else, and a Hermes sign-in opens neither', { skip: SCREEN_SKIP }, () => {
  const res = runPythonTest(`
${RELAY_321}
from starlette.testclient import TestClient
from starlette.websockets import WebSocketDisconnect
async def main(d):
    asked = []
    hub, up, a, b, web = build(d, signed_in=lambda r: asked.append(1) or True)
    out = {"sign-in": [[await nxt(web, headers=h), await say(web, 1, "x", headers=h)] for h in ({}, {"Cookie": "hermes_session=ok"}, {"Authorization": "Bearer wrong"}, {"Authorization": KEY}, {"Authorization": "Basic " + KEY}, {"Authorization": "Bearer " + KEY + "x"}, {"X-Hermes-Session-Token": KEY})]}
    out["key in address"] = (await web.get("/jarvis-relay/next?key=" + KEY)).status_code
    out["asked Hermes"] = len(asked)
    out["key"] = [(await web.get(p, headers=AUTH)).status_code for p in ("/", "/jarvis-api/state", "/jarvis-api/chats", "/jarvis-api/look.js", "/api/sessions")]
    out["key post"] = [(await web.post(p, headers=AUTH, json={"text": "x"})).status_code for p in ("/jarvis-api/voice/tts", "/api/webapp/socket-ticket")]
    out["asked with the key"] = len(asked)
    try:
        with TestClient(web._transport.app).websocket_connect("/api/ws", headers=AUTH): out["socket"] = "open"
    except WebSocketDisconnect as e: out["socket"] = e.code
    hub.upstream_task.cancel()
    return out
run(main)
`);
  for (const got of res['sign-in']) assert.deepEqual(got, [401, 401]);
  assert.equal(res['key in address'], 401);
  assert.equal(res['asked Hermes'], 0);
  assert.deepEqual(res.key, [302, 401, 401, 401, 401]);
  assert.deepEqual(res['key post'], [401, 401]);
  assert.equal(res['asked with the key'], 0);   // Hermes isn't shown the key either
  assert.equal(res.socket, 4401);
});

test('jarvis gui: #321 Crumpet gets only words said while on, one at a time, and none ever reach Hermes, the chat records or the log', { skip: SCREEN_SKIP }, () => {
  const res = runPythonTest(`
${RELAY_321}
async def main(d):
    make_db(d).close()
    before = {f.name: f.read_bytes() for f in Path(d).iterdir()}
    hub, up, a, b, web = build(d); out = {}
    ids = lambda m: m["message"] and m["message"]["id"]
    out["off"] = await nxt(web, wait=20)
    await call(hub, a, 1, "crumpet.ask", text="secret one"); out["asked while off"] = [why(a, 1), await nxt(web)]
    await call(hub, a, 2, "crumpet.switch", on=True)
    out["told"] = [got(a, "state")[-1], got(b, "state")[-1]]
    out["nothing yet"] = await nxt(web)
    held = asyncio.create_task(nxt(web, wait=20)); await asyncio.sleep(0.05); t = time.monotonic()
    await call(hub, a, 3, "crumpet.ask", text="secret  two\\x00\\u202e <b>"); first = await held
    out["held call"] = [time.monotonic() - t < 2, first["on"], first["message"]["text"], sorted(first["message"]), first["message"]["at"].endswith("Z")]
    out["others see it"] = [got(b, "said"), got(a, "said")]
    n = ids(first); out["same again"] = [ids(await nxt(web)) == n, ids(await nxt(web, after=n))]
    await call(hub, b, 4, "crumpet.ask", text="secret three"); third = await nxt(web, after=n)
    out["replaced"] = [ids(third) > n, third["message"]["text"], await say(web, n, "late"), got(a, "reply"), got(b, "reply")]
    await call(hub, a, 5, "crumpet.stop"); out["after stop"] = [await nxt(web), await say(web, ids(third), "late"), got(b, "state")[-1]]
    await call(hub, a, 6, "crumpet.ask", text="secret four"); four = ids(await nxt(web))
    held = asyncio.create_task(nxt(web, after=four, wait=20)); await asyncio.sleep(0.05); t = time.monotonic()
    await call(hub, b, 7, "crumpet.switch", on=False); out["switched off"] = [await held, time.monotonic() - t < 2, await nxt(web), await say(web, four, "late")]
    await call(hub, a, 8, "crumpet.switch", on=True); out["on again"] = [await nxt(web), await say(web, four, "late")]
    await call(hub, a, 9, "prompt.submit", text="secret five"); out["old page"] = [why(a, 9), hub.turn_in_flight]
    await call(hub, a, 10, "crumpet.nonsense", text="secret six"); out["unknown"] = bool(why(a, 10))
    out["empty"] = [await call(hub, a, 11, "crumpet.ask", text=" \\n "), bool(why(a, 11)), await nxt(web)]
    out["Hermes"] = list(up.calls)
    out["kept for replay"] = list(hub.recent_events)
    out["files"] = {f.name: f.read_bytes() for f in Path(d).iterdir()} == before
    out["log"] = ["secret" in LOG.getvalue(), KEY in LOG.getvalue()]
    await call(hub, a, 12, "crumpet.switch", on=False); await call(hub, a, 13, "prompt.submit", text="for JARVIS")
    out["then JARVIS"] = [m["method"] for m in up.calls]
    out["not while answering"] = [await call(hub, a, 14, "crumpet.switch", on=True), why(a, 14), hub.crumpet.on]
    hub.upstream_task.cancel()
    return out
run(main)
`);
  const off = { on: false, message: null }, none = { on: true, message: null };
  assert.deepEqual(res.off, off);
  assert.deepEqual(res['asked while off'], ['The Crumpet switch is off.', off]);
  assert.deepEqual(res.told, [{ on: true, waiting: false }, { on: true, waiting: false }]);
  assert.deepEqual(res['nothing yet'], none);   // not what he said before switching on
  assert.deepEqual(res['held call'], [true, true, 'secret two <b>', ['at', 'id', 'text'], true]);
  assert.deepEqual(res['others see it'], [[{ text: 'secret two <b>' }], []]);
  assert.deepEqual(res['same again'], [true, null]);
  assert.deepEqual(res.replaced, [true, 'secret three', 409, [], []]);
  assert.deepEqual(res['after stop'], [none, 409, { on: true, waiting: false, stopped: true }]);
  assert.deepEqual(res['switched off'], [off, true, off, 409]);
  assert.deepEqual(res['on again'], [none, 409]);
  assert.match(res['old page'][0], /wasn't sent to JARVIS/);
  assert.equal(res['old page'][1], false);
  assert.equal(res.unknown, true);
  assert.deepEqual(res.empty, [null, true, none]);
  assert.deepEqual(res.Hermes, []);
  assert.deepEqual(res['kept for replay'], []);
  assert.equal(res.files, true);
  assert.deepEqual(res.log, [false, false]);
  assert.deepEqual(res['then JARVIS'], ['prompt.submit']);
  assert.match(res['not while answering'][1], /JARVIS is still answering/);
  assert.equal(res['not while answering'][2], false);
});

test('jarvis gui: #321 Crumpet can only answer the waiting message: never unasked, never after its last line, never too long', { skip: SCREEN_SKIP }, () => {
  const res = runPythonTest(`
${RELAY_321}
async def main(d):
    hub, up, a, b, web = build(d); out = {}
    r = await web.post("/jarvis-relay/say", json={"reply_to": 0, "text": "hello"}, headers=AUTH); out["off"] = [r.status_code, r.json()]
    await call(hub, a, 1, "crumpet.switch", on=True); await nxt(web)
    out["unasked"] = [await say(web, i, "hello") for i in (0, 1, int(time.time() * 1000))]
    await call(hub, a, 2, "crumpet.ask", text="Hello"); n = (await nxt(web))["message"]["id"]
    out["wrong id"] = await say(web, n + 1, "x")
    async def raw(body): return (await web.post("/jarvis-relay/say", content=body, headers=AUTH)).status_code
    out["bad"] = [await raw(b) for b in (b"", b"no", b"[]", b"[" * 9000, b'{"text": "x"}')] + [await say(web, i, t, **k) for i, t, k in ((str(n), "x", {}), (True, "x", {}), (n, 5, {}), (n, "", {}), (n, " \\x07 ", {}), (n, "x" * 2001, {}), (n, "x", {"done": "no"}))]
    read = []
    async def big():
        for _ in range(100): read.append(1); yield b"x" * 4096
    out["big"] = [await raw(big()), len(read)]
    out["bad query"] = [(await web.get("/jarvis-relay/next?" + q, headers=AUTH)).status_code for q in ("after=x", "wait=x")]
    t = time.monotonic(); await nxt(web, after=n, wait=-5); out["negative wait"] = time.monotonic() - t < 1
    out["none of it shown"] = [got(a, "reply"), got(b, "reply")]
    out["lines"] = [await say(web, n, "<b>One</b>\\x1b[31m\\nand\\u202e so", done=False), await say(web, n, "x" * 2000)]
    out["after done"] = [await say(web, n, "again"), await say(web, n, "again", done=False)]
    out["asker"] = got(a, "reply"); out["other"] = [r["speak"] for r in got(b, "reply")]
    out["waiting"] = [s["waiting"] for s in got(b, "state")]; out["kept for replay"] = list(hub.recent_events)
    waits = []
    async def seen(after, wait): waits.append(wait); return {}
    hub.crumpet.next = seen; await nxt(web, wait=999); out["longest wait"] = waits
    hub.upstream_task.cancel()
    return out
run(main)
`);
  assert.deepEqual(res.off, [409, { ok: false, reason: 'The switch is off.' }]);
  assert.deepEqual(res.unasked, [409, 409, 409]);
  assert.equal(res['wrong id'], 409);
  assert.deepEqual(res.bad, Array(12).fill(400));
  assert.equal(res.big[0], 413);
  assert.ok(res.big[1] <= 6, `read ${res.big[1]} pieces of 100`);
  assert.deepEqual(res['bad query'], [400, 400]);
  assert.equal(res['negative wait'], true);
  assert.deepEqual(res['none of it shown'], [[], []]);
  assert.deepEqual(res.lines, [200, 200]);
  assert.deepEqual(res['after done'], [409, 409]);
  assert.deepEqual(res.asker, [{ text: '<b>One</b>[31m and so', speak: true }, { text: 'x'.repeat(2000), speak: true }]);
  assert.deepEqual(res.other, [false, false]);   // spoken only where he asked
  assert.deepEqual(res.waiting, [false, true, true, false]);
  assert.deepEqual(res['longest wait'], [25]);
  assert.deepEqual(res['kept for replay'], []);
});

test('jarvis gui: #321 Crumpet: silence, absence and a forgotten switch all end by themselves, and it is off after a restart', { skip: SCREEN_SKIP }, () => {
  const res = runPythonTest(`
${RELAY_321}
async def main(d):
    hub, up, a, b, web = build(d); c = hub.crumpet; out = {"limits": [c.answer_s, c.hold_s, c.quiet_s, c.gone_s, c.idle_s]}
    async def ask(i): await call(hub, a, i, "crumpet.ask", text="Hello"); m = (await nxt(web))["message"]; return m and m["id"]
    await call(hub, a, 1, "crumpet.switch", on=True)
    await call(hub, a, 2, "crumpet.ask", text="Anyone?"); out["never called"] = [why(a, 2), c.message, got(a, "state")[-1], got(b, "said")]
    c.seen = time.monotonic() - 299; await call(hub, a, 3, "crumpet.ask", text="Hello"); out["299 s ago"] = why(a, 3); await call(hub, a, 12, "crumpet.stop")
    c.seen = time.monotonic() - 301; await call(hub, a, 4, "crumpet.ask", text="Hello"); out["301 s ago"] = [why(a, 4), c.message]
    await nxt(web); c.answer_s = 0.2; n = await ask(5); await asyncio.sleep(0.35)
    out["silent"] = [got(a, "state")[-1], got(b, "state")[-1], await say(web, n, "late"), got(a, "reply"), await nxt(web)]
    n = await ask(6); codes = []
    for _ in range(3): await asyncio.sleep(0.12); codes.append(await say(web, n, "line", done=False))
    await asyncio.sleep(0.35); out["trails off"] = [codes, got(a, "state")[-1], await say(web, n, "late")]
    c.answer_s, c.idle_s = 180, 0.3; n = await ask(8); await asyncio.sleep(0.2); n = await ask(9); await asyncio.sleep(0.2)
    out["talking keeps it on"] = c.on; await nxt(web); await asyncio.sleep(0.2)
    out["left on"] = [got(b, "state")[-1], await nxt(web), await say(web, n, "late")]
    await call(hub, a, 10, "crumpet.switch", on=True); await asyncio.sleep(0.4); out["never used"] = c.on
    await call(hub, a, 11, "crumpet.switch", on=True); hub.upstream_task.cancel()
    hub, up, a, b, web = build(d); out["restarted"] = [await nxt(web), hub.crumpet.state()]; hub.upstream_task.cancel()
    return out
run(main)
`);
  const gone = "Crumpet isn't connected just now.", quiet = { on: true, waiting: false };
  assert.deepEqual(res.limits, [180, 300, 30, 300, 1800]);
  assert.deepEqual(res['never called'], [gone, null, quiet, []]);
  assert.equal(res['299 s ago'], '');
  assert.deepEqual(res['301 s ago'], [gone, null]);
  assert.deepEqual(res.silent, [{ ...quiet, note: "Crumpet hasn't answered." }, { ...quiet, note: "Crumpet hasn't answered." }, 409, [], { on: true, message: null }]);
  assert.deepEqual(res['trails off'], [[200, 200, 200], { ...quiet, note: "Crumpet didn't finish its answer." }, 409]);
  assert.equal(res['talking keeps it on'], true);
  assert.equal(res['left on'][0].on, false);
  assert.match(res['left on'][0].note, /switched off/);
  assert.deepEqual(res['left on'].slice(1), [{ on: false, message: null }, 409]);
  assert.equal(res['never used'], false);
  assert.deepEqual(res.restarted, [{ on: false, message: null }, { on: false, waiting: false }]);
});

test('jarvis gui: #321 Crumpet: words said while its calls have stopped for a while are held, and it gets them when it calls again', { skip: SCREEN_SKIP }, () => {
  const res = runPythonTest(`
${RELAY_321}
async def main(d):
    hub, up, a, b, web = build(d); c = hub.crumpet; out = {}; i = iter(range(1, 999)); last = lambda: got(a, "state")[-1]
    async def ask(text, ago, page="p"): c.seen = time.monotonic() - ago; n = next(i); await call(hub, a, n, "crumpet.ask", text=text, page=page); return why(a, n)
    await call(hub, a, next(i), "crumpet.switch", on=True)
    out["29 s"] = [await ask("Hello", 29), last()]
    out["31 s"] = [await ask("Held", 31), last(), got(b, "state")[-1]]
    m = await nxt(web); out["collected"] = [m["message"]["text"], last(), got(b, "state")[-1]]
    n = len(got(a, "state")); await nxt(web); out["told once"] = len(got(a, "state")) - n
    out["answered"] = [await say(web, m["message"]["id"], "Here."), got(a, "reply")[-1], last()]
    await ask("First", 200, "one"); out["refused later"] = [await ask("Second", 301, "two"), c.state(), c.page]
    m = await nxt(web); out["first is still there"] = [m["message"]["text"], await say(web, m["message"]["id"], "Yes.")]
    lines = list(c.lines); await ask("Third", 301, "three"); out["last answer kept"] = c.lines == lines
    c.hold_s, c.answer_s = 0.2, 0.5; await ask("Never", 100); await asyncio.sleep(0.3); out["never collected"] = [got(a, "missed"), last(), got(b, "missed"), got(b, "state")[-1], await nxt(web)]
    async def back(name): p = Page(); hub.clients.add(p); await call(hub, p, next(i), "crumpet.here", page=name, have=0); hub.clients.discard(p); return got(p, "missed")
    out["the page was away"] = [await back("p"), await back("other")]
    await ask("Newer", 1); out["not after newer words"] = await back("p"); out["taken back"] = [t["text"] for t in (await nxt(web))["thread"]]
    await ask("Slow", 100); await asyncio.sleep(0.12); m = await nxt(web); await asyncio.sleep(0.25); await nxt(web); out["its time starts when collected"] = c.message is not None
    await asyncio.sleep(0.35); out["and isn't renewed by asking"] = last()
    await ask("Stopped", 100); await call(hub, a, next(i), "crumpet.stop"); out["stopped"] = [last(), (await nxt(web))["message"]]
    out["Hermes"] = len(up.calls); hub.upstream_task.cancel()
    return out
run(main)
`);
  const waiting = { on: true, waiting: true }, held = { ...waiting, held: true }, quiet = { on: true, waiting: false };
  assert.deepEqual(res['29 s'], ['', waiting]);
  assert.deepEqual(res['31 s'], ['', held, held]);
  assert.deepEqual(res.collected, ['Held', waiting, waiting]);
  assert.equal(res['told once'], 0);
  assert.deepEqual(res.answered, [200, { text: 'Here.', speak: true }, quiet]);
  assert.deepEqual(res['refused later'], ["Crumpet isn't connected just now.", held, 'one']);
  assert.deepEqual(res['first is still there'], ['First', 200]);
  assert.equal(res['last answer kept'], true);
  assert.deepEqual(res['never collected'], [[{ text: 'Never' }], quiet, [], { ...quiet, note: "Crumpet didn't pick that up." }, { on: true, message: null }]);
  assert.deepEqual(res['the page was away'], [[{ text: 'Never' }], []]);
  assert.deepEqual(res['not after newer words'], []);
  assert.deepEqual(res['taken back'], ['Hello', 'Held', 'Here.', 'First', 'Yes.']);
  assert.equal(res['its time starts when collected'], true);
  assert.deepEqual(res["and isn't renewed by asking"], { ...quiet, note: "Crumpet hasn't answered." });
  assert.deepEqual(res.stopped, [{ ...quiet, stopped: true }, null]);
  assert.equal(res.Hermes, 0);
});

test('jarvis gui: #321 Crumpet: he hears that his words are held, and words refused later leave the earlier ones waiting', async () => {
  const sound = madeUpSound(); let refuse = false, page, n = 0; const asks = [], here = [];
  page = await openPage393({ sound, rpc: (m) => {
    if (m.method === 'crumpet.here') here.push(m.params.page);
    if (m.method !== 'crumpet.ask') return undefined;
    asks.push(m.params.page);
    if (refuse) return { error: { code: 4090, message: "Crumpet isn't connected just now." } };
    page.event('crumpet.state', { on: true, waiting: true, held: true }); return undefined;
  } });
  page.event('crumpet.state', { on: true, waiting: false });
  await page.say('First'); await later(100);
  assert.deepEqual(sound.asked, ["Crumpet isn't picking up just now. I'll hold that for a few minutes."]);
  await later(300);
  assert.equal(page.label(), 'Holding that for Crumpet…');
  refuse = true; await page.say('Second'); await later(50);
  assert.equal(page.$('typeInput').value, 'Second');
  assert.equal(page.label(), 'Holding that for Crumpet…');
  page.drop(); await later(1100);
  assert.deepEqual(here, [asks[0]]);   // it still asks for the answer to the first
  page.event('crumpet.state', { on: true, waiting: true });   // collected
  assert.equal(page.label(), 'Waiting for Crumpet…');
  sound.asked.length = 0; page.event('crumpet.reply', { text: 'One.', n: ++n, speak: true }); await later(100);
  assert.deepEqual([sound.asked, crumpets321(page)], [['One.'], ['Crumpet One.']]);
  page.event('crumpet.missed', { text: 'First' });
  assert.equal(page.$('typeInput').value, 'First Second');   // the ones that waited, not the refused ones again

  // the hold ran out: said once, and his words are back in the box, unless he is talking, when they are only shown
  globalThis.MediaRecorder = class { state = 'recording'; start() {} stop() {} };
  try {
    for (const talking of [false, true]) {
      refuse = false; const s = madeUpSound(); s.navigator.mediaDevices = { getUserMedia: async () => ({ getTracks: () => [] }) };
      const p = await openPage393({ sound: s }); p.event('crumpet.state', { on: true, waiting: false });
      await p.say('My  words'); await later(400); s.asked.length = 0;
      if (talking) { p.event('crumpet.state', { on: true, waiting: false }); await p.$('btnTalkStop').onclick(); }   // as after a reload: while it waits, that button is Stop
      for (let k = 0; k < 2; k++) p.event('crumpet.missed', { text: 'My words' });
      p.event('crumpet.state', { on: true, waiting: false }); await later(100);
      assert.deepEqual(s.asked, talking ? [] : ["Crumpet didn't pick that up. Your words are in the box."]);
      assert.equal(p.$('typeInput').value, 'My  words');
      assert.match(p.thread(), /Crumpet didn't pick that up\./); assert.doesNotMatch(p.thread(), /My {1,2}words/);
      if (talking) assert.match(p.label(), /^Listening for Crumpet/);
    }
  } finally { delete globalThis.MediaRecorder; }
});

test('jarvis gui: #321 Crumpet gets the talk so far with each message: bounded, only since the switch went on, and gone when it goes off', { skip: SCREEN_SKIP }, () => {
  const res = runPythonTest(`
${RELAY_321}
async def main(d):
    c = make_db(d); chat(c, "now", 2000, "Today", said=(("user", "JARVIS words"), ("assistant", "Claude: JARVIS answer"))); c.commit(); c.close()
    hub, up, a, b, web = build(d); out = {}; i = iter(range(1, 999))
    async def ask(text, after=0): await call(hub, a, next(i), "crumpet.ask", text=text); return await nxt(web, after=after)
    switch = lambda on: call(hub, a, next(i), "crumpet.switch", on=on)
    short = lambda r: [t["who"][0] + ":" + t["text"] for t in r["thread"]]
    await call(hub, a, next(i), "prompt.submit", text="JARVIS words"); await up.say("message.start", "live-now"); await up.say("message.complete", "live-now", text="Claude: JARVIS answer")
    await switch(True); out["quiet"] = await nxt(web)
    one = await ask("One"); n = one["message"]["id"]; out["first"] = one["thread"]
    await say(web, n, "Answer", done=False); again = [await nxt(web) for _ in range(3)]   # a second worker, after the first said a line and died
    out["again"] = [[r["message"] == one["message"], r["thread"]] for r in again]; out["taken"] = await nxt(web, after=n)
    await say(web, n, "one"); out["answered"] = await nxt(web)
    c = hub.crumpet; c.seen = float("-inf"); await call(hub, a, next(i), "crumpet.ask", text="refused"); await nxt(web)
    await ask("Two"); await call(hub, a, next(i), "crumpet.stop"); await ask("Three")
    r = await ask("Half"); await say(web, r["message"]["id"], "begun", done=False); await call(hub, a, next(i), "crumpet.stop")
    four = await ask("Four"); out["so far"] = four["thread"]
    for k in range(9): r = await ask(str(k)); await say(web, r["message"]["id"], "r" + str(k))
    out["turns"] = short(await ask("end"))
    await switch(False); out["off"] = [await nxt(web), c.turns, c.now]
    await switch(True); out["on again"] = (await ask("New"))["thread"]
    await say(web, c.message["id"], "a" * 2000)
    for ch in "bcd": r = await ask(ch * 1000); await say(web, r["message"]["id"], ch * 2000)
    got = (await ask("end"))["thread"]; out["chars"] = [sum(len(t["text"]) for t in got), [t["who"][0] + t["text"][0] for t in got]]
    r = await ask("L" * 9000 + "END"); r = await ask("end"); out["one long"] = [len(r["thread"]), len(r["thread"][0]["text"]), r["thread"][0]["text"][-3:]]
    for _ in range(6): await say(web, r["message"]["id"], "z" * 2000, done=False)
    out["kept"] = len(c.now[1]["text"])
    c.idle_s = 0.05; await ask("last"); await asyncio.sleep(0.15); out["left on"] = [c.on, c.turns, c.now]
    out["Hermes"] = len(up.calls)
    hub.upstream_task.cancel()
    return out
run(main)
`);
  const w = (text) => ({ who: 'warwick', text }), c = (text) => ({ who: 'crumpet', text }), none = { on: true, message: null };
  assert.deepEqual(res.quiet, none);   // no thread key without a message
  assert.deepEqual(res.first, []);   // JARVIS's own chat isn't in it
  assert.deepEqual(res.again, Array(3).fill([true, []]));
  assert.deepEqual([res.taken, res.answered], [none, none]);
  assert.deepEqual(res['so far'], [w('One'), c('Answer one'), w('Three'), w('Half'), c('begun')]);   // not Two: stopped before any answer
  assert.deepEqual(res.turns, ['3', '4', '5', '6', '7', '8'].flatMap((k) => [`w:${k}`, `c:r${k}`]));   // the last 12
  assert.deepEqual(res.off, [{ on: false, message: null }, [], []]);
  assert.deepEqual(res['on again'], []);
  assert.deepEqual(res.chars, [8000, ['cb', 'wc', 'cc', 'wd', 'cd']]);
  assert.deepEqual(res['one long'], [1, 8000, 'END']);
  assert.equal(res.kept, 8000);
  assert.deepEqual(res['left on'], [false, [], []]);
  assert.equal(res.Hermes, 1);   // only what he said to JARVIS
});

test('jarvis gui: #321 Crumpet\'s switch is told to a screen that opens later, through the real socket', { skip: SCREEN_SKIP }, () => {
  const res = runPythonTest(`
${RELAY_321}
from starlette.testclient import TestClient
async def main(d):
    hub, up, a, b, web = build(d)
    async def joined(*x): return None
    hub.ensure_upstream = joined
    hub.crumpet.on = True
    def look():
        with TestClient(web._transport.app).websocket_connect("/api/ws") as ws:
            ws.send_json({"id": 1, "method": "crumpet.nonsense"})   # answered too, so this never waits for ever
            return ws.receive_json().get("params") or {"type": "not told", "payload": None}
    p = await asyncio.to_thread(look); hub.upstream_task.cancel()
    return [p["type"], p["payload"]]
run(main)
`);
  assert.deepEqual(res, ['crumpet.state', { on: true, waiting: false }]);
});

const crumpets321 = (page) => page.$('threadWrap').children.filter((c) => /msg-crumpet/.test(c.className)).map((c) => c.textContent);
const toHermes321 = (page) => page.calls.filter(([m]) => /prompt|interrupt/.test(m)).map(([m, , t]) => [m, t]);

test('jarvis gui: #321 Crumpet: the screen always says who he is talking to, and his words go only there', async () => {
  const page = await openPage393({ sound: madeUpSound() });
  const pill = page.$('btnCrumpet'), looks = () => [pill.hidden, pill.attrs['aria-checked'], pill.textContent, page.$('typeInput').placeholder, page.label()];
  assert.equal(pill.hidden, true);   // no key, no switch
  page.event('crumpet.state', { on: false, waiting: false });
  assert.deepEqual(looks(), [false, 'false', 'Talk to Crumpet: off', 'Message JARVIS…', 'Ready · tap Talk or type below']);
  await pill.onclick();
  assert.deepEqual(page.calls.at(-1)[0], 'crumpet.switch');
  assert.equal(pill.attrs['aria-checked'], 'false');   // the server says when it's on
  page.event('crumpet.state', { on: true, waiting: false });
  assert.deepEqual(looks(), [false, 'true', 'Talk to Crumpet: on', 'Message Crumpet…', 'Ready for Crumpet · tap Talk or type below']);

  for (const text of ['Hello there', 'check', '/check on', '/model gemini']) await page.say(text);
  assert.deepEqual(page.calls.filter(([m]) => m === 'crumpet.ask').map((c) => c[2]), ['Hello there', 'check', '/check on', '/model gemini']);
  assert.deepEqual(toHermes321(page), []);
  assert.equal(page.label(), 'Waiting for Crumpet…');
  page.event('crumpet.state', { on: true, waiting: true });
  page.event('crumpet.reply', { text: '<img src=x onerror=alert(1)> **hi**', speak: false });
  page.event('crumpet.state', { on: true, waiting: false });
  const shown = page.$('threadWrap').children.at(-1);
  assert.match(shown.innerHTML, /msg-who">Crumpet<.*&lt;img src=x/);
  assert.doesNotMatch(shown.innerHTML, /<img/);
  assert.match(page.label(), /^Ready for Crumpet/);
  page.event('crumpet.said', { text: '<i>From the phone</i>' });
  assert.match(page.$('threadWrap').children.at(-1).innerHTML, /&lt;i&gt;From the phone/);

  page.event('crumpet.state', { on: false, waiting: false });
  await page.say('Now JARVIS');
  assert.deepEqual(toHermes321(page), [['prompt.submit', 'Now JARVIS']]);
  page.event('crumpet.state', { gone: true });
  assert.equal(pill.hidden, true);

  const older = await openPage393();   // from an older chat: it isn't carried on
  older.event('crumpet.state', { on: true, waiting: false });
  await older.open('garden'); await older.say('For Crumpet');
  assert.equal(older.$('chatBar').hidden, true);
  assert.match(older.thread(), /Question today.*For Crumpet/);
  assert.equal(older.calls.some(([m, , x]) => m === 'session.resume' && x === true), false);
});

test('jarvis gui: #321 Crumpet: refused words go back in the box and never on to JARVIS', async () => {
  for (const message of ['The Crumpet switch is off.', "Crumpet isn't connected just now."]) {
    const page = await openPage393({ rpc: (m) => m.method === 'crumpet.ask' && { error: { code: 4090, message } } || undefined });
    page.event('crumpet.state', { on: true, waiting: false });
    await page.say('My words');
    assert.equal(page.$('typeInput').value, 'My words');
    assert.ok(page.thread().includes(`Not sent. ${message}`), page.thread());
    assert.match(page.label(), /^Ready for Crumpet/);
    assert.doesNotMatch(page.thread(), /My words/);
    assert.deepEqual(toHermes321(page), []);
  }
  const busy = await openPage393({ rpc: (m) => m.method === 'crumpet.switch' && { error: { code: 4090, message: 'JARVIS is still answering.' } } || undefined });
  busy.event('crumpet.state', { on: false, waiting: false });
  await busy.$('btnCrumpet').onclick();
  assert.match(busy.thread(), /JARVIS is still answering\./);
  assert.equal(busy.$('btnCrumpet').attrs['aria-checked'], 'false');
});

test('jarvis gui: #321 Crumpet: spoken words go to whoever Talk was pressed for, or back in the box', async () => {
  let mic; globalThis.MediaRecorder = class { constructor() { mic = this; this.state = 'recording'; } start() {} stop() { this.state = 'inactive'; this.done = this.onstop(); } };
  try {
    for (const [before, after] of [[true, true], [true, false], [false, true]]) {
      const sound = madeUpSound(); sound.navigator.mediaDevices = { getUserMedia: async () => ({ getTracks: () => [] }) };
      const page = await openPage393({ sound, heard: 'Spoken words' });
      page.event('crumpet.state', { on: before, waiting: false });
      await page.$('btnTalkStop').onclick();
      assert.equal(page.label(), before ? 'Listening for Crumpet… speak naturally' : 'Listening… speak naturally');
      page.event('crumpet.state', { on: after, waiting: false });
      await page.$('btnTalkStop').onclick(); await mic.done; await page.wait();
      assert.deepEqual(toHermes321(page), []);
      assert.deepEqual(page.calls.filter(([m]) => m === 'crumpet.ask').map((c) => c[2]), before && after ? ['Spoken words'] : []);
      assert.equal(page.$('typeInput').value, before && after ? '' : 'Spoken words');
      if (before !== after) assert.match(page.thread(), /switch went (on|off) while you were talking/);
    }
    for (const spoken of [true, false]) {   // refused: he may not be looking, so he hears it if he spoke
      const sound = madeUpSound(); sound.navigator.mediaDevices = { getUserMedia: async () => ({ getTracks: () => [] }) };
      const page = await openPage393({ sound, heard: 'Spoken words', rpc: (m) => m.method === 'crumpet.ask' && { error: { code: 4090, message: "Crumpet isn't connected just now." } } || undefined });
      page.event('crumpet.state', { on: true, waiting: false });
      if (spoken) { await page.$('btnTalkStop').onclick(); await page.$('btnTalkStop').onclick(); await mic.done; } else await page.say('Typed words');
      await later(250);
      assert.deepEqual(sound.asked, spoken ? ["That didn't go to Crumpet. Your words are in the box."] : []);
      assert.match(page.thread(), /Not sent\. Crumpet isn't connected just now\./);
      assert.match(page.label(), /^Ready for Crumpet/);
    }
  } finally { delete globalThis.MediaRecorder; }
});

test('jarvis gui: #321 Crumpet: its lines are said in order without overlap, and Stop ends sound and waiting without telling JARVIS', async () => {
  const PASSED = "I've passed that to Crumpet.";
  const open = async (opts) => {
    const sound = madeUpSound(), page = await openPage393({ sound }); page.sound = sound;
    page.event('crumpet.state', { on: true, waiting: false }); await page.say('Hello');
    page.event('crumpet.state', { on: true, waiting: true });
    await later(100); assert.deepEqual(sound.asked, [PASSED]);   // that line is over before the answer comes
    sound.asked.length = sound.played.length = sound.cut.length = 0; Object.assign(sound, opts);
    page.line = (text, done = true, speak = true) => { page.event('crumpet.reply', { text, speak }); page.event('crumpet.state', { on: true, waiting: !done }); };
    return page;
  };
  const order = (p) => p.sound.played.filter((t, i, all) => t !== all[i - 1]);
  const page = await open();
  page.line('One.', false); page.line('Two.', false); page.line('Three.');
  await later(20);
  assert.equal(page.label(), 'Speaking for Crumpet');
  assert.deepEqual(order(page), ['One.']);   // the next is not even asked for yet
  await later(450);
  assert.deepEqual(order(page), ['One.', 'Two.', 'Three.']);
  assert.deepEqual(page.sound.cut, []);
  assert.match(page.label(), /^Ready for Crumpet/);
  assert.deepEqual(crumpets321(page), ['Crumpet One.', 'Crumpet Two.', 'Crumpet Three.']);

  const slow = await open({ voice: 'in two goes' });   // a pause inside a line isn't its end
  slow.line('One.', false); await later(20); slow.line('Two.');
  await later(700);
  assert.deepEqual(slow.sound.played, ['One.', 'One.', 'Two.', 'Two.']);
  assert.deepEqual(slow.sound.cut, []);

  const gap = await open();   // between lines it's waiting again
  gap.line('One.', false); await later(200);
  assert.equal(gap.label(), 'Waiting for Crumpet…');
  gap.line('Two.'); await later(200);
  assert.match(gap.label(), /^Ready for Crumpet/);

  const quiet = await open({ voice: '502' });   // no voice: the words are still there, and the next line isn't stuck
  quiet.line('One.', false); quiet.line('Two.'); await later(200);
  assert.deepEqual(quiet.sound.asked, ['One.', 'Two.']);
  assert.match(quiet.label(), /^Ready for Crumpet/);

  const other = await open(); other.line('One.', true, false); await later(100);
  assert.deepEqual([other.sound.asked, crumpets321(other)], [[], ['Crumpet One.']]);   // said on the device that asked only

  const waiting = await open();   // Stop while waiting
  await waiting.$('btnTalkStop').onclick();
  waiting.line('Late.', true); await later(50);
  assert.deepEqual([waiting.calls.at(-1)[0], waiting.sound.asked, crumpets321(waiting), toHermes321(waiting)], ['crumpet.stop', [], [], []]);
  assert.match(waiting.label(), /^Stopped/);

  const talking = await open({ voice: 'long' });   // Stop in the middle of the first of two lines
  talking.line('One.', false); talking.line('Two.'); await later(20);
  await talking.$('btnTalkStop').onclick(); await later(100);
  assert.deepEqual([talking.sound.asked, talking.sound.cut], [['One.'], ['One.']]);
  assert.deepEqual(toHermes321(talking), []);
  assert.match(talking.label(), /^Stopped/);

  for (const [state, label] of [[{ on: true, waiting: false, stopped: true }, /^Stopped/], [{ on: false, waiting: false }, /^Ready · tap/]]) {
    const p = await open({ voice: 'long' });   // stopped, or switched off, on another device
    p.line('One.', false); await later(20); p.event('crumpet.state', state); await later(50);
    assert.deepEqual(p.sound.cut, ['One.']);
    assert.match(p.label(), label);
  }
  const silent = await open();
  silent.event('crumpet.state', { on: true, waiting: false, note: "Crumpet hasn't answered." });
  assert.match(silent.thread(), /Crumpet hasn't answered\./);
  assert.match(silent.label(), /^Ready for Crumpet/);
});

test('jarvis gui: #321 Crumpet: an answer that comes while the page is away is kept for that page, and only that one', { skip: SCREEN_SKIP }, () => {
  const res = runPythonTest(`
${RELAY_321}
async def main(d):
    hub, up, a, b, web = build(d); out = {}; i = iter(range(1, 999)); c = hub.crumpet
    async def ask(page, name): await call(hub, page, next(i), "crumpet.ask", text="Hello", page=name); return (await nxt(web))["message"]["id"]
    async def back(name, have=0):   # a new connection says who it is
        p = Page(); hub.clients.add(p); await call(hub, p, next(i), "crumpet.here", page=name, have=have); return p
    async def missed(name, have=0): p = await back(name, have); hub.clients.discard(p); return [r["text"] for r in got(p, "reply")]
    await call(hub, a, next(i), "crumpet.switch", on=True); await nxt(web)
    out["nobody asked"] = [await missed(""), await missed("one")]
    n = await ask(a, "one"); await hub.remove_client(a)
    out["away"] = [await say(web, n, "One.", done=False), got(a, "reply"), got(b, "reply")]
    p = await back("one"); out["back"] = got(p, "reply")
    await say(web, n, "Two.", done=False); out["the rest"] = [got(p, "reply")[1:], got(b, "reply")[1:]]
    q = await back("one", c.last_line)   # the old connection still looks open, as a sleeping phone's does
    await say(web, n, "Three."); out["moved"] = [got(q, "reply"), got(p, "reply")[2:]]
    first = c.lines[0]["n"]; out["after the end"] = [await missed("one"), await missed("one", first), await missed("one", c.last_line)]
    out["others"] = [await missed("two"), await missed(""), await missed(None), await missed("one", None), await missed("one", "0")]
    n = await ask(q, "three"); out["newer words"] = [await missed("one"), await missed("three")]
    for k in range(25): await say(web, n, str(k), done=False)
    out["bounded"] = await missed("three")
    await call(hub, q, next(i), "crumpet.stop"); out["stopped"] = await missed("three")
    n = await ask(q, ""); await say(web, n, "Unnamed."); out["unnamed"] = await missed("")
    n = await ask(q, "four"); await say(web, n, "Four."); out["four"] = await missed("four")
    c.seen = float("-inf"); await call(hub, q, next(i), "crumpet.ask", text="refused", page="five"); out["refused"] = [await missed("four"), await missed("five")]   # the last answer is still kept
    await nxt(web); n = await ask(q, "six"); await say(web, n, "Six."); await call(hub, q, next(i), "crumpet.switch", on=False); out["off"] = await missed("six")
    out["Hermes"] = len(up.calls); hub.upstream_task.cancel()
    return out
run(main)
`);
  const line = (text, speak, late) => ({ text, speak, ...(late ? { late } : {}) });
  assert.deepEqual(res['nobody asked'], [[], []]);
  assert.deepEqual(res.away, [200, [], [line('One.', false)]]);
  assert.deepEqual(res.back, [line('One.', true, true)]);
  assert.deepEqual(res['the rest'], [[line('Two.', true)], [line('Two.', false)]]);
  assert.deepEqual(res.moved, [[line('Three.', true)], [line('Three.', false)]]);
  assert.deepEqual(res['after the end'], [['One.', 'Two.', 'Three.'], ['Two.', 'Three.'], []]);
  assert.deepEqual(res.others, [[], [], [], [], []]);
  assert.deepEqual(res['newer words'], [[], []]);
  assert.deepEqual(res.unnamed, []);   // a page from before this has no name, so nobody can claim its answer
  assert.deepEqual(res.bounded, Array.from({ length: 20 }, (_, k) => String(k + 5)));
  assert.deepEqual([res.stopped, res.four, res.refused, res.off, res.Hermes], [[], ['Four.'], [['Four.'], []], [], 0]);
});

test('jarvis gui: #321 Crumpet: a page whose connection drops during the wait asks for what it missed, and says it once', async () => {
  globalThis.MediaRecorder = class { state = 'recording'; start() {} stop() {} };
  const kept = {}; globalThis.sessionStorage = { getItem: (k) => kept[k] ?? null, setItem: (k, v) => { kept[k] = v; } };
  try {
    const open = async () => {
      const here = [], asks = [], sound = madeUpSound();
      const page = await openPage393({ sound, rpc: (m) => { if (m.method === 'crumpet.here') here.push(m.params); if (m.method === 'crumpet.ask') asks.push(m.params); } });
      return Object.assign(page, { here, asks, sound });
    };
    const back = async (p, waiting) => { p.drop(); await later(1100); p.event('crumpet.state', { on: true, waiting }); };
    const late = (p, text, n) => p.event('crumpet.reply', { text, n, speak: true, late: true });
    const page = await open(); page.event('crumpet.state', { on: true, waiting: false });
    assert.deepEqual(page.here, []);   // it has asked nothing
    await page.say('Hello'); await later(150);
    const { page: name } = page.asks[0]; assert.ok(name);
    await back(page, false);   // it was answered meanwhile
    assert.deepEqual(page.here, [{ page: name, have: 0 }]);
    page.sound.asked.length = 0;
    late(page, 'One.', 5); late(page, 'Two.', 6); late(page, 'One.', 5); await later(400);
    assert.deepEqual(page.sound.asked, ['One.', 'Two.']);
    assert.deepEqual(crumpets321(page), ['Crumpet One.', 'Crumpet Two.']);
    assert.match(page.label(), /^Ready for Crumpet/);
    await back(page, false);
    assert.deepEqual(page.here[1], { page: name, have: 6 });
    page.sound.asked.length = 0; page.sound.navigator.mediaDevices = { getUserMedia: async () => ({ getTracks: () => [] }) };
    await page.$('btnTalkStop').onclick(); late(page, 'Three.', 7); await later(150);   // he is talking: shown, not said over him
    assert.deepEqual([page.sound.asked, crumpets321(page).at(-1)], [[], 'Crumpet Three.']);
    assert.match(page.label(), /^Listening for Crumpet/);

    const fresh = await open();   // the phone threw the page away: the same name, still nothing twice
    assert.deepEqual(fresh.here, [{ page: name, have: 7 }]);
    assert.doesNotMatch(JSON.stringify(kept), /Hello|One|Two/);   // no words are left in the browser

    fresh.event('crumpet.state', { on: true, waiting: false }); await fresh.say('Again'); fresh.event('crumpet.state', { on: true, waiting: true }); await later(150);
    assert.notEqual(fresh.asks[0].page, name);
    fresh.sound.asked.length = 0;
    await fresh.$('btnTalkStop').onclick();   // Stop: nothing late is wanted, even if the server never heard it
    late(fresh, 'Late.', 9); await later(150);
    assert.deepEqual([fresh.sound.asked, crumpets321(fresh)], [[], []]);
    await back(fresh, false); assert.equal(fresh.here.length, 1);
  } finally { delete globalThis.sessionStorage; delete globalThis.MediaRecorder; }
});

test('jarvis gui: #321 Crumpet: he hears that his words were passed on, once, and never over the answer or after Stop', async () => {
  const PASSED = "I've passed that to Crumpet.";
  const open = async (opts, rpc) => {
    const sound = madeUpSound(opts), page = await openPage393({ sound, rpc }); page.sound = sound;
    page.event('crumpet.state', { on: true, waiting: false });
    page.ask = async (text) => { page.$('typeInput').value = text; page.$('typeForm').onsubmit({ preventDefault() {} }); await later(5); };
    page.reply = (text) => { page.event('crumpet.reply', { text, speak: true }); page.event('crumpet.state', { on: true, waiting: false }); };
    return page;
  };
  const order = (p) => p.sound.played.filter((t, i, all) => t !== all[i - 1]);

  const page = await open(); await page.ask('Hello'); await later(150);
  assert.deepEqual(order(page), [PASSED]);
  assert.equal(page.label(), 'Waiting for Crumpet…');   // it's still waiting while that is said, and after
  assert.doesNotMatch(page.thread(), /passed that/);
  page.reply('One.'); await later(150);
  assert.deepEqual(order(page), [PASSED, 'One.']);
  assert.match(page.label(), /^Ready for Crumpet/);

  const over = await open(); await over.ask('Hello'); await later(20);   // the answer comes while it's being said
  assert.deepEqual(order(over), [PASSED]);
  over.reply('One.'); await later(200);
  assert.deepEqual([order(over), over.sound.cut], [[PASSED, 'One.'], []]);
  const at = over.sound.starts.map(([, t]) => t);
  assert.ok(at[2] >= at[1] + 0.25, JSON.stringify(at));

  const quick = await open({ voice: 'silent' }); await quick.ask('Hello'); await later(20);   // the answer comes before it could be heard
  quick.sound.voice = 'on'; quick.reply('One.'); await later(200);
  assert.deepEqual(order(quick), ['One.']);

  const stopped = await open({ voice: 'long' }); await stopped.ask('Hello'); await later(20);   // Stop while it's being said
  await stopped.$('btnTalkStop').onclick(); await later(50);
  assert.deepEqual(stopped.sound.cut, [PASSED]);
  assert.match(stopped.label(), /^Stopped/);

  // Stop before the server has taken the words, and an answer that overtakes the "taken"
  for (const [what, asked] of [['stop', []], ['answer', ['One.']]]) {
    const p = await open();
    p.$('typeInput').value = 'Hello'; p.$('typeForm').onsubmit({ preventDefault() {} });
    if (what === 'stop') await p.$('btnTalkStop').onclick(); else p.reply('One.');
    await later(100);
    assert.deepEqual(p.sound.asked, asked, what);
  }
  const no = await open({}, (m) => m.method === 'crumpet.ask' ? { error: { code: 4090, message: "Crumpet isn't connected just now." } } : undefined);
  await no.ask('Hello'); await later(100);
  assert.deepEqual(no.sound.asked, []);   // it wasn't passed on
  const other = await open(); other.event('crumpet.said', { text: 'Hello' }); other.event('crumpet.state', { on: true, waiting: true }); await later(100);
  assert.deepEqual(other.sound.asked, []);   // only where he asked
});

test('jarvis gui: #321 Gemini signed out: the chat moves to Claude once, says so, and asks the same question', { skip: SCREEN_SKIP }, () => {
  const res = runPythonTest(`
import asyncio, json, sqlite3, sys, tempfile
from pathlib import Path
sys.path.insert(0, "jarvis")
from gui.server import _SharedScreenHub, _read_shared_thread
OUT = {"layer": "auth", "code": "auth_permanent", "retryable": False, "provider": "google-ai-ultra", "auth_kind": "oauth"}
class Page:
    def __init__(self): self.sent = []
    async def send_text(self, t): self.sent.append(json.loads(t))
class Hermes:
    close_code = None
    def __init__(self, busy=0, refuse=False, slow=0, wrong=False):
        self.q, self.calls, self.busy, self.refuse, self.slow, self.wrong = asyncio.Queue(), [], busy, refuse, slow, wrong
    def __aiter__(self): return self
    async def __anext__(self): return json.dumps(await self.q.get())
    async def close(self): self.close_code = 1000
    async def send(self, t):
        m = json.loads(t); p = m["params"]
        self.calls.append([m["method"], p.get("value") or p.get("text") or ""])
        reply = {"result": {}}
        if m["method"] == "config.set":
            await asyncio.sleep(self.slow)
            self.busy -= 1
            reply = {"error": {"code": 1, "message": "busy"}} if self.busy >= 0 or self.refuse else {"result": {"key": "model", "value": "other" if self.wrong else "claude-sonnet-5-5", "confirm_required": False}}
        await self.q.put({"jsonrpc": "2.0", "id": m["id"], **reply})
async def case(fault=OUT, asks=("What is due?",), then=(), early=False, begun=False, stop=False, leave=False, second=None, **kw):
    hub, page, other, up = _SharedScreenHub("ws://x", "http://x"), Page(), Page(), Hermes(**kw)
    hub.clients.update({page, other}); hub.upstream = up; hub.live_session_id = "s1"
    task = asyncio.create_task(hub._read_upstream_loop(up))
    async def event(kind, payload):
        await up.q.put({"jsonrpc": "2.0", "method": "event", "params": {"type": kind, "session_id": "s1", "payload": payload}}); await asyncio.sleep(0.03)
    failed = {"text": "The model provider rejected the API key", "status": "error", "error": "invalid_grant", "error_surface": fault}
    for i, a in enumerate(asks):
        await hub.handle_client_text(page, json.dumps({"id": i, "method": "prompt.submit", "params": {"text": a}})); await asyncio.sleep(0.02)
    if early: await event("error", {"message": "Hermes could not start", "error_surface": fault})
    if begun: await event("message.start", {}); await event("message.delta", {"text": "Gemini: Well"})
    if leave: await hub.remove_client(page); await hub.remove_client(other)
    if asks or not early: await event("message.complete", failed)
    if stop: await hub.handle_client_text(page, json.dumps({"id": 9, "method": "session.interrupt", "params": {}}))
    if second: await hub.handle_client_text(page, json.dumps({"id": 8, "method": "prompt.submit", "params": {"text": second}}))
    if hub.moving: await asyncio.wait([hub.moving], timeout=8)
    await asyncio.sleep(0.05)
    for kind, payload in then: await event(kind, failed if payload is None else payload)
    seen = lambda p: [[m["params"]["type"], m["params"]["payload"].get("text", m["params"]["payload"].get("message")), m["params"]["payload"].get("speak")] for m in p.sent if m.get("method") == "event" and m["params"]["type"] not in ("message.start", "message.delta", "user.message")]
    out = {"calls": up.calls, "page": seen(page), "other": seen(other), "busy": hub.turn_in_flight, "open": hub.upstream is not None, "kept": [e["type"] for e in hub.recent_events]}
    task.cancel()
    return out
MARK = ("user", "[System: The active model for this chat has changed to claude-sonnet-5-5 via provider x.]")
FAILED = ("assistant", "Your request was not processed. Send it again if you still want me to carry it out.")   # both as Hermes saved them after a real 401
async def run():
    done = [("message.start", {}), ("message.complete", {"text": "Claude: Two."})]
    r = {
        "live": await case(begun=True, then=done), "cold": await case(early=True, then=done), "finishing": await case(busy=2),
        "again": await case(then=[("message.complete", None)]), "stop": await case(slow=0.2, stop=True), "refused": await case(refuse=True), "wrong": await case(wrong=True),
        "left": await case(leave=True), "two": await case(asks=("One?", "Two?")), "second": await case(slow=0.2, second="And tomorrow?"),
        "opening": await case(asks=(), early=True),
        "others": [await case(fault=f) for f in ({**OUT, "layer": "rate_limit"}, {**OUT, "provider": "claude-subscription-directsdk-experimental"}, None)],
    }
    with tempfile.TemporaryDirectory() as d:
        conn = sqlite3.connect(Path(d) / "state.db")
        conn.execute("CREATE TABLE sessions (id TEXT, model TEXT, title TEXT, started_at REAL)")
        conn.execute("CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, tool_name TEXT, timestamp REAL, token_count INTEGER, active INTEGER, compacted INTEGER, _compressed_summary TEXT)")
        conn.execute("INSERT INTO sessions VALUES ('s1', 'x', 'Test', 1.0)")
        for i, (role, text) in enumerate([("user", "q"), MARK, ("user", "q"), ("assistant", "Claude: a"), ("user", "r"), FAILED, MARK, ("user", "r"), ("assistant", "Claude: b"), ("user", "t"), FAILED, ("user", "t"), ("user", "t"), MARK, ("user", "u")]):
            conn.execute("INSERT INTO messages(session_id, role, content, timestamp, active, compacted) VALUES ('s1', ?, ?, ?, 1, 0)", (role, text, float(i)))
        conn.commit(); conn.close()
        r["reloaded"] = [m["text"] for m in _read_shared_thread(Path(d))["messages"]]
    print(json.dumps(r))
asyncio.run(run())
`);
  const TO = ['config.set', 'claude-sonnet-5-5 --provider claude-subscription-directsdk-experimental --session'], ASK = ['prompt.submit', 'What is due?'];
  const LINE = "Gemini's sign-in has run out, so I'm on Claude.", MOVED = ['jarvis.moved', LINE, null], SAID = ['jarvis.aside', LINE, null];
  const NOT = ['turn.error', "Gemini's sign-in has run out, and I couldn't move to Claude just now. Please ask me again.", null];
  for (const how of ['live', 'cold']) {
    assert.deepEqual(res[how].calls, [ASK, TO, ASK], how);
    assert.deepEqual(res[how].page.filter((e) => e[1] !== 'Well'), [MOVED, SAID, ['message.complete', 'Claude: Two.', true]], how);   // no error, and none of Hermes's own words
    assert.deepEqual(res[how].other, [MOVED, ['message.complete', 'Claude: Two.', false]], how);   // shown everywhere, said only where he asked
    assert.equal(res[how].busy, false);
  }
  assert.deepEqual(res.finishing.calls, [ASK, TO, TO, TO, ASK]);
  assert.deepEqual([res.again.calls, res.again.page.at(-1), res.again.busy], [[ASK, TO, ASK], NOT, false]);   // once for each question
  assert.deepEqual([res.stop.calls, res.stop.page.at(-1), res.stop.busy], [[ASK, TO, ['session.interrupt', '']], ['message.complete', '', false], false]);
  for (const how of ['refused', 'wrong']) assert.deepEqual([res[how].calls, res[how].page, res[how].busy], [[ASK, TO, TO, TO, TO], [NOT], false], how);
  assert.deepEqual([res.left.calls, res.left.open, res.left.kept.at(-1)], [[ASK, TO, ASK], true, 'jarvis.moved']);   // the phone slept: it's all there when it wakes
  assert.deepEqual(res.two.calls.slice(2), [TO, ['prompt.submit', 'One?\n\nTwo?']]);
  assert.deepEqual(res.second.calls, [ASK, TO, ASK, ['prompt.submit', 'And tomorrow?']]);
  assert.deepEqual([res.opening.calls, res.opening.page], [[], [['error', "Gemini's sign-in has run out. Ask me anything and I'll answer on Claude.", null]]]);
  for (const o of res.others) assert.deepEqual([o.calls, o.page.map((e) => e[0])], [[ASK], ['message.complete']]);
  const FAILED = 'Your request was not processed. Send it again if you still want me to carry it out.';
  assert.deepEqual(res.reloaded, ['q', 'Claude: a', 'r', 'Claude: b', 't', FAILED, 't', 't', 'u']);   // what he asked twice himself stays
});

test('jarvis gui: #321 the "shortened" line sits just above what JARVIS still has in full, after a brain change too', { skip: SCREEN_SKIP }, () => {
  const res = runPythonTest(`
import json, sqlite3, sys, tempfile
from pathlib import Path
sys.path.insert(0, "jarvis")
from gui.server import _read_shared_thread
MARK = ("user", "[System: The active model for this chat has changed to claude-sonnet-5-5 via provider x.]")
FAILED = ("assistant", "Your request was not processed. Send it again if you still want me to carry it out.")
U, A = (lambda t: ("user", t)), (lambda t: ("assistant", "Claude: " + t))
def shown(rows, live, uids):   # as Hermes shortens: what was said is archived, then its summary, then the kept messages again with their old times
    with tempfile.TemporaryDirectory() as d:
        c = sqlite3.connect(Path(d) / "state.db")
        c.execute("CREATE TABLE sessions (id TEXT, model TEXT, title TEXT, started_at REAL)")
        c.execute("CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, tool_name TEXT, timestamp REAL, token_count INTEGER, active INTEGER, compacted INTEGER, _compressed_summary INTEGER, message_uid TEXT)")
        c.execute("INSERT INTO sessions VALUES ('s1', 'x', 'Test', 1.0)")
        put = lambda i, row, act, summary=0: c.execute("INSERT INTO messages(session_id, role, content, timestamp, active, compacted, _compressed_summary, message_uid) VALUES ('s1', ?, ?, ?, ?, ?, ?, ?)", (*row, float(i), act, 1 - act, summary, f"m{i}" if uids else None))
        for i, row in enumerate(rows): put(i, row, 0)
        put(99, ("assistant", "[CONTEXT COMPACTION] So far.\\n--- END OF CONTEXT SUMMARY ---"), 1, 1)
        for i in live: put(i, rows[i], 1)
        c.commit(); c.close()
        return ["LINE" if m.get("kind") == "shorten" else m["text"].removeprefix("Claude: ") for m in _read_shared_thread(Path(d))["messages"]]
plain = [U("q"), A("a"), U("r"), A("b")]
switch = [U("q"), A("a"), MARK, U("r"), A("b")]
again = [U("q"), A("a"), U("r"), MARK, U("r"), A("b"), U("s")]
failed = [U("q"), A("a"), U("r"), FAILED, MARK, U("r"), A("b"), U("s")]
first = [U("r"), FAILED, MARK, U("r"), A("b")]
cases = {
    "plain": (plain, [2, 3]), "opening kept": (plain, [0, 3]), "all summarised": (plain, []),
    "switch summarised": (switch, [3, 4]), "switch kept": (switch, [2, 3, 4]), "opening kept, switch summarised": (switch, [0, 1, 3, 4]),
    "both askings summarised": (again, [5, 6]), "second asking kept": (again, [4, 5, 6]), "both askings kept": (again, [2, 3, 4, 5, 6]),
    "failed, both summarised": (failed, [6, 7]), "failed, second asking kept": (failed, [5, 6, 7]), "failed, all kept": (failed, [2, 3, 4, 5, 6, 7]),
    "failed, answer summarised": (failed, [7]), "failed, first thing asked": (first, [3, 4]), "failed, opening kept": (first, [0, 4]),
}
print(json.dumps({k: [" ".join(shown(rows, live, uids)) for uids in (True, False)] for k, (rows, live) in cases.items()}))
`);
  const want = {
    'plain': 'q a LINE r b', 'opening kept': 'q a r LINE b', 'all summarised': 'q a r b LINE',
    'switch summarised': 'q a LINE r b', 'switch kept': 'q a LINE r b', 'opening kept, switch summarised': 'q a r b',   // all he can see, JARVIS still has
    'both askings summarised': 'q a r LINE b s', 'second asking kept': 'q a LINE r b s', 'both askings kept': 'q a LINE r b s',
    'failed, both summarised': 'q a r LINE b s', 'failed, second asking kept': 'q a LINE r b s', 'failed, all kept': 'q a LINE r b s',
    'failed, answer summarised': 'q a r b LINE s', 'failed, first thing asked': 'r b', 'failed, opening kept': 'r b',
  };
  for (const [name, line] of Object.entries(want)) for (const i of [0, 1]) assert.equal(res[name][i], line, `${name}, ${i ? 'without' : 'with'} Hermes's message ids`);
});

test('jarvis gui: #321 Gemini signed out: the page shows and says it before the answer, however quick Claude is', async () => {
  const LINE = "Gemini's sign-in has run out, so I'm on Claude.";
  const open = async (opts) => {
    const sound = madeUpSound(opts), page = await openPage393({ sound }); page.sound = sound;
    page.$('typeInput').value = 'Hello'; page.$('typeForm').onsubmit({ preventDefault() {} }); await later(30);
    page.event('message.start'); page.event('message.delta', { text: 'Gemini: Half a thought' });
    return page;
  };
  const move = (p) => { p.event('jarvis.moved', { text: LINE }); p.event('jarvis.aside', { text: LINE, must: true }); };
  const answer = (p) => { p.event('message.start'); p.event('message.complete', { text: 'Claude: Two things.' }); };
  const order = (p) => p.sound.played.filter((t, i, all) => t !== all[i - 1]);

  const page = await open(); move(page); await later(60);
  assert.match(page.thread(), /sign-in has run out, so I'm on Claude\./);
  assert.doesNotMatch(page.thread(), /Half a thought/);
  assert.match(page.label(), /Thinking/);
  answer(page); await later(200);
  assert.deepEqual([order(page), page.sound.cut], [[LINE, 'Two things.'], []]);
  assert.match(page.thread(), /so I'm on Claude\..*Two things\./);

  const quick = await open({ voice: 'silent' }); move(quick); await later(20);   // the answer comes before any of the line could be heard
  quick.sound.voice = 'on'; answer(quick); await later(200);
  assert.deepEqual(order(quick), [`${LINE} Two things.`]);

  const early = await open({ voice: 'silent' }); move(early); await later(20);   // the same, when he starts speaking at the first sentence
  const made = early.sound.answer;   // the made-up voice is half a second long, which is short for this much
  early.sound.answer = async (...args) => { const r = await made(...args); return { ...r, headers: { get: (h) => (h === 'X-Jarvis-Spoken-Chars' ? '10' : 'false') } }; };
  early.sound.voice = 'on'; early.event('jarvis.aside', { text: 'One thing.', said: 'One thing.', start: true }); await later(60);
  early.event('message.complete', { text: 'Claude: One thing. And another.' }); await later(200);
  assert.deepEqual(order(early), [`${LINE} One thing.`, 'And another.']);

  const stopped = await open({ voice: 'long' }); move(stopped); await later(20);
  await stopped.$('btnTalkStop').onclick(); await later(50);
  assert.deepEqual(stopped.sound.cut, [LINE]);
  assert.match(stopped.label(), /^Stopped/);

  const woke = await openPage393({ sound: madeUpSound() });   // it slept through it: shown, not said
  woke.event('jarvis.moved', { text: LINE, replay: true }); await later(50);
  assert.match(woke.thread(), /so I'm on Claude/);
  assert.doesNotMatch(woke.label(), /Thinking/);
});
