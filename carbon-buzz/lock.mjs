// GH-22: one bridge per data folder. Two bridges on the same folder would wake the agent twice and post replies twice.
// The lock is a small JSON file {pid, startedAt} created with 'wx' (fails if it exists). A lock whose process is gone is
// stale and is taken over; a lock held by a live process makes the new bridge refuse to start.
// Limits: a pid reused by an unrelated process after a crash looks live (delete bridge.lock by hand then), and two bridges
// taking over the same stale lock in the same instant can both get through; neither happens in normal starts.
import { closeSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs';

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

const readHolder = (file) => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } };

// Returns {ok: true, tookOver: <previous holder or null>} or {ok: false, holder}.
export function acquireLock(file, { pid = process.pid, alive = pidAlive, nowIso = () => new Date().toISOString() } = {}) {
  let previous = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(file, 'wx');
      try { writeSync(fd, JSON.stringify({ pid, startedAt: nowIso() })); } finally { closeSync(fd); }
      return { ok: true, tookOver: previous };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const holder = readHolder(file);
      if (holder && holder.pid !== pid && alive(holder.pid)) return { ok: false, holder };
      previous = holder ?? { pid: null, unreadable: true };
      try { unlinkSync(file); } catch (err) { if (err.code !== 'ENOENT') throw err; }
    }
  }
  return { ok: false, holder: readHolder(file) };   // lost a takeover race twice: refuse rather than run beside another bridge
}

// Removes the lock only if this process holds it.
export function releaseLock(file, pid = process.pid) {
  const holder = readHolder(file);
  if (holder && holder.pid === pid) try { unlinkSync(file); } catch {}
}
