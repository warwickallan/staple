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

test('jarvis-guard usage_guard: tracks JSONL + state.db, refuses paid routes and caps', () => {
  const res = runPythonTest(`
import json, sqlite3, sys, tempfile, time
from pathlib import Path
sys.path.insert(0, "jarvis/plugins/jarvis-guard")
from usage_guard import append_usage_event, combined_daily_usage, check_budget_and_route, utc_day_str

with tempfile.TemporaryDirectory() as d:
    td = Path(d)
    db = td / "state.db"
    log = td / "usage.jsonl"
    today = utc_day_str()
    append_usage_event(log, {
        "ts": time.time(), "day_utc": today, "model": "claude-sonnet-5-5",
        "input_tokens": 1000, "cache_read_tokens": 9000, "cache_write_tokens": 500, "output_tokens": 200
    })
    summary = combined_daily_usage(db, log, day=today)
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
