// Measures the ready-model rule in real life (GH-457). Reads only: it never starts or stops a game, loads or unloads a model,
// or makes JARVIS speak.
//   node card-watch.mjs game <gate address> <results file>
//     Waits for the next game that starts anyway, and times the ready model leaving. Ends when it has one.
//   node card-watch.mjs day <gate address> <results file> --voice <address> --ears <address> --lines <file> [--log <file>] [--hours 24]
//     A normal day: what the card did, whether voice and ears answered, and how long JARVIS's lines took to start.
//     --lines is the record JARVIS's screen keeps, one JSON object a line: {"at": UTC time asked for, "first_s": 0.71, "total_s": 2.3,
//     "result": "ok" | "failed" | "stopped"}. With the gate's log it splits the lines three ways: no model loaded, a model sitting
//     idle, a model working. Lines from before the day count for "no model", as there may be few of those once one stays ready.
//     --log is for days before this gate was in: a file of "<UTC time> card loaded: nothing" lines. It can't say when a model was
//     working, so it only ever places a line under "no model", and nothing is known after its last line.
//     A day passes only if the gate, voice and ears were all seen answering right through it, so give both addresses.
import { appendFileSync, readFileSync } from 'node:fs';

export const get = async (url) => { try { const r = await fetch(url, { signal: AbortSignal.timeout(4000) }); return r.ok ? await r.json() : null; } catch { return null; } };
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const iso = (s) => new Date(s * 1000).toISOString();

// Feed it each GET /card answer. Gives the result once the model that was there has gone for a game, or the game ended first.
// Times are the gate's own clock and the guard's, which are the same computer's.
export function gameTimer(limit = 15) {
  let was = null, saw = null;
  return (c) => {
    if (!c) return null;
    const here = c.ready_model && (c.loaded === null || c.loaded.some((m) => m.replace(/:latest$/, '') === c.ready_model.toLowerCase().replace(/:latest$/, '')));
    if (c.state !== 'game') {
      if (saw) { const r = { result: 'the game ended before the model was seen to leave', ...saw }; saw = null; return r; }
      was = c.state; return null;
    }
    if (!saw) { if (!['ready', 'loading'].includes(was)) return null; saw = { before: was, game_started: c.game_started, noticed: iso(c.since) }; }
    if (here) return null;
    const began = c.game_started ? Date.parse(c.game_started) / 1000 : null;
    const total = began === null ? null : Math.round((c.at - began) * 10) / 10;
    const r = { result: total === null ? 'no start time from the guard, so only the second half is timed' : total <= limit ? 'inside the limit' : 'TOO SLOW',
      total_s: total, noticing_s: began === null ? null : Math.round((c.since - began) * 10) / 10, leaving_s: Math.round((c.at - c.since) * 10) / 10, limit_s: limit, gone_by: iso(c.at), ...saw };
    was = 'game'; saw = null; return r;
  };
}

// The gate's log lines as a history: what was loaded, and which calls were being worked on, at any moment. A line is written only
// when something changes, so silence means "no change" only while the gate is known to have been running: up to its next line, or
// up to `alive`, when it last answered. Between a gate's last line and the next start, nothing is known. A line earlier than one
// before it means the clock was set back: the times in between may have happened twice, so nothing is known there either.
export function historyFrom(logLines, earlier = [], alive = -Infinity) {
  const loads = [], works = [], twice = [], open = new Map(); let seen = -Infinity;
  const lost = (at) => { if (loads.length) loads.push({ at, models: null }); };
  for (const l of logLines) {          // in the order written
    const said = Date.parse(l.split(' ')[0]), at = Math.max(said, seen); let m;
    if (!Number.isFinite(said)) return { loads: [], works: [], twice: [] };
    if (said < seen) twice.push({ from: said, to: seen });
    if (/^\S+ gate starting/.test(l)) { for (const w of open.values()) { w.to = at; w.unconfirmed = true; } open.clear(); lost(seen); loads.push({ at, models: null }); }
    else if ((m = l.match(/^\S+ card loaded: (.*)$/))) loads.push({ at, models: m[1] === "can't tell" ? null : m[1] === 'nothing' ? 0 : 1, what: m[1] });
    else if ((m = l.match(/^\S+ work (began|ended) (\d+) /))) {
      if (m[1] === 'began') { const w = { from: at, to: Infinity }; works.push(w); open.set(m[2], w); } else if (open.has(m[2])) { open.get(m[2]).to = at; open.delete(m[2]); }
    }
    seen = at;
  }
  lost(Math.max(seen, alive));
  const old = earlier.length ? historyFrom(earlier) : { loads: [], twice: [] };
  return { loads: [...old.loads.map((l) => ({ ...l, models: l.models === 0 ? 0 : null })), ...loads], works, twice: [...old.twice, ...twice] };
}

