// A release uses the original board answer or a decision from the existing register.
import { pathToFileURL } from 'node:url';
import { client, judge, settings } from './ask-a-person.mjs';

const COMMIT = /^[0-9a-f]{40}$/;
const ID = /^[a-z0-9][a-z0-9-]{0,119}$/i;
const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const MESSAGE = new RegExp(`^${UUID} ${UUID}$`, 'i');
const GPT = new RegExp(`^recorded by GPT from ChatGPT, not read in the chat: comment ${UUID}$`, 'i');
const SUBJECT = '(Release|Hot fix) (\\d+)';
const TITLE = new RegExp(`^May ${SUBJECT} go live\\?$`);
const SCOPE = new RegExp(`^${SUBJECT}, commit ([0-9a-f]{40}), (?:with Release \\d+ inside it, )?goes on (?:the )?live\\b`);
const BOARD_SCOPE = new RegExp(`^${SUBJECT}, commit ([0-9a-f]{40}), goes on the live Staple board\\.(?:\\r?\\n|$)`);
const ELSEWHERE = 'Already answered in decision ';
const refuse = reason => ({ reason });
const sameRelease = (m, release) => m?.[1] === (release.hotfix ? 'Hot fix' : 'Release') && Number(m[2]) === release.number;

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
  return { source: `Staple App approval ${asked.id} from ${approver}` };
}

function fromDecisions(notes, release, sha) {
  const active = notes.filter(n => n.kind === 'go live' && n.state === 'for that one time' && !n.partly?.length);
  const scoped = active.map(n => [n, SCOPE.exec(n.covers)]).filter(([, scope]) => scope);
  const exact = scoped.filter(([, scope]) => sameRelease(scope, release) && scope[3] === sha);
  // The register records Warwick's original words, or a verified comment from GPT's own seat.
  // A copied App resolution must still be read on the board, where its current status can be checked.
  const verified = exact.filter(([n]) => MESSAGE.test(n.proof) || GPT.test(n.proof));
  if (verified.some(([n]) => n.answer !== 'yes')) return refuse('the decisions list records a refusal for this release and commit');
  if (verified.length) {
    const [n] = verified.sort(([a], [b]) => Date.parse(b.date) - Date.parse(a.date))[0];
    return { source: `decision ${n.id} (${GPT.test(n.proof) ? 'Warwick, recorded by GPT' : 'Warwick'})` };
  }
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
  if (latest && answer?.status === 'approved') return fromBoard(answer, latest, approvers);
  if (latest && !['pending', 'cancelled'].includes(answer?.status)) return fromBoard(answer, latest, approvers);
  if (answer?.status === 'cancelled' && !answer.decisionNote?.startsWith(ELSEWHERE)) return fromBoard(answer, latest, approvers);
  const decision = fromDecisions(await decisions(), release, sha);
  const reason = `Already answered in ${decision.source}.`;
  if (latest && answer?.status === 'cancelled' && (decision.reason || answer.decisionNote !== reason)) return fromBoard(answer, latest, approvers);
  if (decision.reason) {
    if (latest) return fromBoard(answer, latest, approvers);
    if (target.length) return refuse('the Staple App question was for a different commit');
    if (questions.some(a => BOARD_SCOPE.exec(a.payload.summary ?? '')?.[3] === sha)) return refuse('the Staple App question was for a different release');
    return decision;
  }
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
      if (error.status !== 409) return refuse(`the open Staple App question could not be withdrawn (${error.message})`);
      withdrawn = await board.approval(asked.id);
    }
    if (withdrawn?.status !== 'cancelled' || withdrawn.decisionNote !== reason) return fromBoard(withdrawn, asked, approvers);
    // Check the board did not return another or changed question in the withdrawal reply.
    const checked = judge({ ...withdrawn, status: 'pending' }, asked);
    if (checked) return refuse(checked.reason);
  }
  return decision;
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
