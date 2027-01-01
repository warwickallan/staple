#!/usr/bin/env node
// GH-409: a question for Warwick goes on a card with one command, and the answer comes back by itself. Code only, no AI.
//
//   node scripts/ask-warwick.mjs ask --as <you> --card STA-12 --question "..." --choice "Yes, tonight | Down for two minutes" --choice "Wait"
//        --pick 1 --because "..." [--needed-by 2026-12-28T09:00:00Z] [--seen <id>,<id>] [--ordinary yes]
//        [--again <id>]                                         the one of yours Warwick passed back, asked in new words
//        --ordinary yes lets Warwick answer it on a screen without a fingerprint, so only for something small that can be undone:
//        never spending, deleting, a release, access, a key, or anything the Limits say to ask first.
//   node scripts/ask-warwick.mjs again    <approval-id> --title "..." --summary "..." --as <you>     the same for an approval
//   node scripts/ask-warwick.mjs waiting  --as <you>             every open question, and answers and pass backs nobody has acted on yet
//   node scripts/ask-warwick.mjs done     <id> "what you did" --as <you>
//   node scripts/ask-warwick.mjs withdraw <id> "why" --as <you>   a question or an approval of your own
//   node scripts/ask-warwick.mjs carry [--apply]                 tell each asker their answer in Buzz, again until they say it's done; one passed back is told once (GH-504)
//   node scripts/ask-warwick.mjs carry --check                   exit 1 if that has stopped, or an answer has waited an hour
//
// The question is Paperclip's own question card, and the board is the only record. The status file only remembers who was told and when.
// The board's address is STAPLE_URL, or {"url": "..."} in board.json beside the status file: this repo is public, so it isn't written here.
// Everyone uses their own board key. Never put private-repo content, Warwick's mail or private life in a question, unless its card is private.
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buzz } from './programme.mjs';
import { takeLock, writeStatus } from './board-sync.mjs';
import { parseBoardUrl, readToken } from './board-read.mjs';

export const AGAIN_MINUTES = 15, LATE_MINUTES = 60, STALE_MINUTES = 10;
const NO_REASON = 'Passed back, no reason given';
const MIN = 60_000, HERE = 'C:/ClaudeStuff/ClaudeHP/logs/ask-warwick';
const USAGE = 'usage: ask-warwick.mjs ask | waiting | done <id> "what you did" | withdraw <id> "why" | again <approval-id> --title "..." --summary "..." | carry [--apply | --check]. The top of the file shows each one.';

