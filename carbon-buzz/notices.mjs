// GH-205. What the bridge says by itself in Buzz: "no answer" in the sender's thread, and "out of allowance until <time>"
// once for each limit. Kept apart from bridge.mjs so it can be tested without a bridge.

// Every message the bridge posts by itself carries this tag. A bridge never wakes its agent for a message that has it, so two
// bridges in one room can't set each other off. The texts below also never contain "@", except limitWarning.
export const NOTICE_TAG = Object.freeze(['t', 'staple-bridge-notice']);
export const isBridgeNotice = (ev) => Array.isArray(ev?.tags) && ev.tags.some((t) => t[0] === NOTICE_TAG[0] && t[1] === NOTICE_TAG[1]);
const noAt = (s) => String(s).replace(/@/g, '');

// The allowance block of a bridge config, or null when the bridge doesn't check one.
//   "allowance": { "pool": "google-thirdparty", "agy": "<path to agy.exe>", "agyArgs": [] }
// pool is the agy group the agent's model draws on: google-gemini (Gemini) or google-thirdparty (Claude and GPT).
export function allowanceConfig(cfg) {
  const a = cfg?.allowance;
  if (a == null) return null;
  if (typeof a !== 'object' || Array.isArray(a) || typeof a.pool !== 'string' || !a.pool.trim()) throw new Error('allowance.pool must name the agy pool, e.g. "google-thirdparty"');
  if (a.agy != null && (typeof a.agy !== 'string' || !a.agy.trim())) throw new Error('allowance.agy must be the path to agy.exe');
  if (a.agyArgs != null && !(Array.isArray(a.agyArgs) && a.agyArgs.every((x) => typeof x === 'string'))) throw new Error('allowance.agyArgs must be a list of strings');
  return { pool: a.pool.trim(), agy: a.agy ?? null, agyArgs: a.agyArgs ?? [] };
}

// From the readings of one `agy usage` run: is the pool used up, and until when?
//   { out: true, resetsAt: ISO or null } | { out: false } | null when the pool isn't in the readings (unknown).
// Used up means some window has nothing left. With several used-up windows, the latest reset is the one that matters.
export function allowanceState(readings, pool) {
  const r = (Array.isArray(readings) ? readings : []).find((d) => d?.pool === pool);
  if (!r || !Array.isArray(r.windows) || !r.windows.length) return null;
  const gone = r.windows.filter((w) => typeof w?.remainingPercent === 'number' && w.remainingPercent <= 0);
  if (!gone.length) return { out: false };
  const times = gone.map((w) => Date.parse(w.resetsAt)).filter(Number.isFinite);
  return { out: true, resetsAt: times.length ? new Date(Math.max(...times)).toISOString() : null };
}

// One key for each limit: the same pool and reset time is the same limit, however many mentions run into it.
export const limitKey = (pool, resetsAt) => `${pool}|${resetsAt ?? 'unknown'}`;

const when = (iso) => iso.slice(0, 16).replace('T', ' ') + ' UTC';
export function allowanceText(name, resetsAt) {
  return noAt(resetsAt
    ? `${name} is out of allowance until ${when(resetsAt)}. Messages to ${name} wait until then.`
    : `${name} is out of allowance. The provider didn't say when it resets.`);
}

// The sender's own thread, once for each mention that went unanswered.
//   state: what allowanceState said (null when unknown or not checked), checked: whether this bridge checks an allowance.
export function unansweredText(name, minutes, state, checked) {
  // GH-306: "no answer after 10 minutes, ask again" read as "down", so people woke a working agent again.
  const head = `No answer from ${name} to this message yet. ${name} has it, and has been quiet for ${minutes} minutes.`;
  const tail = ` That doesn't mean ${name} is down. Ask again only if you still need an answer.`;
  let why;
  if (state?.out) why = state.resetsAt ? ` ${name} is out of allowance until ${when(state.resetsAt)}.` : ` ${name} is out of allowance; the reset time isn't known.`;
  else why = (!state && checked ? ` Its allowance couldn't be checked.` : '') + tail;
  return noAt(head + why);
}

