// GH-278: a full install never starts when the HP is too short of disk to survive it, and the refusal says what is taking the
// space. Warwick, 19 Dec 2026: every full install nearly fills the HP until its backup is deleted. The rule, numbers and
// keep-list are Mack's (19 Dec 2026), agreed with Marley.
//
// It only reads. It never deletes, moves or writes anything: removing an item stays Warwick's decision.
//   - Count only the real free space on the drive that holds the WSL disk. WSL usually reuses space freed inside it,
//     but that isn't guaranteed, so it is shown ("reusable inside WSL, not counted") and never counted.
//   - Refuse when free < need + margin. Need = the live install + a copy of the live instance + a backup, measured
//     when they can be read, otherwise DISK.installGb.
//   - List what Mack's keep-list would remove, with sizes. Anything that can't be read counts as unknown, never 0.
// Where it runs:
//   - From Windows: the WSL disk's place comes from the registry, and WSL is measured as root through wsl.exe.
//   - Inside WSL (the installer runs may-go-live as paperclip or staple-test, in a systemd user unit): there is no
//     registry, wsl.exe or root, so the WSL disk's place comes from the user's ~/.staple/disk-local.json
//     ({ "wslDisk": "<Windows path of ext4.vhdx>" }, written by Mack), the drive is read at /mnt/<letter>, and du runs
//     as that user.
// Without a free-space reading it refuses and says to ask Mack. It never passes on a missing reading.
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync, statfsSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { posix, win32 } from 'node:path';

// The one place these are set (Mack, 19 Dec 2026).
export const DISK = Object.freeze({ installGb: 5.5, marginGb: 3, backupGb: 0.05, distro: 'Ubuntu-24.04' });
const GB = 1e9;
const gb = (bytes) => (bytes / GB).toFixed(bytes > 0 && bytes < 0.1 * GB ? 2 : 1);
const run = (cmd, args, input) => execFileSync(cmd, args, { encoding: 'utf8', input, stdio: [input ? 'pipe' : 'ignore', 'pipe', 'ignore'], timeout: 300_000, maxBuffer: 16 * 1024 * 1024 });

/** The distro's vhdx from `reg query ...\Lxss /s` output. null when the distro isn't registered. */
export function parseLxss(text, distro = DISK.distro) {
  for (const block of String(text ?? '').replace(/\r/g, '').split(/\n(?=HKEY_)/)) {
    const value = (name) => new RegExp(`^\\s+${name}\\s+REG_\\w+\\s+(.+)$`, 'm').exec(block)?.[1].trim();
    if (value('DistributionName') !== distro) continue;
    const base = value('BasePath')?.replace(/^\\\\\?\\/, '');
    if (!base) return null;
    return win32.join(base, value('VhdFileName') || 'ext4.vhdx');
  }
  return null;
}

/** A Windows path as WSL sees it: C:\a\b -> /mnt/c/a/b. A /mnt path is kept. null for anything else. */
export function toMnt(p) {
  const m = /^([a-z]):[\\/]?(.*)$/i.exec(p ?? '');
  if (m) return posix.join('/mnt', m[1].toLowerCase(), m[2].replace(/\\/g, '/'));
  return /^\/mnt\/[a-z](\/|$)/.test(p ?? '') ? p : null;
}
const letterOf = (p) => (/^([a-z]):/i.exec(p ?? '')?.[1] ?? /^\/mnt\/([a-z])(\/|$)/.exec(p ?? '')?.[1] ?? '?').toUpperCase();

