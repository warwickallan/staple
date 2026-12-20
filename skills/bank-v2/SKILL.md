---
name: bank-v2
description: Bank a session so the agent learns from it and can be cleared. Reconcile saved notes with the chat, rewrite the one-page handover, keep lessons in the skill or note that already covers them, put rule changes to Warwick, archive the chat, read back. One skill for every Claude agent (#208). On trial; until it passes, the agent's existing bank skill stays in use.
when_to_use: Only when asked for it by name ("/bank-v2", "bank-v2", "bank with v2") or by the #208 trial steps. Automatic banks and "/bank" still go to the agent's existing bank skill until Warwick switches over.
---

# Bank (v2)

The cycle is **bank and reconcile, archive the chat, clear, resume**. This skill does the first two and ends ready to clear. Warwick or the agent's owner does the clear; then the `resume` skill picks up.

**Your handover** is the one file your own instructions name (for example `notes\STATE.md`, or `bank.md`). It has a fixed path, never one named after the session, so it is found after a clear. **Your memory** is the folder your instructions name, with its index.

Use only this chat, the handover, your memory and the rules. Don't reread the whole transcript: it is searched only to settle one specific question.

## 1. Reconcile
1. Read the handover **from disk**, and your memory index, not what you remember of them.
2. Compare each line with this chat. Mark it: still true, changed, wrong or finished. Then list what is new.
3. Open only the memory notes this chat touched or put in doubt. Correct the ones that are wrong, merge duplicates, and remove what is finished or no longer true. A note is evidence, not a rule: if a note and the chat disagree on a **fact**, check the source (the card, the issue, git, the file) and fix the note.
4. If nothing is new, changed, wrong or finished, update only the "Banked" line, skip steps 3 and 4 below, and do steps 5 and 6. A bank with nothing new adds nothing.

## 2. Handover
Rewrite the file in place, **one page at most (about 6,000 characters)**. Overwrite it; never add a layer on top of the old one. Finished work comes out (add one line to `HISTORY.md` beside it if no card, issue or commit records it).
- **Banked:** date and time (UTC).
- **Next step:** exactly what, and where: repo, branch, PR, card or file.
- **Work in flight:** what is half done, and where it lives.
- **Warwick's decisions:** his own words, with the date and whose chat. Keep the ones still in force; take out any he changed. Someone else's claim is not his word: find where he said it, or mark it unconfirmed.
- **Checked and failed:** what was proven, how, and what failed or is not proven.
- **Waiting on Warwick:** each question once, short enough to answer yes or no.
- **Still running:** background jobs, alarms, and work handed to other agents.
- **Pointers:** paths, cards, issues and PRs. Never copy their status; it goes stale.

## 3. Lessons
Ask: did Warwick correct me, did something I believed turn out wrong, or did I work out something I'll need again? Usually not: write nothing. If so, three at most:
1. **Search first:** your skills and memory, for the one that already covers it.
2. **Improve that one,** and remove what your change replaces.
3. Add a new memory note only if nothing covers it. Create a new skill only for a repeatable job nothing covers, one at most.
4. If you have the hindsight tools, `retain` each new Warwick decision and each lesson, one plain sentence per fact. A failed retain goes under "Checked and failed".

## 4. Rules
A change to a rule, or to who can approve what, is never yours to settle, even when two notes disagree and one looks right. Put it under **Waiting on Warwick** as one short yes-or-no question naming both versions, and leave both notes as they are until he answers. House rules live in one place (the shared rules file); your own instructions hold only what is particular to you.

## 5. Archive
Save a private, local copy of this chat before any clear, not only before a compact:

```
node <Staple checkout>/scripts/bank-trial.mjs archive --cwd <this session's working folder> --to <your folder>/archive
```

It copies the newest transcript for that folder and writes a readable `.md` beside it, and prints both paths. The archive stays on this machine: never commit it, post it or copy it into a shared or public place.

## 6. Read back
Read the handover back **from disk**. Check the next step, Warwick's decisions and the open questions are there, and that it is one page:

```
node <Staple checkout>/scripts/bank-trial.mjs page --handover <your handover>
```

Then reply in three lines, and start no other work:
- `Banked: <handover path> (<n> characters)`
- `Archived: <archive .md path>`
- `Ready to clear.` (or what is stopping it)

## When Warwick asks for a full bank
Do all of the above, then: commit finished, tested work on its own branch (never push straight to main, never commit secrets or half-done work, never touch another agent's files); record his new decisions where your instructions say decisions go; bring your cards up to date. Reply in six lines or fewer.

## Never put in the handover, memory or archive copy outside this machine
Keys, passwords or tokens; anything from Warwick's employer or clients; personal data about other people; CAP or biosafety source text.
