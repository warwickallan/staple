// Swap the installed card-sync plugin for another unpacked package, keeping its record, settings and secret reference (GH-199).
// Uses only the board API: uninstall without purge, then install from the new folder. An admin installing a package that
// lists its permissions is the product's approval for them. The "upgrade" route is avoided: it stops the plugin, then refuses new permissions.
// If any step fails, the old package is installed again and checked.
// Usage (as the service user): STAPLE_INSTALL_BASE=... node scripts/staple-plugin-install.mjs --to <unpacked package> --login <login or key file> [--approve <permission>]... [--check-only]
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const KEY = 'staple.github-card-sync';
const digest = value => createHash('sha256').update(JSON.stringify(value ?? null)).digest('hex').slice(0, 16);

/** New permissions must be named by the person approving, and nothing else may be approved by mistake. */
export function assertApproved(before, after, approved) {
  const added = after.filter(cap => !before.includes(cap)).sort();
  assert.deepEqual([...new Set(approved)].sort(), added, `New permissions are [${added.join(', ')}] but --approve names [${approved.join(', ')}]`);
  return added;
}

export async function swapPlugin({ api, companies, from, to, want, log = console.log, settle = 60_000, wait = ms => new Promise(r => setTimeout(r, ms)) }) {
  const find = async () => (await api('GET', '/plugins')).find(p => p.pluginKey === KEY);
  const configs = async id => Object.fromEntries(await Promise.all(companies.map(async c => { const r = await api('GET', `/plugins/${id}/config?companyId=${c}`); return [c, digest(r?.configJson)]; })));
  const old = await find(); assert.ok(old, `${KEY} is not installed`); assert.equal(old.status, 'ready', `Plugin is ${old.status}, not ready`);
  const oldCaps = [...old.manifestJson.capabilities].sort(), settings = await configs(old.id);
  const ready = async (path, caps) => {
    const end = Date.now() + settle; let last;
    for (;;) {
      const p = await find(); last = p?.status;
      // /health only repeats the status label; supportsConfigTest is true only while the worker process is running.
      if (p?.status === 'ready' && !p.lastError && (await api('GET', `/plugins/${p.id}`)).supportsConfigTest) {
        assert.equal(p.id, old.id, 'The plugin record changed'); assert.equal(p.packagePath, path, 'The plugin runs from another folder');
        assert.deepEqual([...p.manifestJson.capabilities].sort(), caps, 'Permissions differ from the package');
        assert.deepEqual(await configs(p.id), settings, 'Settings changed'); return;
      }
      if (Date.now() > end) throw new Error(`Plugin is ${last}, not ready with a running worker`);
      await wait(1000);
    }
  };
  const install = async (path, caps) => {
    const now = await find();
    if (now && now.status !== 'uninstalled') await api('DELETE', `/plugins/${old.id}`);
    await api('POST', '/plugins/install', { packageName: path, isLocalPath: true });
    await ready(path, caps);
  };
  try { await install(to, want); log(`PASS plugin runs from ${to}; same record, settings unchanged`); return true; }
  catch (error) {
    log(`FAILED: ${error.message}. Putting the old plugin back.`);
    await install(from, oldCaps); log(`RESTORED plugin runs from ${from}; same record, settings unchanged`); return false;
  }
}

async function main(argv) {
  const all = name => argv.flatMap((a, i) => a === `--${name}` ? [argv[i + 1]] : []), to = realpathSync(all('to')[0]), login = all('login')[0];
  const { boardAuthHeaders } = await import('./staple-test-install.mjs');
  const base = process.env.STAPLE_INSTALL_BASE ?? 'http://127.0.0.1:3200', auth = await boardAuthHeaders(login);
  const api = async (method, path, body) => {
    const r = await fetch(`${base}/api${path}`, { method, headers: { ...auth, origin: base, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body && JSON.stringify(body) });
    const j = await r.json().catch(() => null); if (!r.ok) throw new Error(`${method} ${path.split('?')[0]} gave ${r.status}: ${String(j?.error ?? '').slice(0, 300)}`); return j;
  };
  const pkg = JSON.parse(readFileSync(join(to, 'package.json'), 'utf8')), manifest = (await import(pathToFileURL(join(to, pkg.paperclipPlugin.manifest)).href)).default;
  assert.equal(manifest.id, KEY, 'Not the card-sync plugin');
  const old = (await api('GET', '/plugins')).find(p => p.pluginKey === KEY); assert.ok(old?.packagePath, `${KEY} is not installed from a folder`);
  const added = assertApproved(old.manifestJson.capabilities, manifest.capabilities, all('approve'));
  console.log(`From ${old.packagePath}\nTo   ${to}\nNew permissions: ${added.join(', ') || 'none'}`);
  if (argv.includes('--check-only')) { console.log('CHECK-ONLY PASS: nothing changed.'); return; }
  const companies = (await api('GET', '/companies')).map(c => c.id);
  if (!await swapPlugin({ api, companies, from: old.packagePath, to, want: [...manifest.capabilities].sort() })) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.argv.slice(2));
