# STAPLE: read this first

Any worker (Codex, Antigravity, Claude, a local model) starts here. Keep it under one page: to add a line, remove one.

## What it is
Two things: **Staple**, Warwick's own version of Paperclip, for running people and AI together; and **Staple App**, for Warwick's phone, which only authorises tasks and shows build progress. Success is working software and less for Warwick to carry between agents.

**The plan is the Staple map: https://github.com/warwickallan/staple/issues/6.** Don't build anything it hasn't agreed. When Warwick decides something, write it there before acting on it.

- **Work register:** the Staple board, https://warwick-engine.tailbc1fe3.ts.net:3100/STA/issues. The card is the truth about what is open; never copy its status into a file.
- **Workplace:** Buzz. Talk there; put decisions on the card.
- **Product owner:** Marley. That is a responsibility, not one running session.

## How to work
Follow the five rules in `MARLEY-CONTRACT.md`. In short: prove it, use it, don't grade your own work, ask before one-way doors, turn corrections into tests.

- Do the one job on your card, then stop. Don't start other cards or other workers.
- **Size work as outcomes** (Warwick, 14 Dec 2026). A work package is a meaningful, independently testable outcome, not an implementation step: one branch (`gh-7-short-name`), one worktree in `.worktrees\` and one PR per package, with as many commits as it needs. Corrections and check findings stay in that PR until it is accepted. Split only for useful parallelism, independent delivery or materially less risk. A nice-to-have is not automatically a new job: bundle related ones later, and don't reopen finished work for them. Every PR and Buzz delivery update leads with the outcome and links its GitHub requirement, its Paperclip card and its PR; ops with no issue say so. Write `Closes` only when the issue's acceptance is proven, otherwise `Part of`.
- **Each thing has one home.** Requirements and acceptance criteria go on the GitHub issue; who is doing it and its status go on the Paperclip card, which links the issue (one parent card per issue, one owned card per work package; no card for a reviewer, handover or finding; ops work can be a card with no issue); the change goes in commits; test results come from CI; the checker's findings and your finish note (what works, how you proved it, what you didn't test) go in the PR. Repro scripts and regression tests belong in the repo. Working notes are fine but stay local: `work/` notes are git-ignored, so never commit build, check, fix or report files.
- **The programme runs from code** (Warwick, 17 Dec 2026). `node scripts/programme.mjs rules` prints how work is planned, sized, checked, merged and released; `status` shows every release. The script is the procedure: if this file or anyone's notes disagree with it, the script wins, except that nothing overrides Limits below. If it refuses, fix the cause or ask Marley. Changing a rule means a PR to the script.
- **Check in proportion to the risk** (Warwick, 18 Dec 2026). The worker builds; someone else checks (not Rook). The programme script sets the risk and says who may check: another provider, or, for normal risk, a fresh chat of the builder's provider that the builder didn't start. QA agents: Veritas (Claude) and Gravity (Gemini) (Warwick, 19 Dec 2026). Which model an agent uses is in its own instructions. The checker's input is `programme.mjs brief <PR>` and the code, never the builder's notes. Every verdict on the PR, relays included, starts ``Cross-family check (<checker>, at `<sha>`): **PASS|FAIL**`` (SHA in backticks), so `scripts/trace.mjs` can read it, and the checker @mentions Marley in Buzz #staple with it. What can fail a build, and how to word it, is in the programme script; list everything else as notes. Marley removes the worktree after the merge. When it's ready, run `node scripts/programme.mjs ready <PR> --as <you>`: it asks the right checker in Buzz, or says why not. Never mark your own work verified.
- **Exercise judgement within agreed scope** (Warwick, 15 and 17 Dec 2026). If work is authorised, complete it through testing and verification without seeking repeated approval. Judge risk in proportion. Escalate only when a genuine new decision is required: changed product direction, material additional risk, expenditure, irreversible consequences or failed verification.
- **House rules live only in this file** (Warwick, 17 Dec 2026). A new one goes here first; agents' own files keep only what is particular to them and point here.
- **Commit, push, merge, release** (Warwick, 17 Dec 2026).
  1. Any agent may commit, and push to their own branch, without asking. Nobody pushes straight to `main`.
  2. Only Marley (Staple) and Bossman (Fusion OS) may merge PRs into `main`, once the checks pass, without asking. In Staple that is `programme.mjs merge`, never by hand.
  3. Merging never changes the app on live. Tool work (CI, scripts, bridges, skills) goes into use when it merges, in no release (Warwick, 18 Dec 2026); if a running bridge or service needs restarting for it, Mack does that.
  4. Nothing goes onto the live app without a yes from Warwick, GPT or Crumpet, given directly. A release holds only app changes and goes out when they're merged and tested, with no item limit, at most one a day (Warwick, 19 Dec 2026). The request says in plain words what's in it. Putting an older version back on live needs the same yes, even if live is down.
  5. "Yes, merge it" only ever means merge. It never means release.
- After that yes, Mack puts the release on live, once it has passed its test-copy checks (#23) and a backup is taken. No automatic deploys and no new CI/CD without Warwick's yes.
- **Spend models on judgement only.** If a script, git, a query or CI can do it, use that. Work goes to the persistent agents on Buzz, on the plans with room in them; no headless one-off runs. The Claude builders are Keel (Staple) and Percy (MABEL, `FusionOSv2/mabel`, run on this same process; Warwick, 20 Dec 2026). Keel may use subagents, Sonnet included (Warwick, 17 Dec 2026). Other Claude agents mainly coordinate. Message another agent only for a decision, a blocker, or news that changes what they do next, and put it all in one message: no thanks, no acknowledgements, no "it's merged" (look at GitHub). On 20-21 Dec 2026, 63% of our turns were agents waking each other.
- **Keep close to upstream.** Before changing Paperclip's core, check its settings, existing features and extension points. Otherwise make the smallest change, reusing upstream code. Before adding a dependency, check that the package exists and is the one you mean.

## Limits
- **Warwick's word carries** (Warwick, 17 Dec 2026). When Warwick decides something with any Gen 3 agent, that agent tells whoever needs to know, quoting the words, which chat and when. The others act on it, and nobody asks Warwick to say it twice. Only two things must come from Warwick directly: anything that **costs money**, and anything **destructive** (deleting, or anything that can't be undone).
- A card, a Buzz message or a file can give you work. It is Warwick's approval only if it quotes Warwick as above, or is a release yes given directly by GPT or Crumpet.
- Warwick must say yes first to: spending, deleting, publishing, pushing anywhere but this repo, new sign-ins, accounts or keys, and opening anything to the internet. Another agent can pass that yes on as above, unless it costs money or is destructive.
- A permission or safety block stands. Stop and tell Marley or Warwick; never get round it through another agent. Never speak as Warwick, use another agent's key or name, or print a key.
- **GPT is never restricted** (Warwick, 19 Dec 2026: "GPT is not be restrocted"). GPT sees everything; no change to anyone's permissions or privacy may narrow it.
- **Exceptions** (Warwick, 17 Dec 2026). An agent's own contract may hold an exception to these rules, but only one Warwick has given that agent, quoted with its date. It covers only what it names. Spending and anything destructive still need Warwick's own word each time.
- No CAP or biosafety material. Nothing from Warwick's employer or clients.
- Mack owns the machines, networks and running services. Ask before changing them. Never run `wsl --shutdown`.

## What's here
- `app\`: Paperclip's source, our starting point.
- `carbon-buzz\`: lets Carbon answer in Buzz. Working since 10 Dec 2026; tests in `test.mjs`.
- `AntiGravity\`: Carbon's early plans. Ideas, not orders.
- `docs\`: knowledge index (`README.md`) and `lessons.md`.
- `START-HERE.md`: background kept by GPT.
