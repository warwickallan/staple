// Honey Badger dispatcher (FUS-76). One tick = one call (n8n "honey-badger-dispatch" every 5 min via the step runner).
// Queue: Paperclip issues assigned to the Honey Badger agent, status todo, oldest first, ONE job at a time. Per tick:
//   - a job in flight → poll the runner; when finished → hb-apply (local branch hb/FUS-<n>) → receipt comment → in_review,
//     assigned to the ticket's reviewer;
//   - no job → take the next ticket: parse its block (repo/base/scope/out_of_scope/goal/accept/reviewer; missing → one
//     "NEEDS BRIEF" comment, no job), hb-pack, POST /run. Gaming/Ollama down → 'deferred', retried next tick.
// Keys stay in their own files, named in settings.json: the Honey Badger agent key, the runner key, the receptionist key.
// Receipts are numbers and paths only. Prints ONE JSON line; exit 0 unless the tick itself broke.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { CODE, HB, JOB_RE, readKey, settings } from './hb-common.mjs';

const { api: PC, company: COMPANY, agent: AGENT } = settings.board;
const RUNNER = settings.runner.url;
const STATE = path.join(HB, 'state.json');
const FIELDS = ['repo', 'base', 'scope', 'out_of_scope', 'goal', 'accept', 'reviewer'];
const REVIEWERS = ['Travers', 'Heron', 'Keel'];   // optionally "+Veritas" (FUS-75)

const token = readKey(settings.board.keyFile);
const runnerKey = readKey(settings.runner.keyFile);
const rcptKey = readKey(settings.receptionist.keyFile);
const state = (() => { try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch { return { current: null, briefed: [], finished: [] }; } })();
const save = () => fs.writeFileSync(STATE, JSON.stringify(state, null, 1));
const done = (o) => { save(); console.log(JSON.stringify({ at: new Date().toISOString(), ...o })); process.exit(0); };
// A ticket hears about each DISTINCT problem once, not once ever (FUS-164, 10 Nov 2026). Before this, the first
// NEEDS BRIEF comment silenced every later failure for that ticket, so a pack refusal repeated invisibly on
// every tick and the ticket looked like a briefing problem for days. Keys are `<identifier>::<reason>`;
// legacy bare-identifier entries remain in state and simply never match a reason key.
const reasonKey = (ident, reason) => `${ident}::${String(reason).replace(/\s+/g, ' ').trim().slice(0, 120)}`;
const toldAlready = (ident, reason) => (state.briefed || []).includes(reasonKey(ident, reason));
const recordTold = (ident, reason) => { (state.briefed ||= []).push(reasonKey(ident, reason)); save(); };

