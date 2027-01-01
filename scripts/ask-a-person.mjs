#!/usr/bin/env node
// GH-617: a command an agent's tool stopped waits in the Staple App until a person says yes or no. Code only, no AI.
//
//   echo '{"command":"...","description":"why it was stopped","request_id":"...","agent":"...","card":"STA-12","limit_seconds":7200}' |
//     STAPLE_URL=https://... STAPLE_ASK_KEY_FILE=/path/to/seat.key node ask-a-person.mjs
//
// It prints one line of JSON and ends: {"answer":"approved"|"rejected"|"passed_back"|"no_answer","request_id":"...","reason":"..."}.
// Only "approved" is a yes, for that one command, once. Anything else, no line at all included, means the command doesn't run.
// Exit 0 when the question was put up, 1 when it couldn't be. It never runs the command, and keeps nothing between runs.
//
// One file with no packages, so it can be installed away from the agent that asks. Whoever can change this file, the board's address, the
// key file or Node's own settings can make a yes: set all of them where the agent can't reach, never from what the agent sends.
// The board refuses any answer to a question marked ask_a_person unless a signed-in person gave it (#623).
import { readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const EVERY_MS = 5_000, LONGEST_COMMAND = 4_000, LONGEST_REASON = 1_000;
const HIDDEN = '[hidden]', OVER = ['done', 'cancelled'];

// ---- What a person is shown ----

/** Each finds the secret itself in group 1, so the words around it stay readable. */
const NAME = String.raw`[\w-]*(?:key|token|secret|passw(?:or)?d|passphrase|pwd|credentials?|cookie|session|signature|auth)[\w-]*`;
const VALUE = String.raw`("(?:\\.|[^"\\])*"|'[^']*'|[^\s"'&;|,)}]+)`;
const KEYS = [
  /(-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*-----|$))/g,
  /\bauthorization["']?\s*[:=]\s*["']?(?:(?:basic|bearer|token|digest)\s+)?([^\s"'`]+)/gi,
  /\b(?:bearer|basic)\s+([\w.~+/=-]{8,})/gi,
  /:\/\/[^\s/:@"']*:([^\s/@"']+)@/g,
  /:\/\/([^\s/:@"']{16,})@/g,
  new RegExp(String.raw`(?<![\w-])${NAME}["']?\s*[:=]\s*${VALUE}`, 'gi'),
  new RegExp(String.raw`(?<!\S)--?${NAME}\s+${VALUE}`, 'gi'),
  /(?<!\S)(?:-u|--user)[\s=]*["']?[^\s:"']+:([^\s"']+)/g,
  new RegExp(String.raw`\b(?:sshpass\s+-p|redis-cli\b[^|;&]*?\s-a)\s*${VALUE}`, 'g'),
  new RegExp(String.raw`\b(?:mysql|mariadb)\w*\b[^|;&]*?\s-p${VALUE}`, 'g'),
  new RegExp(String.raw`\b(?:echo|printf)\s+(?:-\w+\s+)*${VALUE}\s*\|[^|;&]*(?:sudo\s+(?:-\w+\s+)*-\w*S|passwd|password-stdin)`, 'g'),
  /\b((?:sk|pk|rk|whsec|hf|npm|pcp|gh[pousr]|github_pat|glpat|xox[a-z]|tskey|nsec1|dop_v1|AKIA|ASIA|AIza|ya29)[\w.-]{14,})/g,
  /\b(eyJ[\w-]{8,}\.[\w-]+(?:\.[\w-]+)?)/g,
  /\b(\d{8,}:[\w-]{30,})/g,
  /(?<![\w+])((?=[\w+]*\d)(?=[\w+]*[a-z])(?=[\w+]*[A-Z])[\w+]{20,}={0,2})/g,
  /\b([0-9a-f]{32,})\b/gi,
];
/** `$TOKEN` and `$(cat file)` say where a key is, not what it is, unless single quotes make them the words themselves. */
const pointsElsewhere = v => /^"?\$(?:\w+|\{\w+\})"?$/.test(v) || /^"?\$\(/.test(v);
const isScheme = v => /^(?:basic|bearer|token|digest)$/i.test(v);   // the word before the key in an Authorization header
const isPath = said => /(?:file|path|dir)["']?\s*[:=\s]\s*$/i.test(said);

/** Hides what looks like a key in every text given, and the same key wherever else it turns up. It can't know a password that looks like a word. */
export function hideKeys(texts) {
  const found = new Set();
  const hidden = texts.map(text => {
    const spans = [];
    for (const rule of KEYS) for (const m of text.matchAll(new RegExp(rule.source, `${rule.flags}d`))) {
      const [from, to] = m.indices[1], value = m[1];
      if (!value || pointsElsewhere(value) || isScheme(value) || isPath(text.slice(m.index, from))) continue;
      spans.push([from, to]);
      found.add(value.replace(/^(["'])([\s\S]*)\1$/, '$2'));
    }
    spans.sort((a, b) => a[0] - b[0]);
    let out = '', at = 0;
    for (const [from, to] of spans) {
      if (to <= at) continue;
      if (from >= at) out += text.slice(at, from) + HIDDEN;
      at = to;
    }
    return out + text.slice(at);
  });
  const again = [...found].filter(v => v.length >= 8).sort((a, b) => b.length - a.length);
  return { texts: hidden.map(t => again.reduce((s, v) => s.split(v).join(HIDDEN), t)), count: found.size };
}

/** Characters that don't show, or that turn text round, would let the command read as something else. */
const showAll = text => text.replace(/\r\n/g, '\n').replace(/[^\P{C}\n\t]|[\u2028\u2029]/gu, c => `<U+${c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}>`);
const fenced = text => {
  const fence = '`'.repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map(m => m[0].length + 1)));
  return `${fence}\n${text}\n${fence}`;
};
const howLong = seconds => {
  const [n, unit] = seconds % 3600 === 0 ? [seconds / 3600, 'hour'] : seconds % 60 === 0 ? [seconds / 60, 'minute'] : [seconds, 'second'];
  return `${n} ${unit}${n === 1 ? '' : 's'}`;
};

export function readRequest(raw) {
  const r = typeof raw === 'string' ? JSON.parse(raw) : raw, wrong = [];
  const words = (v, most) => typeof v === 'string' && v.trim() !== '' && v.length <= most;
  if (!r || typeof r !== 'object' || Array.isArray(r)) throw new Error('the request must be one JSON object');
  if (typeof r.command === 'string' && r.command.length > LONGEST_COMMAND) wrong.push(`the command is over ${LONGEST_COMMAND} characters, too long for a person to check`);
  else if (!words(r.command, LONGEST_COMMAND)) wrong.push('command is missing');
  if (!words(r.description, 100_000)) wrong.push('description must say why it was stopped');
  if (typeof r.request_id !== 'string' || !/^[\w.:-]{1,128}$/.test(r.request_id)) wrong.push('request_id is missing or not a plain id');
  if (typeof r.agent !== 'string' || !/^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,59}$/u.test(r.agent)) wrong.push('agent must be a plain name');
  if (typeof r.card !== 'string' || !/^[A-Z][A-Z0-9]*-\d+$/.test(r.card)) wrong.push('card must look like STA-12');
  if (!Number.isInteger(r.limit_seconds) || r.limit_seconds < 1 || r.limit_seconds > 86_400) wrong.push('limit_seconds must be a whole number from 1 to 86400');
  if (wrong.length) throw new Error(wrong.join('; '));
  return { command: r.command, description: r.description, requestId: r.request_id, agent: r.agent, card: r.card, limit: r.limit_seconds };
}

export function questionFor(q, until) {
  const { texts: [command, why], count } = hideKeys([showAll(q.command), showAll(q.description)]);
  const by = new Date(until).toLocaleString('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });
  return {
    kind: 'ask_a_person',
    title: `May ${q.agent} run this command once?`,
    summary: [
      fenced(command),
      `Why it was stopped:\n${fenced(why.length > LONGEST_REASON ? `${why.slice(0, LONGEST_REASON)}... (cut)` : why)}`,
      `Yes: this exact command runs once. No: it doesn't run. Pass back: it doesn't run, and ${q.agent} is told what you say.`,
      `With no answer by ${by} UTC, it doesn't run.`,
      ...(count ? [`${count === 1 ? 'One thing that looks' : `${count} things that look`} like a key ${count === 1 ? 'is' : 'are'} hidden.`] : []),
      `Request ${q.requestId}`,
    ].join('\n\n'),
    requestId: q.requestId,
  };
}

// ---- What counts as an answer ----

/** The same test as approvalDecisionAt in board-read.mjs, and it also refuses the board that has no sign-in. */
const byAPerson = a => typeof a.decidedByUserId === 'string' && !['', 'board', 'local-board'].includes(a.decidedByUserId.trim())
  && Number.isFinite(Date.parse(a.decidedAt)) && Date.parse(a.decidedAt) >= Date.parse(a.createdAt);

/** Null while it waits. `asked` is what the board gave back when the question was put up. */
export function judge(now, asked) {
  const no = reason => ({ answer: 'no_answer', reason });
  if (now?.id !== asked.id || now.type !== asked.type || now.companyId !== asked.companyId || now.requestedByAgentId !== asked.requestedByAgentId) return no('the board gave back a different question');
  if (['kind', 'title', 'summary', 'requestId'].some(k => now.payload?.[k] !== asked.payload[k])) return no('the question was changed after it was asked');
  const said = typeof now.decisionNote === 'string' ? now.decisionNote.trim() : '';
  switch (now.status) {
    case 'pending': return null;
    case 'approved': return byAPerson(now) ? { answer: 'approved' } : no('it was approved, but not by a signed-in person');
    case 'rejected': return { answer: 'rejected', reason: said || 'no reason given' };
    case 'revision_requested': return { answer: 'passed_back', reason: said || 'no reason given' };
    case 'cancelled': return no('the question was withdrawn');
    default: return no(`the board gave an answer this script doesn't know: ${String(now.status).slice(0, 40)}`);
  }
}

// ---- Asking and waiting ----

export function client({ base, token, fetchImpl = fetch }) {
  const call = async (method, path, body) => {
    const r = await fetchImpl(`${base}/api${path}`, { method, redirect: 'error', signal: AbortSignal.timeout(30_000), headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    if (!r.ok) throw Object.assign(new Error(`the board answered HTTP ${r.status}`), { status: r.status });
    return r.json();
  };
  const at = encodeURIComponent;
  return {
    me: () => call('GET', '/agents/me'),
    card: id => call('GET', `/issues/${at(id)}`),
    ask: (company, body) => call('POST', `/companies/${at(company)}/approvals`, body),
    approvals: company => call('GET', `/companies/${at(company)}/approvals`),
    waiting: company => call('GET', `/companies/${at(company)}/approvals?status=pending`),
    approval: id => call('GET', `/approvals/${at(id)}`),
    withdraw: (id, reason) => call('POST', `/approvals/${at(id)}/cancel`, { reason }),
    say: (card, body) => call('POST', `/issues/${at(card)}/comments`, { body }),
  };
}

const wait = ms => new Promise(r => setTimeout(r, ms));

export async function askAPerson(raw, { board, now = Date.now, sleep = wait, stopped = () => false }) {
  const q = readRequest(raw), until = now() + q.limit * 1000;
  const keepTrying = async fn => {
    for (let n = 1; ; n++) try { return { ok: true, reply: await fn() }; } catch (error) { if (n === 3) return { ok: false, error }; await sleep(1_000); }
  };

  const me = await board.me(), card = await board.card(q.card);
  if (!me?.id || !me.companyId) throw new Error('the board did not say whose key this is');
  const open = c => c?.id === card?.id && c?.identifier === q.card && c.companyId === me.companyId && typeof c.status === 'string' && !OVER.includes(c.status);
  if (!card?.id || !open(card)) throw new Error(`${q.card} isn't an open card of this company`);

  const payload = questionFor(q, until);
  let asked;
  try {
    asked = await board.ask(me.companyId, { type: 'request_board_approval', payload, issueIds: [card.id] });
    if (!asked?.id || asked.status !== 'pending' || asked.type !== 'request_board_approval' || asked.companyId !== me.companyId || asked.requestedByAgentId !== me.id || asked.payload?.kind !== 'ask_a_person' || asked.payload?.requestId !== q.requestId) throw new Error('the board did not take the question as it was sent');
  } catch (error) {
    // The board may have taken it although the reply was lost. Nobody would be listening for that answer, so it comes off the list.
    const { reply } = await keepTrying(() => board.waiting(me.companyId));
    for (const a of Array.isArray(reply) ? reply : []) if (a.requestedByAgentId === me.id && a.payload?.requestId === q.requestId) await keepTrying(() => board.withdraw(a.id, 'The asking failed, so nobody is waiting for this answer.'));
    throw error;
  }

  const late = `no answer within ${howLong(q.limit)}`;
  let result = null;
  while (!result) {
    if (stopped()) { result = { answer: 'no_answer', reason: 'the wait was stopped' }; break; }
    if (now() >= until) { result = { answer: 'no_answer', reason: late }; break; }
    await sleep(Math.min(EVERY_MS, until - now()));
    try {
      result = judge(await board.approval(asked.id), asked);
      if (result?.answer === 'approved' && !open(await board.card(q.card))) result = { answer: 'no_answer', reason: `${q.card} is closed` };
    } catch (error) {
      result = error.status === 404 ? { answer: 'no_answer', reason: 'the question is no longer on the board' } : null;   // otherwise the board may be restarting
    }
    if (result?.answer === 'approved' && (stopped() || now() >= until)) result = null;   // too late to count: the top of the loop says why
  }

  const reply = { ...result, request_id: q.requestId, approval_id: asked.id };
  if (result.answer === 'approved' || result.answer === 'rejected') return reply;
  const why = result.answer === 'passed_back' ? 'It was passed back, so the command does not run. It can be asked again as a new question.' : `The command does not run: ${result.reason}.`;
  const off = await keepTrying(() => board.withdraw(asked.id, why));
  if (result.answer === 'passed_back') return reply;
  const after = await keepTrying(() => board.approval(asked.id)), status = after.reply?.status;
  const told = await keepTrying(() => board.say(card.id, [
    `**${q.agent}'s command does not run: ${result.reason}.**`,
    ...(status === 'approved' ? ['The question now shows as approved. That came too late or did not count, and it starts nothing.'] : []),
    ...(!off.ok && !['approved', 'rejected', 'cancelled'].includes(status) ? ['The question could not be taken off the list. Answering it now starts nothing.'] : []),
    `Request ${q.requestId}`,
  ].join('\n\n')));
  return { ...reply, card_told: told.ok };
}

// ---- The command line ----

export function settings(env, readFile = readFileSync) {
  let url;
  try { url = new URL(env.STAPLE_URL); } catch { throw new Error('STAPLE_URL must be the board\'s address'); }
  const here = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (!(url.protocol === 'https:' || (url.protocol === 'http:' && here)) || url.username || url.password || url.search || url.hash) throw new Error('STAPLE_URL must be a plain https address, or http on this machine');
  if (!env.STAPLE_ASK_KEY_FILE) throw new Error('STAPLE_ASK_KEY_FILE must name the seat\'s key file');
  let token;
  try {
    token = readFile(env.STAPLE_ASK_KEY_FILE, 'utf8').trim();
    if (token.startsWith('{')) {
      const key = JSON.parse(token);
      token = key.token ?? key.key ?? key.apiKey;
    }
  } catch { token = null; }   // never say what the file holds
  if (typeof token !== 'string' || !/^\S+$/.test(token)) throw new Error('the seat\'s key file could not be read, or holds no single key');
  return { base: url.toString().replace(/\/+$/, ''), token };
}

async function main() {
  let stop = false, wake = () => {}, requestId, out, code = 0;
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => { stop = true; wake(); });
  const sleep = ms => new Promise(r => { const t = setTimeout(r, ms); wake = () => { clearTimeout(t); r(); }; });
  try {
    let raw = '';
    for await (const part of process.stdin.setEncoding('utf8')) { raw += part; if (raw.length > 100_000) throw new Error('the request is too long'); }
    try { raw = JSON.parse(raw); } catch { throw new Error('the request isn\'t JSON'); }
    requestId = typeof raw?.request_id === 'string' ? raw.request_id.slice(0, 128) : undefined;
    out = await askAPerson(raw, { board: client(settings(process.env)), sleep, stopped: () => stop });
  } catch (error) {
    out = { answer: 'no_answer', reason: `couldn't ask: ${error.message}`, request_id: requestId };
    code = 1;
  }
  process.stdout.write(`${JSON.stringify(out)}\n`, () => process.exit(code));
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) await main();
