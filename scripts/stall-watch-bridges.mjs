// Deaf-bridge alerts for stall-watch (GH-21). A Buzz bridge that isn't listening misses every mention, and on 15 Dec nobody
// was told for over an hour. This reads each bridge's log.jsonl and finds the episodes in which it was not listening.
//
// An episode runs from the first "disconnected" or "not-listening" line after a "listening" one, to the next "listening".
// (An outage logs thousands of "disconnected" lines; they are one episode.) Episodes shorter than deafMs are ignored.
// Each longer episode gives one "deaf" notice and one "recovered" notice.
//
// The notice is a Buzz DM, which can't arrive while Buzz itself is down. Nothing is lost then: the deaf notice is tried again
// on every run, and if the bridge recovers first, ONE held notice covering the whole episode goes out instead of two.
//
// It also gives one notice when a bridge gave up on a chat rollover: the new chat couldn't be made or had the wrong model (GH-84). The
// bridge stays on its old chat until it is restarted, so someone has to look. It is held and retried in the same way; a
// restart of the bridge settles it.
//
// Limits: only logs on this machine; a bridge whose process has died logs nothing, so it keeps its last state.
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';

const DOWN = new Set(['disconnected', 'not-listening']);
const TAIL_BYTES = 5 * 1024 * 1024;

// The last 5 MB of a log, or null if it can't be read. One missing log must not stop the card watch or the other bridges.
export function readTail(file, max = TAIL_BYTES) {
  let fd;
  try {
    fd = openSync(file, 'r');
    const size = fstatSync(fd).size, start = Math.max(0, size - max), buffer = Buffer.alloc(size - start);
    let got = 0;
    while (got < buffer.length) { const n = readSync(fd, buffer, got, buffer.length - got, start + got); if (!n) break; got += n; }
    const text = buffer.toString('utf8', 0, got);
    return start ? text.slice(text.indexOf('\n') + 1) : text;
  } catch { return null; } finally { if (fd !== undefined) closeSync(fd); }
}

const clean = (why) => (typeof why === 'string' ? why.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim().slice(0, 120) : '') || 'no reason logged';

// knownSince: the start (ms) of an episode already being followed. If the log no longer reaches back that far (cut or
// rotated), the episode keeps its first start, so it isn't taken for a new one.
export function bridgeEpisodes(text, knownSince = null) {
  const events = [];
  for (const raw of String(text).split(/\r?\n/)) {
    let e; try { e = JSON.parse(raw); } catch { continue; }
    const at = Date.parse(e?.at);
    if (Number.isFinite(at) && (e.ev === 'listening' || DOWN.has(e.ev))) events.push({ at, up: e.ev === 'listening', why: e.why });
  }
  const episodes = [];
  let open = knownSince != null && events.length && events[0].at > knownSince ? { since: knownSince, until: null, why: clean() } : null;
  for (const e of events) {
    if (e.up) { if (open) { open.until = e.at; episodes.push(open); open = null; } }
    else if (open) open.why = clean(e.why);
    else open = { since: e.at, until: null, why: clean(e.why) };
  }
  if (open) episodes.push(open);
  return { state: !events.length ? 'unknown' : open ? 'down' : 'listening', episodes };
}

// The last refused rollover the bridge hasn't been restarted since, or null.
export function refusedRollover(text) {
  let last = null;
  for (const raw of String(text).split(/\r?\n/)) {
    let e; try { e = JSON.parse(raw); } catch { continue; }
    if (e?.ev === 'start') last = null;
    else if (e?.ev === 'rollover-rejected' && Number.isFinite(Date.parse(e.at))) last = { at: new Date(Date.parse(e.at)).toISOString(), want: clean(e.want), got: e.got == null ? null : clean(e.got), made: e.chat != null };
  }
  return last;
}

export function rolloverText(name, r) {
  const came = !r.made ? 'A new chat could not be made' : r.got == null ? `A new chat was made, but its model could not be confirmed (expected ${r.want})` : `A new chat was made, but it came up on ${r.got}, not ${r.want}`;
  return `Staple bridge for owner: ${name} stayed on its old chat at ${r.at}. ${came}. ${name} still answers, and won't try a new chat again until its bridge is restarted. Check rollover.model and rollover.planModel.`;
}

function age(ms) {
  const minutes = Math.max(0, Math.floor(ms / 60_000)), hours = Math.floor(minutes / 60);
  return hours ? `${hours}h ${minutes % 60}m` : `${minutes}m`;
}

