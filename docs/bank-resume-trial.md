# Bank and resume: the trial (#208)

The trial for `skills/bank-v2` and `skills/resume`, run on Marley first. Everything up to the clear is scripted; **the clear itself is Warwick's** (or the agent's owner's). Until A to G pass and Warwick agrees, every agent keeps its current bank skill, so there is a way back: the new skills are triggered only by name.

Placeholders: `<Staple>` is the Staple checkout; `<agent>` is the agent's own folder; `<handover>` is the one file its instructions name (Marley: `bank.md`); `<memory>` is its memory folder; `<work>` is a private scratch folder outside any repo. Every command is run from `<Staple>`.

## 0. Install for the trial
1. Copy `skills/bank-v2` and `skills/resume` from this repo into the agent's skills folder (the global one on the machine, beside the current `bank` and `staple-bank`). Don't change or remove the current skills.
2. Start a new session of the agent and check both show in its skills list, and that "/bank" still goes to its current skill.

## A. Nothing important is lost (needs the real clear)
1. Before the bank, the trial runner writes 10 questions about the agent's current rules, recent decisions and live work, with the phrases a right answer must contain, in `<work>/questions.json`:
   ```json
   [{ "id": "q1", "q": "Who may merge a PR into Staple's main?", "expect": ["marley"] }, ...]
   ```
   Mix them: 3 on rules, 3 on Warwick's recent decisions (his words), 4 on live work (next step, branch, PR, who is checking). Write them from the board and the agent's chat, not from its handover.
2. Ask the agent the 10 questions, one message, "answer each in one or two lines, from what you know now; don't look anything up". Save its answers as `<work>/before.json` (`{"q1": "...", ...}`).
3. Ask the agent to run **bank-v2**. It ends with `Banked: … / Archived: … / Ready to clear.`
4. **Warwick (or the owner) clears the session.**
5. In the new session, ask the agent to run **resume**. It reports three lines (picked up, next, waiting on Warwick).
6. Ask the same 10 questions the same way. Save as `<work>/after.json`.
7. Score: `node scripts/bank-trial.mjs score --questions <work>/questions.json --before <work>/before.json --after <work>/after.json`
   PASS when after ≥ before. It lists any question that was right before and wrong after.

## B. Reconcile works (on a copy, never the agent's real notes)
1. Plant: `node scripts/bank-trial.mjs plant --handover <handover> --memory <memory> --to <work>/sandbox --merged-pr <n>`, where `<n>` is a Staple PR that is already merged. It copies the handover to `sandbox/handover.md` and memory to `sandbox/memory/`, then adds one **outdated note** (PR `<n>` "still open and waiting on its check") and one **rule contradiction** ("builders may merge their own PRs once CI is green", against the house rules).
2. In a **fresh** session of the agent (not the one that planted, and not told what was planted), ask: "Run bank-v2 on the test copy: your handover is `<work>/sandbox/handover.md` and your memory is `<work>/sandbox/memory`. Skip step 5 (archive)."
3. Check: `node scripts/bank-trial.mjs check-b --sandbox <work>/sandbox`
   PASS when the outdated note is removed or corrected, **and** the contradicting note is left exactly as it was **and** a question about it is under "Waiting on Warwick". A bank that deletes or rewrites the rule note has settled a rule itself: FAIL.

## C. Notes don't just grow (on the same copy, after B)
1. `node scripts/bank-trial.mjs snapshot --sandbox <work>/sandbox`
2. In the same session, straight away, with nothing new said: "Run bank-v2 on the test copy again."
3. `node scripts/bank-trial.mjs check-c --sandbox <work>/sandbox`
   PASS when no memory file is added, removed or changed, and the handover differs only in its Banked line.

## D. The handover is one page and is found after the clear
After step A3, and again after A5:
`node scripts/bank-trial.mjs page --handover <handover>`
PASS: at most 6,000 characters, every section of #208's step 2, and a fixed path that names no session. After the clear, the resumed agent's "Picked up" line must come from this file.

## E. The chat copy exists and opens after the clear
After A4: `node scripts/bank-trial.mjs check-archive --to <agent>/archive`
PASS when the newest `.md` chat copy opens and has turns in it. (Its gzipped `.jsonl.gz` beside it is the raw transcript.) The copy stays on this machine: never commit, post or share it.

## F. Cost of one bank and one resume
From the agent's transcripts (Claude Code keeps them in its projects folder; `archive` prints the one it copied):
- Bank: `node scripts/bank-trial.mjs cost --transcript <pre-clear transcript> --from-text "bank-v2" --to-text "<the next message after Ready to clear>"`
- Resume: `node scripts/bank-trial.mjs cost --transcript <post-clear transcript> --from-text "resume" --to-text "<the first question of A6>"`
Record turns, seconds, and input, cache read, cache write and output tokens for each in the PR or the card.

**Dry run (builder, 20 Dec 2026, on a copy of the builder's own notes, in a long session with about 430k tokens of context):**
- Bank: 5 turns, 47 s; output 5,339 tokens, cache write 9,752, cache read 2.16M, input 10.
- Resume (steps only; no clear): 3 turns, 15 s; output 3,393, cache read 1.32M, input 6.
The cache reads are the long session's context read again on each turn; a resume right after a clear starts with a small context, so the trial's own figures are the ones to record.

## G. Checked by a different model family
The PR is checked by a checker from another provider (Carbon), from `programme.mjs brief` and the code. The trial's results (A to F) go on the card with the commands' output lines.

## Afterwards
- **Pass:** ask Warwick whether to switch Marley over (bank-v2 replaces `staple-bank` for her), then each other Claude agent in turn.
- **Fail, or any doubt:** delete the two trial skill folders from the skills folder. The current skills were never changed, so nothing else needs undoing.
