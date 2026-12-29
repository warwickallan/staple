// One local model kept ready on the graphics card, which leaves by itself for JARVIS or another job (GH-457).
//
// The rule is written here and nowhere else, and runs inside the Ollama gate (ollama-gate.mjs), the one place that can hold a
// call back or cut it off. The gate asks for a turn on behalf of every call; a job that talks to Ollama itself (Honey Badger) asks
// the gate for one: POST /card/turn, again every 10 seconds or so, and POST /card/done.
//
// If this stops, nothing renews the ready model's lease and Ollama drops it by itself (TIMES.lease).
// Way back: empty "model" in the settings file. The model is unloaded, and the gate does what it did before this existed.
// It unloads the ready model, models that had a turn, and models left over from outside the
// gate (TIMES.unused, TIMES.overstay). A small model may stay beside others while there is room.
import http from 'node:http';
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';

export const TIMES = {      // seconds
  every: 2,       // between looks
  lease: 110,     // how long Ollama keeps the ready model without word from here: gone within 2 minutes if this dies. A /v1 call
                  // can't carry a lease and keeps the one already given, but gets 5 minutes if it had to load the model, so the
                  // lease is renewed after every call too (all seen on the real Ollama 0.40.25, 26 Dec 2026)
  renew: 30,
  quiet: 60,      // nothing may have wanted the card for this long before the model comes back
  silent: 60,     // a job not heard from for this long has lost its turn
  start: 15,      // after a restart, jobs already under way get this long to say so before anyone else gets a turn
  idle: 120,      // a called model keeps its turn this long after its last call, if nobody is waiting...
  linger: 5,      // ...and this long if somebody is, so a run of calls doesn't queue for each one...
  hold: 300,      // ...but after this long new calls go to the back of the line
  wait: 600,      // a call that has waited this long is refused, with the reason
  doubt: 5,       // ...and one is refused after this long if it can't be told what the card is doing
  unused: 120,    // a model in the way that nobody here asked for is unloaded when it hasn't been used for this long...
  overstay: 300,  // ...or has been in the way for this long, used or not. Ollama lets it finish its answer first
  tight: 10,      // calls for the ready model let others go first when there has been no room for it for this long
};

// Looks in a row at which Ollama must fail to answer before the card counts as unknown. The Beast stalls for some seconds at times, and
// Ollama was there again at the very next look after 24 of the 28 dropouts in the gate's log for 28 and 29 Dec 2026.
const MISSES = 3;

// Ollama says "name:latest" for "name", and doesn't mind capitals.
export const norm = (m) => { const s = String(m).toLowerCase(); return s.slice(s.lastIndexOf('/') + 1).includes(':') ? s : s + ':latest'; };

// Settings that make Ollama load a model again. The ready model's own are built into it (its Modelfile), because the /v1
// calls can't carry any; so a caller's are left out.
const RELOADS = ['num_ctx', 'num_batch', 'num_gpu', 'main_gpu', 'use_mmap', 'use_mlock', 'num_thread', 'low_vram', 'numa'];
export const asReady = (path, body, lease = TIMES.lease) => {
  if (!path.startsWith('/api/')) return body;
  const options = { ...body.options };
  for (const k of RELOADS) delete options[k];
  return { ...body, options, keep_alive: `${lease}s` };       // a caller can't pin it either
};

// Ollama counts a model's own memory; the card loses about this much more (measured on four small models, 26 Dec 2026), in MiB.
const EXTRA = 270;

// {"model": "", "needs_mib": 13100, "spare_mib": 1500, "small_mib": 2000}: what the model takes on the card, what must stay free
// for JARVIS, and the most another model may take and still count as small (0: none does).
// "job_free_mib" (0 or left out: no wait): a bigger model isn't loaded until this much is free, so JARVIS's voice and ears, which leave
// when the state is `job`, have gone first (STA-391).
// null when off: no file, a blank one, or no model. Throws when the file is there and can't be understood.
export const settingsFrom = (file) => () => {
  if (!file || !existsSync(file)) return null;
  const text = readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  if (!text.trim()) return null;
  const s = JSON.parse(text), small_mib = s.small_mib ?? 2000, job_free_mib = s.job_free_mib ?? 0;
  if (s.model === '' || s.model == null) return null;
  if (typeof s.model !== 'string' || !(s.needs_mib > 0) || !(s.spare_mib >= 0) || !(small_mib >= 0) || !(job_free_mib >= 0)) throw new Error('settings');
  return { model: s.model, needs_mib: s.needs_mib, spare_mib: s.spare_mib, small_mib, job_free_mib };
};