export function bridgeText(name, episode, nowMs, held) {
  const since = new Date(episode.since).toISOString();
  if (episode.until == null) {
    return `Staple bridge for owner: ${name} has not been listening to Buzz for ${age(nowMs - episode.since)} (since ${since}): ${episode.why}. Messages to ${name} are not getting through.`;
  }
  const was = `${age(episode.until - episode.since)} (${since} to ${new Date(episode.until).toISOString()})`;
  return held
    ? `Staple bridge for owner: ${name} was not listening to Buzz for ${was}: ${episode.why}. It is listening again. No alert reached you at the time.`
    : `Staple bridge for owner: ${name} is listening to Buzz again after ${was}.`;
}

// bridges: [{name, text}] (text null = unreadable). state: {<name>: {settled, episodes}}, changed in place.
//   settled:  start of the last episode that needs nothing more
//   episodes: {<start>: {deafLogged, deafSent, recoveredLogged, attempts}}
//   rollover: {at, sent} of the last refused rollover told
// send(text) resolves to {ok} or {ok: false, error}; null means shadow mode (log only). save() follows every change.
// Returns one summary word per bridge, and the notices sent or tried.
export async function watchBridges({ bridges, state, nowMs, deafMs, send, record, save }) {
  const summary = [], notices = [];
  const iso = (ms) => new Date(ms).toISOString();
  for (const { name, text } of bridges) {
    if (text == null) { summary.push(`${name} log unreadable`); continue; }
    const seen = Object.hasOwn(state, name);
    const mine = seen ? state[name] : { settled: null, episodes: {} };
    const known = Object.keys(mine.episodes).map((k) => Date.parse(k)).filter(Number.isFinite);
    const { state: now, episodes } = bridgeEpisodes(text, known.length ? Math.max(...known) : null);
    const last = episodes.at(-1);
    summary.push(now !== 'down' ? `${name} ${now}` : `${name} ${nowMs - last.since >= deafMs ? 'DEAF' : 'down'} ${age(nowMs - last.since)}`);
    if (!seen) {   // first look at this bridge: outages that are already over are history, not news
      const over = episodes.filter((e) => e.until != null).at(-1);
      mine.settled = over ? iso(over.since) : null;
      state[name] = mine; save();
    }
    const refused = refusedRollover(text);
    if (refused) summary[summary.length - 1] += ', rollover refused';
    if (refused && (mine.rollover?.at !== refused.at || (send && !mine.rollover.sent))) {
      const first = mine.rollover?.at !== refused.at, message = rolloverText(name, refused), result = send ? await send(message) : null;
      mine.rollover = { at: refused.at, sent: result?.ok === true };
      if (first || result?.ok) {
        record({ at: iso(nowMs), wouldWake: 'owner', why: message, condition: 'bridge-rollover-refused', bridge: name, episode: refused.at,
          sent: result?.ok === true, ...(result && !result.ok ? { error: result.error } : {}) });
      }
      save();
      if (result) notices.push({ bridge: name, condition: 'bridge-rollover-refused', sent: result.ok, ...(result.ok ? {} : { error: result.error }) });
    }
    for (const episode of episodes) {
      if ((episode.until ?? nowMs) - episode.since < deafMs) continue;
      if (mine.settled != null && episode.since <= Date.parse(mine.settled)) continue;
      const key = iso(episode.since), over = episode.until != null;
      const r = mine.episodes[key] ??= {};
      const logged = over ? 'recoveredLogged' : 'deafLogged';
      if (!over && r.deafSent) continue;
      if (!over && !send && r.deafLogged) continue;
      const message = bridgeText(name, episode, nowMs, over && (send ? !r.deafSent : !r.deafLogged));
      const result = send ? await send(message) : null;
      const first = !r[logged];
      r[logged] = true;
      if (result && !result.ok) r.attempts = (r.attempts ?? 0) + 1;
      if (result?.ok && !over) r.deafSent = iso(nowMs);
      const done = over && (!send || result.ok);
      if (done) { mine.settled = key; delete mine.episodes[key]; }
      if (first || result?.ok) {
        record({ at: iso(nowMs), wouldWake: 'owner', why: message, condition: over ? 'bridge-recovered' : 'bridge-deaf', bridge: name, episode: key,
          until: over ? iso(episode.until) : null, sent: result?.ok === true, ...(result && !result.ok ? { error: result.error } : {}) });
      }
      save();
      if (result) notices.push({ bridge: name, condition: over ? 'bridge-recovered' : 'bridge-deaf', sent: result.ok, ...(result.ok ? {} : { error: result.error }) });
      if (over && !done) break;   // keep the order: a later episode must not settle this one unsent
    }
  }
  return { summary: `bridges: ${summary.join(', ')}`, notices };
}
