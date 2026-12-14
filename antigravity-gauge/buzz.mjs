// Buzz DM and JSONL alert helpers (GH-84 Part 1).
// The DM helpers now live in ../lib/buzz-dm.mjs (shared with scripts/stall-watch.mjs, GH-21) and are re-exported
// here so the gauge and its tests import them from the same place as before.
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { expandHome } from '../lib/buzz-dm.mjs';

export { expandHome, resolveRecipientPubkey, sendSignedEvent, sendBuzzDm } from '../lib/buzz-dm.mjs';

/**
 * Append a structured alert event to a JSONL file.
 */
export function appendAlertJsonl(jsonlPath, eventRecord) {
  const target = expandHome(jsonlPath);
  mkdirSync(dirname(target), { recursive: true });
  appendFileSync(target, JSON.stringify(eventRecord) + '\n');
  return target;
}