// 'none', 'idle', 'working', or null when the log can't say or what is loaded changed around then. The record is to the second.
export function during({ loads, works, twice }, line) {
  const from = Date.parse(line.at), to = from + 1000 * (1 + (line.first_s ?? line.total_s ?? 0));
  const before = loads.filter((l) => l.at <= from).at(-1);
  if (!before || before.models === null || loads.some((l) => l.at > from && l.at <= to)) return null;
  if (works.some((w) => w.from <= to && w.to >= from && (w.to === Infinity || w.unconfirmed)) || twice.some((t) => t.from <= to && t.to >= from)) return null;
  if (works.some((w) => w.from <= to && w.to >= from)) return 'working';
  return before.models ? 'idle' : 'none';
}

const roundDelta = (n) => Math.round(n * 10000) / 10000;
const middleOf = (v) => { if (!v.length) return null; const s = [...v].sort((a, b) => a - b), n = s.length; return (s[(n - 1) >> 1] + s[n >> 1]) / 2; };
const LIMIT = 0.25, FEW = 5;       // seconds later than with no model; fewer lines than this show nothing
const HUNG = 10;                   // stopped after this many seconds with no sound: perhaps a voice that hung
const SILENT = 30;                 // the gate, voice or ears not seen answering for longer than this: the day isn't shown to be good

export function daySummary({ samples, lines, log, earlier, from, to }) {
  const states = {}; let changes = 0, last = null;
  for (const s of samples) { const k = s.card ?? 'gate not answering'; states[k] = (states[k] || 0) + 1; if (last !== null && k !== last) changes++; last = k; }
  const down = (k) => samples.filter((s) => !s[k]).length;
  // Use elapsed time for silence. Only setbacks above a second make speech timestamps ambiguous here. A clock that ran ahead of the
  // timer (the computer slept) still counts as silence.
  const shifts = samples.map((s, i) => { const p = samples[i - 1]; return p && Number.isFinite(s.ran) && Number.isFinite(p.ran) ? (s.ran - p.ran) - (s.at - p.at) : 0; });
  const again = shifts.flatMap((by, i) => (by > 1000 ? [{ from: samples[i - 1].at - by, to: samples[i].at + by }] : []));
  // Longest time without a good answer, so a watcher that slept, or an address never given, counts as silence too.
  const silent = (k) => { let most = 0, last = from; samples.forEach((s, i) => { last -= Math.max(0, shifts[i]); most = Math.max(most, s.at - last); if (s[k]) last = s.at; }); return Math.max(most, to - last) / 1000; };
  const silence = { gate: silent('card'), voice: silent('voice'), ears: silent('ears') }, away = Object.keys(silence).filter((k) => silence[k] > SILENT);
  const all = lines.filter((l) => Date.parse(l.at) <= to).sort((a, b) => Date.parse(a.at) - Date.parse(b.at)), today = (l) => Date.parse(l.at) >= from;
  // A line after 15 quiet minutes waits for the voice to load, with or without a model on the card, so it's counted apart.
  let before = 0; const cold = new Set();
  for (const l of all) { const at = Date.parse(l.at); if (at - before > 14.5 * 60000) cold.add(l); before = at; }
  const history = historyFrom(log, earlier, samples.filter((s) => s.card).at(-1)?.at); history.twice.push(...again); const first = { none: [], idle: [], working: [] }; let unclear = 0;
  for (const l of all) {
    if (typeof l.first_s !== 'number' || cold.has(l)) continue;
    const g = during(history, l);
    if (g === null) { if (today(l)) unclear++; } else if (g === 'none' || today(l)) first[g].push(l.first_s);
  }
  const mine = all.filter(today), failed = mine.filter((l) => !['ok', 'stopped'].includes(l.result)).length;
  const hung = mine.filter((l) => l.result === 'stopped' && typeof l.first_s !== 'number' && l.total_s >= HUNG).length;
  const group = (g) => ({ lines: first[g].length, middle_s: middleOf(first[g]), worst_s: first[g].length ? Math.max(...first[g]) : null, all_s: first[g] });
  const g = { no_model: group('none'), model_idle: group('idle'), model_working: group('working') };
  const later = (x) => (x.lines && g.no_model.lines ? roundDelta(x.middle_s - g.no_model.middle_s) : null);
  g.model_idle.later_s = later(g.model_idle); g.model_working.later_s = later(g.model_working);
  const few = Object.entries(g).filter(([, x]) => x.lines < FEW).map(([k]) => k.replace('_', ' '));
  const slow = ['model_idle', 'model_working'].filter((k) => g[k].lines >= FEW && g.no_model.lines >= FEW && g[k].middle_s - g.no_model.middle_s - LIMIT > 1e-12);
  return { from: new Date(from).toISOString(), to: new Date(to).toISOString(), looks: samples.length, card_share: Object.fromEntries(Object.entries(states).map(([k, n]) => [k, `${Math.round(1000 * n / samples.length) / 10}%`])), card_changes: changes,
    voice_not_answering_looks: down('voice'), ears_not_answering_looks: down('ears'), longest_silence_s: silence,
    lines: mine.length, failed_lines: failed, stopped_lines: mine.filter((l) => l.result === 'stopped').length, stopped_after_long_silence: hung, first_lines_after_a_rest: mine.filter((l) => cold.has(l)).length, lines_the_log_cannot_place: unclear,
    first_sound: g, gaps: 'not measured', not_seen: 'work a model does for a program that calls Ollama directly',
    verdict: failed ? 'FAILS: a line failed' : slow.length ? `FAILS: the voice is slower with ${slow.map((k) => k.replace('_', ' ')).join(' and ')}` : away.length ? `NOT SHOWN: not seen answering all day: ${away.join(', ')}` : !mine.length ? 'NOT SHOWN: no spoken lines recorded' : few.length ? `NOT SHOWN: too few lines with ${few.join(' and ')}` : hung ? `NOT SHOWN: ${hung} stopped after a long silence, so the voice may have hung` : `voice is inside ${LIMIT} s and no line failed` };
}

