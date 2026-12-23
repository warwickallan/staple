// Lift a dispatcher hold for one issue: removes it from state.json hold, briefed AND finished (a finished entry from an
// earlier attempt blocks a re-run; that's what kept FUS-85 idle on 24 Oct). Used by one-off release tasks.
//   node release-hold.mjs FUS-85
import fs from 'node:fs';
import path from 'node:path';
import { HB } from './hb-common.mjs';
const f = path.join(HB, 'state.json'), id = process.argv[2];
if (!/^[A-Z]{2,6}-\d+$/.test(id || '')) { console.log('usage: release-hold.mjs <card>'); process.exit(2); }
const s = JSON.parse(fs.readFileSync(f, 'utf8'));
for (const k of ['hold', 'briefed']) {
  if (Array.isArray(s[k])) s[k] = s[k].filter((x) => x !== id);
  else if (s[k] && typeof s[k] === 'object') delete s[k][id];
}
if (Array.isArray(s.finished)) s.finished = s.finished.filter((x) => x.issue !== id);
fs.writeFileSync(f, JSON.stringify(s, null, 1));
fs.appendFileSync(path.join(HB, 'jobs', 'release.log'), `${new Date().toISOString()} released ${id}\n`);
console.log('released', id);
