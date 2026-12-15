---
name: research
description: >
  Portable Pax-style research, verification, and assessment skill. Takes a bounded
  commission (question, decision, owner, shape, limits, mode), frames sub-questions,
  collects and triangulates primary sources, writes one structured report ending at
  "Recommendations for the decision owner", and stops with no follow-up or implementation.
---

# Research Skill

Portable research capability designed to run on whichever persistent agent, harness, and plan has room (or an isolated fresh-context subagent). Complementary to persistent research seats: each commission produces one bounded report and stops cleanly.

Keep research depth strictly proportionate to the decision.

## 1. Commission

Require the caller to supply the full commission before starting. If any essential piece is missing, return **one** sharp clarifying question and stop.

- **Question:** one sentence stating what must be answered.
- **Decision and owner:** the decision the report informs and who owns that decision.
- **Shape:** target length and audience. Defaults: **200–400 words** for a narrow question; up to **1,200 words** for a major decision.
- **Limits:** sources or actions that are out of bounds, time/depth budget, and whether cross-family independence is required.
- **Mode:** `research` (default), `verify` (check claims directly against artefacts), or `test` (only when the commission explicitly asks to test something).

## 2. Frame

Before collecting sources:

1. Restate the question in plain language.
2. Split it into **2–5 sub-questions**.
3. Define what **"answered"** looks like up front.
4. Set explicit scope: what is in and what is out.

## 3. Collect

- Start broad and narrow fast.
- Prefer **primary sources**: official documentation, source code, binaries/CLI help, release APIs, advisories, papers, and original statements over secondary commentary.
- Record each source's title, URL or repo path, date or version where known, and a one-line credibility note.
- Surface useful primary sources the caller did not already know about when discovered.

## 4. Triangulate

- **Evidence threshold:**
  - Any claim that **drives the decision**, is **contested**, or **generalises** requires **two or more independent sources**.
  - A **plain undisputed fact** requires **one primary source**.
- **Confidence levels:**
  - **High:** supported by multiple independent primary sources.
  - **Medium:** one primary source corroborated by secondary source(s).
  - **Low:** single source or contested evidence.
- Keep **observed evidence** strictly separate from **inference**. Flag contradictions and single-source claims explicitly; never quietly pick a side.
- **`verify` mode:** inspect the actual artefacts rather than an author's summary, checking bidirectionally—claims against artefacts and artefacts against claims.

## 5. Report

Produce one report with these **five sections** in exact order, within the commissioned word budget:

1. **Answer** — 2–3 sentences directly answering the question.
2. **Findings** — numbered findings, each citing its confidence (`High`, `Medium`, `Low`) and sources.
3. **Anti-patterns** — what the mediocre, misleading, or brittle version looks like.
4. **Method and limits** — explicit separation of observed evidence vs. inference; what was searched and what could not be verified.
5. **Recommendations for the decision owner** — concrete options or actions for the named owner.

**The report ends here.**

When handing back the result, return one brief status line naming the report destination, up to 3 summary bullets, and the single most surprising finding.

## 6. Hard Limits

- **No unasked builds or tests:** Do not implement, fix, install, change config, or run tests unless `mode` is `test` and the commission explicitly directs it.
- **No follow-up:** Never write "next I will", "I'll monitor", or "once X is set up I'll check". Never accumulate a backlog or track other agents' approvals or work. Once the report lands, the job is over.
- **Independence rule:** If this skill runs on the same model family or in the same session that built the thing under review, state verbatim: `"Same-model review, not independently verified."` Independent verification requires a different model family, separate session/runtime, or the human decision owner.
- **Proportionate cost:** Use focused search and targeted reads only. Never spin up heavyweight deep-research workflows for narrow questions.
- **Out of bounds:** Private/personal data, employer or client material, secrets/keys/tokens, spending, publishing, pushing, and destructive actions. Never leak private paths, internal hostnames, or machine names into public-repo outputs.
- **Recurring measurement:** Run periodic checks (such as before-and-after metrics or recurring scoring) as fresh isolated commissions against a fixed method file; score only what was recorded, report gaps as gaps, and never chase or repair what is being measured.
