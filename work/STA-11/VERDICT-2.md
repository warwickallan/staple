PASS

Both High faults and the Medium ones are fixed. The revision adds no serious new fault, but two risks are worth knowing about.

**Fixed**
- **Hang (High):** `readBoard` at line 33 puts a 10 s abort on every board fetch, and the abort also covers reading the body. `agentapi` (34-42) now has a 20 s kill. A stuck tick can no longer pin `tickStartedAt` (151).
- **Poison batch (High):** a failed wake or thrown error calls `deferBoard` (67-71, 142, 162). That gives backoff from 30 s up to 300 s, and the loop no longer blocks. The retries have no cap, but at a 5-minute worst case this is acceptable.
- **Crash (Medium):** the per-board `catch` (161) and the outer `catch` (166) stop a throw from crashing the process or skipping the other boards.
- **Comment fetch (Medium):** a failed fetch now skips the card without marking it seen (106-107, 121-123), so it is retried.

**Risks**
1. **Line 35, 20 s timeout:** this was 300 s before. If `new-conversation` or `send-message` can take longer than 20 s, a kill after the message went through reads as a failure. The retry then makes duplicate conversations or wakes, at most every 5 minutes. I'd raise it to about 60-90 s.
2. **Lines 121-124:** a card whose comments endpoint keeps failing is never delivered, and it logs an error every 30 s. Before, it was delivered without the comment. This is minor.

Smaller points:
- **Lines 89-93:** a failed `/agents/me` lookup now defers the whole board.
- **Line 175:** the heartbeat is skipped during any tick that runs longer than 60 s, which may cause false alarms.