// MiB free on the graphics card, or null when it can't be read.
export const cardFree = () => new Promise((ok) => execFile('nvidia-smi', ['--query-gpu=memory.free', '--format=csv,noheader,nounits'],
  { timeout: 5000, windowsHide: true }, (e, out) => { const n = parseInt(out, 10); ok(e || !Number.isFinite(n) ? null : n); }));

export class Ollama {
  constructor(url) { this.url = new URL(url); this.load_ = null; this.unloading = new Set(); this.files = new Map(); }

  ask(path, body, ms, signal) {
    return new Promise((ok, no) => {
      const all = signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms);
      const q = http.request({ hostname: this.url.hostname, port: this.url.port, path, method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json' }, signal: all }, (r) => {
        let b = '';
        r.setEncoding('utf8').on('data', (d) => { b += d; }).on('error', no).on('end', () => { try { r.statusCode === 200 ? ok(JSON.parse(b)) : no(new Error(`Ollama answered ${r.statusCode}`)); } catch (e) { no(e); } });
      });
      q.on('error', no); q.end(body && JSON.stringify(body));
    });
  }

  // Ollama can report far too little for a model: 2,627 MiB for one that filled the card (29 Dec 2026). So a model counts as at least the
  // size of its file, asked for once per model, or a big one could pass for small and go in without a turn.
  // `until` moves each time a model is used, pinned or not (seen on the real one, 26 Dec 2026).
  async loaded() {
    try {
      const { models } = await this.ask('/api/ps', null, 3000), id = (m) => `${norm(m.name)} ${m.digest}`;
      if (models.some((m) => !this.files.has(id(m)))) {
        for (const m of (await this.ask('/api/tags', null, 3000)).models) this.files.set(id(m), m.size / 2 ** 20);
        for (const m of models) if (!(this.files.get(id(m)) >= 0)) this.files.set(id(m), Infinity);      // not in the list: never small
      }
      return models.map((m) => ({ name: norm(m.name), mib: Math.max(m.size_vram > 0 ? m.size_vram / 2 ** 20 + EXTRA : 0, this.files.get(id(m))), until: m.expires_at }));
    } catch { return null; }
  }

  // The size of a model's file in MiB, or Infinity if it isn't known yet.
  file(name) { for (const [id, mib] of this.files) if (id.startsWith(`${name} `)) return mib; return Infinity; }

  loading() { return this.load_ !== null; }

  // Load it, or renew its lease. Returns at once: a load takes over half a minute, and Ollama drops it if the caller hangs up
  // (seen on the real one, 26 Dec 2026).
  load(model, lease) {
    if (this.load_) return;
    const mine = this.load_ = new AbortController();
    this.ask('/api/generate', { model, keep_alive: `${lease}s`, stream: false }, 300000, mine.signal).catch(() => {}).finally(() => { if (this.load_ === mine) this.load_ = null; });
  }

  stopLoading() { this.load_?.abort(); this.load_ = null; }

  unload(model) {
    if (this.unloading.has(model)) return;
    this.unloading.add(model);
    this.ask('/api/generate', { model, keep_alive: 0, stream: false }, 60000).catch(() => {}).finally(() => this.unloading.delete(model));
  }
}

const names = (list) => list.map((m) => m.name).join(', ');

export class Card {
  constructor({ settings, ollama, free = cardFree, times = {}, now = () => Date.now() / 1000, said = () => {} }) {
    Object.assign(this, { settings, ollama, free, now, said, t: { ...TIMES, ...times } });
    this.turns = new Map(); this.turn = null; this.calls = new Set();
    this.sizes = new Map(); this.over = new Map(); this.adding = null; this.tightAt = null;
    this.missed = 0; this.mine = null; this.renewed = 0; this.leaving = null; this.left_s = null;
    this.started = this.busyAt = now();
    this.told = { state: 'off', reason: 'no ready model is set', since: now(), ready_model: null, loaded: null, free_mib: null };
  }

  on() { return this.told.state !== 'off'; }

  async run() {
    while (!this.stopped) { await this.tick(); await new Promise((ok) => { this.timer = setTimeout(ok, this.t.every * 1000); }); }
  }

  stop() { this.stopped = true; }

