// GH-21 gap 2. Decide which delivered wakes have had no posted reply within N minutes.
// GH-306: only the ones that really are. Until then every message without a reply to its own token counted, so an agent busy
// with other work was reported as not answering. In 11 days of one bridge's log that happened 59 times, and never rightly.
// Lives apart from the wake and reply path so the cap and portable bridge tests can
// edit bridge.mjs without sharing these lines.

import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const DEFAULT_UNANSWERED_MINUTES = 10;

// When the agent's chat last moved on, in ms, or 0 when that can't be told. Antigravity saves a chat at every step. Only the
// files' times are read, never what is in them. dir is Antigravity's own folder (cfg.chatDir, only needed if it has moved).
export function chatActiveAt(chat, dir = join(homedir(), '.gemini', 'antigravity')) {
  if (typeof chat !== 'string' || !/^[0-9A-Za-z-]+$/.test(chat)) return 0;
  const files = [`conversations/${chat}.db`, `conversations/${chat}.db-wal`, `brain/${chat}/.system_generated/logs/transcript.jsonl`];
  return Math.max(0, ...files.map((f) => { try { return statSync(join(dir, f)).mtimeMs; } catch { return 0; } }));
}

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
// A wake is settled by a reply to it, by the agent saying it needs none ("no-reply"), or by an answer to a wake delivered
// after it: messages reach the chat in order, so the agent had this one and moved on. Otherwise it is unanswered once the
// agent has been quiet for N minutes: nothing posted, and no step in its chat (activeAt, see chatActiveAt).
export function recordUnanswered({ text, nowMs, minutes, append, activeAt = 0 }) {
  const windowMin = typeof minutes === 'number' ? minutes : Number(minutes);
  if (!Number.isFinite(nowMs) || !Number.isFinite(windowMin) || windowMin <= 0) return [];
  const withinMs = windowMin * 60_000;
  const wokeAt = new Map();
  const extras = new Map();
  const answered = new Set();
  const flagged = new Set();
  let lastSaid = 0;
  for (const event of eventsOf(text)) {
    if (event.ev === 'woke' && typeof event.id === 'string' && !wokeAt.has(event.id)) {
      const at = Date.parse(event.at);
      if (Number.isFinite(at)) {
        wokeAt.set(event.id, at);
        extras.set(event.id, Object.fromEntries(COPIED.filter((k) => typeof event[k] === 'string' && event[k]).map((k) => [k, event[k]])));
      }
    } else if ((event.ev === 'posted' || event.ev === 'no-reply') && typeof event.replyTo === 'string') {
      answered.add(event.replyTo);
      lastSaid = Math.max(lastSaid, Date.parse(event.at) || 0);
    }
    else if (event.ev === 'UNANSWERED' && typeof event.id === 'string') flagged.add(event.id);
  }
  const order = [...wokeAt.keys()], lastAnswered = order.findLastIndex((id) => answered.has(id));
  const added = [];
  for (const [i, id] of order.entries()) {
    const quietSince = Math.max(wokeAt.get(id), lastSaid, Number.isFinite(activeAt) ? activeAt : 0);
    if (i <= lastAnswered || flagged.has(id) || nowMs - quietSince < withinMs) continue;
    const item = { ev: 'UNANSWERED', id, minutes: windowMin, ...extras.get(id) };
    added.push(item);
    if (typeof append === 'function') append(item);
  }
  return added;
}

// GH-306. The agent's app won't take messages: the first one waiting has been tried and refused, or never accepted, for N
// minutes. Returns the waiting messages whose senders haven't been told, each once it has itself waited that long.
//   pending: the bridge's own list, oldest first; { at: when it arrived, triedAt: first attempt, tries, heldTold }
export function heldMessages({ pending, nowMs, minutes }) {
  const head = pending?.[0], withinMs = minutes * 60_000;
  if (!(withinMs > 0) || !head?.tries || !head.triedAt || nowMs - head.triedAt < withinMs) return [];
  return pending.filter((m) => !m.heldTold && nowMs - Math.max(m.at ?? 0, head.triedAt) >= withinMs);
}

// The log line for one of them. It is an UNANSWERED line, so the stall watch sees it, and so the same message can't be
// reported a second time after it is delivered.
export const heldItem = (m, name, minutes) => ({ ev: 'UNANSWERED', id: m.id, minutes, held: true, agent: name, channel: m.channel, root: m.root || m.id, from: m.from });
