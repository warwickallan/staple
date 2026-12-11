# STA-13 bridge delivery patch

The patch keeps automatic card changes pending until the wake succeeds and leaves manual trigger files in place through a failed wake or inbox read. After a successful wake it records the card version, latest eligible comment, and cooldown timestamp, then archives the applicable manual triggers. A poll never starts while another poll is in progress. The STA-6 provenance label, JSON-quoted card payload, and agent role remain intact.

## Reproduction and regression results

With Node 22.18.0, run `node test.mjs` in this directory. The unchanged STA-6 fixed source passes its 15 existing checks and fails all six added regressions. This patch passes all 21. The new checks cover automatic retry, manual retry and archive, unavailable inboxes, missing conversation IDs, comment delivery after cooldown, and a stalled poll. `node sta6-test.mjs fixed/main.mjs` also passes all 15 checks in the unchanged STA-6 test file. `node --check fixed/main.mjs` passes. See [evidence.txt](evidence.txt).

The tests run the actual bridge module with simulated Paperclip responses, timers, filesystem and agent API. The live bridge and production services were outside the test. A crash or lost acknowledgment after the recipient accepts a wake can cause redelivery on a later poll. Independent Antigravity review is pending.

## Model use

The coding helper used GPT-6.2 Sol at Medium. Its final recorded cumulative total was **2,618,258 tokens**, including 2,383,744 cached input tokens, 227,732 other input tokens, and 6,782 output tokens. The total reflects model calls across the helper run.
