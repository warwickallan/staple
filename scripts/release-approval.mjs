// Warwick's yes comes from the board or the register. The milestone still records a yes from GPT or Crumpet.
import { pathToFileURL } from 'node:url';
import { client, hideKeys, judge, settings } from './ask-a-person.mjs';

const COMMIT = /^[0-9a-f]{40}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const ID = /^[a-z0-9][a-z0-9-]{0,119}$/i;
const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const MESSAGE = new RegExp(`^${UUID} ${UUID}$`, 'i');
const GPT = new RegExp(`^recorded by GPT from ChatGPT, not read in the chat: comment ${UUID}$`, 'i');
const SUBJECT = '(Release|Hot fix) (\\d+)';
const TITLE = new RegExp(`^May ${SUBJECT} go live\\?$`);
const SCOPE = new RegExp(`^${SUBJECT}, commit ([0-9a-f]{40}), (?:with Release \\d+ inside it, )?goes on (?:the )?live\\b`);
const BOARD_SCOPE = new RegExp(`^${SUBJECT}, commit ([0-9a-f]{40}), goes on the live Staple board\\.(?:\\r?\\n|$)`);
const ELSEWHERE = /^Already answered in (?:decision |the milestone Yes: line from (?:GPT|Crumpet)\b)/;
const MILESTONE_YES = /^(GPT|Crumpet), (.+), (\d{4}-\d{2}-\d{2} \d{2}:\d{2}Z), for ([0-9a-f]{40})$/;
const CONDITION = /\b(?:only|except|unless|provided|subject to|once|when|if|until|after|before|pending|not yet|tomorrow|but|though|wait|till|later|not (?:tonight|today|now))\b/i;
const RELEASE_STOP = /\b(?:(?:hold|stop|pause|defer|postpone|cancel|withdraw|revoke)\b[^.\n]*\b(?:release|hot fix|go live)|(?:not|never|don['’]t)\s+(?:go live|release|deploy))\b/i;
const ABOUT_ASKING = /\b(?:approval links?|approv(?:e|ed) (?:something twice|it twice)|ask(?:ing)? (?:Warwick )?again|answer twice)\b/i;
const refuse = reason => ({ reason });
const sameRelease = (m, release) => m?.[1].toLowerCase() === (release.hotfix ? 'hot fix' : 'release') && Number(m[2]) === release.number;
/** However it is written: "Release 14", "Release #14", "Releases 13 and 14", or only the commit. */
const names = (text, release, sha) => text.toLowerCase().includes(sha)
  || [...text.matchAll(/\b(?:releases?|hot ?fix(?:es)?)\s*(?:number\s*|no\.?\s*)?((?:#?\d+(?:\s*(?:,|and|or|&|to)\s*)?)+)/gi)]
    .some(m => m[1].match(/\d+/g).map(Number).includes(release.number));
const quote = words => JSON.stringify(hideKeys([words]).texts[0].slice(0, 240));

export function releaseQuestion(release, sha) {
  const name = `${release.hotfix ? 'Hot fix' : 'Release'} ${release.number}`;
  return { kind: 'release', title: `May ${name} go live?`, summary: `${name}, commit ${sha}, goes on the live Staple board.` };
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

function milestoneYes(release, sha) {
  const line = MILESTONE_YES.exec(release.yes ?? '');
  if (!line) return null;
  const [, who, where, when, commit] = line;
  if (commit !== sha) return refuse(`the milestone yes from ${who} was for a different commit`);
  if (/\b(?:only after|not until|unless|provided|subject to)\b/i.test(where)) return refuse(`the milestone yes contains a condition: ${quote(where)}`);
  const at = Date.parse(when.replace(' ', 'T'));
  if (!Number.isFinite(at)) return refuse(`the milestone yes from ${who} has no usable time`);
  return { source: `the milestone Yes: line from ${who} at ${when}`, at };
}

function decisionScope(note, release, sha) {
  const body = `${note.words ?? ''}\n${note.covers ?? ''}`;
  if (!names(`${note.question ?? ''}\n${body}`, release, sha)) return null;
  if (note.kind === 'go live' || RELEASE_STOP.test(body)) return 'release';
  if (ABOUT_ASKING.test(body) && !names(body, release, sha)) return null;
  return 'unclear';
}

function conditionOf(note) {
  if (CONDITION.test(note.words ?? '')) return note.words;
  if (CONDITION.test(note.covers) || new Set(note.covers.match(/\b[0-9a-f]{40}\b/gi)).size > 1) return note.covers;
  return null;
}

function chooseApproval(notes, release, sha, appYes, legacyYes, appRefusals) {
  const active = notes.filter(n => !/^(?:replaced by|ended)\b/.test(n.state));
  const scoped = active.filter(n => n.kind === 'go live' && n.state === 'for that one time' && !n.partly?.length)
    .map(n => [n, SCOPE.exec(n.covers)]).filter(([, scope]) => scope);
  const exact = scoped.filter(([, scope]) => sameRelease(scope, release) && scope[3] === sha);
  // The register records Warwick's original words, or a verified comment from GPT's own seat.
  // A copied App resolution must still be read on the board, where its current status can be checked.
  const verified = exact.map(([n]) => n).filter(n => n.answer === 'yes' && (MESSAGE.test(n.proof) || GPT.test(n.proof)));
  const hasTime = n => !DAY.test(n.date) && Number.isFinite(Date.parse(n.date));
  const unconditional = verified.filter(n => hasTime(n) && !conditionOf(n));
  const [latest] = unconditional.sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
  const listedYes = latest && { source: `decision ${latest.id} (${GPT.test(latest.proof) ? 'Warwick, recorded by GPT' : 'Warwick'})`, at: Date.parse(latest.date) };
  const [winner] = [appYes, listedYes, legacyYes].filter(yes => yes?.source).sort((a, b) => b.at - a.at);
  const newestYes = winner?.at ?? -Infinity;
  const couldBeAtOrAfter = n => {
    const at = Date.parse(n.date);
    return !Number.isFinite(at) || (DAY.test(n.date) ? at + 86_400_000 > newestYes : at >= newestYes);
  };
  const appNo = appRefusals.find(couldBeAtOrAfter);
  if (appNo) return { reason: `the Staple App question ${appNo.id} was answered no or passed back`, blocks: true };
  for (const note of active.filter(couldBeAtOrAfter)) {
    const scope = decisionScope(note, release, sha);
    if (scope === 'release' && note.answer === 'no') {
      const timing = Date.parse(note.date) >= newestYes ? '' : ' and does not say which came last';
      return { reason: `decision ${note.id} records a refusal for this release${timing}`, blocks: true };
    }
    if (scope === 'unclear' || (scope === 'release' && note.answer === 'other')) {
      return { reason: `decision ${note.id} names this release but does not give a clear answer about going live`, blocks: true };
    }
  }
  const uncertain = verified.find(n => couldBeAtOrAfter(n) && (!hasTime(n) || conditionOf(n)));
  if (uncertain) {
    const condition = conditionOf(uncertain);
    const detail = condition ? `contains words somebody must read: ${quote(condition)}` : 'has no usable time';
    return { reason: `decision ${uncertain.id} ${detail}`, blocks: true };
  }
  if (winner) return winner === appYes ? { source: winner.source, app: true } : { source: winner.source };
  if (legacyYes?.reason) return legacyYes;
  if (exact.length) return refuse('the decisions list has no verified direct yes for this release');
  if (scoped.some(([, scope]) => sameRelease(scope, release))) return refuse('the decision was for a different commit');
  if (scoped.some(([, scope]) => scope[3] === sha)) return refuse('the decision was for a different release');
  return refuse('there is no go-live yes for this release and commit');
}

export async function checkReleaseApproval(release, sha, { board, company, requester, warwick, decisions }) {
  if (!COMMIT.test(sha) || release.commit !== sha) return refuse('this release names a different commit');
  const listed = await board.approvals(company);
  if (!Array.isArray(listed)) throw new Error('the board gave no list of questions');
  const questions = listed.filter(a => a.type === 'request_board_approval' && a.companyId === company
    && a.requestedByAgentId === requester && ID.test(a.id ?? '') && a.payload?.kind === 'release' && TITLE.test(a.payload.title ?? ''));
  const target = questions.filter(a => sameRelease(TITLE.exec(a.payload.title), release));
  const matches = target.filter(a => {
    const scope = BOARD_SCOPE.exec(a.payload.summary ?? '');
    return sameRelease(scope, release) && scope[3] === sha;
  });
  const latest = matches.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
  const answer = latest && await board.approval(latest.id);
  let appYes;
  if (answer?.status === 'approved') {
    const result = fromBoard(answer, latest, warwick);
    if (result.reason) return result;
    appYes = { source: result.source, at: Date.parse(answer.decidedAt) };
  } else if (latest && !['pending', 'cancelled'].includes(answer?.status)) return fromBoard(answer, latest, warwick);
  if (answer?.status === 'cancelled' && !ELSEWHERE.test(answer.decisionNote ?? '')) return fromBoard(answer, latest, warwick);
  const appRefusals = [];
  for (const asked of matches.filter(a => a !== latest && a.status === 'rejected')) {
    const oldAnswer = await board.approval(asked.id);
    const result = judge(oldAnswer, asked);
    if (result?.answer !== 'rejected') return refuse('the board changed an earlier refusal while checking this release');
    appRefusals.push({ id: asked.id, date: oldAnswer.decidedAt });
  }
  // A later no counts whoever asked and however the question was worded.
  for (const a of listed.filter(a => a.companyId === company && a.id !== latest?.id && ['rejected', 'revision_requested'].includes(a.status))) {
    const words = `${a.payload?.title ?? ''}\n${(a.payload?.summary ?? '').split('\n')[0]}`;
    if (names(words, release, sha)) appRefusals.push({ id: a.id, date: a.decidedAt });
  }
  const decision = chooseApproval(await decisions(), release, sha, appYes, milestoneYes(release, sha), appRefusals);
  if (decision.blocks) return refuse(decision.reason);
  if (decision.app) return { source: decision.source };
  const reason = `Already answered in ${decision.source}.`;
  if (answer?.status === 'cancelled' && (decision.reason || answer.decisionNote !== reason)) return fromBoard(answer, latest, warwick);
  if (decision.reason) {
    if (latest) return fromBoard(answer, latest, warwick);
    if (target.length) return refuse('the Staple App question was for a different commit');
    if (questions.some(a => BOARD_SCOPE.exec(a.payload.summary ?? '')?.[3] === sha)) return refuse('the Staple App question was for a different release');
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

export async function readReleaseApproval(release, sha, { optional = false, env = process.env } = {}) {
  const company = env.STAPLE_RELEASE_COMPANY_ID, requester = env.STAPLE_RELEASE_REQUESTER_ID, warwick = env.STAPLE_RELEASE_WARWICK_ID;
  const keyFile = env.STAPLE_RELEASE_BOARD_KEY_FILE || env.STAPLE_ASK_KEY_FILE;
  const url = env.STAPLE_INSTALL_BASE || env.STAPLE_URL;
  if (optional && (!company || !requester || !warwick || !keyFile || !url)) return null;
  if (!company || !requester || !warwick) throw new Error('set the Staple company, release requester and Warwick user IDs before checking a release');
  const board = client(settings({ STAPLE_URL: url, STAPLE_ASK_KEY_FILE: keyFile }));
  const drive = process.platform === 'win32' ? 'C:' : '/mnt/c';
  const decisions = async () => {
    try {
      const { readRegister } = await import(pathToFileURL(`${drive}/ClaudeStuff/Shared/decisions/src/core/decisionRegister.mjs`));
      return (await readRegister(env.DECISIONS_DIR || `${drive}/Vault/Decisions`)).notes;
    } catch {
      throw new Error('the existing decisions list could not be read');
    }
  };
  return checkReleaseApproval(release, sha, { board, company, requester, warwick, decisions });
}
