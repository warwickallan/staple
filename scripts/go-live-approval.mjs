// The yes for one change that needs one: Warwick's, from the board or the register, or GPT's or Crumpet's own, recorded on the PR.
// It belongs to the PR and to what made it need a yes, so joining main in never asks twice, and a new reason is never covered by an old yes.
import { pathToFileURL } from 'node:url';
import { client, hideKeys, judge, settings } from './ask-a-person.mjs';

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const ID = /^[a-z0-9][a-z0-9-]{0,119}$/i;
const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const MESSAGE = new RegExp(`^${UUID} ${UUID}$`, 'i');
const GPT = new RegExp(`^recorded by GPT from ChatGPT, not read in the chat: comment ${UUID}$`, 'i');
const SCOPE = /^PR (\d+) goes on (?:the )?live\b/;
/** What a change can need a yes for, in the words people use. The question is a plain one, so no fixed form is asked of it. */
const KINDS = { 'the database': /\bdatabase\b/i, packages: /\bpackages?\b/i, 'who can do what': /\bwho (?:can|may)\b|\bpermissions?\b|\baccess\b|\bkeys?\b/i, "Paperclip's own version": /\bPaperclip['’]s own (?:version|updates?)\b|\b(?:version|update) of Paperclip\b/i };
const ELSEWHERE = /^Already answered in (?:decision |the PR's Yes: line from (?:GPT|Crumpet)\b)/;
const PR_YES = /^(GPT|Crumpet), (.+), (\d{4}-\d{2}-\d{2} \d{2}:\d{2}Z), for PR (\d+): (.+)$/;
const CONDITION = /\b(?:only|except|unless|provided|subject to|once|when|if|until|after|before|pending|not yet|tomorrow|but|though|wait|till|later|not (?:tonight|today|now))\b/i;
const STOP = /\b(?:(?:hold|stop|pause|defer|postpone|cancel|withdraw|revoke)\b[^.\n]*\b(?:PRs?|pull requests?|change|go live)|(?:not|never|don['’]t)\s+(?:go live|goes? on|put|merge|release|deploy))\b/i;
const ABOUT_ASKING = /\b(?:approval links?|approv(?:e|ed) (?:something twice|it twice)|ask(?:ing)? (?:Warwick )?again|answer twice)\b/i;
const refuse = reason => ({ reason });
// A sentence saying what it does not change covers nothing.
const says = (text, kind) => text.split(/(?<=[.?!])\s|\n/).some(x => KINDS[kind].test(x) && !/\b(?:not|no|nothing|never|without)\b|n['’]t\b/i.test(x));
const covers = (text, change) => change.needs.every(kind => says(text, kind));
const words = a => `${a.payload?.title ?? ''}\n${a.payload?.summary ?? ''}`;
/** The PRs a text names, however it is written: "PR 14", "PR #14", "PRs 13 and 14". One list for each place it names any. */
const named = text => [...text.matchAll(/\b(?:PRs?|pull requests?)\s*(?:number\s*|no\.?\s*)?((?:#?\d+(?:\s*(?:,|and|or|&|to)\s*)?)+)/gi)].map(m => m[1].match(/\d+/g).map(Number));
const names = (text, change) => new RegExp(`#${change.number}\\b`).test(text) || named(text).flat().includes(change.number);
/** A question is about the first PR it names, or the first few together ("PRs 13 and 14"). */
const LIVE = /\bgo(?:es|ing)?\b[^\n]*\blive\b/i;
const asksAbout = (a, change) => Boolean(named(words(a))[0]?.includes(change.number)) && LIVE.test(words(a));
const quote = words => JSON.stringify(hideKeys([words]).texts[0].slice(0, 240));

/** change: {number, needs: ['the database', ...]}. The asker may word it more plainly, if it still names the PR and what it changes. */
export function changeQuestion({ number, needs }) {
  return { title: `May PR ${number} go live?`, summary: `PR ${number} goes on the live Staple board. It changes ${needs.join(', ').replace(/, ([^,]*)$/, ' and $1')}.` };
}

function fromBoard(answer, asked, warwick) {
  const result = judge(answer, asked);
  if (!result) return refuse('the Staple App question is still waiting for an answer');
  if (result.answer === 'passed_back') return refuse('the Staple App question was passed back');
  if (result.answer === 'rejected') return refuse('the Staple App question was answered no');
  if (result.answer !== 'approved') return refuse(result.reason);
  if (answer.decidedByUserId !== warwick) return refuse('the Staple App answer did not come from Warwick');
  const note = answer.decisionNote?.trim() ?? '';
  if (note && (!/^Decided via paired phone: [^\r\n]+$/.test(note) || note.includes(' [via paired phone: '))) {
    return refuse(`the Staple App yes contains words somebody must read: ${quote(note)}`);
  }
  return { source: `Staple App approval ${asked.id} from Warwick` };
}

function prYes(change) {
  const line = PR_YES.exec(change.yes ?? '');
  if (!line) return null;
  const [, who, where, when, number, what] = line;
  if (Number(number) !== change.number || !covers(what, change)) return refuse(`the yes from ${who} on the PR doesn't cover this change: ${quote(`PR ${number}: ${what}`)}`);
  if (/\b(?:only after|not until|unless|provided|subject to)\b/i.test(where)) return refuse(`the yes from ${who} on the PR contains a condition: ${quote(where)}`);
  const at = Date.parse(when.replace(' ', 'T'));
  if (!Number.isFinite(at)) return refuse(`the yes from ${who} on the PR has no usable time`);
  return { source: `the PR's Yes: line from ${who} at ${when}`, at };
}

function decisionScope(note, change) {
  const body = `${note.words ?? ''}\n${note.covers ?? ''}`;
  if (!names(`${note.question ?? ''}\n${body}`, change)) return null;
  if (note.kind === 'go live' || STOP.test(body)) return 'change';
  if (ABOUT_ASKING.test(body) && !names(body, change)) return null;
  return 'unclear';
}

function conditionOf(note) {
  if (CONDITION.test(note.words ?? '')) return note.words;
  if (CONDITION.test(note.covers)) return note.covers;
  return null;
}

const over = n => /^(?:replaced by|ended)\b/.test(n.state);

function chooseApproval(notes, change, appYes, otherYes, appRefusals) {
  // The register's own copy of the App's yes is that yes, not another answer.
  const active = notes.filter(n => !over(n) && !(appYes && n.proof === `answered in the Staple App: approval ${appYes.id}`));
  const scoped = active.filter(n => n.kind === 'go live' && n.state === 'for that one time' && !n.partly?.length)
    .filter(n => Number(SCOPE.exec(n.covers)?.[1]) === change.number);
  const exact = scoped.filter(n => covers(`${n.question ?? ''}\n${n.covers}`, change));
  // The register records Warwick's original words, or a verified comment from GPT's own seat.
  // A copied App resolution must still be read on the board, where its current status can be checked.
  const verified = exact.filter(n => n.answer === 'yes' && (MESSAGE.test(n.proof) || GPT.test(n.proof)));
  const hasTime = n => !DAY.test(n.date) && Number.isFinite(Date.parse(n.date));
  const unconditional = verified.filter(n => hasTime(n) && !conditionOf(n));
  const [latest] = unconditional.sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
  const listedYes = latest && { source: `decision ${latest.id} (${GPT.test(latest.proof) ? 'Warwick, recorded by GPT' : 'Warwick'})`, at: Date.parse(latest.date) };
  const [winner] = [appYes, listedYes, otherYes].filter(yes => yes?.source).sort((a, b) => b.at - a.at);
  const newestYes = winner?.at ?? -Infinity;
  const couldBeAtOrAfter = n => {
    const at = Date.parse(n.date);
    return !Number.isFinite(at) || (DAY.test(n.date) ? at + 86_400_000 > newestYes : at >= newestYes);
  };
  const appNo = appRefusals.find(couldBeAtOrAfter);
  if (appNo) return { reason: `the Staple App question ${appNo.id} was answered no or passed back`, blocks: true };
  for (const note of active.filter(couldBeAtOrAfter)) {
    const scope = decisionScope(note, change);
    if (scope === 'change' && note.answer === 'no') {
      const timing = Date.parse(note.date) >= newestYes ? '' : ' and does not say which came last';
      return { reason: `decision ${note.id} records a refusal for this change${timing}`, blocks: true };
    }
    if (scope === 'unclear' || (scope === 'change' && note.answer === 'other')) {
      return { reason: `decision ${note.id} names this change but does not give a clear answer about going live`, blocks: true };
    }
  }
  const uncertain = verified.find(n => couldBeAtOrAfter(n) && (!hasTime(n) || conditionOf(n)));
  if (uncertain) {
    const condition = conditionOf(uncertain);
    const detail = condition ? `contains words somebody must read: ${quote(condition)}` : 'has no usable time';
    return { reason: `decision ${uncertain.id} ${detail}`, blocks: true };
  }
  if (winner) return winner === appYes ? { source: winner.source, app: true } : { source: winner.source };
  if (otherYes?.reason) return otherYes;
  if (exact.length) return refuse('the decisions list has no verified direct yes for this change');
  if (scoped.length) return refuse('the decision does not cover everything this change now needs a yes for');
  return refuse('there is no go-live yes for this change');
}

export async function checkGoLiveApproval(change, { board, company, requester, warwick, decisions }) {
  if (!change.needs?.length) throw new Error('say what this change needs a yes for');
  const listed = await board.approvals(company);
  if (!Array.isArray(listed)) throw new Error('the board gave no list of questions');
  const questions = listed.filter(a => a.type === 'request_board_approval' && a.companyId === company
    && a.requestedByAgentId === requester && ID.test(a.id ?? '') && asksAbout(a, change));
  const matches = questions.filter(a => covers(words(a), change));
  const latest = matches.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
  const answer = latest && await board.approval(latest.id);
  let appYes;
  if (answer?.status === 'approved') {
    const result = fromBoard(answer, latest, warwick);
    if (result.reason) return result;
    appYes = { id: latest.id, source: result.source, at: Date.parse(answer.decidedAt) };
  } else if (latest && !['pending', 'cancelled'].includes(answer?.status)) return fromBoard(answer, latest, warwick);
  if (answer?.status === 'cancelled' && !ELSEWHERE.test(answer.decisionNote ?? '')) return fromBoard(answer, latest, warwick);
  const appRefusals = [];
  for (const asked of matches.filter(a => a !== latest && a.status === 'rejected')) {
    const oldAnswer = await board.approval(asked.id);
    const result = judge(oldAnswer, asked);
    if (result?.answer !== 'rejected') return refuse('the board changed an earlier refusal while checking this change');
    appRefusals.push({ id: asked.id, date: oldAnswer.decidedAt });
  }
  // A later no counts whoever asked and however the question was worded.
  for (const a of listed.filter(a => a.companyId === company && a.id !== latest?.id && ['rejected', 'revision_requested'].includes(a.status))) {
    if (names(`${a.payload?.title ?? ''}\n${(a.payload?.summary ?? '').split('\n')[0]}`, change)) appRefusals.push({ id: a.id, date: a.decidedAt });
  }
  const decision = chooseApproval(await decisions(), change, appYes, prYes(change), appRefusals);
  if (decision.blocks) return refuse(decision.reason);
  if (decision.app) return { source: decision.source };
  const reason = `Already answered in ${decision.source}.`;
  if (answer?.status === 'cancelled' && (decision.reason || answer.decisionNote !== reason)) return fromBoard(answer, latest, warwick);
  if (decision.reason) {
    if (latest) return fromBoard(answer, latest, warwick);
    if (questions.length) return refuse('the Staple App question does not cover everything this change now needs a yes for');
    return decision;
  }
  const warnings = [];
  const pending = matches.filter(a => a.status === 'pending');
  const me = pending.length ? await board.me().catch(() => null) : null;
  const canWithdraw = me?.id === requester && me?.companyId === company;
  for (const asked of pending) {
    const current = await board.approval(asked.id);
    if (current?.status !== 'pending') {
      if (current?.status === 'cancelled' && current.decisionNote === reason) continue;
      const result = fromBoard(current, asked, warwick);
      if (result.reason) return result;
      continue;
    }
    const result = judge(current, asked);
    if (result) return refuse(result.reason);
    const notice = `Staple App question ${asked.id} is still open. The asker can withdraw it. ${reason}`;
    if (!canWithdraw) { warnings.push(notice); continue; }
    let withdrawn;
    try {
      withdrawn = await board.withdraw(asked.id, reason);
    } catch {
      withdrawn = await board.approval(asked.id);
    }
    if (withdrawn?.status === 'pending' && !judge(withdrawn, asked)) {
      warnings.push(notice);
      continue;
    }
    if (withdrawn?.status !== 'cancelled' || withdrawn.decisionNote !== reason) {
      const updated = fromBoard(withdrawn, asked, warwick);
      if (updated.reason) return updated;
      continue;
    }
    // Check the board did not return another or changed question in the withdrawal reply.
    const checked = judge({ ...withdrawn, status: 'pending' }, asked);
    if (checked) return refuse(checked.reason);
  }
  return warnings.length ? { ...decision, warnings } : decision;
}

async function listed(env) {
  const drive = process.platform === 'win32' ? 'C:' : '/mnt/c';
  try {
    const { readRegister } = await import(pathToFileURL(`${drive}/ClaudeStuff/Shared/decisions/src/core/decisionRegister.mjs`));
    return (await readRegister(env.DECISIONS_DIR || `${drive}/Vault/Decisions`)).notes;
  } catch {
    throw new Error('the existing decisions list could not be read');
  }
}

/** What was asked and answered yes about this PR going live, for its checker to compare with the change. It is no approval. */
export const answeredYes = (number, notes) => notes.filter(n => !over(n) && n.answer === 'yes' && LIVE.test(`${n.question ?? ''}\n${n.covers ?? ''}`)
  && named(`${n.question ?? ''}\n${n.covers ?? ''}`).flat().includes(number)).map(n => `${n.question ?? ''}${n.said ? `\n${n.said}` : ''}\nIt covers: ${n.covers ?? ''}`.trim());
export const readAnsweredYes = async (number, env = process.env) => answeredYes(number, await listed(env));

export async function readGoLiveApproval(change, { env = process.env } = {}) {
  const company = env.STAPLE_RELEASE_COMPANY_ID, requester = env.STAPLE_RELEASE_REQUESTER_ID, warwick = env.STAPLE_RELEASE_WARWICK_ID;
  const keyFile = env.STAPLE_RELEASE_BOARD_KEY_FILE || env.STAPLE_ASK_KEY_FILE;
  const url = env.STAPLE_INSTALL_BASE || env.STAPLE_URL;
  if (!company || !requester || !warwick) throw new Error('set the Staple company, asker and Warwick user IDs before checking a yes');
  const board = client(settings({ STAPLE_URL: url, STAPLE_ASK_KEY_FILE: keyFile }));
  const decisions = () => listed(env);
  return checkGoLiveApproval(change, { board, company, requester, warwick, decisions });
}