// Read-only: df, readlink, du and stat. One line per reading: kind <TAB> bytes|unknown <TAB> mtime <TAB> path.
// A folder that exists but can't be read is reported as "unreadable", so its contents count as unknown, not as none.
// R (empty in use) prefixes every path, so the test can run the real script against a folder of its own.
export const WSL_SCRIPT = `set -u
R="\${R:-}"
shopt -s nullglob
item() { local kind=$1; shift; local p out b m; for p in "$@"; do [ -e "$p" ] || continue; if out=$(du -sb -- "$p" 2>/dev/null); then b=\${out%%[[:space:]]*}; else b=unknown; fi; m=$(stat -c %Y -- "$p" 2>/dev/null); printf '%s\\t%s\\t%s\\t%s\\n' "$kind" "$b" "\${m:-0}" "\${p%/}"; done; }
seen() { local d; for d in "$@"; do if [ -e "$d" ] && ! { [ -r "$d" ] && [ -x "$d" ]; }; then printf 'unreadable\\t%s\\n' "$d"; fi; done; }
printf 'used\\t%s\\n' "$(df -B1 --output=used / | tail -1 | tr -d ' ')"
printf 'pc\\t%s\\n' "$(readlink -f "$R"/home/paperclip/pc 2>/dev/null)"
printf 'testpc\\t%s\\n' "$(readlink -f "$R"/home/staple-test/pc 2>/dev/null)"
seen "$R"/home/paperclip "$R"/home/paperclip/installs "$R"/home/paperclip/backups "$R"/home/paperclip/.paperclip "$R"/home/paperclip/.paperclip/instances
seen "$R"/home/staple-test "$R"/home/staple-test/installs "$R"/home/staple-test/.paperclip "$R"/home/staple-test/.paperclip/instances "$R"/home/staple-test/artifact-in
item live-install "$R"/home/paperclip/installs/*/
item live-backup "$R"/home/paperclip/backups/staple-full-*.tgz
item live-pre-backup "$R"/home/paperclip/backups/staple-pre-*.tgz
item live-default "$R"/home/paperclip/.paperclip/instances/default
item live-instance-copy "$R"/home/paperclip/.paperclip/instances/default.*
item test-install "$R"/home/staple-test/installs/*/
item test-instance-copy "$R"/home/staple-test/.paperclip/instances/default.*
item test-artifact "$R"/home/staple-test/artifact-in/*
item test-checkout "$R"/home/staple-test/staple-r*/ "$R"/home/staple-test/staple-main/
item test-leftover "$R"/home/staple-test/r4-in "$R"/home/staple-test/r4b "$R"/r4b
`;

export function parseWslReport(text) {
  const out = { used: null, pc: null, testPc: null, unreadable: [], items: [] };
  for (const line of String(text ?? '').replace(/\r/g, '').split('\n')) {
    const f = line.split('\t');
    if (f[0] === 'used') out.used = /^\d+$/.test(f[1] ?? '') ? Number(f[1]) : null;
    else if (f[0] === 'pc') out.pc = f[1]?.replace(/\/$/, '') || null;
    else if (f[0] === 'testpc') out.testPc = f[1]?.replace(/\/$/, '') || null;
    else if (f[0] === 'unreadable' && f[1]) out.unreadable.push(f[1]);
    else if (f.length === 4 && /^(\d+|unknown)$/.test(f[1])) out.items.push({ kind: f[0], bytes: f[1] === 'unknown' ? null : Number(f[1]), mtime: Number(f[2]) || 0, path: f[3] });
  }
  return out;
}

// GH-337: what the program reads when it starts, under the service user's home. If any of it goes, live won't start again:
// on 22 Dec 2026 a clean-up had removed a folder the CLI's install record still named. A test holds this list to the
// program's own list of paths. These are never offered for removal, and every refusal names them.
export const START_READS = Object.freeze({
  '.paperclip/cli': "the CLI's install record and the folders it names, even though live runs from pc",
  '.local/bin/paperclipai': 'the CLI command that goes with that record',
  '.paperclip/instances/default': "live's settings, keys, database and files",
  '.config/systemd/user': 'the service file and its overrides',
  pc: 'the link to the version in use',
});
const HOMES = ['/home/paperclip', '/home/staple-test'];
const within = (p, dir) => p === dir || p.startsWith(`${dir}/`);
/** True when removing `path` would take away something the start-up check reads. */
export const startNeeds = (path) => HOMES.some(h => Object.keys(START_READS).some(r => within(path, `${h}/${r}`) || within(`${h}/${r}`, path)));

