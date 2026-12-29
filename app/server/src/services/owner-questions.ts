import { createHash } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import { activityLog, agents, authUsers, issueThreadInteractions, issues, type Db } from "@paperclipai/db";
import {
  isUuidLike,
  questionSetToAskUserQuestionsPayload,
  type AskUserQuestionsPayload,
  type AskUserQuestionsResult,
} from "@paperclipai/shared";
import { z } from "zod";
import { PASSED_BACK_NO_REASON, plainWords } from "../lib/approval-words.js";
import { badRequest, conflict, forbidden, notFound, unprocessable } from "../errors.js";
import { logActivity } from "./activity-log.js";
import { issueReadSqlCondition, type AuthorizationActor } from "./authorization.js";
import { issueThreadInteractionService } from "./issue-thread-interactions.js";
import { governedActionPayloadSql } from "./issue-question-context.js";
import { pendingReviewQuestionPayload } from "./question-interaction-answers.js";

/**
 * GH-409: a question for the owner is Paperclip's own ask_user_questions card.
 * Nothing here stores questions of its own: this only asks with everything the
 * owner needs to decide, reads the same record back, and notes in the activity
 * log that the asker acted on the answer.
 */
const ACTED_ON = "issue.owner_question_acted_on";
const QUESTION_ID = "owner_question";

export const askOwnerSchema = z
  .object({
    question: z.string().trim().min(8).max(600),
    choices: z
      .array(z.object({ label: z.string().trim().min(1).max(120), detail: z.string().trim().min(1).max(300).optional() }).strict())
      .min(2)
      .max(4),
    /** Which choice the asker would pick, counted from 1, and why. */
    pick: z.number().int().min(1).max(4),
    because: z.string().trim().min(8).max(600),
    neededBy: z.string().datetime({ offset: true }).nullable().optional(),
    /** Can be undone and needs no fingerprint, so an answer screen may save it. Never spending, deleting, a release, or access. */
    ordinary: z.literal(true).optional(),
    /** Questions like this one that the asker has been shown and still means to ask past. */
    seen: z.array(z.string().guid()).max(50).optional(),
    /** GH-504: the passed-back question this asks again, when the new words are too different to tell. */
    again: z.string().guid().optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.pick > value.choices.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["pick"], message: "pick must be one of the choices" });
    }
    if (new Set(value.choices.map((choice) => choice.label.toLowerCase())).size !== value.choices.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["choices"], message: "each choice must be different" });
    }
  });
export type AskOwner = z.infer<typeof askOwnerSchema>;
export const actedOnSchema = z.object({ did: z.string().trim().min(1).max(1000) }).strict();
export const withdrawOwnerQuestionSchema = z.object({ reason: z.string().trim().min(1).max(1000) }).strict();

