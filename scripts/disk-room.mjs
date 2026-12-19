// GH-278: a release never starts when the HP is too short of disk to survive it, and the refusal says what is taking the
// space. Warwick, 19 Dec 2026: every release nearly fills the HP until its backup is deleted. The numbers and keep-list
// are Mack's (19 Dec 2026).
//
// It only reads. It never deletes, moves or writes anything: removing an item stays Warwick's decision.
//   - Where the WSL disk is: read from the registry (HKCU ...\Lxss, the distro's BasePath), never configured, since it
//     moves with the estate. The account name and distro id are found at run time and never printed.
//   - Headroom: the vhdx only grows, but WSL reuses its own freed space first, so the room a release has is
//     free space on that drive + (vhdx size - space used inside WSL).
//   - Need: the new install (measured as the size of the current live one) + a copy of the live instance + a backup.
//   - Refuse when headroom < need + margin, listing what Mack's keep-list would remove, measured with `du` as root
//     inside WSL. Docker's disk on the same drive is shown, never as removable.
// Without any of these readings it refuses and says to ask Mack. It never passes silently.
import { execFileSync } from 'node:child_process';
import { statSync, statfsSync } from 'node:fs';
import { win32 } from 'node:path';

// The one place these are set (Mack, 19 Dec 2026).
export const DISK = Object.freeze({ marginGb: 3, backupGb: 0.05, distro: 'Ubuntu-24.04' });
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

// Read-only: df, readlink, du and stat. One line per reading: kind <TAB> bytes <TAB> mtime <TAB> path.
export const WSL_SCRIPT = `set -u
shopt -s nullglob
item() { local kind=$1; shift; local p b m; for p in "$@"; do [ -e "$p" ] || continue; b=$(du -sb -- "$p" 2>/dev/null | cut -f1); m=$(stat -c %Y -- "$p" 2>/dev/null); printf '%s\\t%s\\t%s\\t%s\\n' "$kind" "\${b:-0}" "\${m:-0}" "\${p%/}"; done; }
printf 'used\\t%s\\n' "$(df -B1 --output=used / | tail -1 | tr -d ' ')"
printf 'pc\\t%s\\n' "$(readlink -f /home/paperclip/pc 2>/dev/null)"
printf 'testpc\\t%s\\n' "$(readlink -f /home/staple-test/pc 2>/dev/null)"
item live-install /home/paperclip/installs/*/
item live-backup /home/paperclip/backups/staple-full-*.tgz
item live-pre-backup /home/paperclip/backups/staple-pre-*.tgz
item live-default /home/paperclip/.paperclip/instances/default
item live-instance-copy /home/paperclip/.paperclip/instances/default.*
item test-install /home/staple-test/installs/*/
item test-instance-copy /home/staple-test/.paperclip/instances/default.*
item test-artifact /home/staple-test/artifact-in/*
item test-checkout /home/staple-test/staple-r*/ /home/staple-test/staple-main/
item test-leftover /home/staple-test/r4-in /home/staple-test/r4b /r4b
`;

export function parseWslReport(text) {
  const out = { used: null, pc: null, testPc: null, items: [] };
  for (const line of String(text ?? '').replace(/\r/g, '').split('\n')) {
    const f = line.split('\t');
    if (f[0] === 'used') out.used = /^\d+$/.test(f[1] ?? '') ? Number(f[1]) : null;
    else if (f[0] === 'pc') out.pc = f[1]?.replace(/\/$/, '') || null;
    else if (f[0] === 'testpc') out.testPc = f[1]?.replace(/\/$/, '') || null;
    else if (f.length === 4 && /^\d+$/.test(f[1])) out.items.push({ kind: f[0], bytes: Number(f[1]), mtime: Number(f[2]) || 0, path: f[3] });
  }
  return out;
}

const LABELS = {
  'live-install': 'old live install', 'live-backup': 'old full backup', 'live-pre-backup': 'pre-release backup',
  'live-instance-copy': 'old live instance copy', 'test-install': 'old test install', 'test-instance-copy': 'test instance copy',
  'test-artifact': 'old test artifact', 'test-checkout': 'tool checkout (once the release is done)', 'test-leftover': 'test leftover',
};
const newestFirst = (xs) => [...xs].sort((a, b) => b.mtime - a.mtime || a.path.localeCompare(b.path));

