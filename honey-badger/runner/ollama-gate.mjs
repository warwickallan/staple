// The gate in front of the local Ollama. Callers in the WSL address range get the inference and listing routes only. Model
// management (pull, create, copy, free disk) needs the key in manage_key_file; delete and push are refused to everybody. While
// the game guard reports gaming or its remote block, or has never been readable, every request gets 503 saying which.
// Answers stream through unchanged. The log has one line per request (time, address, route, status), one when
// a model starts and stops working on a call, and one when what is loaded changes. Never a prompt or an answer.
//
// It also keeps one model ready and makes room for games, JARVIS and other jobs: that rule is card.mjs. With no ready model set,
// the gate works as it did before. GET /card says what the card is doing, and GET /card/log?day=2026-12-27 gives that day's log lines about
// models, without the requests; POST /card/turn and /card/done are for this computer.
//
//   node ollama-gate.mjs [settings file]        usual: gate-settings.json beside this file; see gate-settings.example.json
import http from 'node:http';
import { readFileSync, statfsSync, statSync } from 'node:fs';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { timingSafeEqual } from 'node:crypto';
import { join, dirname } from 'node:path';
import { Card, Ollama, asReady, settingsFrom, cardFree } from './card.mjs';

const RUNS = new Set(['POST /api/chat', 'POST /api/generate', 'POST /api/embed', 'POST /api/embeddings', 'POST /v1/chat/completions', 'POST /v1/completions', 'POST /v1/embeddings', 'POST /v1/responses']);
const LISTS = new Set(['GET /', 'GET /api/version', 'GET /api/tags', 'GET /api/ps', 'GET /v1/models', 'POST /api/show']);
const MANAGE = new Set(['POST /api/pull', 'POST /api/create', 'POST /api/copy', 'GET /beast/disk']);
const MAX_BODY = 32 * 1024 * 1024;
export const allowed = (method, path) => RUNS.has(`${method} ${path}`) || LISTS.has(`${method} ${path}`) || (method === 'GET' && /^\/v1\/models\/[\w.:\-/]{1,120}$/.test(path));
export const manager = (header, read) => {
  try {
    const key = read().trim(), got = Buffer.from(String(header || '')), want = Buffer.from('Bearer ' + key);
    return key.length >= 32 && got.length === want.length && timingSafeEqual(got, want);
  } catch { return false; }
};
const plain = (ip) => String(ip || '').replace(/^::ffff:/, '');
export const wslCaller = (ip) => { const m = plain(ip).match(/^172\.(\d+)\.\d+\.\d+$/); return !!m && +m[1] >= 16 && +m[1] <= 31; };
export const localCaller = (ip) => ['127.0.0.1', '::1'].includes(plain(ip));
export const modelOf = (buf) => { try { const m = JSON.parse(buf.toString('utf8')).model; return typeof m === 'string' && /^[\w.:\-/]{1,120}$/.test(m) ? m : null; } catch { return null; } };

// Why requests are paused, or null. The guard rewrites its state file every few seconds, so a read can catch it half written:
// try again, then use the last good reading if it is recent. With neither, pause.
export const stateReader = ({ read, now = Date.now, wait = (ms) => new Promise((ok) => setTimeout(ok, ms)), tries = 5, gapMs = 200, keepMs = 30000 }) => {
  let good = null;
  const why = (s) => (s.gaming === true ? 'game' : s.remote_block === true ? 'remote' : null);
  return async () => {
    for (let i = 0; i < tries; i++) {
      try { const s = JSON.parse(read().replace(/^\uFEFF/, '')); const w = why(s); good = { w, at: now() }; return w; } catch {}
      if (i < tries - 1) await wait(gapMs);
    }
    return good && now() - good.at < keepMs ? good.w : 'unreadable';
  };
};
// What is wrong with the state file's age, in words, or null. While the guard swaps the file its name is missing for a moment, so a file
// that can't be found is tried again, as above. One that is there but too old is not: that is an answer.
export const ageReader = ({ written, staleMs, now = Date.now, wait = (ms) => new Promise((ok) => setTimeout(ok, ms)), tries = 5, gapMs = 200 }) => async () => {
  for (let i = 1; ; i++) {
    try { const age = now() - written(); return Math.abs(age) > staleMs ? `its file was written ${Math.round(age / 1000)} s ago` : null; }
    catch (e) { if (i >= tries) return e.code === 'ENOENT' ? 'its file is missing' : `its file's age can't be read (${e.code ?? e.name})`; }
    await wait(gapMs);
  }
};
export const WHY = {
  game: 'Beast is gaming: local models paused, try later',
  remote: 'Beast remote block is on: local models paused, try later',
  unreadable: 'Beast game guard cannot be read: local models paused, try later',
};

