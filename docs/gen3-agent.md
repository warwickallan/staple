# Gen 3 agent: definition and reference check

Source: #73 (Pax's revised definition, 13 Dec 2026). This is a reference check, not an accreditation exam.

## Definition
A Gen 3 agent is an independently reachable intelligence taking part in a shared organisational environment. It is four things, kept separate:
- **identity**: a name and a place on the board that outlive any one chat;
- **responsibilities**: the outcomes it owns, in a versioned contract;
- **knowledge**: reachable without a growing context, in files, cards, wiki, repos and memory;
- **execution**: model, harness and effort. These are interchangeable; the other three are not.

It acts on reversible decisions itself, "asking Warwick only at one-way doors", and its outcomes are verified in proportion to risk, "never by the agent that built them".

## Three types
- **persistent collaborator**: keeps identity, knowledge and relationships across sessions (Marley, Mack, Pax).
- **execution worker**: takes bounded jobs; may be a standing agent.
  - **Headless workers are not Gen 3** (Warwick, 15 Dec 2026): Booboo and Beauty each take one card, do one bounded job and end. They have no identity, bank or memory files, and don't orchestrate. Rook is the only Gen 3 Codex agent.
- **skill**: a portable method that agents invoke; owns no outcome.

## Reference check (M = machine-checked, J = judgement)
- **a** (M) board seat: exists, active, not paused.
- **b** (M) wake path: `runtimeConfig.heartbeat.wakeOnDemand` not false, or `selfWakeOnly`; and a declared wake route other than none.
- **c** (M) model and effort recorded on the seat: `adapterConfig.model` plus `modelReasoningEffort`, `reasoningEffort` or `effort`.
- **d** (M) a checker is named, of a different family.
- **e** (M, local) bank file present and at most 3 days old.
- **f** (M, local) memory index present.
- **g** (J) answers domain questions from its files.
- **h** (J) corrections become a script, test or hook, not a new rule.

Applies: skill d, h. Worker a to f. Collaborator a to h. Evidence from real work counts for the judgement points.

## Running it
`docs/agents.json` holds declared identity only: name, type, family, checker, boardAgentName, wakeRoute (bridge, gateway, cards-only, none). Allowlist only: each value is null, an enum (type; family claude, gpt, grok, meta, antigravity, gemini; wakeRoute), or a plain name: name and checker match `^[A-Z][A-Za-z]{1,20}$` (checker must also be a declared agent); boardAgentName allows single inner spaces, letters only, at most 30 characters, and never starts with Bearer. Anything else is rejected, and the error names only the entry and field, never the value or an unknown key.

```
STAPLE_URL=... STAPLE_COMPANY_ID=... STAPLE_BOARD_KEY=... node scripts/gen3-check.mjs [--local] [--json]
```
- Read-only: one GET of the company's agents. Nothing is written.
- `--local` reads an untracked file (`STAPLE_AGENTS_LOCAL`, default `~/.staple/agents-local.json`): `{"<name>": {"bank": "<file>", "memory": "<MEMORY.md or its folder>"}}`. Without `--local`, e and f are BLOCKED.
- Output per point: PROVEN, NOT YET with the reason, BLOCKED with why, or JUDGEMENT. There is no overall grade.
- Exit 0: no machine point is NOT YET. 1: one is. 2: config or auth error (no board key makes a, b, c BLOCKED).
- Never prints keys, adapter config or local paths.

## Null fields and verdicts
- A declared agent with a null field is NOT YET "<field> not declared", never BLOCKED.
- BLOCKED is only for missing access: no board key, no `--local`, or no local entry.
- Live board facts still apply when declarations are null: a seat with wakeOnDemand off (and not selfWakeOnly) is NOT YET even if wakeRoute is null.
- A null boardAgentName means no seat can be matched: a, b and c are NOT YET.
- A null type applies the collaborator set (a to h), the strictest, until the type is declared.