/** Mack's keep-list: what a release needs, and what could be removed. Never includes an instance's `default` itself. */
export function plan(report, backupGb = DISK.backupGb) {
  const of = (kind) => report.items.filter((i) => i.kind === kind);
  // Keep `n` of a kind: the pinned one (what `pc` points to) if present, then the newest others.
  const beyond = (xs, n, pinned = null) => {
    const pin = xs.filter((x) => x.path === pinned);
    return newestFirst(xs.filter((x) => x.path !== pinned)).slice(Math.max(0, n - pin.length));
  };
  const removable = [
    ...beyond(of('live-install'), 2, report.pc),
    ...beyond(of('live-backup'), 2),
    ...of('live-pre-backup'),
    ...beyond(of('live-instance-copy'), 1),
    ...beyond(of('test-install'), 2, report.testPc),
    ...of('test-instance-copy'),
    ...beyond(of('test-artifact'), 1),
    ...of('test-checkout'),
    ...of('test-leftover'),
  ].filter((i) => i.bytes > 0 && !/\/instances\/default$/.test(i.path))
    .map((i) => ({ label: LABELS[i.kind], where: i.path, bytes: i.bytes }))
    .sort((a, b) => b.bytes - a.bytes);
  const install = of('live-install').find((i) => i.path === report.pc)?.bytes ?? null;
  const instance = of('live-default')[0]?.bytes ?? null;
  const backup = newestFirst(of('live-backup'))[0]?.bytes ?? backupGb * GB;
  const need = install === null || instance === null ? null : { install, instance, backup, total: install + instance + backup };
  return { need, removable };
}

/** The refusal, if any, from the readings. Pure. */
export function diskProblems({ error = null, drive, free, vhdxSize, used, need, removable = [], docker = null, marginGb = DISK.marginGb }) {
  if (error) return [`can't work out the disk room for a release (${error}). Ask Mack before releasing: this check never passes without its readings`];
  const inside = Math.max(0, vhdxSize - used), headroom = free + inside, wanted = need.total + marginGb * GB;
  if (headroom >= wanted) return [];
  const lines = removable.length
    ? removable.slice(0, 12).map((i) => `      ${gb(i.bytes).padStart(6)} GB  ${i.label}: ${i.where}`)
    : ['      nothing on the keep-list is removable; ask Mack what is taking the space'];
  if (docker) lines.push(`      ${gb(docker).padStart(6)} GB  Docker's disk on the same drive (for information; not removable)`);
  return [`only ${gb(headroom)} GB of room on ${drive} (${gb(free)} GB free + ${gb(inside)} GB unused inside the WSL disk); a release needs ${gb(need.total)} GB (install ${gb(need.install)} + live instance copy ${gb(need.instance)} + backup ${gb(need.backup)}) plus a ${marginGb} GB margin. Nothing was deleted. Removable under Mack's keep-list (removing any needs Warwick's yes):\n${lines.join('\n')}`];
}

/** The whole check, as programme.mjs release and may-release run it. Every reading can be faked through deps. */
export function diskCheck(env = process.env, deps = {}) {
  const exec = deps.exec ?? run, statfs = deps.statfs ?? statfsSync, stat = deps.stat ?? statSync, distro = env.STAPLE_WSL_DISTRO || DISK.distro;
  const fail = (error) => diskProblems({ error });
  let vhdx;
  try { vhdx = parseLxss(exec('reg.exe', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss', '/s']), distro); } catch (e) { return fail(`the WSL registry could not be read: ${e.code || 'error'}`); }
  if (!vhdx) return fail(`no WSL distro named ${distro} in the registry`);
  const drive = win32.parse(vhdx).root;
  let free, vhdxSize;
  try { const s = statfs(drive); free = Number(s.bavail) * Number(s.bsize); } catch (e) { return fail(`no free-space reading for ${drive}: ${e.code || 'error'}`); }
  try { vhdxSize = Number(stat(vhdx).size); } catch (e) { return fail(`the WSL disk file could not be read: ${e.code || 'error'}`); }
  if (!Number.isFinite(free) || !Number.isFinite(vhdxSize)) return fail(`no free-space figure for ${drive}`);
  let report;
  try { report = parseWslReport(exec('wsl.exe', ['-d', distro, '-u', 'root', '-e', 'bash', '-s'], WSL_SCRIPT)); } catch (e) { return fail(`WSL could not be measured: ${e.code || 'error'}`); }
  if (report.used === null) return fail('no used-space figure from inside WSL');
  const { need, removable } = plan(report);
  if (!need) return fail('the live install or the live instance could not be measured');
  let docker = null;
  const dockerDisk = env.LOCALAPPDATA ? win32.join(env.LOCALAPPDATA, 'Docker', 'wsl', 'disk', 'docker_data.vhdx') : null;
  if (dockerDisk && win32.parse(dockerDisk).root.toLowerCase() === drive.toLowerCase()) { try { docker = Number(stat(dockerDisk).size); } catch { docker = null; } }
  return diskProblems({ drive, free, vhdxSize, used: report.used, need, removable, docker });
}