const LABELS = {
  'live-install': 'old live install', 'live-backup': 'old full backup', 'live-pre-backup': 'backup from before an install',
  'live-instance-copy': 'old live instance copy', 'test-install': 'old test install', 'test-instance-copy': 'test instance copy',
  'test-artifact': 'old test artifact', 'test-checkout': 'tool checkout (once the install is done)', 'test-leftover': 'test leftover',
};
const newestFirst = (xs) => [...xs].sort((a, b) => b.mtime - a.mtime || a.path.localeCompare(b.path));

/** Mack's keep-list: what a full install needs, and what could be removed. An instance's `default` is never listed. */
export function plan(report, { installGb = DISK.installGb, backupGb = DISK.backupGb } = {}) {
  const of = (kind) => report.items.filter((i) => i.kind === kind);
  // Keep `n` of a kind: the pinned one (what `pc` points to) if present, then the newest others.
  const beyond = (xs, n, pinned = null) => {
    const pin = xs.filter((x) => x.path === pinned);
    return newestFirst(xs.filter((x) => x.path !== pinned)).slice(Math.max(0, n - pin.length));
  };
  const newestFull = newestFirst(of('live-backup'))[0];
  const removable = [
    ...beyond(of('live-install'), 2, report.pc),
    ...beyond(of('live-backup'), 2),
    ...of('live-pre-backup').filter((p) => newestFull && p.mtime <= newestFull.mtime),   // one newer than every full backup is kept
    ...beyond(of('live-instance-copy'), 1),
    ...beyond(of('test-install'), 2, report.testPc),
    ...of('test-instance-copy'),
    ...beyond(of('test-artifact'), 1),
    ...of('test-checkout'),
    ...of('test-leftover'),
  ].filter((i) => i.bytes !== 0 && !startNeeds(i.path))
    .map((i) => ({ label: LABELS[i.kind], where: i.path, bytes: i.bytes }))
    .sort((a, b) => (b.bytes ?? -1) - (a.bytes ?? -1));
  const install = of('live-install').find((i) => i.path === report.pc)?.bytes ?? null;
  const instance = of('live-default')[0]?.bytes ?? null;
  const need = install === null || instance === null
    ? { total: installGb * GB, measured: false }
    : { install, instance, backup: newestFull?.bytes ?? backupGb * GB, measured: true };
  if (need.measured) need.total = need.install + need.instance + need.backup;
  return { need, removable };
}

/** The refusal, if any, from the readings. Pure. */
export function diskProblems({ error = null, drive, free, reusable = null, need, removable = [], unreadable = [], docker = null, user = null, marginGb = DISK.marginGb }) {
  if (error) return [`can't read the free space for a full install (${error}). Ask Mack before installing: this check never passes without a reading`];
  if (free >= need.total + marginGb * GB) return [];
  const needs = need.measured
    ? `${gb(need.total)} GB (install ${gb(need.install)} + live instance copy ${gb(need.instance)} + backup ${gb(need.backup)})`
    : `${gb(need.total)} GB (the default: the live install or instance couldn't be read${user ? ` as ${user}` : ''})`;
  const size = (b) => (b === null ? '     ?   ' : `${gb(b).padStart(6)} GB`);
  const lines = removable.length
    ? removable.slice(0, 14).map((i) => `      ${size(i.bytes)}  ${i.label}: ${i.where}${i.bytes === null ? ' (size unknown: no permission)' : ''}`)
    : ['      nothing readable on the keep-list is removable; ask Mack what is taking the space'];
  lines.push('      NEVER remove these from /home/paperclip or /home/staple-test. The start-up check reads them, and it won\'t start without them:', ...Object.entries(START_READS).map(([p, why]) => `        ~/${p}: ${why}`));
  if (unreadable.length) lines.push(`      not readable${user ? ` as ${user}` : ''}, so not measured: ${unreadable.join(', ')}`);
  if (reusable !== null) lines.push(`      ${size(reusable)}  reusable inside WSL (not counted)`);
  if (docker) lines.push(`      ${size(docker)}  Docker's disk on the same drive (for information; not removable)`);
  return [`only ${gb(free)} GB free on ${drive}; a full install needs ${needs} plus a ${marginGb} GB margin. Nothing was deleted. Removable under Mack's keep-list (removing any needs Warwick's yes):\n${lines.join('\n')}`];
}

