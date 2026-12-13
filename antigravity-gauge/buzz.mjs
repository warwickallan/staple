// Buzz DM (NIP-17 / NIP-59 kind 1059) and JSONL alert helpers (GH-84 Part 1).
// Zero new npm dependencies: dynamically imports lib.mjs from configured buzzDir.
// Never prints or retains private keys.
import { appendFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Expand a leading `~` or `~/` / `~\` path using os.homedir().
 */
export function expandHome(filePath) {
  if (typeof filePath !== 'string' || !filePath) return filePath;
  if (filePath === '~') return homedir();
  if (filePath.startsWith('~/') || filePath.startsWith('~\\')) {
    return join(homedir(), filePath.slice(2));
  }
  return filePath;
}

/**
 * Resolve recipient pubkey as 64-char lowercase hex.
 * Accepts 64-hex directly, or `npub1...` when `nip19` is available from buzzDir.
 */
export function resolveRecipientPubkey(recipient, { buzzDir = null, nip19Impl = null } = {}) {
  const raw = typeof recipient === 'string' ? recipient.trim() : '';
  if (/^[0-9a-f]{64}$/i.test(raw)) {
    return raw.toLowerCase();
  }
  if (raw.startsWith('npub1')) {
    let nip19 = nip19Impl;
    if (!nip19 && buzzDir) {
      try {
        const req = createRequire(join(expandHome(buzzDir), 'lib.mjs'));
        nip19 = req('nostr-tools')?.nip19 || null;
      } catch {
        nip19 = null;
      }
    }
    if (!nip19) {
      throw new Error('recipientPubkey is npub1... but nip19 is unavailable from buzzDir');
    }
    const decoded = nip19.decode(raw);
    if (decoded?.type !== 'npub' || typeof decoded.data !== 'string' || !/^[0-9a-f]{64}$/i.test(decoded.data)) {
      throw new Error('Invalid npub1 recipientPubkey');
    }
    return decoded.data.toLowerCase();
  }
  throw new Error('alert.recipientPubkey must be a 64-hex pubkey (or valid npub1...)');
}

/**
 * Publish an already-signed Nostr event (such as a kind 1059 gift wrap from wrapDmNow)
 * and await the relay's ['OK', eventId, ok, msg] response.
 */
export function sendSignedEvent(ws, ev, { timeoutMs = 8000 } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ws.off('message', onMsg);
      resolve(result);
    };
    const onMsg = (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (Array.isArray(msg) && msg[0] === 'OK' && msg[1] === ev.id) {
        finish({ ok: Boolean(msg[2]), msg: String(msg[3] ?? ''), id: ev.id });
      }
    };
    const timer = setTimeout(() => finish({ ok: false, msg: 'timeout', id: ev.id }), timeoutMs);
    ws.on('message', onMsg);
    ws.send(JSON.stringify(['EVENT', ev]));
  });
}

/**
 * Send a Buzz NIP-17/NIP-59 kind 1059 DM using the agent's own identityFile and buzzDir/lib.mjs.
 */
export async function sendBuzzDm({
  buzzDir,
  identityFile,
  recipientPubkey,
  text,
  libLoader = null,
  timeoutMs = 8000,
}) {
  if (!buzzDir) throw new Error('buzzDir is required to send Buzz DM');
  if (!identityFile) throw new Error('identityFile is required to send Buzz DM');
  if (!text || !String(text).trim()) throw new Error('DM text must be non-empty');

  const resolvedBuzzDir = expandHome(buzzDir);
  const resolvedIdentity = expandHome(identityFile);
  const lib = libLoader
    ? await libLoader(resolvedBuzzDir)
    : await import(pathToFileURL(join(resolvedBuzzDir, 'lib.mjs')).href);

  const recipientPk = resolveRecipientPubkey(recipientPubkey, { buzzDir: resolvedBuzzDir });
  const id = lib.loadIdentity(resolvedIdentity);
  const dmEvent = lib.wrapDmNow(id.sk, recipientPk, String(text));

  let ws = null;
  try {
    ws = await lib.connect(id);
    const res = await sendSignedEvent(ws, dmEvent, { timeoutMs });
    return { ...res, recipientPubkey: recipientPk };
  } finally {
    try { ws?.close?.(); } catch {}
  }
}

/**
 * Append a structured alert event to a JSONL file.
 */
export function appendAlertJsonl(jsonlPath, eventRecord) {
  const target = expandHome(jsonlPath);
  mkdirSync(dirname(target), { recursive: true });
  appendFileSync(target, JSON.stringify(eventRecord) + '\n');
  return target;
}
