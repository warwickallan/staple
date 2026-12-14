// "Changed since your last view" for the build page (GH-19, part of #2).
// Pure and DOM-free: the page loads it as a module and node tests import it directly.
// The last-seen snapshot lives only in the browser's own storage, never on the server.

export const KINDS = ['new', 'done', 'blocked', 'unblocked'];
export const MAX_STEPS = 500;
export const MAX_STORED_CHARS = 20000;
const MAX_STATUS_LEN = 24;
const ID_RE = /^[A-Z][A-Z0-9]*-\d+$/;
const MAX_ID_LEN = 32;
const KEY_PREFIX = 'staple.build.lastSeen.';

const isId = (v) => typeof v === 'string' && v.length <= MAX_ID_LEN && ID_RE.test(v);
const isStatus = (v) => typeof v === 'string' && v.length > 0 && v.length <= MAX_STATUS_LEN;
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const emptyCounts = () => ({ new: 0, done: 0, blocked: 0, unblocked: 0 });

export function storageKey(identifier) {
  return isId(identifier) ? KEY_PREFIX + identifier : null;
}

export function snapshotOf(view, now = new Date()) {
  const steps = {};
  let n = 0;
  for (const s of Array.isArray(view?.steps) ? view.steps : []) {
    if (n >= MAX_STEPS) break;
    if (!s || !isId(s.identifier) || !isStatus(s.status)) continue;
    steps[s.identifier] = s.status;
    n++;
  }
  return { at: new Date(now).toISOString(), steps };
}

// Keep only well-formed entries; anything else is treated as "no previous view".
function cleanSnapshot(raw) {
  if (!isPlainObject(raw) || typeof raw.at !== 'string' || !Number.isFinite(Date.parse(raw.at)) || !isPlainObject(raw.steps)) return null;
  const steps = {};
  let n = 0;
  for (const [k, v] of Object.entries(raw.steps)) {
    if (n >= MAX_STEPS) break;
    if (isId(k) && isStatus(v)) { steps[k] = v; n++; }
  }
  return { at: raw.at, steps };
}

export function diffSince(prev, view) {
  const counts = emptyCounts();
  const before = cleanSnapshot(prev);
  if (!before) return { firstVisit: true, since: null, marks: {}, counts };
  const marks = {};
  for (const s of Array.isArray(view?.steps) ? view.steps : []) {
    if (!s || !isId(s.identifier) || !isStatus(s.status)) continue;
    const was = Object.prototype.hasOwnProperty.call(before.steps, s.identifier) ? before.steps[s.identifier] : undefined;
    let kind = null;
    if (was === undefined) kind = 'new';
    else if (was !== 'done' && s.status === 'done') kind = 'done';
    else if (was !== 'blocked' && s.status === 'blocked') kind = 'blocked';
    else if (was === 'blocked' && s.status !== 'blocked' && s.status !== 'done') kind = 'unblocked';
    if (kind) { marks[s.identifier] = kind; counts[kind]++; }
  }
  return { firstVisit: false, since: before.at, marks, counts };
}

export function loadSeen(storage, identifier) {
  const key = storageKey(identifier);
  if (!key) return null;
  try {
    const raw = storage.getItem(key);
    if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_STORED_CHARS) return null;
    return cleanSnapshot(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function saveSeen(storage, identifier, snapshot) {
  const key = storageKey(identifier);
  if (!key) return false;
  try {
    const clean = cleanSnapshot(snapshot);
    if (!clean) return false;
    const raw = JSON.stringify(clean);
    if (raw.length > MAX_STORED_CHARS) return false;
    storage.setItem(key, raw);
    return true;
  } catch {
    return false;
  }
}