const SMALL_WORDS = new Set(
  "a an and any are as at be by can do does for from has have how i if in is it its may me my not now of on or our shall should so that the their them then there this to up us was we what when which who will with would yes you your".split(" "),
);
const wordsOf = (text: string) =>
  new Set((text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((word) => !SMALL_WORDS.has(word)));

/** Most of the shorter question's meaningful words are in the other one. */
export function looksAlike(a: string, b: string): boolean {
  const flat = (text: string) => (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join(" ");
  if (flat(a) === flat(b)) return true;
  const one = wordsOf(a);
  const two = wordsOf(b);
  const shared = [...one].filter((word) => two.has(word)).length;
  return shared >= 3 && shared / Math.min(one.size, two.size) >= 0.6;
}

type Row = Awaited<ReturnType<typeof readRows>>[number];

function readRows(db: Db, where: SQL | undefined, order: SQL[], limit: number) {
  return db
    .select({
      interaction: issueThreadInteractions,
      card: issues.identifier,
      cardTitle: issues.title,
      cardStatus: issues.status,
      visibility: issues.visibility,
      askedBy: agents.name,
      answeredBy: authUsers.name,
    })
    .from(issueThreadInteractions)
    .innerJoin(issues, eq(issues.id, issueThreadInteractions.issueId))
    .leftJoin(agents, eq(agents.id, issueThreadInteractions.createdByAgentId))
    .leftJoin(authUsers, eq(authUsers.id, issueThreadInteractions.resolvedByUserId))
    .where(and(eq(issueThreadInteractions.kind, "ask_user_questions"), where))
    .orderBy(...order)
    .limit(limit);
}

/** Written with an answer given on an answer screen, so the card and the asker both see where it came from. */
const throughNote = (screen: string) => `Saved through ${screen}.`;
const THROUGH = /^Saved through (.+)\.$/s;

const isOwnerQuestion = sql<boolean>`${issueThreadInteractions.payload}->'ownerQuestion' is not null`;
const cardIsOpen = sql<boolean>`${issues.status} not in ('done', 'cancelled')`;
const cardClosed = (row: Row) => row.cardStatus === "done" || row.cardStatus === "cancelled";

/** More than this can't be read properly on a phone. An agent's own question to the owner is always well inside it. */
const PHONE_TEXT = 2000;
const PHONE_CHOICES = 8;

/** One card that can't be read must not hide the rest, so it is still listed, for the board. */
function shown(row: Row): ReturnType<typeof read> {
  try {
    return read(row);
  } catch {
    const question = row.interaction.title ?? "";
    const wording = createHash("sha256").update(JSON.stringify([row.interaction.id, question])).digest("hex");
    const payload = row.interaction.payload as AskUserQuestionsPayload;
    return { payload, questionId: "", question, because: null, neededBy: null, choices: [], wording, canAnswer: false, ownWords: false };
  }
}

/** What a person is shown, and a fingerprint of exactly that. */
function read(row: Row) {
  const payload = pendingReviewQuestionPayload(
    row.interaction.payload as AskUserQuestionsPayload,
    row.interaction.idempotencyKey,
  );
  const question = payload.questions[0];
  const presented = payload.questionSet?.questions[0];
  const recommended = new Set((presented?.options ?? []).filter((option) => option.recommended).map((option) => option.id));
  const choices = (question?.options ?? [])
    .filter((option) => !option.freeText)
    .map((option) => ({
      id: option.id,
      label: option.label,
      detail: option.description ?? null,
      pick: recommended.has(option.id),
    }));
  const text = question?.prompt ?? row.interaction.title ?? "";
  const because = payload.ownerQuestion?.because ?? question?.helpText ?? null;
  const neededBy = payload.ownerQuestion?.neededBy ?? null;
  const wording = createHash("sha256")
    .update(JSON.stringify([text, because, neededBy, choices.map((c) => [c.id, c.label, c.detail, c.pick])]))
    .digest("hex");
  // The phone answers one question with one choice or the person's own words. Anything else opens on the board.
  const canAnswer =
    payload.questions.length === 1 &&
    question!.selectionMode === "single" &&
    !presented?.textValidation &&
    text.trim() !== "" &&
    choices.length <= PHONE_CHOICES &&
    [text, because ?? "", ...choices.flatMap((c) => [c.label, c.detail ?? ""])].every((part) => part.length <= PHONE_TEXT);
  return { payload, questionId: question?.id ?? "", question: text, because, neededBy, choices, wording, canAnswer, ownWords: question?.allowOther !== false };
}

function answerOf(row: Row): { choice: string | null; words: string; at: string; by: string | null; through: string | null } | null {
  if (row.interaction.status !== "answered" || !row.interaction.resolvedByUserId || !row.interaction.resolvedAt) return null;
  const result = row.interaction.result as AskUserQuestionsResult | null;
  const given = result?.answers[0];
  if (!given) return null;
  const choice = shown(row).choices.find((option) => given.optionIds.includes(option.id)) ?? null;
  return {
    choice: choice?.id ?? null,
    words: given.otherText ?? choice?.label ?? "",
    at: row.interaction.resolvedAt.toISOString(),
    by: row.answeredBy,
    through: THROUGH.exec(result?.summaryMarkdown ?? "")?.[1] ?? null,
  };
}

/** GH-504: the person sent it back to whoever asked. It is closed, and it was never answered. */
const passedBack = (row: Row) => (row.interaction.result as AskUserQuestionsResult | null)?.passedBack === true && row.interaction.status === "cancelled";

/** Where a question has got to. Only a signed-in person's answer counts as an answer. */
function stateOf(row: Row): { state: "open" | "answered" | "closed"; why: string | null } {
  if (answerOf(row)) return { state: "answered", why: null };
  if (row.interaction.status === "pending") {
    if (row.interaction.dismissedAt) return { state: "closed", why: "It was put aside without an answer." };
    if (cardClosed(row)) return { state: "closed", why: "Its card was finished before anyone answered." };
    return { state: "open", why: null };
  }
  const result = row.interaction.result as AskUserQuestionsResult | null;
  if (passedBack(row)) return { state: "closed", why: result?.reason ?? PASSED_BACK_NO_REASON };
  if (result?.outcome === "withdrawn") return { state: "closed", why: result.reason ?? "It was withdrawn." };
  if (result?.outcome === "issue_closed") return { state: "closed", why: "Its card was finished before anyone answered." };
  return { state: "closed", why: result?.reason ?? "It was closed without an answer." };
}

/** Marked so by its asker, and on a card anyone on the board may read. A question nobody marked is not ordinary. */
const isOrdinary = (row: Row) =>
  row.visibility !== "private" && (row.interaction.payload as AskUserQuestionsPayload).ownerQuestion?.ordinary === true;

const withdrawnByAsker = (row: Row) =>
  row.interaction.resolvedByAgentId !== null && row.interaction.resolvedByAgentId === row.interaction.createdByAgentId;

export function ownerQuestionService(db: Db) {
  const interactions = issueThreadInteractionService(db);

  /** An answer acted on, or a closing seen. Kept per state, so a later answer is carried again. */
  async function actedOn(companyId: string, ids: string[]) {
    if (ids.length === 0) return new Map<string, { at: string; did: string }>();
    const rows = await db
      .select({ details: activityLog.details, at: activityLog.createdAt })
      .from(activityLog)
      .where(
        and(
          eq(activityLog.companyId, companyId),
          eq(activityLog.action, ACTED_ON),
          inArray(sql`${activityLog.details}->>'interactionId'`, ids),
        ),
      )
      .orderBy(asc(activityLog.createdAt));
    return new Map(
      rows.map((row) => [
        `${row.details?.interactionId}:${row.details?.state}`,
        { at: row.at.toISOString(), did: String(row.details?.did ?? "") },
      ]),
    );
  }

  const view = (row: Row, acted: Map<string, { at: string; did: string }>) => {
    const { question, because, neededBy, choices, wording } = shown(row);
    const { state, why } = stateOf(row);
    return {
      id: row.interaction.id,
      issueId: row.interaction.issueId,
      card: row.card,
      cardTitle: row.cardTitle,
      private: row.visibility === "private",
      askedBy: { id: row.interaction.createdByAgentId, name: row.askedBy },
      question,
      because,
      choices,
      /** Sent back with an answer, so it only counts against these exact words. */
      wording,
      neededBy,
      ordinary: isOrdinary(row),
      askedAt: row.interaction.createdAt.toISOString(),
      state,
      why,
      passedBack: passedBack(row),
      closedAt: state === "closed" ? (row.interaction.resolvedAt ?? row.interaction.dismissedAt ?? row.interaction.updatedAt).toISOString() : null,
      answer: answerOf(row),
      actedOn: acted.get(`${row.interaction.id}:${state}`) ?? null,
    };
  };

  async function one(issue: { id: string; companyId: string }, id: string) {
    if (!isUuidLike(id)) throw notFound("Question not found");
    const [row] = await readRows(
      db,
      and(
        eq(issueThreadInteractions.id, id),
        eq(issueThreadInteractions.issueId, issue.id),
        eq(issueThreadInteractions.companyId, issue.companyId),
        isOwnerQuestion,
      ),
      [asc(issueThreadInteractions.createdAt)],
      1,
    );
    if (!row) throw notFound("Question not found");
    return row;
  }

  async function act(issue: { id: string; companyId: string }, id: string, state: string, did: string, agentId: string) {
    await logActivity(db, {
      companyId: issue.companyId,
      actorType: "agent",
      actorId: agentId,
      agentId,
      action: ACTED_ON,
      entityType: "issue",
      entityId: issue.id,
      details: { interactionId: id, state, did },
    });
  }

  /** The question, the reason given for the pick, and the choices, as one string of plain words. */
  const allWords = (question: string, because: string | null, choices: { label: string; detail?: string | null }[]) =>
    [question, because ?? "", ...choices.flatMap((choice) => [choice.label, choice.detail ?? ""])].map(plainWords).join("|");

  const assertAsker = (row: Row, agentId: string) => {
    if (row.interaction.createdByAgentId !== agentId) throw forbidden("Only the agent who asked can do this");
  };

  return {
    /** Open questions, and answers or closings their asker hasn't acted on yet. */
    async waiting(companyId: string, actor: AuthorizationActor) {
      const rows = await readRows(
        db,
        and(eq(issueThreadInteractions.companyId, companyId), isOwnerQuestion, await issueReadSqlCondition(db, actor)),
        [desc(issueThreadInteractions.createdAt)],
        2000,
      );
      const acted = await actedOn(companyId, rows.map((row) => row.interaction.id));
      return rows
        .filter((row) => !withdrawnByAsker(row))
        .map((row) => view(row, acted))
        .filter((item) => item.state === "open" || !item.actedOn);
    },

    async ask(issue: { id: string; companyId: string; status: string }, input: AskOwner, asker: { agentId: string; actor: AuthorizationActor }) {
      if (input.neededBy && Date.parse(input.neededBy) <= Date.now()) throw badRequest("neededBy must be in the future");
      const seen = [...new Set(input.seen ?? [])].sort();
      const [rows, readable] = await Promise.all([
        readRows(
          db,
          and(
            eq(issueThreadInteractions.companyId, issue.companyId),
            or(isOwnerQuestion, eq(issueThreadInteractions.status, "pending")),
            or(isNull(issues.conversationAgentId), isOwnerQuestion),
          ),
          [desc(issueThreadInteractions.createdAt)],
          5000,
        ),
        issueReadSqlCondition(db, asker.actor),
      ]);
      // GH-504. One that was passed back comes back only in new words, and only once.
      const sentBack = rows.filter((row) => row.interaction.createdByAgentId === asker.agentId && passedBack(row));
      const words = allWords(input.question, input.because, input.choices);
      if (sentBack.some((row) => { const was = shown(row); return allWords(was.question, was.because, was.choices) === words; })) {
        throw conflict("This was passed back in the same words. Ask it again in new words.", { code: "passed_back_same_words" });
      }
      const before = input.again
        ? sentBack.find((row) => row.interaction.id === input.again)
        : sentBack.find((row) => row.interaction.issueId === issue.id && looksAlike(shown(row).question, input.question));
      if (input.again && !before) throw badRequest("again must name a question of yours that was passed back");
      if (before && rows.some((row) => stateOf(row).state === "open" && (row.interaction.payload as AskUserQuestionsPayload).ownerQuestion?.passedBack?.id === before.interaction.id)) {
        throw conflict("You have already asked this one again, and it is still waiting", { code: "already_asked_again" });
      }
      const alike = rows.filter(
        (row) => ["open", "answered"].includes(stateOf(row).state) && looksAlike(shown(row).question, input.question),
      );
      const unseen = alike.filter((row) => !seen.includes(row.interaction.id));
      if (unseen.length > 0) {
        const visible = new Set(
          (
            await db
              .select({ id: issues.id })
              .from(issues)
              .where(and(inArray(issues.id, unseen.map((row) => row.interaction.issueId)), readable))
          ).map((row) => row.id),
        );
        const acted = await actedOn(issue.companyId, unseen.map((row) => row.interaction.id));
        return {
          asked: null,
          // A card the asker can't open is named by who asked, never by what it says.
          alike: unseen.map((row) =>
            visible.has(row.interaction.issueId)
              ? view(row, acted)
              : { id: row.interaction.id, private: true, askedBy: { id: row.interaction.createdByAgentId, name: row.askedBy }, state: stateOf(row).state },
          ),
        };
      }
      const payload = questionSetToAskUserQuestionsPayload({
        schema: "paperclip.question_set.v1",
        questions: [
          {
            id: QUESTION_ID,
            prompt: input.question,
            helpText: input.because,
            required: true,
            answerMode: "single_select",
            options: input.choices.map((choice, index) => ({
              id: `choice_${index + 1}`,
              label: choice.label,
              ...(choice.detail ? { description: choice.detail } : {}),
              ...(index + 1 === input.pick ? { recommended: true } : {}),
            })),
            customAnswer: { enabled: true, label: "In my own words" },
          },
        ],
      });
      const { seen: _seen, ...wording } = input;
      // GH-414: one that has ended isn't shown as alike, so it has to count here or asking again gets the ended one back.
      const ended = rows
        .filter(
          (row) =>
            row.interaction.issueId === issue.id &&
            row.interaction.createdByAgentId === asker.agentId &&
            stateOf(row).state === "closed" &&
            looksAlike(shown(row).question, input.question),
        )
        .map((row) => row.interaction.id)
        .sort();
      const created = await interactions.create(
        issue,
        {
          kind: "ask_user_questions",
          resolverPolicy: "human_only",
          continuationPolicy: "none",
          // The same request sent twice is one question; asking again on purpose is a new one.
          idempotencyKey: `owner-question:${createHash("sha256").update(JSON.stringify([asker.agentId, wording, seen, ended])).digest("hex")}`,
          title: input.question.slice(0, 240),
          payload: {
            ...payload,
            ownerQuestion: {
              because: input.because,
              neededBy: input.neededBy ?? null,
              ...(input.ordinary ? { ordinary: true as const } : {}),
              ...(before
                ? {
                    passedBack: {
                      id: before.interaction.id,
                      at: (before.interaction.resolvedAt ?? before.interaction.updatedAt).toISOString(),
                      reason: (before.interaction.result as AskUserQuestionsResult | null)?.reason ?? null,
                    },
                  }
                : {}),
            },
          },
        },
        { agentId: asker.agentId, authorizationActor: asker.actor },
        { supersedePendingSiblingInteractions: false },
      );
      const row = await one(issue, created.id);
      // It can end between the reading above and here. Never say a question was asked when nobody can answer it.
      if (stateOf(row).state !== "open") throw conflict("This question ended while it was being asked. Ask it again.", { code: "question_ended" });
      if (before && !(await actedOn(issue.companyId, [before.interaction.id])).has(`${before.interaction.id}:closed`)) {
        await act({ id: before.interaction.issueId, companyId: issue.companyId }, before.interaction.id, "closed", "Asked again in new words.", asker.agentId);
      }
      return { asked: view(row, new Map()), alike: [] };
    },

    async markActedOn(issue: { id: string; companyId: string }, id: string, did: string, agentId: string) {
      const row = await one(issue, id);
      assertAsker(row, agentId);
      const { state } = stateOf(row);
      if (state === "open") throw conflict("This question hasn't been answered yet", { code: "question_open" });
      const before = (await actedOn(issue.companyId, [id])).get(`${id}:${state}`);
      if (!before) await act(issue, id, state, did, agentId);
      return view(row, await actedOn(issue.companyId, [id]));
    },

    async withdraw(issue: { id: string; companyId: string; status: string }, id: string, reason: string, agentId: string) {
      const row = await one(issue, id);
      assertAsker(row, agentId);
      if (passedBack(row)) {
        // It is already off the list. This is the asker saying they won't be asking it again, and why.
        if (!(await actedOn(issue.companyId, [id])).has(`${id}:closed`)) await act(issue, id, "closed", `Withdrawn: ${reason}`, agentId);
        return view(row, await actedOn(issue.companyId, [id]));
      }
      await interactions.withdrawInteraction(issue, id, { reason }, { agentId });
      return view(await one(issue, id), new Map());
    },

    /** Everything a signed-in person can answer now, most urgent first: by deadline, then the longest waiting. */
    async forOwner(companyId: string, owner: AuthorizationActor) {
      const rows = await readRows(db, and(await answerable(companyId, owner), cardIsOpen), [asc(issueThreadInteractions.createdAt)], 500);
      return rows
        .map((row) => ({ row, ...shown(row) }))
        .sort((a, b) => (a.neededBy ? Date.parse(a.neededBy) : Infinity) - (b.neededBy ? Date.parse(b.neededBy) : Infinity) || 0);
    },

    /** GH-504. The question a person is passing back, if it is still theirs to pass back and still says what they saw. */
    async findToPassBack(
      companyId: string,
      owner: AuthorizationActor & { userId: string },
      input: { id: string; wording: string; reason: string | null },
    ) {
      const [row] = await readRows(
        db,
        and(eq(issueThreadInteractions.id, input.id), await answerable(companyId, owner, true)),
        [asc(issueThreadInteractions.createdAt)],
        1,
      );
      if (!row) throw notFound("Question not found");
      if (passedBack(row)) {
        const result = row.interaction.result as AskUserQuestionsResult;
        // The phone sends again when it never heard back.
        if (row.interaction.resolvedByUserId === owner.userId && (result.reason ?? null) === input.reason) return { row, done: true };
        throw conflict("This was already passed back, so nothing was saved", { code: "question_closed" });
      }
      if (answerOf(row)) throw conflict("This was already answered, so nothing was saved", { code: "question_answered" });
      if (stateOf(row).state !== "open") throw conflict("This question was closed, so nothing was saved", { code: "question_closed" });
      if (shown(row).wording !== input.wording) {
        throw conflict("This question changed after you opened it, so nothing was saved", { code: "question_changed" });
      }
      return { row, done: false };
    },

    /** One answer, saved once, against exactly the wording the person saw. An answer screen, named in `screen`, may save only an ordinary one. */
    async answer(
      companyId: string,
      owner: AuthorizationActor & { userId: string },
      input: { id: string; wording: string; choice?: string; words?: string },
      screen?: string,
    ) {
      if (!isUuidLike(input.id)) throw badRequest("id must be a valid question id");
      if ((input.choice === undefined) === (input.words === undefined)) throw badRequest("Send one choice, or your own words");
      if (input.words !== undefined && !input.words.trim()) throw badRequest("Your own words can't be empty");
      const [row] = await readRows(
        db,
        and(
          eq(issueThreadInteractions.id, input.id),
          await answerable(companyId, owner, true),
          // To a screen, a private card's question is one that isn't there: the same reply, from the same reading.
          screen === undefined ? undefined : ne(issues.visibility, "private"),
        ),
        [asc(issueThreadInteractions.createdAt)],
        1,
      );
      if (!row) throw notFound("Question not found");
      if (screen !== undefined && !isOrdinary(row)) {
        throw forbidden("This one has to be answered in the Staple App, so nothing was saved", { code: "question_not_ordinary" });
      }
      const now = shown(row);
      const same = now.wording === input.wording;
      const already = answerOf(row);
      if (already) {
        // The phone sends again when it never heard back. The same answer from the same person is that answer.
        const mine = row.interaction.resolvedByUserId === owner.userId && same;
        const equal = input.words !== undefined ? already.choice === null && already.words === input.words : already.choice === input.choice;
        if (mine && equal) return { row, saved: false };
        throw conflict("This was already answered, so nothing was saved", { code: "question_answered" });
      }
      if (stateOf(row).state !== "open") throw conflict("This question was closed, so nothing was saved", { code: "question_closed" });
      if (!same) throw conflict("This question changed after you opened it, so nothing was saved", { code: "question_changed" });
      if (!now.canAnswer) throw unprocessable("This one has to be answered on the board");
      if (input.choice !== undefined && !now.choices.some((choice) => choice.id === input.choice)) throw badRequest("That isn't one of the choices");
      await interactions.answerQuestions(
        { id: row.interaction.issueId, companyId },
        input.id,
        {
          answers: [
            input.words !== undefined
              ? { questionId: now.questionId, optionIds: [], otherText: input.words }
              : { questionId: now.questionId, optionIds: [input.choice!] },
          ],
          ...(screen !== undefined ? { summaryMarkdown: throughNote(screen) } : {}),
        },
        { userId: owner.userId },
      );
      return { row, saved: true };
    },
  };

  async function answerable(companyId: string, owner: AuthorizationActor, anyStatus = false) {
    const userId = owner.userId ?? "";
    return and(
      eq(issueThreadInteractions.companyId, companyId),
      anyStatus ? undefined : and(eq(issueThreadInteractions.status, "pending"), isNull(issueThreadInteractions.dismissedAt)),
      isNull(issueThreadInteractions.addresseeAgentId),
      or(isNull(issueThreadInteractions.addresseeUserId), eq(issueThreadInteractions.addresseeUserId, userId)),
      or(isNull(issues.conversationAgentId), eq(issues.conversationUserId, userId)),
      isNull(issues.hiddenAt),
      sql`not (${governedActionPayloadSql()})`,
      await issueReadSqlCondition(db, owner),
    );
  }
}