// The log, written behind the gate's back: a slow disk must not hold up a call, or noticing a game (28 and 29 Dec 2026, on the Beast).
// Each line keeps the time it was said, and lines stay in order. Those the disk hasn't taken yet wait in memory, up to `most`; any more
// are dropped, and a line says how many. Lines still waiting when the gate is stopped are lost.
export const logWriter = (dir, { most = 20000, append = appendFile } = {}) => {
  let waiting = [], lost = 0, busy = null;
  const drain = async () => {
    while (waiting.length) {
      const day = waiting[0].slice(0, 10), next = waiting.findIndex((l) => l.slice(0, 10) !== day), lines = waiting.splice(0, next < 0 ? waiting.length : next);
      if (lost) { lines.push(`${new Date().toISOString()} log lines dropped, the disk was too slow: ${lost}\n`); lost = 0; }
      try { await mkdir(dir, { recursive: true }); await append(join(dir, `gate-${day}.log`), lines.join('')); } catch {}
    }
    busy = null;
  };
  const log = (line) => {
    if (waiting.length >= most) { lost++; return; }
    waiting.push(`${new Date().toISOString()} ${line}\n`); busy ??= drain();
  };
  log.written = async () => { while (busy) await busy; };      // everything said so far is in the file
  return log;
};

export function makeGate(set, { free = cardFree } = {}) {
  const up = new URL(set.ollama), idleMs = (set.idle_s ?? 120) * 1000;
  const readState = () => readFileSync(set.guard_state, 'utf8');
  const paused = stateReader({ read: readState });
  const log = logWriter(set.log_dir);
  const age = ageReader({ written: () => statSync(set.guard_state).mtimeMs, staleMs: (set.times?.stale ?? 30) * 1000 });
  let guardWrong = false;
  let works = 0;
  const answer = (res, code, value) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); return code; };
  const deny = (res, code, error) => answer(res, code, { error });

  const card = new Card({
    settings: settingsFrom(set.ready_model), ollama: new Ollama(set.ollama), times: { idle: set.idle_s ?? 120, ...set.times }, said: (what) => log(`card ${what}`),
    free,
    game: async () => {          // a guard that has stopped leaves its last word behind, so its age counts too, and so does a date in the future
      let wrong = await age(); const why = wrong ? null : await paused();      // the age first, so waiting for it can't make the guard's word old
      if (why === 'unreadable') wrong = 'its file is there, but what it says can\'t be read';
      if (wrong && !guardWrong) log(`card guard can't be read: ${wrong}`);      // once, until it can be read again
      guardWrong = !!wrong;
      return wrong ? undefined : why === 'game' ? 'a game is on' : why === 'remote' ? 'the remote block is on' : null;
    },
  });

  // With no ready model set: unload a model idleMs after the last call for it through the gate, as some callers can't say
  // keep_alive. With one, card.mjs does this.
  const live = new Map();
  const touch = (model, delta) => {
    const e = live.get(model) || { inflight: 0, timer: null };
    e.inflight += delta; clearTimeout(e.timer);
    if (!e.inflight) { e.timer = setTimeout(() => { live.delete(model); if (!card.on()) { log(`idle unload ${model}`); card.ollama.unload(model); } }, idleMs); e.timer.unref(); }
    live.set(model, e);
  };

  const bodyOf = (req) => new Promise((ok, no) => {
    const chunks = []; let size = 0;
    req.on('data', (d) => { size += d.length; if (size > MAX_BODY) { req.destroy(); return; } chunks.push(d); });
    req.on('end', () => ok(Buffer.concat(chunks))); req.on('close', () => no(new Error('hung up')));
  });

  async function cardRoute(req, res, path, local) {
    if (req.method === 'GET' && path === '/card') {
      let g = {}; try { g = JSON.parse(readState().replace(/^\uFEFF/, '')); } catch {}
      return answer(res, 200, { ...card.show(), game_started: g.game_started ?? null });
    }
    if (req.method === 'GET' && path === '/card/log') {
      const day = new URL(req.url, 'http://gate').searchParams.get('day') || '';
      if (!/^\d{4}-\d\d-\d\d$/.test(day)) return deny(res, 400, 'which day? day=2026-12-27');
      await log.written();
      let lines = []; try { lines = (await readFile(join(set.log_dir, `gate-${day}.log`), 'utf8')).split('\n').filter((l) => /^\S+ (card|work|gate) /.test(l)); } catch {}
      return answer(res, 200, { day, lines });
    }
    // JSON only: a web page open on this computer can't send that here without asking first, and it would be refused.
    if (!local || req.method !== 'POST' || !/^application\/json\b/.test(req.headers['content-type'] || '')) return deny(res, 403, 'turns are for jobs on this computer');
    let b; try { b = JSON.parse(await bodyOf(req)); } catch { return deny(res, 400, 'not JSON'); }
    if (typeof b?.id !== 'string' || !/^[\w.:\-]{1,120}$/.test(b.id)) return deny(res, 400, 'no id');
    if (path === '/card/done') { card.done(b.id); return answer(res, 200, {}); }
    if (path !== '/card/turn') return deny(res, 404, 'no such route');
    if (!modelOf(Buffer.from(JSON.stringify(b)))) return deny(res, 400, 'no model');
    return answer(res, 200, card.ask({ id: b.id, who: String(b.who || 'a job').slice(0, 80), model: b.model, going: b.going }));
  }

  async function serve(req, res) {
    const ip = req.socket.remoteAddress, path = (req.url || '/').split('?')[0], route = `${req.method} ${path}`, local = localCaller(ip);
    const note = (what) => log(`${ip} ${route} ${what}`);
    if ((path === '/card' || path.startsWith('/card/')) && (local || wslCaller(ip))) return cardRoute(req, res, path, local);
    let why;
    if (!wslCaller(ip) && !(local && set.allow_local === true)) return note(deny(res, 403, 'callers from WSL only'));
    if (MANAGE.has(route) ? !manager(req.headers.authorization, () => readFileSync(set.manage_key_file, 'utf8')) : !allowed(req.method, path)) return note(deny(res, 403, 'inference and model listing only'));
    if ((why = await paused())) return note(`${deny(res, 503, WHY[why])} ${why}`);
    if (path === '/beast/disk') { const d = statfsSync(set.models_dir); return note(answer(res, 200, { modelDiskFreeGB: Math.floor(d.bavail * d.bsize / 2 ** 30) })); }

    let body = await bodyOf(req);
    const managing = MANAGE.has(route), model = modelOf(body);
    let upReq = null, stopped = null, leave = null;
    if (RUNS.has(route)) {
      if (card.on() && !model) return note(deny(res, 400, 'which model? the gate has to know, to keep the line'));
      const cut = (reason) => { stopped = reason; upReq?.destroy(); if (!res.headersSent) deny(res, 503, `Stopped: ${reason}. Try later`); else res.destroy(); };
      const e = await card.enter(model ?? '', cut, () => res.destroyed || req.socket.destroyed);
      if (!e.leave) return res.destroyed ? note('hung up') : note(`${deny(res, 503, `Waiting for the graphics card: ${e.why}. Try later`)} ${e.why}`);
      if (e.ready) body = Buffer.from(JSON.stringify(asReady(path, JSON.parse(body.toString('utf8')), card.t.lease)));
      leave = e.leave;
      const counted = !card.on() && model;
      if (counted) touch(model, +1);
      // However it ends: answered, failed, cut off, or the caller hung up.
      const n = ++works; log(`work began ${n} ${model}`);
      res.once('close', () => { log(`work ended ${n} ${model}`); leave(); if (counted) touch(model, -1); });
    }
    const headers = { ...req.headers, host: up.host, 'content-length': body.length };
    delete headers['transfer-encoding'];
    if (managing) delete headers.authorization;
    upReq = http.request({ host: up.hostname, port: up.port, method: req.method, path: req.url, headers }, (ur) => {
      res.writeHead(ur.statusCode, ur.headers); ur.pipe(res); ur.on('error', () => res.destroy());
      note(`${ur.statusCode}${model ? ' ' + model : ''}${managing ? ' managed' : ''}`);
    });
    upReq.on('error', () => { if (stopped) return note(`cut: ${stopped}`); if (!res.headersSent) deny(res, 502, 'local Ollama not answering'); else res.destroy(); note(502); });
    res.on('close', () => upReq.destroy());
    upReq.end(body);
  }

  const server = http.createServer((req, res) => { serve(req, res).catch((e) => { log(`${req.method} failed: ${e.name}`); if (!res.headersSent) deny(res, 500, 'the gate failed'); else res.destroy(); }); });
  return { server, card, log };
}

if (process.argv[1] && /ollama-gate\.mjs$/.test(process.argv[1])) {
  const file = process.argv[2] || join(dirname(process.argv[1]), 'gate-settings.json');
  let set;
  try { set = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch (e) { console.error(`The gate can't start: ${file}: ${e.message}`); process.exit(1); }
  const missing = ['port', 'ollama', 'guard_state', 'log_dir', 'manage_key_file', 'models_dir'].filter((k) => !set[k] && set[k] !== 0);
  if (missing.length) { console.error(`The gate can't start: ${file} has no ${missing.join(', ')}`); process.exit(1); }
  const { server, card, log } = makeGate(set);
  log('gate starting');
  await card.tick();                 // so the first caller already meets the rule
  card.run();
  server.listen(set.port, set.listen ?? '0.0.0.0', () => { log(`gate listening :${server.address().port}`); console.log(server.address().port); });
}
