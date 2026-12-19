// GH-278: a release never starts when the HP is too short of disk to survive it, and the refusal says what is taking the
// space. Warwick, 19 Dec 2026: every release nearly fills the HP until its backup is deleted (about 6-7 GB inside WSL).
//
// This module only reads. It never deletes, moves or writes anything: removing an item stays Warwick's decision, on
// Mack's keep-list. Which disk and which paths to measure are machine facts, so they live in an untracked local file,
// never in this public repo:
//   STAPLE_DISK_LOCAL, default ~/.staple/disk-local.json:
//   { "wslDisk": "<path of the WSL ext4.vhdx>",
//     "removable": [ { "label": "old backups", "path": "<Windows path>" }, { "label": "...", "wsl": "</linux/path>" } ] }
// No file, no disk path or no reading: the check refuses and says to ask Mack. It never passes silently.
import { execFileSync } from 'node:child_process';
import { lstatSync, readdirSync, readFileSync, statfsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, posix, win32 } from 'node:path';

// The one place the floor is set (Mack confirms the numbers).
export const DISK = Object.freeze({ floorGb: 10, releaseGb: 7 });
const GB = 1e9;
const gb = (bytes) => (bytes / GB).toFixed(1);

export function loadDiskConfig(env = process.env, read = readFileSync) {
  const file = env.STAPLE_DISK_LOCAL || join(homedir(), '.staple', 'disk-local.json');
  let text;
  try { text = read(file, 'utf8'); } catch (e) { return { error: `no disk settings at ${file} (${e.code || e.message})` }; }
  try { return { config: JSON.parse(text), file }; } catch (e) { return { error: `disk settings at ${file} are not JSON (${e.message})` }; }
}

/** Free bytes on the drive that holds the WSL disk. Reads only. */
export function readFree(config, statfs = statfsSync) {
  if (!config?.wslDisk) return { error: 'no "wslDisk" path in the disk settings' };
  // A Windows path (C:\..., \\server\share\...) is parsed as one on any machine, so the drive is right everywhere.
  const drive = (/^([a-z]:[\\/]|\\\\)/i.test(config.wslDisk) ? win32 : posix).parse(config.wslDisk).root || config.wslDisk;
  try {
    const s = statfs(drive);
    const free = Number(s.bavail) * Number(s.bsize);
    if (!Number.isFinite(free)) return { drive, error: 'the drive gave no free-space figure' };
    return { drive, free };
  } catch (e) { return { drive, error: e.code || e.message }; }
}

/** Bytes under a Windows-side path, without following links. null when it isn't there. Reads only. */
export function sizeOfPath(path, fs = { lstatSync, readdirSync }) {
  let total = 0;
  const stack = [path];
  let found = false;
  while (stack.length) {
    const p = stack.pop();
    let st;
    try { st = fs.lstatSync(p); } catch (e) { if (e.code === 'ENOENT' || e.code === 'EACCES' || e.code === 'EPERM') continue; throw e; }
    found = true;
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      let names = [];
      try { names = fs.readdirSync(p); } catch (e) { if (e.code !== 'EACCES' && e.code !== 'EPERM') throw e; }
      for (const n of names) stack.push(join(p, n));
    } else total += st.size;
  }
  return found ? total : null;
}

/** Bytes under a path inside WSL, by `du` (reads only). null when it isn't there or WSL can't answer. */
export function sizeInWsl(path, exec = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 120_000 })) {
  try {
    const n = Number(/^(\d+)/.exec(exec('wsl.exe', ['-e', 'du', '-sb', '--', path]))?.[1]);
    return Number.isFinite(n) ? n : null;
  } catch { return null; }
}

/** The keep-list's removable items that exist, biggest first. */
export function removableItems(config, { size = sizeOfPath, wslSize = sizeInWsl } = {}) {
  const out = [];
  for (const item of config?.removable ?? []) {
    const where = item.wsl ? `WSL ${item.wsl}` : item.path;
    const bytes = item.wsl ? wslSize(item.wsl) : item.path ? size(item.path) : null;
    if (bytes) out.push({ label: item.label ?? where, where, bytes });
  }
  return out.sort((a, b) => b.bytes - a.bytes);
}

/** The refusal, if any. `reading` is readFree's answer; `items` are only measured when the space is short. */
export function diskProblems({ reading, items = () => [], floorGb = DISK.floorGb, releaseGb = DISK.releaseGb }) {
  if (!reading || reading.error) {
    return [`can't read the free space on the drive that holds the WSL disk (${reading?.error ?? 'no reading'}). Ask Mack before releasing: this check never passes without a reading`];
  }
  if (reading.free >= floorGb * GB) return [];
  const list = (typeof items === 'function' ? items() : items).slice(0, 8);
  const lines = list.length
    ? list.map((i) => `      ${gb(i.bytes).padStart(6)} GB  ${i.label} (${i.where})`)
    : ['      none of the keep-list paths were found; ask Mack what is taking the space'];
  return [`only ${gb(reading.free)} GB free on ${reading.drive}: a release needs about ${releaseGb} GB and the floor is ${floorGb} GB. Nothing was deleted. Biggest items on Mack's keep-list (removing any needs Warwick's yes):\n${lines.join('\n')}`];
}

/** The whole check, as programme.mjs release and may-release run it. */
export function diskCheck(env = process.env, deps = {}) {
  const loaded = (deps.load ?? loadDiskConfig)(env);
  if (loaded.error) return diskProblems({ reading: { error: loaded.error } });
  const reading = readFree(loaded.config, deps.statfs);
  return diskProblems({ reading, items: () => removableItems(loaded.config, deps) });
}
