STA-6 local handoff

The fixed copy is fixed/main.mjs. Its two-hunk production diff removes --as-user and --model=pro from send-message and changes the wake wrapper. Every wake identifies itself as a board message, says it was not typed by Warwick, and says it is not Warwick's approval. All card-derived text (including identifiers, statuses, timestamps and comment excerpts) is inside a JSON-quoted array. The trusted prefix and single execFileSync argument prevent card text from becoming a command-line option.

Model effect: subsequent send-message wakes no longer explicitly request Pro; model selection is left to agentapi/conversation behavior. New-conversation still requests Pro, unchanged. The real runtime's model choice was not tested.

Run node test.mjs. It runs the same checks against both actual ES modules, expects original/main.mjs to exit 1, and expects fixed/main.mjs to exit 0. Either file can also be tested separately with node test.mjs original/main.mjs or node test.mjs fixed/main.mjs. Node 22.18.0 was used; the runner starts a Node child with the experimental VM-modules flag.

The original fails 12 checks; the fixed copy passes all 15. The tests exercise all three boards, existing and new conversations, manual wake, hostile quote/option-shaped text and metadata, truncation, no-comment cards, unchanged cards, own-agent suppression, pause, and restricted-project excerpt exclusion using invented data. Filesystem, HTTP, timers and agentapi are in-memory stubs. No real key file, service, executable agentapi, or live sidecar is accessed. Raw output and exit codes are in evidence.txt.

Other faults reported, unchanged:

- Failed delivery is lost: state.seen is saved before wake, and wake catches delivery errors. A later poll skips the same card even after the cooldown expires. Reproduced by the test diagnostics. Manual triggers are likewise moved to done before a successful read/delivery (inspection only).
- Cooldown can discard the newest comment: lastComment is recorded before the cooldown check. The later wake includes the card but omits that comment. Reproduced by the test diagnostics.
- tick has no in-flight guard. A slow poll can overlap the next 30-second interval, risking repeated wakes or stale state writes (inspection only; overlapping polls were not simulated).

Not tested: real Paperclip or agentapi behavior, actual model selection, production briefs/credentials, live conversation rendering or an LLM's obedience to the warning, deployment, and long-running/concurrent operation. The live .gemini folder was not touched. Independent different-model review is still pending; no other worker was started, following C:\Staple\AGENTS.md. These are local test results, not a claim of independent verification or release.
