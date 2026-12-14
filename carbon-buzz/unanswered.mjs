// GH-21 gap 2. Decide which delivered wakes have had no posted reply within N minutes.
// Lives apart from the wake and reply path so the cap and portable bridge tests can
// edit bridge.mjs without sharing these lines.

export const DEFAULT_UNANSWERED_MINUTES = 10;

export function minutesFromConfig(cfg, fallback = DEFAULT_UNANSWERED_MINUTES) {
  const raw = cfg?.unansweredMinutes ?? fallback;
  const minutes = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(minutes) || minutes <= 0) return null;
  return minutes;
}

function eventsOf(text) {
  const events = [];
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    if (!raw.trim()) continue;
    try {
      const event = JSON.parse(raw);
      if (event && typeof event === 'object') events.push(event);
    } catch { /* a torn line is not a wake */ }
  }
  return events;
}

// The who/where fields a woke line carries (GH-21). Old woke lines lack them; then they are simply left out.
const COPIED = ['agent', 'channel', 'root', 'from', 'wokeAt'];

// Append { ev: 'UNANSWERED', id, minutes, ...copied fields } once per delivered wake that is still
// unanswered at nowMs. minutes is the configured N. A non-positive N logs nothing.
export function recordUnanswered({ text, nowMs, minutes, append }) {
  const windowMin = typeof minutes === 'number' ? minutes : Number(minutes);
  if (!Number.isFinite(nowMs) || !Number.isFinite(windowMin) || windowMin <= 0) return [];
  const withinMs = windowMin * 60_000;
  const wokeAt = new Map();
  const extras = new Map();
  const answered = new Set();
  const flagged = new Set();
  for (const event of eventsOf(text)) {
    if (event.ev === 'woke' && typeof event.id === 'string' && !wokeAt.has(event.id)) {
      const at = Date.parse(event.at);
      if (Number.isFinite(at)) {
        wokeAt.set(event.id, at);
        extras.set(event.id, Object.fromEntries(COPIED.filter((k) => typeof event[k] === 'string' && event[k]).map((k) => [k, event[k]])));
      }
    } else if (event.ev === 'posted' && typeof event.replyTo === 'string') answered.add(event.replyTo);
    else if (event.ev === 'UNANSWERED' && typeof event.id === 'string') flagged.add(event.id);
  }
  const added = [];
  for (const [id, at] of wokeAt) {
    if (answered.has(id) || flagged.has(id) || nowMs - at < withinMs) continue;
    const item = { ev: 'UNANSWERED', id, minutes: windowMin, ...extras.get(id) };
    added.push(item);
    if (typeof append === 'function') append(item);
  }
  return added;
}