export function client({ base, token, fetchImpl = fetch }) {
  const call = async (method, path, body) => {
    const r = await fetchImpl(`${base}/api${path}`, { method, redirect: 'error', signal: AbortSignal.timeout(30_000), headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const reply = await r.json().catch(() => null);
    if (r.status === 409 && reply?.alike) return reply;
    if (!r.ok) throw new Error(`board ${method} ${path.split('?')[0]}: HTTP ${r.status}${reply?.error ? ` (${String(reply.error).slice(0, 200)})` : ''}`);
    return reply;
  };
  const on = (q, what, body) => call('POST', `/issues/${q.issueId}/owner-questions/${q.id}/${what}`, body);
  const me = async () => {
    const { id, companyId } = await call('GET', '/agents/me') ?? {};
    if (!companyId) throw new Error('the board did not say which company this key belongs to');
    return { id, companyId };
  };
  const approval = id => `/approvals/${encodeURIComponent(id)}`;
  return {
    /** GH-504: approvals Warwick passed back to whoever asked, in the same shape as a question. */
    async passedBack({ mine = false } = {}) {
      const { id, companyId } = await me(), co = `/companies/${encodeURIComponent(companyId)}`;
      const list = await call('GET', `${co}/approvals?status=revision_requested`);
      if (!Array.isArray(list)) throw new Error('the board gave no list of approvals');
      const asked = list.filter(a => a.requestedByAgentId && (!mine || a.requestedByAgentId === id));
      if (!asked.length) return [];
      const agents = await call('GET', `${co}/agents`), names = new Map((Array.isArray(agents) ? agents : []).map(a => [a.id, a.name]));
      return Promise.all(asked.map(async a => {
        const cards = await call('GET', `${approval(a.id)}/issues`), on = (Array.isArray(cards) ? cards : []);
        return { id: a.id, approval: true, card: on.map(c => c.identifier).filter(Boolean).join(', ') || 'no card', private: on.some(c => c.visibility === 'private'),
          askedBy: { id: a.requestedByAgentId, name: names.get(a.requestedByAgentId) }, question: String(a.payload?.title ?? 'an approval'), askedAt: a.createdAt,
          state: 'closed', passedBack: true, why: a.decisionNote || NO_REASON, closedAt: a.decidedAt ?? a.updatedAt, answer: null };
      }));
    },
    async again(id, title, summary) {
      const { type, payload } = await call('GET', approval(id));
      if (type !== 'request_board_approval') throw new Error(`That is a ${type} request. Send its new details to ${approval(id)}/resubmit instead.`);
      return call('POST', `${approval(id)}/resubmit`, { payload: { ...payload, title, summary } });
    },
    withdrawApproval: (id, reason) => call('POST', `${approval(id)}/cancel`, { reason }),
    async waiting() {
      const { companyId } = await me();
      const { questions } = await call('GET', `/companies/${encodeURIComponent(companyId)}/owner-questions`) ?? {};
      if (!Array.isArray(questions)) throw new Error('the board gave no list of questions');
      return questions;
    },
    ask: (card, body) => call('POST', `/issues/${encodeURIComponent(card)}/owner-questions`, body),
    done: (q, did) => on(q, 'acted-on', { did }),
    withdraw: (q, reason) => on(q, 'withdraw', { reason }),
  };
}

/** Flags that may repeat come back as lists; anything unknown, or a flag with nothing after it, is refused. */
export function parseArgs(argv, once, many = []) {
  const flags = Object.fromEntries(many.map(m => [m, []])), words = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { words.push(a); continue; }
    const name = a.slice(2), value = argv[++i];
    if (!once.includes(name) && !many.includes(name)) throw new Error(`I don't know ${a}. ${USAGE}`);
    if (value === undefined || value.startsWith('--')) throw new Error(`${a} needs something after it`);
    if (many.includes(name)) flags[name].push(value);
    else if (name in flags) throw new Error(`${a} is there twice`);
    else flags[name] = value;
  }
  return { flags, words };
}

/** Says everything that's missing at once. The board checks it all again. */
export function questionFrom(flags) {
  const choices = flags.choice.map(c => { const [label, ...rest] = c.split('|'); const detail = rest.join('|').trim(); return { label: label.trim(), ...(detail ? { detail } : {}) }; });
  const missing = [], pick = Number(flags.pick);
  if (!flags.card) missing.push('--card, the card it belongs to');
  if (!flags.question) missing.push('--question, in plain words');
  if (choices.length < 2 || choices.length > 4) missing.push('two to four --choice');
  if (!Number.isInteger(pick) || pick < 1 || pick > choices.length) missing.push('--pick, the number of the choice you would make');
  if (!flags.because) missing.push('--because, why you would pick it');
  if (flags['needed-by'] && Number.isNaN(Date.parse(flags['needed-by']))) missing.push('a real date and time after --needed-by');
  if (flags.ordinary !== undefined && flags.ordinary !== 'yes') missing.push('"yes" after --ordinary, or leave it out');
  if (missing.length) throw new Error(`Not asked. It needs:\n${missing.map(m => `- ${m}`).join('\n')}`);
  return { question: flags.question, choices, pick, because: flags.because,
    ...(flags['needed-by'] ? { neededBy: new Date(flags['needed-by']).toISOString() } : {}),
    ...(flags.ordinary ? { ordinary: true } : {}),
    ...(flags.seen ? { seen: flags.seen.split(',').map(s => s.trim()).filter(Boolean) } : {}),
    ...(flags.again ? { again: flags.again } : {}) };
}

export function describe(q) {
  if (!q.question) return `${q.id}: asked by ${q.askedBy?.name ?? 'someone'} on a private card you can't open (${q.state})`;
  const lines = [`${q.id} on ${q.card}, asked by ${q.askedBy?.name ?? 'someone'}: ${q.question}`];
  if (q.state === 'answered' && q.answer) lines.push(`  Answer recorded by the board at ${q.answer.at}${q.answer.by ? ` (display name: ${q.answer.by})` : ''}${q.answer.through ? `, through ${q.answer.through}` : ''}: ${q.answer.words}`);
  else if (q.passedBack) lines.push(`  Passed back at ${q.closedAt}: ${q.why}`);
  else if (q.state === 'closed') lines.push(`  Closed without an answer. ${q.why ?? ''}`.trimEnd());
  else lines.push(`  Open since ${q.askedAt}${q.neededBy ? `, needed by ${q.neededBy}` : ''}`);
  return lines.join('\n');
}

const handle = q => (q.askedBy?.name ? `@${q.askedBy.name.replace(/[^A-Za-z0-9]/g, '')}` : '@Marley (the asker has no name on the board)');
const since = q => Date.parse(q.answer?.at ?? q.closedAt ?? q.askedAt);
// An approval can be passed back, asked again and passed back again, so the time is part of its key.
const keyOf = q => (q.approval ? `approval:${q.id}:${q.closedAt}` : `${q.id}:${q.state}`);

/** What the asker is told. A private card's words stay on the card. */
export function messageFor(q) {
  if (q.passedBack) {
    const next = q.approval
      ? `Ask it again in new words: node scripts/ask-warwick.mjs again ${q.id} --title "..." --summary "..." --as <you>\nOr withdraw it: node scripts/ask-warwick.mjs withdraw ${q.id} "why" --as <you>`
      : `Ask it again in new words: node scripts/ask-warwick.mjs ask ... --again ${q.id}\nOr withdraw it: node scripts/ask-warwick.mjs withdraw ${q.id} "why" --as <you>`;
    const told = `${handle(q)} the board shows your question on ${q.card} was passed back to you for revision.`;
    return q.private ? `${told} The card is private, so read it there.\n${next}` : `${told}\nYou asked: ${q.question}\n${q.why === NO_REASON ? NO_REASON : `The reason, word for word:\n${q.why}`}\n\n${next}`;
  }
  const finish = `When you've acted on it: node scripts/ask-warwick.mjs done ${q.id} "what you did" --as <you>`;
  if (q.private) return `${handle(q)} your question on ${q.card} ${q.state === 'answered' ? 'has been answered' : 'was closed without an answer'}. The card is private, so read it there.\n${finish}`;
  if (q.state === 'answered' && q.answer) return `${handle(q)} the board recorded an answer to your question on ${q.card}${q.answer.by ? ` (display name: ${q.answer.by})` : ''}${q.answer.through ? `, through ${q.answer.through}` : ''}.\nYou asked: ${q.question}\nThe answer, word for word:\n${q.answer.words}\n\n${finish}`;
  return `${handle(q)} your question on ${q.card} was closed without an answer. ${q.why ?? ''}\nYou asked: ${q.question}\n${finish}`;
}

/** One pass. `say` posts to Buzz; `save` keeps the notes after each post, so a pass that dies never repeats what it said. */
export async function carry({ board, before, say, save = () => {}, apply = false, now = Date.now(), log = console.log }) {
  const status = { at: new Date(now).toISOString(), failures: 0, error: null, told: { ...(before?.told ?? {}) }, late: [], failing: before?.failing ?? false };
  const post = text => { if (apply) say(text); };
  const problems = [];
  const read = async list => { try { return await list(); } catch (e) { problems.push(String(e.message).split('\n')[0].slice(0, 200)); return null; } };
  const questions = await read(() => board.waiting()), approvals = await read(() => board.passedBack?.() ?? []);
  if (!questions) status.late = before?.late ?? [];
  if (questions || approvals) {
    const due = [...(questions ?? []).filter(q => q.state !== 'open'), ...(approvals ?? [])], keys = new Set(due.map(keyOf));
    // Acted on, so forgotten. A list that couldn't be read says nothing about what is on it.
    for (const k of Object.keys(status.told)) if (!keys.has(k) && (k.startsWith('approval:') ? approvals : questions)) delete status.told[k];
    for (const q of due) {
      const note = status.told[keyOf(q)] ?? { times: 0, last: null, alarmed: false };
      // One that was passed back is said once here. Its card carries it after that.
      if (!note.last || (!q.passedBack && now - Date.parse(note.last) >= AGAIN_MINUTES * MIN)) {
        log(`${apply ? 'telling' : 'would tell'} ${q.askedBy?.name ?? 'Marley'} about ${q.card}${note.times ? `, for time ${note.times + 1}` : ''}`);
        try { post(messageFor(q)); note.times++; note.last = status.at; } catch (e) { problems.push(`Buzz: ${String(e.message).split('\n')[0].slice(0, 160)}`); }
        status.told[keyOf(q)] = note; if (apply) save(status);
      }
      if (!q.passedBack && now - since(q) >= LATE_MINUTES * MIN) {
        status.late.push(`${q.card}: ${q.askedBy?.name ?? 'the asker'} hasn't acted on the answer from ${new Date(since(q)).toISOString()}`);
        if (!note.alarmed) {
          try { post(`@Marley an answer has waited over an hour. ${status.late.at(-1)}.`); note.alarmed = true; } catch (e) { problems.push(`Buzz: ${String(e.message).split('\n')[0].slice(0, 160)}`); }
          status.told[keyOf(q)] = note; if (apply) save(status);
        }
      }
    }
  }
  if (problems.length) { status.error = problems[0]; status.failures = (before?.failures ?? 0) + 1; }
  // Said once when it keeps failing, and once when it works again. If Buzz itself is down, --check still says so.
  if (status.failures >= 3 && !status.failing) try { post(`@Marley board answers aren't being carried back: ${status.failures} passes in a row have failed. ${status.error}`); status.failing = true; } catch { /* said next pass */ }
  if (!status.failures && status.failing) try { post('Board answers are being carried back again.'); status.failing = false; } catch { /* said next pass */ }
  if (apply) save(status);
  return status;
}

export function check(status, now = Date.now()) {
  if (!status?.at) return 'Answers have never been carried back here.';
  if (now - Date.parse(status.at) > STALE_MINUTES * MIN) return `Answers were last carried back at ${status.at}.`;
  if (status.failures) return `Carrying answers back is failing: ${status.error}`;
  if (status.late.length) return `Waiting over an hour:\n${status.late.join('\n')}`;
  return null;
}

const readJson = file => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } };

function boardAs(agent, env = process.env) {
  if (!/^[A-Za-z][A-Za-z0-9-]*$/.test(agent ?? '')) throw new Error('--as needs your own agent name, e.g. --as Keel');
  const home = `C:/Paperclip/Agents/${agent}`, keyFile = ['claim-response.json', 'staple-key.json'].map(f => `${home}/${f}`).find(f => existsSync(f)) ?? null;
  const url = env.STAPLE_URL ?? readJson(`${HERE}/board.json`)?.url;
  if (!url) throw new Error(`set STAPLE_URL to the board's address, or put it in ${HERE}/board.json`);
  return client({ base: parseBoardUrl(url), token: readToken({ keyFile, env }) });
}

async function runCarry(argv) {
  const file = process.env.STAPLE_CARRY_STATUS ?? `${HERE}/status.json`;
  if (argv.length > 1 || argv.some(a => !['--apply', '--check'].includes(a))) throw new Error(USAGE);
  if (argv[0] === '--check') { const bad = check(readJson(file)); console.log(bad ?? 'Answers are being carried back.'); return bad ? 1 : 0; }
  const apply = argv[0] === '--apply', agent = process.env.STAPLE_CARRY_AGENT ?? 'Marley';
  mkdirSync(dirname(file), { recursive: true });
  if (apply && !takeLock(`${file}.lock`)) { console.log('Another pass is running.'); return 0; }
  try {
    const env = { ...process.env, STAPLE_GH: `node C:/ClaudeStuff/ClaudeHP/scripts/85-gh-as.mjs ${agent} gh`, STAPLE_BUZZ_IDENTITY: `C:/Paperclip/Agents/${agent}/buzz-identity.txt`, STAPLE_BUZZ_DIR: 'C:/ClaudeStuff/ClaudeHP/buzz-bell' };
    let room = null;
    const say = text => {
      room ??= buzz(env).find('staple', Math.floor(Date.now() / 1000), 'ask-warwick').channel;
      if (!room) throw new Error('Buzz has no room called staple');
      const r = buzz(env).say(room, text); if (r?.ok === false) throw new Error(r.msg || 'the message was refused');
    };
    // A missing key is a failed pass like any other, so it's counted and told.
    const board = { waiting: async () => boardAs(agent).waiting(), passedBack: async () => boardAs(agent).passedBack() };
    const status = await carry({ board, before: readJson(file), say, save: s => writeStatus(file, s), apply });
    console.log(status.error ? `FAILED: ${status.error}` : `${Object.keys(status.told).length} answers not acted on yet.`);
    return status.error || status.late.length ? 1 : 0;
  } finally { if (apply) rmSync(`${file}.lock`, { force: true }); }
}

