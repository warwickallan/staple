// Honey Badger: what the dispatcher, hb-pack and hb-apply share. Addresses, ids, folders and key files are in settings.json
// (git-ignored; settings.example.json shows its shape), or the file HB_SETTINGS names. Keys stay in their own files.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const CODE = path.dirname(fileURLToPath(import.meta.url));
export const settings = JSON.parse(fs.readFileSync(process.env.HB_SETTINGS || path.join(CODE, 'settings.json'), 'utf8'));
export const HB = settings.home || CODE;   // state.json and jobs/ live here
export const REPOS = settings.repos;       // the repos Honey Badger may work on, by the ticket's `repo:` name
export const JOB_RE = /^hb-FUS-\d+-[a-z0-9]{4}$/;

// A key file is JSON with a `token`, a NAME=value line, or the bare key. Nothing here ever prints one.
export function readKey(file) {
  const text = fs.readFileSync(file, 'utf8').trim();
  const key = file.endsWith('.json') ? JSON.parse(text).token : (text.match(/^HB_RUNNER_KEY=(.+)$/m)?.[1] ?? text).trim();
  if (!key) throw new Error('a key file is empty');
  return key;
}
