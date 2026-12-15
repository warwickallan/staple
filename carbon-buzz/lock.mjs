// GH-22: one bridge per data folder. Two bridges on the same folder would wake the agent twice and post replies twice.
// The lock is a small JSON file {pid, startedAt}. A lock held by a live process makes a new bridge refuse to start; a lock
// whose process is gone is stale and is taken over.
//
// Races (PR 168 check, Gravity):
//  1. The lock is written to a temp file and hard-linked into place, so it never exists empty. An unreadable lock (an old
//     half-written one, or a filesystem without hard links) counts as stale only when it is older than graceMs.
//  2. A stale takeover is serialised by a sidecar (<lock>.takeover, created 'wx'). Holding it, the bridge re-reads the lock,
//     still finds it stale, removes it and creates its own. A sidecar older than graceMs is left by a crash and recovered.
// Windows: EPERM/EBUSY/EACCES while another process has a file open are retried briefly, then the start is refused.
// Limit: a pid reused by an unrelated process after a crash looks live (delete bridge.lock by hand then).
import * as nodeFs from 'node:fs';

const TRANSIENT = new Set(['EPERM', 'EBUSY', 'EACCES']);
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

// Retries a file operation through transient Windows sharing errors. Other errors (ENOENT, EEXIST...) pass straight through.
function retrying(fn, tries = 25) {
  for (let i = 0; ; i++) {
    try { return fn(); } catch (e) { if (!TRANSIENT.has(e.code) || i >= tries) throw e; pause(20); }
  }
}

// {gone} | {holder, ageMs} where holder is null when the content can't be parsed.
function inspect(fs, file, now) {
  let text, mtimeMs;
  try { text = retrying(() => fs.readFileSync(file, 'utf8')); mtimeMs = retrying(() => fs.statSync(file)).mtimeMs; }
  catch (e) { if (e.code === 'ENOENT') return { gone: true }; throw e; }
  let holder = null;
  try { const j = JSON.parse(text); if (j && Number.isInteger(j.pid)) holder = j; } catch {}
  return { holder, ageMs: now() - mtimeMs };
}

// Creates `file` holding `content`, or throws EEXIST. Never leaves `file` empty: write a temp file, then link it in.
function createAtomic(fs, file, content, pid) {
  const tmp = `${file}.${pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, content);
  try {
    try { retrying(() => fs.linkSync(tmp, file)); return; }
    catch (e) {
      if (e.code === 'EEXIST') throw e;
      // No hard links here: fall back to 'wx'. The empty moment that leaves is covered by the grace rule.
      const fd = fs.openSync(file, 'wx');
      try { fs.writeSync(fd, content); } finally { fs.closeSync(fd); }
    }
  } finally { try { fs.unlinkSync(tmp); } catch {} }
}

const staleReason = (seen, pid, alive, graceMs) => {
  if (seen.gone) return 'gone';
  if (seen.holder) return seen.holder.pid === pid || !alive(seen.holder.pid) ? 'dead' : null;
  return seen.ageMs >= graceMs ? 'unreadable' : null;
};

// Returns {ok: true, tookOver: <previous holder, {pid: null, unreadable: true}, or null>}
//      or {ok: false, holder, reason: 'live' | 'starting' | 'takeover-in-progress' | 'busy' | 'race'}.
export function acquireLock(file, {
  pid = process.pid, alive = pidAlive, nowIso = () => new Date().toISOString(), now = () => Date.now(), graceMs = 3000, fs = nodeFs,
} = {}) {
  const content = JSON.stringify({ pid, startedAt: nowIso() });
  try {
    try { createAtomic(fs, file, content, pid); return { ok: true, tookOver: null }; }
    catch (e) { if (e.code !== 'EEXIST') throw e; }

    const seen = inspect(fs, file, now);
    if (!staleReason(seen, pid, alive, graceMs)) {
      return seen.holder ? { ok: false, holder: seen.holder, reason: 'live' } : { ok: false, holder: null, reason: 'starting' };
    }

    // Stale: take it over under the sidecar, so only one bridge does.
    const side = `${file}.takeover`;
    let haveSide = false;
    for (let attempt = 0; attempt < 2 && !haveSide; attempt++) {
      try { createAtomic(fs, side, content, pid); haveSide = true; }
      catch (e) {
        if (e.code !== 'EEXIST') throw e;
        const s = inspect(fs, side, now);
        if (!s.gone && s.ageMs < graceMs) return { ok: false, holder: seen.holder, reason: 'takeover-in-progress' };
        try { retrying(() => fs.unlinkSync(side)); } catch (err) { if (err.code !== 'ENOENT') throw err; }   // left by a crash
      }
    }
    if (!haveSide) return { ok: false, holder: seen.holder, reason: 'race' };
    try {
      const again = inspect(fs, file, now);   // another bridge may have finished a takeover before we got the sidecar
      if (!staleReason(again, pid, alive, graceMs)) return { ok: false, holder: again.holder, reason: again.holder ? 'live' : 'starting' };
      if (!again.gone) { try { retrying(() => fs.unlinkSync(file)); } catch (err) { if (err.code !== 'ENOENT') throw err; } }
      try { createAtomic(fs, file, content, pid); }
      catch (e) { if (e.code === 'EEXIST') return { ok: false, holder: null, reason: 'race' }; throw e; }
      return { ok: true, tookOver: again.gone ? seen.holder ?? { pid: null, unreadable: true } : again.holder ?? { pid: null, unreadable: true } };
    } finally { try { fs.unlinkSync(side); } catch {} }
  } catch (e) {
    if (TRANSIENT.has(e.code)) return { ok: false, holder: null, reason: 'busy' };   // still locked by Windows: refuse, don't crash
    throw e;
  }
}

// Removes the lock only if this process holds it.
export function releaseLock(file, pid = process.pid, fs = nodeFs) {
  try {
    const holder = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (holder && holder.pid === pid) fs.unlinkSync(file);
  } catch {}
}