async function pc(method, p, body) {
  const r = await fetch(PC + p, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`paperclip ${method} ${p} -> ${r.status}`);
  return r.status === 204 ? null : r.json();
}
async function comment(issue, text) {   // via the receptionist (posts as board, tagged Honey Badger); never resumes anyone
  const r = await fetch(settings.receptionist.url, { method: 'POST', headers: { 'X-Receptionist-Key': rcptKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ op: 'message', caller: 'Honey Badger', issue, text, resume: false }), signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw new Error(`receptionist -> ${r.status}`);
}
async function runner(method, p, body) {
  const r = await fetch(RUNNER + p, { method, headers: { 'X-Runner-Key': runnerKey, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(`runner ${method} ${p} -> ${r.status} ${j.error || ''}`.trim()), { status: r.status });
  return j;
}
function step(script, args) {   // hb-pack / hb-apply print one JSON line
  const r = spawnSync(process.execPath, [path.join(CODE, script), ...args], { cwd: HB, encoding: 'utf8', timeout: 280000, windowsHide: true });
  try { return JSON.parse(r.stdout.trim().split(/\r?\n/).pop()); } catch { return { ok: false, error: `${script} exit ${r.status}: ${(r.stderr || '').slice(-200)}` }; }
}
export function parseBlock(desc) {   // `key: value` lines at the top of the description (FUS-75 "Ticket block")
  const t = {};
  for (const line of String(desc || '').split(/\r?\n/)) {
    const m = line.match(/^\s*[`*]*([a-z_]+)[`*]*\s*:\s*(.+?)\s*$/);
    if (m && FIELDS.includes(m[1]) && !(m[1] in t)) t[m[1]] = m[2].replace(/^`|`$/g, '');
  }
  return t;
}
const fmtTests = (t) => (t ? `${t.pass} pass / ${t.fail} fail` : 'n/a');

// ---- a job in flight ----
if (state.current) {
  const c = state.current;
  let st;
  try { st = await runner('GET', `/status/${c.job}`); } catch (e) { done({ phase: 'running', job: c.job, issue: c.identifier, note: `status unavailable: ${e.message}` }); }
  if (!['done', 'failed', 'timeout'].includes(st.state)) done({ phase: 'running', job: c.job, issue: c.identifier, runner_state: st.state });
  const a = step('hb-apply.mjs', ['--job', c.job]);
  const lines = [`**Honey Badger receipt** (${c.job}, runner: ${st.state})`,
    a.ok ? `Branch **${a.branch}** (${a.commit}), local, not pushed: review before merge.` : `No branch: ${a.error}${a.outside ? ` (${a.outside.join(', ')})` : ''}`,
    `Base: ${c.repo} ${c.base} @ ${a.base_commit || '?'}. Changed: ${(a.changed || []).join(', ') || 'none'}.`,
    `Diffstat: ${(a.diffstat || '').split('\n').pop().trim() || `${a.files_changed ?? '?'} files, +${a.insertions ?? '?'}/-${a.deletions ?? '?'}`}.`,
    `Tests before: ${fmtTests(a.tests_before)}; after: ${fmtTests(a.tests_after)}${a.accept_exit !== undefined ? ` (accept exit ${a.accept_exit})` : ''}. Duration ${a.duration_s ?? '?'} s, model ${a.model || '?'}.`,
    `**Accept gate: ${a.accept_gate || 'NO TEST EVIDENCE'}** (needs test counts with tests run > 0 and 0 failing; an exit code alone never passes).`,
    `Accept command (run it on the branch to review): \`${c.accept}\`. Reviewer: ${c.reviewer}.`];
  // the receipt is posted ONCE (remembered in state); only a failed post is retried next tick
  if (!c.receipt_posted) {
    try { await comment(c.identifier, lines.join('\n')); } catch (e) { done({ phase: 'receipt_failed', job: c.job, issue: c.identifier, error: e.message }); }
    c.receipt_posted = true; save();
  }
  // status hand-off is best effort: a refusal is reported (and alerted by the flow), never retried into duplicate receipts
  let status_error = null;
  try {
    const rev = (await pc('GET', `/companies/${COMPANY}/agents`)).find((x) => x.name === c.reviewer.replace(/\s*\+.*$/, ''));
    const ok = a.ok && a.accept_gate === 'PASS';
    await pc('PATCH', `/issues/${c.issue_id}`, ok && rev ? { status: 'in_review', assigneeAgentId: rev.id } : { status: 'blocked' });
  } catch (e) { status_error = e.message; }
  state.finished.push({ issue: c.identifier, job: c.job, ok: !!a.ok, at: new Date().toISOString(), ...(status_error ? { status_error } : {}) });
  state.current = null;
  done({ phase: 'receipt_posted', job: c.job, issue: c.identifier, branch: a.branch || null, ok: !!a.ok, tests_after: a.tests_after || null,
    failed_step: a.failed_step ?? null, exit_code: a.exit_code ?? null, status_error });
}

// ---- next ticket ----
const all = await pc('GET', `/companies/${COMPANY}/issues?status=todo`);
const queue = (Array.isArray(all) ? all : all.issues || []).filter((i) => i.assigneeAgentId === AGENT)
  .filter((i) => !state.finished.some((f) => f.issue === i.identifier)).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
for (const i of queue) {
  // explicit hold (state.hold): a ticket parked pending an approval is never started, whatever its fields or repo say
  if ((state.hold || []).includes(i.identifier)) continue;
  // history ticket (Bossman, 26 Oct): a ticket that was EVER done or cancelled is never re-dispatched, even if a comment reopened it.
  // It is parked in state.hold. If its activity can't be read, skip this tick (fail safe, never start blind).
  let everClosed;
  try {
    const act = await pc('GET', `/issues/${i.id}/activity`);
    everClosed = (Array.isArray(act) ? act : act.activity || []).some((e) => ['done', 'cancelled'].includes(e?.details?.reopenedFrom) ||
      ['done', 'cancelled'].includes(e?.details?.changes?.status?.to));
  } catch { continue; }
  if (everClosed) { state.hold = [...new Set([...(state.hold || []), i.identifier])]; continue; }
  // The LIST endpoint truncates description at 1200 characters (measured 10 Nov: FUS-152 1200 of 3029,
  // FUS-150 1200 of 3160, FUS-147 1200 of 1577), so a ticket block that runs past 1200 chars misparses.
  // Read the single issue, which returns the description in full. Unreadable issue: skip this tick, never start blind.
  let full;
  try { full = await pc('GET', `/issues/${i.id}`); } catch { continue; }
  const t = parseBlock(full.description);
  const missing = FIELDS.filter((k) => !t[k]);
  if (!missing.length && !REVIEWERS.includes(t.reviewer.replace(/\s*\+\s*Veritas$/i, ''))) missing.push('reviewer (Travers, Heron or Keel)');
  // scope/out_of_scope are comma-separated globs (no spaces; "none" allowed for out_of_scope); accept is ONE exact command
  const globList = (v) => v.split(',').map((s) => s.trim()).every((s) => /^[\w.\/*{}-]+$/.test(s));
  if (!missing.length && !globList(t.scope)) missing.push('scope (comma-separated file globs, e.g. lib/a.mjs,lib/b/**)');
  if (!missing.length && t.out_of_scope !== 'none' && !globList(t.out_of_scope)) missing.push('out_of_scope (comma-separated globs, e.g. tests/**,fixtures/**, or none)');
  if (!missing.length && /[()]|\bmust\b/i.test(t.accept)) missing.push('accept (the exact test command only, no notes)');
  if (missing.length) {
    const reason = `brief: ${missing.join(', ')}`;
    if (!toldAlready(i.identifier, reason)) {
      await comment(i.identifier, `**Honey Badger: NEEDS BRIEF.** Missing or invalid ticket fields: ${missing.join(', ')}. Put \`key: value\` lines at the top of the description (repo, base, scope, out_of_scope, goal, accept, reviewer). No job started.`);
      recordTold(i.identifier, reason);
    }
    continue;
  }
  const n = (i.identifier.match(/FUS-(\d+)/) || [])[1];
  const pend = state.pending?.issue === i.identifier ? state.pending : null;
  const job = pend?.job || `hb-FUS-${n}-${crypto.randomBytes(2).toString('hex')}`;
  if (!JOB_RE.test(job)) continue;
  if (!pend) {
    const p = step('hb-pack.mjs', ['--job', job, '--repo', t.repo, '--base', t.base, '--scope', t.scope, '--out-of-scope', t.out_of_scope === 'none' ? '' : t.out_of_scope]);
    if (!p.ok) {
      // A pack refusal ALWAYS reports (once per distinct error), naming the offending paths: this is the
      // failure that used to be silent, and the path is the only thing that makes it actionable.
      const reason = `pack: ${p.error}${p.paths ? ` ${p.paths.join(',')}` : ''}`;
      if (!toldAlready(i.identifier, reason)) {
        await comment(i.identifier, `**Honey Badger: cannot package this ticket:** ${p.error}${p.paths ? ` — ${p.paths.join(', ')}` : ''}. No job started.`).catch(() => {});
        recordTold(i.identifier, reason);
      }
      continue;
    }
    state.pending = { issue: i.identifier, job, bundle_url: p.bundle_url };
  }
  let r;
  try {
    r = await runner('POST', '/run', { ticket: job, source: state.pending.bundle_url, branch: `hb/FUS-${n}`, prompt: t.goal,
      files: t.scope.split(',').map((s) => s.trim()), out_of_scope: t.out_of_scope === 'none' ? [] : t.out_of_scope.split(',').map((s) => s.trim()), test_cmd: t.accept });
  } catch (e) {
    const reason = `runner: ${e.message}`;
    if (!toldAlready(i.identifier, reason)) {
      await comment(i.identifier, `**Honey Badger: the runner refused or was unreachable:** ${e.message}. No job started.`).catch(() => {});
      recordTold(i.identifier, reason);
    }
    done({ phase: 'runner_unavailable', issue: i.identifier, job, error: e.message });
  }
  if (r.state === 'deferred') {
    const reason = `deferred: ${r.reason}`;
    if (!toldAlready(i.identifier, reason)) {
      await comment(i.identifier, `**Honey Badger: job deferred by the runner:** ${r.reason}. No job started.`).catch(() => {});
      recordTold(i.identifier, reason);
    }
    done({ phase: 'deferred', issue: i.identifier, job, reason: r.reason });
  }
  state.current = { issue_id: i.id, identifier: i.identifier, job, repo: t.repo, base: t.base, accept: t.accept, reviewer: t.reviewer, started_at: new Date().toISOString() };
  delete state.pending;
  await pc('PATCH', `/issues/${i.id}`, { status: 'in_progress' }).catch(() => {});
  await comment(i.identifier, `**Honey Badger:** job ${job} started (${t.repo} ${t.base}; scope ${t.scope}). Receipt follows here.`).catch(() => {});
  done({ phase: 'started', issue: i.identifier, job });
}
const held = queue.filter(i => (state.hold || []).includes(i.identifier)).map(i => i.identifier);
const phase = queue.length === 0 ? 'queue_empty' : held.length === queue.length ? 'all_queued_tickets_held' : 'no_qualifying_runnable_ticket';
done({ phase, queue: queue.length, held, runnable_after_hold: queue.length - held.length });