  // First match wins. Runs in one go, so no call or job can slip in half way.
  decide(s, loaded, free, now) {
    const model = norm(s.model), here = loaded?.some((m) => m.name === model), loading = this.ollama.loading();
    const lost = [[loaded === null, 'Ollama'], [free === null, 'the graphics card']].filter(([x]) => x).map(([, n]) => n);
    if (lost.length) return ['unknown', `can't read ${lost.join(' and ')}`];
    const own = (t) => t?.model === model && !t.job, ours = () => own(this.turn);     // the turn is for calls to the ready model; a job for it takes a turn like any other
    if ((here || loading) && (!this.turn || ours()) && free < s.spare_mib) { this.turn = null; return ['jarvis', 'JARVIS is short of room on the card']; }
    // What is in the way of a model that needs this much: everything else on the card, but not a small one there is room beside.
    const inWay = (name, needs) => loaded.filter((m) => m.name !== name && m.name !== model && m.mib > 0 && !(m.mib <= s.small_mib && (free >= needs + s.spare_mib || free + m.mib < needs + s.spare_mib)));
    const others = inWay(model, here ? 0 : s.needs_mib);
    if (here || loading || others.length || free >= s.needs_mib + s.spare_mib) this.tightAt = null; else this.tightAt ??= now;
    if (!this.turn) {
      // A small model's calls wait for a load to finish and then go in beside it, or each one would call the load off.
      const beside = (t) => !t.job && this.small(t.model, s) && (loading || (here && (loaded.some((m) => m.name === t.model) || free >= this.sizes.get(t.model) + s.spare_mib)));
      const line = [...this.turns.values()].filter((t) => !beside(t)).sort((a, b) => a.asked - b.asked);
      const next = line.find((t) => t.going)                  // one that was under way when this restarted goes on
        ?? line.find((t) => !own(t) || this.tightAt === null || now - this.tightAt < this.t.tight);
      if (next) {
        // The state was already something else last time, so no new call has gone to the ready model since `loaded` was read.
        const clear = !['ready', 'loading', 'off'].includes(this.told.state) && !loading && ![...this.calls].some((c) => c.ready || c.small);
        const block = own(next) ? others : inWay(next.model, loaded.some((m) => m.name === next.model) ? 0 : this.sizes.get(next.model) ?? Infinity);
        const alone = !block.length && (own(next) || !here);
        if (!next.going && now - this.started < this.t.start) return ['job', 'just started: giving a job already under way time to say so'];
        if (!next.going && !(alone && (clear || own(next)))) {
          this.late(block, now); return ['job', block.length ? `making room for ${next.who}: ${names(block)} is still loaded` : `making room for ${next.who}`];
        }
        // Wait for JARVIS's voice and ears to leave, or a big model would run partly from ordinary memory. A small one needn't.
        const there = loaded.some((m) => m.name === next.model);
        if (!next.going && next.model !== model && !there && free < s.job_free_mib && this.ollama.file(next.model) > s.small_mib) {
          this.late(block, now);
          if (next.roomFrom === undefined) { next.roomFrom = now; this.said(`waiting for room: ${next.who} needs ${s.job_free_mib} MiB free, ${free} is`); }
          // A call is refused after this long (enter). A job asks for ever, so it goes to the back of the line.
          if (next.job && now - next.roomFrom >= this.t.wait) this.turns.delete(next.id);
          return ['job', `making room for ${next.who}: ${free} of ${s.job_free_mib} MiB free, waiting for JARVIS's voice and ears to leave`];
        }
        if (next.roomFrom !== undefined) this.said(`room made: ${free} MiB free after ${Math.round(now - next.roomFrom)} s`);
        this.turn = next; next.granted = now;
      }
    }
    if (this.turn && !ours()) { this.over.clear(); return ['job', `${this.turn.who} has the card`]; }
    this.late(others, now);
    if (others.length) return ['job', `${names(others)} is still loaded`];
    if (here) return ['ready', 'ready'];
    if (!this.turn && now - this.busyAt < this.t.quiet) return ['resting', 'waiting for the card to stay quiet'];
    if (!loading && free < s.needs_mib + s.spare_mib) { this.turn = null; return ['no-room', 'something else is using too much of the card']; }
    return ['loading', 'loading'];
  }