export const readLines = (file) => { try { return readFileSync(file, 'utf8').split('\n').flatMap((l) => { try { return l.trim() ? [JSON.parse(l)] : []; } catch { return []; } }); } catch { return []; } };

async function main([mode, gate, out, ...rest]) {
  const opt = (n, d) => { const i = rest.indexOf(`--${n}`); return i < 0 ? d : rest[i + 1]; };
  const save = (row) => { appendFileSync(out, JSON.stringify(row) + '\n'); console.log(JSON.stringify(row, null, 1)); };
  if (!gate || !out || !['game', 'day'].includes(mode)) { console.error('card-watch.mjs game|day <gate address> <results file> [options]'); process.exit(2); }
  if (!(await get(`${gate}/card`))) { console.error('The gate has no /card here: nothing to measure yet.'); process.exit(1); }
  if (mode === 'game') {
    const time = gameTimer();
    for (;;) { const r = time(await get(`${gate}/card`)); if (r) { save(r); if ('total_s' in r) return; } await sleep(500); }
  }
  if (opt('log')) readFileSync(opt('log'));          // a wrong name shows now, not after a day
  const from = Date.now(), end = from + Number(opt('hours', 24)) * 3600e3, samples = [];
  const up = async (n) => (opt(n) ? !!(await get(`${opt(n)}/health`)) : null);
  while (Date.now() < end) {
    const at = Date.now(), ran = performance.now(), [card, voice, ears] = await Promise.all([get(`${gate}/card`), up('voice'), up('ears')]);
    samples.push({ at, ran, card: card?.state ?? null, voice, ears });
    await sleep(5000);
  }
  // The log for every day from the one before the first line, as a day with no change has no log line: at most 32.
  const lines = readLines(opt('lines', '')), log = [], day = 864e5;
  const oldest = Math.max(Date.now() - 31 * day, Math.min(from, ...lines.map((l) => Date.parse(l.at)).filter(Number.isFinite)) - day);
  for (let d = Math.floor(oldest / day) * day; d <= end; d += day) log.push(...((await get(`${gate}/card/log?day=${new Date(d).toISOString().slice(0, 10)}`))?.lines ?? []));
  const earlier = opt('log') ? readFileSync(opt('log'), 'utf8').split('\n').filter(Boolean) : [];
  save(daySummary({ samples, lines, log, earlier, from, to: end }));
}
if (process.argv[1] && /card-watch\.mjs$/.test(process.argv[1])) await main(process.argv.slice(2));
