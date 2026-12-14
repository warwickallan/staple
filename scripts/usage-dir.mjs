// Where the usage readers, snapshot and trend keep their files (GH-52).
// STAPLE_USAGE_DIR wins when set. Otherwise Windows keeps the shared folder it always used, and every other platform
// uses ~/.staple/usage. Off Windows, a Windows drive path ('C:\...') is refused: Node would treat it as a relative
// name and create a folder literally called 'C:\ClaudeStuff\Shared\usage' in the current directory (found when the
// continuity runner ran on Linux from a repo checkout).
import { homedir } from 'node:os';
import { join } from 'node:path';

export const WINDOWS_USAGE_DIR = 'C:\\ClaudeStuff\\Shared\\usage';

export function defaultUsageDir({ platform = process.platform, env = process.env, home = homedir() } = {}) {
  const fromEnv = env.STAPLE_USAGE_DIR?.trim();
  if (fromEnv) return fromEnv;
  return platform === 'win32' ? WINDOWS_USAGE_DIR : join(home, '.staple', 'usage');
}

export function checkUsageDir(dir, platform = process.platform) {
  if (platform !== 'win32' && /^[A-Za-z]:[\\/]/.test(String(dir))) {
    throw new Error(`${dir} is a Windows path, which doesn't work on ${platform}; pass --dir or set STAPLE_USAGE_DIR to a local folder`);
  }
  return dir;
}

export const DEFAULT_USAGE_DIR = defaultUsageDir();