  // Models in the way that nobody here asked for: noted when first seen, and told to go when their time is up.
  late(block, now) {
    for (const name of this.over.keys()) if (!block.some((m) => m.name === name)) this.over.delete(name);
    for (const m of block) {
      const o = this.over.get(m.name) ?? { since: now, used: now, until: m.until };
      if (m.until !== o.until) { o.until = m.until; o.used = now; }
      this.over.set(m.name, o);
      if (now - o.used < this.t.unused && now - o.since < this.t.overstay) continue;
      if (!o.told) { o.told = true; this.said(`left over: unloading ${m.name}`); }
      this.ollama.unload(m.name);
    }
  }

  // Ollama didn't answer this look: leave everything as it is, a load under way too, and look again. Not when anything else is wrong:
  // a card that can't be read, or JARVIS short of room, is acted on at once.
  holds(s, free) {
    const { state } = this.told, ours = state === 'ready' || state === 'loading';
    return this.missed > 0 && this.missed < MISSES && free !== null && !(ours && free < s.spare_mib) && !['off', 'unknown'].includes(state);
  }

  // One look at everything, then act on it. Never waits for a load.
  async tick() {
    let s = null, state, reason, loaded = null, free = null;
    try {
      let bad = false;
      try { s = this.settings(); } catch { bad = true; }
      if (!s && !bad && !this.mine && !this.turns.size && !this.on()) {             // off: only note what is loaded
        this.told.loaded = this.saw(await this.ollama.loaded())?.map((m) => m.name) ?? null; return;
      }
      loaded = await this.ollama.loaded();
      this.saw(loaded);
      if (s) free = await this.free();
      this.missed = loaded ? 0 : this.missed + 1;
      if (s && this.holds(s, free)) { this.told.free_mib = free; return; }
      const now = this.now();
      for (const m of loaded ?? []) this.sizes.set(m.name, Math.max(m.mib, this.sizes.get(m.name) ?? 0));
      this.tidy(now);
      if (bad) [state, reason] = ['unknown', "can't read the ready model's settings"];
      else if (!s) [state, reason] = ['off', 'no ready model is set'];
      else [state, reason] = this.decide(s, loaded, free, now);
    } catch (e) { [state, reason] = ['unknown', `the rule failed (${e.name})`]; }
    const now = this.now(), want = s && norm(s.model), keep = state === 'ready' || state === 'loading', has = (m) => loaded.some((l) => l.name === m);
    // A small model's turn doesn't count: one called all day would keep the ready model away.
    if (['unknown', 'jarvis', 'job', 'off'].includes(state) && !(state === 'job' && s && this.turn && this.small(this.turn.model, s))) this.busyAt = now;    // 'off' too: switching it on waits for what is running
    const ours = new Set([this.mine, want].filter(Boolean));
    if (keep) {
      this.mine = want;
      if (state === 'loading' || now - this.renewed >= this.t.renew) { this.ollama.load(s.model, this.t.lease); this.renewed = now; }
    } else if (ours.size) {
      this.ollama.stopLoading();
      for (const m of ours) if (((m === want && !this.turn?.job) || this.turn?.model !== m) && (!loaded || has(m))) this.ollama.unload(m);
    }
    const there = !loaded || [...ours].some(has);
    if (!keep && ['ready', 'loading'].includes(this.told.state)) this.leaving = now;
    if (this.leaving !== null && !there) { this.left_s = Math.round((now - this.leaving) * 10) / 10; this.leaving = null; }
    if (keep) this.leaving = null; else if (!there) this.mine = null;
    if (state !== this.told.state) this.said(`${state}: ${reason}`);
    this.told = { state, reason, since: state === this.told.state ? this.told.since : now, ready_model: s?.model ?? null, small_mib: s?.small_mib ?? 0, spare_mib: s?.spare_mib ?? 0, loaded: loaded?.map((m) => m.name) ?? null, free_mib: free, left_s: this.left_s };
    // Ollama unloads a model only when it has finished answering, so a long answer would keep JARVIS short of room.
    for (const c of this.calls) if (c.ready && ['jarvis', 'unknown'].includes(state)) c.cut(reason);
  }

  // One log line whenever what Ollama has loaded changes, whoever loaded it.
  saw(loaded) {
    const what = loaded ? loaded.map((m) => m.name).sort().join(', ') || 'nothing' : "can't tell";
    if (what !== this.sawLast) this.said(`loaded: ${this.sawLast = what}`);
    return loaded;
  }

  // By the most it was seen to take on the card, or its file's size if that is more. The file alone says little, as the working space can
  // be many times bigger.
  small(name, s) { return this.sizes.has(name) && this.sizes.get(name) <= s.small_mib; }

