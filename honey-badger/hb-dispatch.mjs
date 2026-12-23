// Honey Badger dispatcher (FUS-76, GH-350). One tick = one call (n8n "honey-badger-dispatch" every 5 min via the step runner).
// Queue: the cards given to Honey Badger, status todo, on every board in settings.json, oldest first: one queue, ONE job at a
// time. Per tick:
//   - a job in flight -> poll its runner; when finished -> hb-apply (local branch hb/<card>) -> receipt comment -> hand over;
//   - no job -> take the next card: parse its block, check it, hb-pack, POST /run. Gaming/Ollama down -> 'deferred', retried.
// A card may name its model, tool and computer. Each must be on the short list (choices.json, settings.json) and there now, or
// the card is told why and no job starts. A card that names none runs on the usual computer with the runner's own model and tool.
// A board with `reviewers` hands a passed branch to the card's reviewer. A board with `programme` (Staple) names an issue and an
// owner instead: programme.mjs must clear the issue first, and picks who checks the PR the owner opens.
// Keys stay in their own files, named in settings.json. Receipts are numbers and paths only. Prints ONE JSON line; exit 0
// unless the tick itself broke or a board didn't answer.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { CHOICES, CODE, HB, JOB_RE, computer, readKey, settings } from './hb-common.mjs';

const STATE = path.join(HB, 'state.json');
const CHOSEN = ['model', 'tool', 'where', 'issue', 'gap', 'owner', 'expect_change'];   // newer fields: read only from the block, never from the prose below it
const NEEDED = ['repo', 'base', 'scope', 'out_of_scope', 'goal', 'accept'];
const FIELDS = [...NEEDED, 'reviewer', ...CHOSEN];
const needed = (board) => [...NEEDED, ...(board.programme ? ['issue', 'owner'] : ['reviewer'])];

const boards = settings.boards.map((b) => ({ ...b, token: readKey(b.keyFile) }));
const boardOf = (ident) => boards.find((b) => String(ident).startsWith(`${b.prefix}-`));
const boardsDown = [];
const state = (() => { try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch { return { current: null, briefed: [], finished: [] }; } })();
const save = () => fs.writeFileSync(STATE, JSON.stringify(state, null, 1));
const done = (o) => { save(); console.log(JSON.stringify({ at: new Date().toISOString(), ...o, ...(boardsDown.length ? { boards_down: boardsDown } : {}) })); process.exit(boardsDown.length ? 1 : 0); };
// A ticket hears about each DISTINCT problem once, not once ever (FUS-164, 10 Nov 2026). Before this, the first
// NEEDS BRIEF comment silenced every later failure for that ticket, so a pack refusal repeated invisibly on
// every tick and the ticket looked like a briefing problem for days. Keys are `<identifier>::<reason>`;
// legacy bare-identifier entries remain in state and simply never match a reason key.
const reasonKey = (ident, reason) => `${ident}::${String(reason).replace(/\s+/g, ' ').trim().slice(0, 120)}`;
const toldAlready = (ident, reason) => (state.briefed || []).includes(reasonKey(ident, reason));
const recordTold = (ident, reason) => { (state.briefed ||= []).push(reasonKey(ident, reason)); save(); };