export function loadDiskConfig(env, home, read = readFileSync) {
  const file = env.STAPLE_DISK_LOCAL || posix.join(home, '.staple', 'disk-local.json');   // only read inside WSL
  let text;
  try { text = read(file, 'utf8'); } catch (e) { return { error: `no ${file} (${e.code || 'error'}), which says where the WSL disk is when this runs inside WSL` }; }
  try { const config = JSON.parse(text); return config?.wslDisk ? { config } : { error: `${file} has no "wslDisk"` }; } catch { return { error: `${file} is not JSON` }; }
}

/** The whole check, as programme.mjs may-go-live --full-install runs it. Every reading can be faked through deps. */
export function diskCheck(env = process.env, deps = {}) {
  const exec = deps.exec ?? run, statfs = deps.statfs ?? statfsSync, stat = deps.stat ?? statSync, distro = env.STAPLE_WSL_DISTRO || DISK.distro;
  const inWsl = (deps.platform ?? process.platform) !== 'win32';
  const user = inWsl ? (deps.user ?? (() => { try { return userInfo().username; } catch { return null; } })()) : null;
  const fail = (error) => diskProblems({ error });
  // Where the WSL disk is (a Windows path), and where this process can see it.
  let vhdx;
  if (inWsl) {
    const loaded = loadDiskConfig(env, deps.home ?? homedir(), deps.read);
    if (loaded.error) return fail(loaded.error);
    vhdx = loaded.config.wslDisk;
  } else {
    try { vhdx = parseLxss(exec('reg.exe', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss', '/s']), distro); } catch (e) { return fail(`the WSL registry could not be read: ${e.code || 'error'}`); }
    if (!vhdx) return fail(`no WSL distro named ${distro} in the registry`);
  }
  const here = inWsl ? toMnt(vhdx) : vhdx;
  if (!here) return fail(`"${vhdx}" is not a drive path`);
  const root = inWsl ? posix.join('/mnt', letterOf(vhdx).toLowerCase()) : win32.parse(vhdx).root;
  const drive = inWsl ? `${letterOf(vhdx)}: (${root})` : `${letterOf(vhdx)}:`;
  let free, vhdxSize;
  try { const s = statfs(root); free = Number(s.bavail) * Number(s.bsize); } catch (e) { return fail(`no free-space reading for ${drive}: ${e.code || 'error'}`); }
  if (!Number.isFinite(free)) return fail(`no free-space figure for ${drive}`);
  try { vhdxSize = Number(stat(here).size); } catch (e) { return fail(`the WSL disk is not at the place given for it (${e.code || 'error'}); it may have moved`); }
  // Measure inside WSL: as root through wsl.exe from Windows; as this user from inside WSL.
  let report;
  try {
    report = parseWslReport(inWsl ? exec('bash', ['-s'], WSL_SCRIPT) : exec('wsl.exe', ['-d', distro, '-u', 'root', '-e', 'bash', '-s'], WSL_SCRIPT));
  } catch { report = { used: null, pc: null, testPc: null, unreadable: ['WSL (could not be measured)'], items: [] }; }
  const { need, removable } = plan(report);
  const reusable = report.used !== null && Number.isFinite(vhdxSize) ? Math.max(0, vhdxSize - report.used) : null;
  // Docker's disk sits beside the WSL disk's AppData\Local; shown only on the same drive.
  let docker = null;
  const local = /^(.*\\AppData\\Local)\\/i.exec(vhdx)?.[1];
  if (local) {
    const dockerDisk = win32.join(local, 'Docker', 'wsl', 'disk', 'docker_data.vhdx');
    try { docker = Number(stat(inWsl ? toMnt(dockerDisk) : dockerDisk).size) || null; } catch { docker = null; }
  }
  return diskProblems({ drive, free, reusable, need, removable, unreadable: report.unreadable, docker, user });
}