  isReady(name) { return this.on() && name === norm(this.told.ready_model ?? ''); }

  tidy(now) {
    for (const t of this.turns.values()) {
      const waited = [...this.turns.values()].some((o) => o !== t && o !== this.turn);
      if (t.job) { if (now - t.beat > this.t.silent) this.end(t); continue; }
      if (t === this.turn && waited && now - t.granted > this.t.hold) t.full = true;
      const short = waited || this.isReady(t.model) || this.small(t.model, this.told);     // these may stay loaded after their turn
      if (!t.calls && (t !== this.turn || t.full || now - t.idle > (short ? this.t.linger : this.t.idle))) this.end(t);
    }
  }

  end(t) {
    this.turns.delete(t.id);
    if (this.turn !== t) return;
    this.turn = null;
    if (t.job || (!this.isReady(t.model) && !this.small(t.model, this.told))) this.ollama.unload(t.model);
  }

  // A job that talks to Ollama itself: asking again is how it stays alive. `going` says it's already running.
  ask({ id, who, model, going }) {
    if (!this.on()) return { on: false, go: true, why: this.told.reason };
    let t = this.turns.get(id);
    if (t && t.model !== norm(model)) { this.end(t); t = null; }
    if (!t) this.turns.set(id, t = { id, who, model: norm(model), asked: this.now(), job: true });
    t.beat = this.now(); t.going = going === true;
    return { on: true, ...this.may(t) };
  }

  done(id) { const t = this.turns.get(id); if (t?.job) this.end(t); }

  may(t) { return { go: this.told.state === 'job' && this.turn === t, why: this.told.reason }; }

  // A call through the gate. Waits its turn; { leave } when it may go, { why } when it may not. gone(): the caller has hung up.
  // cut(why) is called if it has to stop part way.
  async enter(model, cut, gone = () => false) {
    const name = norm(model), until = this.now() + this.t.wait, call = { cut };
    let t = null;
    try {
      for (;;) {
        if (gone()) return { why: 'the caller hung up' };
        if (!this.on()) return { leave: () => {} };
        if (this.told.state === 'unknown' && this.now() - this.told.since >= this.t.doubt) return { why: this.told.reason };
        const ready = this.isReady(name), up = this.told.state === 'ready';
        // The ready model is there and it's its turn, or nobody has one. (With a place in the line already, wait for it to come up.)
        if (ready && up && (this.turn ? !this.turn.full && (!t || t === this.turn) : !t)) {
          const mine = t ?? this.turn; if (mine && !t) mine.calls++;
          t = null; call.ready = true; this.calls.add(call);
          return { ready: true, leave: () => { if (!this.calls.delete(call)) return; this.renewed = 0; if (mine) { mine.calls--; mine.idle = this.now(); } } };
        }
        // A small model that fits beside the ready one goes straight in, one new one at a time.
        if (!ready && up && (!t || t !== this.turn) && this.small(name, this.told)) {
          const here = this.told.loaded.includes(name);
          if (here || (!this.adding && this.told.free_mib >= this.sizes.get(name) + this.told.spare_mib)) {
            if (!here) this.adding = call;
            if (t) { t.calls--; t.idle = this.now(); t = null; }
            call.small = true; this.calls.add(call);
            return { leave: () => { this.calls.delete(call); if (this.adding === call) this.adding = null; } };
          }
        }
        {
          if (!t) {
            t = [...this.turns.values()].find((o) => !o.job && !o.full && o.model === name);
            if (!t) { t = { id: Symbol(name), who: `a call for ${model}`, model: name, asked: this.now(), calls: 0 }; this.turns.set(t.id, t); }
            t.calls++;
          }
          if (!ready && this.may(t).go) {
            const mine = t; t = null;                 // leave() gives it back, not the finally below
            this.calls.add(call);
            return { leave: () => { if (this.calls.delete(call)) { mine.calls--; mine.idle = this.now(); } } };
          }
        }
        if (this.now() >= until) return { why: this.told.reason };
        await new Promise((ok) => setTimeout(ok, Math.min(200, this.t.every * 500)));
      }
    } finally { if (t) { t.calls--; t.idle = this.now(); } }
  }

  // What GET /card shows: the one place that says what the card is doing and why.
  show() { return { ...this.told, at: this.now(), turn: this.turn?.who ?? null, waiting: [...this.turns.values()].filter((t) => t !== this.turn).map((t) => t.who) }; }
}