async function pc(board, method, p, body) {
  const r = await fetch(board.api + p, { method, headers: { Authorization: `Bearer ${board.token}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`paperclip ${method} ${p} -> ${r.status}`);
  return r.status === 204 ? null : r.json();
}
async function comment(board, { id, identifier: issue }, text) {   // via the board's receptionist if it has one; never resumes anyone
  if (!board.receptionist) return pc(board, 'POST', `/issues/${id}/comments`, { body: text });
  const r = await fetch(board.receptionist.url, { method: 'POST', headers: { 'X-Receptionist-Key': readKey(board.receptionist.keyFile), 'Content-Type': 'application/json' },
    body: JSON.stringify({ op: 'message', caller: 'Honey Badger', issue, text, resume: false }), signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw new Error(`receptionist -> ${r.status}`);
}
async function runner(where, method, p, body) {
  const at = computer(where);
  if (!at) throw new Error(`${where || 'the usual computer'} is not in settings.json`);
  const r = await fetch(at.url + p, { method, headers: { 'X-Runner-Key': readKey(at.keyFile), 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30000) });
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
  let inBlock = true;
  for (const line of String(desc || '').split(/\r?\n/)) {
    if (!line.trim() && Object.keys(t).length) inBlock = false;
    const m = line.match(/^\s*[`*]*([a-z_]+)[`*]*\s*:\s*(.+?)\s*$/);
    if (m && FIELDS.includes(m[1]) && !(m[1] in t) && (inBlock || !CHOSEN.includes(m[1]))) t[m[1]] = m[2].replace(/^`|`$/g, '');
  }
  return t;
}
// Why this card's choices can't be used now, or null. A card that names none asks nothing, so an older runner still takes it.
async function choiceProblem({ model, tool, where }) {
  const list = (names) => names.join(', ');
  if (where && !computer(where)) return `where: "${where}" is not a computer on the list (${list(Object.keys(settings.computers))})`;
  if (tool && !CHOICES.tools.includes(tool)) return `tool: "${tool}" is not on the list (${list(CHOICES.tools)})`;
  if (model && !CHOICES.models.includes(model)) return `model: "${model}" is not on the list (${list(CHOICES.models)})`;
  if (!model && !tool && !where) return null;
  const at = where || settings.computer;
  let has;
  try { has = await runner(where, 'GET', '/choices'); } catch (e) {
    return e.status === 404 ? `the runner on ${at} is too old to choose a model or tool` : `${at} is not answering, so its models and tools can't be checked`;
  }
  if (tool && !has.tools?.[tool]) return `tool: ${tool} is not ready on ${at}`;
  if (model && !Array.isArray(has.models)) return `${at} can't list its models right now`;
  if (model && !has.models.includes(model)) return `model: ${model} is not installed on ${at}`;
  return null;
}
// Staple's rules before a job starts: programme.mjs clears the issue, exactly as it does for any other builder.
function programmeProblem(board, t) {
  t.issue = t.issue.replace(/^#/, '');
  if (!/^([\w-]+(\/[\w.-]+)?#)?\d+$/.test(t.issue)) return `issue: "${t.issue}" is not an issue number`;
  const r = spawnSync(process.execPath, [path.join(board.programme, 'scripts', 'programme.mjs'), 'dispatch', t.issue, ...(t.gap ? ['--gap', t.gap] : [])],
    { cwd: board.programme, encoding: 'utf8', timeout: 120000, windowsHide: true });
  if (r.status === 0) return null;
  const said = `${r.stdout || ''}\n${r.stderr || ''}`.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(-2).join(' ');
  return `programme.mjs won't dispatch issue ${t.issue}: ${said.slice(0, 300) || `exit ${r.status}`}`;
}
const fmtTests = (t) => (t ? `${t.pass} pass / ${t.fail} fail` : 'n/a');

const agentNamed = async (board, name) => { const l = await pc(board, 'GET', `/companies/${board.company}/agents`); return (Array.isArray(l) ? l : l.agents || []).find((x) => x.name === name); };

// ---- a job in flight ----
if (state.current) {
  const c = state.current, board = boardOf(c.identifier), card = { id: c.issue_id, identifier: c.identifier };
  if (!board) throw new Error(`no board in settings.json for ${c.identifier}`);
  let st;
  try { st = await runner(c.where, 'GET', `/status/${c.job}`); } catch (e) { done({ phase: 'running', job: c.job, issue: c.identifier, note: `status unavailable: ${e.message}` }); }
  // 'aborted' (stopped on purpose) and 'unknown' (the runner restarted and lost it) are endings too: waiting on them stops the queue
  if (!['done', 'failed', 'timeout', 'aborted', 'unknown'].includes(st.state)) done({ phase: 'running', job: c.job, issue: c.identifier, runner_state: st.state });
  const a = step('hb-apply.mjs', ['--job', c.job, ...(c.where ? ['--where', c.where] : [])]);
  const passed = a.ok && a.accept_gate === 'PASS';
  const lines = [`**Honey Badger receipt** (${c.job}, runner: ${st.state})`,
    a.ok && !a.branch ? 'No branch: nothing was changed, which the ticket allows.' : a.ok ? `Branch **${a.branch}** (${a.commit}), local, not pushed: review before merge.` : `No branch: ${a.error}${a.outside ? ` (${a.outside.join(', ')})` : ''}`,
    `Base: ${c.repo} ${c.base} @ ${a.base_commit || '?'}. Changed: ${(a.changed || []).join(', ') || 'none'}.`,
    `Diffstat: ${(a.diffstat || '').split('\n').pop().trim() || `${a.files_changed ?? '?'} files, +${a.insertions ?? '?'}/-${a.deletions ?? '?'}`}.`,
    `Tests before: ${fmtTests(a.tests_before)}; after: ${fmtTests(a.tests_after)}${a.accept_exit !== undefined ? ` (accept exit ${a.accept_exit})` : ''}. Duration ${a.duration_s ?? '?'} s, model ${a.model || '?'}${a.tool ? `, tool ${a.tool}` : ''}${c.where ? `, on ${c.where}` : ''}.`,
    `**Accept gate: ${a.accept_gate || 'NO TEST EVIDENCE'}** (needs test counts with tests run > 0 and 0 failing; an exit code alone never passes).`,
    `Accept command (run it on the branch to review): \`${c.accept}\`.${board.programme ? '' : ` Reviewer: ${c.reviewer}.`}`];
  if (board.programme) lines.push(passed && a.branch
    ? `**Next, ${c.owner}:** read the branch, push it and open its PR for issue ${c.issue} with the line \`Built by: Honey Badger (${a.model || 'model unknown'}, ${a.tool || 'aider'})\`. Then run \`node scripts/programme.mjs ready <PR> --as ${c.owner}\`: it picks who checks it.`
    : `**Next, ${c.owner}:** nothing to check. ${passed ? 'Close it if that is right.' : 'Change the ticket and give it back to Honey Badger, or close it.'}`);
  // the receipt is posted ONCE (remembered in state); only a failed post is retried next tick
  if (!c.receipt_posted) {
    try { await comment(board, card, lines.join('\n')); } catch (e) { done({ phase: 'receipt_failed', job: c.job, issue: c.identifier, error: e.message }); }
    c.receipt_posted = true; save();
  }
  // status hand-off is best effort: a refusal is reported (and alerted by the flow), never retried into duplicate receipts
  let status_error = null;
  try {
    // Staple's board lets nobody move a card to review without a review to point at, so the owner gets it back to open the PR.
    const to = await agentNamed(board, board.programme ? c.owner : c.reviewer.replace(/\s*\+.*$/, ''));
    await pc(board, 'PATCH', `/issues/${c.issue_id}`, board.programme ? { status: 'todo', assigneeAgentId: to.id }
      : passed && to ? { status: 'in_review', assigneeAgentId: to.id } : { status: 'blocked' });
  } catch (e) { status_error = e.message; }
  // A finished card never runs again, except one its owner has back to change: giving it to Honey Badger again is a new job.
  if (!board.programme || passed || status_error) state.finished.push({ issue: c.identifier, job: c.job, ok: !!a.ok, at: new Date().toISOString(), ...(status_error ? { status_error } : {}) });
  state.current = null;
  done({ phase: 'receipt_posted', job: c.job, issue: c.identifier, branch: a.branch || null, ok: !!a.ok, tests_after: a.tests_after || null,
    failed_step: a.failed_step ?? null, exit_code: a.exit_code ?? null, status_error });
}

// ---- next ticket ----
// A board that doesn't answer doesn't stop the others, but the tick ends with exit 1, so the flow still raises its alert.
const all = [];
for (const board of boards) {
  try {
    const list = await pc(board, 'GET', `/companies/${board.company}/issues?status=todo`);
    all.push(...(Array.isArray(list) ? list : list.issues || []).filter((i) => i.assigneeAgentId === board.agent && boardOf(i.identifier) === board));
  } catch (e) { boardsDown.push(`${board.prefix}: ${e.message}`); }
}
const queue = all
  .filter((i) => !state.finished.some((f) => f.issue === i.identifier)).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
for (const i of queue) {
  const board = boardOf(i.identifier);
  // explicit hold (state.hold): a ticket parked pending an approval is never started, whatever its fields or repo say
  if ((state.hold || []).includes(i.identifier)) continue;
  // history ticket (26 Oct): a ticket that was EVER done or cancelled is never re-dispatched, even if a comment reopened it.
  // It is parked in state.hold. If its activity can't be read, skip this tick (fail safe, never start blind).
  let everClosed;
  try {
    const act = await pc(board, 'GET', `/issues/${i.id}/activity`);
    everClosed = (Array.isArray(act) ? act : act.activity || []).some((e) => ['done', 'cancelled'].includes(e?.details?.reopenedFrom) ||
      ['done', 'cancelled'].includes(e?.details?.changes?.status?.to));
  } catch { continue; }
  if (everClosed) { state.hold = [...new Set([...(state.hold || []), i.identifier])]; continue; }
  // The LIST endpoint truncates description at 1200 characters (measured 10 Nov: FUS-152 1200 of 3029,
  // FUS-150 1200 of 3160, FUS-147 1200 of 1577), so a ticket block that runs past 1200 chars misparses.
  // Read the single issue, which returns the description in full. Unreadable issue: skip this tick, never start blind.
  let full;
  try { full = await pc(board, 'GET', `/issues/${i.id}`); } catch { continue; }
  const t = parseBlock(full.description);
  const missing = needed(board).filter((k) => !t[k]);
  if (!missing.length && !board.programme && !board.reviewers.includes(t.reviewer.replace(/\s*\+\s*Veritas$/i, ''))) missing.push(`reviewer (${board.reviewers.join(', ')})`);
  // scope/out_of_scope are comma-separated globs (no spaces; "none" allowed for out_of_scope); accept is ONE exact command
  const globList = (v) => v.split(',').map((s) => s.trim()).every((s) => /^[\w.\/*{}-]+$/.test(s));
  if (!missing.length && !globList(t.scope)) missing.push('scope (comma-separated file globs, e.g. lib/a.mjs,lib/b/**)');
  if (!missing.length && t.out_of_scope !== 'none' && !globList(t.out_of_scope)) missing.push('out_of_scope (comma-separated globs, e.g. tests/**,fixtures/**, or none)');
  if (!missing.length && /[()]|\bmust\b/i.test(t.accept)) missing.push('accept (the exact test command only, no notes)');
  if (t.expect_change && !/^(yes|no)$/.test(t.expect_change)) missing.push('expect_change (yes or no)');
  if (missing.length) {
    const reason = `brief: ${missing.join(', ')}`;
    if (!toldAlready(i.identifier, reason)) {
      await comment(board, i, `**Honey Badger: NEEDS BRIEF.** Missing or invalid ticket fields: ${missing.join(', ')}. Put \`key: value\` lines at the top of the description (${needed(board).join(', ')}). No job started.`);
      recordTold(i.identifier, reason);
    }
    continue;
  }
  let refused = await choiceProblem(t);
  if (!refused && board.programme) {
    try { if (!(await agentNamed(board, t.owner))) refused = `owner: "${t.owner}" is not an agent on this board`; } catch { continue; }
    refused ||= programmeProblem(board, t);
  }
  if (refused) {
    const reason = `refused: ${refused}`;
    if (!toldAlready(i.identifier, reason)) {
      await comment(board, i, `**Honey Badger: refused before starting.** ${refused}. No job started.`);
      recordTold(i.identifier, reason);
    }
    continue;
  }
  const pend = state.pending?.issue === i.identifier ? state.pending : null;
  const job = pend?.job || `hb-${i.identifier}-${crypto.randomBytes(2).toString('hex')}`;
  if (!JOB_RE.test(job)) continue;
  if (!pend) {
    const p = step('hb-pack.mjs', ['--job', job, '--repo', t.repo, '--base', t.base, '--scope', t.scope, '--out-of-scope', t.out_of_scope === 'none' ? '' : t.out_of_scope]);
    if (!p.ok) {
      // A pack refusal ALWAYS reports (once per distinct error), naming the offending paths: this is the
      // failure that used to be silent, and the path is the only thing that makes it actionable.
      const reason = `pack: ${p.error}${p.paths ? ` ${p.paths.join(',')}` : ''}`;
      if (!toldAlready(i.identifier, reason)) {
        await comment(board, i, `**Honey Badger: cannot package this ticket:** ${p.error}${p.paths ? ` — ${p.paths.join(', ')}` : ''}. No job started.`).catch(() => {});
        recordTold(i.identifier, reason);
      }
      continue;
    }
    state.pending = { issue: i.identifier, job, bundle_url: p.bundle_url };
  }
  let r;
  try {
    r = await runner(t.where, 'POST', '/run', { ticket: job, source: state.pending.bundle_url, branch: `hb/${i.identifier}`, prompt: t.goal,
      files: t.scope.split(',').map((s) => s.trim()), out_of_scope: t.out_of_scope === 'none' ? [] : t.out_of_scope.split(',').map((s) => s.trim()), test_cmd: t.accept,
      ...(t.model ? { model: t.model } : {}), ...(t.tool ? { tool: t.tool } : {}), ...(t.expect_change === 'no' ? { expect_change: false } : {}) });
  } catch (e) {
    const reason = `runner: ${e.message}`;
    if (!toldAlready(i.identifier, reason)) {
      await comment(board, i, `**Honey Badger: the runner refused or was unreachable:** ${e.message}. No job started.`).catch(() => {});
      recordTold(i.identifier, reason);
    }
    if (e.status === 400) { delete state.pending; continue; }   // it said no to this job, so the next card gets its turn
    done({ phase: 'runner_unavailable', issue: i.identifier, job, error: e.message });
  }
  if (r.state === 'deferred') {
    const reason = `deferred: ${r.reason}`;
    if (!toldAlready(i.identifier, reason)) {
      await comment(board, i, `**Honey Badger: job deferred by the runner:** ${r.reason}. No job started.`).catch(() => {});
      recordTold(i.identifier, reason);
    }
    // Nobody should have to wonder about a card that has waited an hour, whatever it waited for along the way.
    state.pending.waiting_since ??= new Date().toISOString();
    if (!state.pending.told_long && Date.now() - Date.parse(state.pending.waiting_since) >= 3600e3) {
      state.pending.told_long = await comment(board, i, `**Honey Badger: still waiting after an hour:** ${r.reason}. It is checked at every round and needs nothing from you.`).then(() => true, () => false);
    }
    save();
    done({ phase: 'deferred', issue: i.identifier, job, reason: r.reason });
  }
  state.current = { issue_id: i.id, identifier: i.identifier, job, repo: t.repo, base: t.base, accept: t.accept, reviewer: t.reviewer, issue: t.issue, owner: t.owner, where: t.where, started_at: new Date().toISOString() };
  delete state.pending;
  await pc(board, 'PATCH', `/issues/${i.id}`, { status: 'in_progress' }).catch(() => {});
  await comment(board, i, `**Honey Badger:** job ${job} started${t.where ? ` on ${t.where}` : ''} (${t.repo} ${t.base}; scope ${t.scope}).${t.model || t.tool ? ` Asked for: ${[t.model, t.tool].filter(Boolean).join(', ')}.` : ''} Receipt follows here.`).catch(() => {});
  done({ phase: 'started', issue: i.identifier, job });
}
const held = queue.filter(i => (state.hold || []).includes(i.identifier)).map(i => i.identifier);
const phase = queue.length === 0 ? 'queue_empty' : held.length === queue.length ? 'all_queued_tickets_held' : 'no_qualifying_runnable_ticket';
done({ phase, queue: queue.length, held, runnable_after_hold: queue.length - held.length });