// GH-306. The agent's app isn't accepting messages, so this one is still with the bridge.
export const heldText = (name) => noAt(`${name}'s app isn't taking messages right now, so this one hasn't reached ${name} yet. It's kept, and goes through when the app answers again. No need to send it again.`);

// GH-312. When will a held message be picked up? Plays the queue forward through both limits: a slot frees when a wake is 10
// minutes (windowMs) or 24 hours old, and each message ahead takes the next one. ahead: messages before this one, whether
// queued or already on their way. null when a limit of 0 means never.
const DAY_MS = 86400000;
export function dueAt({ wakes, now, ahead, maxWakes, windowMs, maxPerDay }) {
  if (!(maxWakes > 0) || !(maxPerDay > 0)) return null;
  const all = [...wakes].sort((a, b) => a - b);
  let t = now;
  for (let i = 0; i <= ahead; i++) {
    if (all.length >= maxPerDay) t = Math.max(t, all[all.length - maxPerDay] + DAY_MS);
    if (all.length >= maxWakes) t = Math.max(t, all[all.length - maxWakes] + windowMs);
    all.push(t);
  }
  return t;
}
// Does the daily limit hold it? It does when the limit is reached now, or will be by the messages ahead.
export const dailyHolds = (q, used) => used >= q.maxPerDay || dueAt(q) !== dueAt({ ...q, maxPerDay: Infinity });

const whenUp = (ms) => when(new Date(Math.ceil(ms / 60000) * 60000).toISOString());   // rounded up: never earlier than it can be
export function dailyHeldText(name, { queueAhead, used, maxPerDay, due }) {
  return noAt(`queued, ${queueAhead} ahead. ` + (used >= maxPerDay
    ? `${name} has reached its daily limit (${used} of ${maxPerDay} wakes used in 24 hours). `
    : `${name} will reach its daily limit before this one (${used} of ${maxPerDay} wakes used in 24 hours). `) +
    (due == null ? 'It is kept, but no wake is due to free up.' : `This message is due to be picked up at ${whenUp(due)}. It is kept, so there is no need to send it again.`));
}

// GH-312. Who hears that an agent is near or at its daily limit, and in which room. They run on bells, which ring for "@Name"
// in any message. It is the one notice with an "@": the tag still keeps every bridge from waking for it.
//   "limitWarning": { "names": ["Mack", "Marley"], "room": "staple" }
export function limitWarningConfig(cfg) {
  const w = { names: ['Mack', 'Marley'], room: 'staple', ...cfg?.limitWarning };
  if (!Array.isArray(w.names) || !w.names.length || !w.names.every((x) => /^[A-Za-z0-9]+$/.test(x))) throw new Error('limitWarning.names must list agent names, e.g. ["Mack", "Marley"]');
  if (typeof w.room !== 'string' || !w.room.trim()) throw new Error('limitWarning.room must be a room name');
  return { names: w.names, room: w.room.trim() };
}
// Which warning is due, if any: 'full' at the limit, 'near' from 80% of it. Each at most once in 24 hours, and no 'near' in
// the 24 hours after a 'full', which already said more. told: { near, full }, when each was last given.
export function limitWarningDue({ used, maxPerDay, told, now }) {
  const recent = (k) => told?.[k] != null && now - told[k] < DAY_MS;
  if (!(maxPerDay > 0) || recent('full')) return null;
  if (used >= maxPerDay) return 'full';
  return used * 5 >= maxPerDay * 4 && !recent('near') ? 'near' : null;
}
export function limitWarningText(kind, names, name, { used, maxPerDay, waiting, frees }) {
  const text = kind === 'full'
    ? `${name} has reached its daily limit: ${used} of ${maxPerDay} wakes used in 24 hours. ${waiting} waiting. ${frees == null ? '' : `The next wake frees up at ${whenUp(frees)}. `}Messages are kept until then.`
    : `${name} has used ${used} of its ${maxPerDay} wakes in 24 hours. At ${maxPerDay}, messages to ${name} wait until one frees up.`;
  return names.map((x) => '@' + x).join(' ') + ' ' + noAt(text);
}