export async function run(argv, { boardFor = boardAs, log = console.log } = {}) {
  const [what, ...rest] = argv;
  if (what === 'ask') {
    const { flags, words } = parseArgs(rest, ['as', 'card', 'question', 'pick', 'because', 'needed-by', 'seen', 'again', 'ordinary'], ['choice']);
    if (words.length) throw new Error(`I don't know what "${words[0]}" is for; put quotes round each answer. ${USAGE}`);
    const body = questionFrom(flags), reply = await boardFor(flags.as).ask(flags.card, body);
    if (!reply.alike) { log(`Asked. It's on ${reply.card} and in Warwick's list.\n${describe(reply)}`); return 0; }
    log(`Not asked: this looks like ${reply.alike.length === 1 ? 'a question' : 'questions'} already put to Warwick.\n${reply.alike.map(describe).join('\n')}\n\nIf yours really is different, ask again with --seen ${[...(body.seen ?? []), ...reply.alike.map(q => q.id)].join(',')}`);
    return 1;
  }
  if (what === 'again') {
    const { flags, words } = parseArgs(rest, ['as', 'title', 'summary']);
    if (words.length !== 1 || !flags.title?.trim() || !flags.summary?.trim()) throw new Error(`It needs the approval's id, --title and --summary, in new words. ${USAGE}`);
    await boardFor(flags.as).again(words[0], flags.title, flags.summary);
    log("Asked again. It's back in Warwick's list, and shows it was passed back before.");
    return 0;
  }
  const { flags, words } = parseArgs(rest, ['as']);
  if (what === 'waiting' && !words.length) {
    const board = boardFor(flags.as), all = [...await board.waiting(), ...await board.passedBack({ mine: true })];
    log(all.length ? all.map(describe).join('\n') : 'Nothing is waiting.');
    return 0;
  }
  if ((what === 'done' || what === 'withdraw') && words.length === 2 && words[1].trim()) {
    const board = boardFor(flags.as), q = (await board.waiting()).find(x => x.id === words[0]);
    if (!q && what === 'withdraw') {
      await board.withdrawApproval(words[0], words[1]);
      log(`Withdrawn. It has left Warwick's list.`);
      return 0;
    }
    if (!q) throw new Error(`No question ${words[0]} is open or waiting to be acted on.`);
    await board[what](q, words[1]);
    log(what === 'done' ? `Marked as acted on. You won't be told again.` : `Withdrawn. It has left Warwick's list.`);
    return 0;
  }
  throw new Error(USAGE);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , what, ...rest] = process.argv;
  try { process.exitCode = what === 'carry' ? await runCarry(rest) : await run([what, ...rest]); } catch (e) { console.error(e.message); process.exitCode = 1; }
}
