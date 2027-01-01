// A release uses the original board answer or a decision from the existing register.
import { pathToFileURL } from 'node:url';
import { client, judge, settings } from './ask-a-person.mjs';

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
const ELSEWHERE = 'Already answered in decision ';
const CONDITION = /\b(?:only|except|unless|provided|subject to|once|when|if|until|after|before|pending|not yet|tomorrow)\b/i;
const RELEASE_STOP = /\b(?:(?:hold|stop|pause|defer|postpone|cancel|withdraw|revoke)\b[^.\n]*\b(?:release|hot fix|go live)|(?:not|never|don['’]t)\s+(?:go live|release|deploy))\b/i;
const refuse = reason => ({ reason });
const sameRelease = (m, release) => m?.[1].toLowerCase() === (release.hotfix ? 'hot fix' : 'release') && Number(m[2]) === release.number;

export function releaseQuestion(release, sha) {
  const name = `${release.hotfix ? 'Hot fix' : 'Release'} ${release.number}`;
  return { kind: 'release', title: `May ${name} go live?`, summary: `${name}, commit ${sha}, goes on the live Staple board.` };
}

function fromBoard(answer, asked, approvers) {
  const result = judge(answer, asked);
  if (!result) return refuse('the Staple App question is still waiting for an answer');
  if (result.answer === 'passed_back') return refuse('the Staple App question was passed back');
  if (result.answer === 'rejected') return refuse('the Staple App question was answered no');
  if (result.answer !== 'approved') return refuse(result.reason);
  const approver = approvers.get(answer.decidedByUserId);
  if (!approver) return refuse('the Staple App answer did not come from Warwick, GPT or Crumpet');
  const note = answer.decisionNote?.trim() ?? '';
  if (note && !/^(?:(?:yes|approved)[.!]?|Decided via paired phone: [^\r\n]+)$/i.test(note)) {
    return refuse('the Staple App yes has a note whose conditions could not be checked');
  }
  return { source: `Staple App approval ${asked.id} from ${approver}` };
}

function namesRelease(note, release) {
  const scope = `${note.words ?? ''}\n${note.covers ?? ''}`;
  const subjects = `${note.question ?? ''}\n${scope}`.matchAll(new RegExp(`\\b${SUBJECT}\\b`, 'gi'));
  return [...subjects].some(m => sameRelease(m, release)) && (note.kind === 'go live' || RELEASE_STOP.test(scope));
}

function uncheckedCondition(note) {
  // Both the test-copy pass and the ordinary readiness checks run before any yes is used.
  const words = (note.words ?? '').replace(/^release when ready[.!]?$/i, 'release');
  const covers = note.covers.replace(/\bonce its checks are clean\b/i, '');
  return CONDITION.test(`${words}\n${covers}`) || new Set(covers.match(/\b[0-9a-f]{40}\b/gi)).size > 1;
}

function fromDecisions(notes, release, sha, appYes) {
  const active = notes.filter(n => !/^(?:replaced by|ended)\b/.test(n.state));
  const scoped = active.filter(n => n.kind === 'go live' && n.state === 'for that one time' && !n.partly?.length)
    .map(n => [n, SCOPE.exec(n.covers)]).filter(([, scope]) => scope);
  const exact = scoped.filter(([, scope]) => sameRelease(scope, release) && scope[3] === sha);
  // The register records Warwick's original words, or a verified comment from GPT's own seat.
  // A copied App resolution must still be read on the board, where its current status can be checked.
  const verified = exact.map(([n]) => n).filter(n => n.answer === 'yes' && (MESSAGE.test(n.proof) || GPT.test(n.proof)));
  const hasTime = n => !DAY.test(n.date) && Number.isFinite(Date.parse(n.date));
  const unconditional = verified.filter(n => hasTime(n) && !uncheckedCondition(n));
  const [latest] = unconditional.sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
  const newestYes = Math.max(appYes?.at ?? -Infinity, latest ? Date.parse(latest.date) : -Infinity);
  const couldBeAtOrAfter = n => {
    const at = Date.parse(n.date);
    return !Number.isFinite(at) || (DAY.test(n.date) ? at + 86_400_000 > newestYes : at >= newestYes);
  };
  const no = active.find(n => n.answer === 'no' && namesRelease(n, release) && couldBeAtOrAfter(n));
  if (no) {
    const reason = Date.parse(no.date) >= newestYes ? 'the decisions list records a refusal for this release'
      : 'the decisions list records a refusal for this release but does not say which came last';
    return { reason, blocks: true };
  }
  if (verified.some(n => couldBeAtOrAfter(n) && (!hasTime(n) || uncheckedCondition(n)))) {
    return { reason: 'the decision has conditions or timing that could not be checked', blocks: true };
  }
  if (appYes && appYes.at === newestYes) return { source: appYes.source, app: true };
  if (latest) return { source: `decision ${latest.id} (${GPT.test(latest.proof) ? 'Warwick, recorded by GPT' : 'Warwick'})` };
  if (exact.length) return refuse('the decisions list has no verified direct yes for this release');
  if (scoped.some(([, scope]) => sameRelease(scope, release))) return refuse('the decision was for a different commit');
  if (scoped.some(([, scope]) => scope[3] === sha)) return refuse('the decision was for a different release');
  return refuse('there is no go-live yes for this release and commit');
}

export async function checkReleaseApproval(release, sha, { board, company, requester, approvers, decisions }) {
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
    const result = fromBoard(answer, latest, approvers);
    if (result.reason) return result;
    appYes = { source: result.source, at: Date.parse(answer.decidedAt) };
  } else if (latest && !['pending', 'cancelled'].includes(answer?.status)) return fromBoard(answer, latest, approvers);
  if (answer?.status === 'cancelled' && !answer.decisionNote?.startsWith(ELSEWHERE)) return fromBoard(answer, latest, approvers);
  const decision = fromDecisions(await decisions(), release, sha, appYes);
  if (decision.blocks) return refuse(decision.reason);
  if (decision.app) return { source: decision.source };
  const reason = `Already answered in ${decision.source}.`;
  if (answer?.status === 'cancelled' && (decision.reason || answer.decisionNote !== reason)) return fromBoard(answer, latest, approvers);
  if (decision.reason) {
    if (latest) return fromBoard(answer, latest, approvers);
    if (target.length) return refuse('the Staple App question was for a different commit');
    if (questions.some(a => BOARD_SCOPE.exec(a.payload.summary ?? '')?.[3] === sha)) return refuse('the Staple App question was for a different release');
    return decision;
  }
  const warnings = [];
  for (const asked of matches.filter(a => a.status === 'pending')) {
    const current = asked === latest ? answer : await board.approval(asked.id);
    if (current?.status !== 'pending') {
      if (current?.status === 'cancelled' && current.decisionNote === reason) continue;
      const result = fromBoard(current, asked, approvers);
      if (result.reason) return result;
      continue;
    }
    const result = judge(current, asked);
    if (result) return refuse(result.reason);
    let withdrawn;
    try {
      withdrawn = await board.withdraw(asked.id, reason);
    } catch (error) {
      if (![403, 409].includes(error.status)) return refuse(`the open Staple App question could not be withdrawn (${error.message})`);
      withdrawn = await board.approval(asked.id);
      if (error.status === 403 && withdrawn?.status === 'pending' && !judge(withdrawn, asked)) {
        warnings.push(`Staple App question ${asked.id} is still open. Only the asker or an authorized board user can withdraw it. ${reason}`);
        continue;
      }
    }
    if (withdrawn?.status !== 'cancelled' || withdrawn.decisionNote !== reason) return fromBoard(withdrawn, asked, approvers);
    // Check the board did not return another or changed question in the withdrawal reply.
    const checked = judge({ ...withdrawn, status: 'pending' }, asked);
    if (checked) return refuse(checked.reason);
  }
  return warnings.length ? { ...decision, warnings } : decision;
}

export async function readReleaseApproval(release, sha, env = process.env) {
  const company = env.STAPLE_RELEASE_COMPANY_ID, requester = env.STAPLE_RELEASE_REQUESTER_ID;
  const approvers = new Map([['Warwick', env.STAPLE_RELEASE_WARWICK_ID], ['GPT', env.STAPLE_RELEASE_GPT_ID], ['Crumpet', env.STAPLE_RELEASE_CRUMPET_ID]]
    .filter(([, id]) => id).map(([name, id]) => [id, name]));
  if (!company || !requester || !env.STAPLE_RELEASE_WARWICK_ID) throw new Error('set the Staple company, release requester and Warwick user IDs before checking a release');
  const board = client(settings({ STAPLE_URL: env.STAPLE_INSTALL_BASE || env.STAPLE_URL,
    STAPLE_ASK_KEY_FILE: env.STAPLE_RELEASE_BOARD_KEY_FILE || env.STAPLE_ASK_KEY_FILE }));
  const drive = process.platform === 'win32' ? 'C:' : '/mnt/c';
  const decisions = async () => {
    try {
      const { readRegister } = await import(pathToFileURL(`${drive}/ClaudeStuff/Shared/decisions/src/core/decisionRegister.mjs`));
      return (await readRegister(env.DECISIONS_DIR || `${drive}/Vault/Decisions`)).notes;
    } catch {
      throw new Error('the existing decisions list could not be read');
    }
  };
  return checkReleaseApproval(release, sha, { board, company, requester, approvers, decisions });
}
