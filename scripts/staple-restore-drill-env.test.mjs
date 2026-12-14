// GH-23 / PR 127 (Carbon recheck): the scratch .env must be parsed the way dotenv would, or refused;
// path values must stay inside scratch. Planted values must never appear in an error.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkScratchEnv } from './staple-restore-drill.mjs';

const home = '/home/staple-test';
const live = `${home}/.paperclip/instances/default`;
const scratch = `${home}/restore-drill-abc123`;
const ctx = { liveInstance: live, home, scratch };
const PLANT = 'planted-value-9f3';

// Each case is written to a real .env in a temp dir and read back as bytes, as the drill does.
function check(content) {
  const dir = mkdtempSync(join(tmpdir(), 'drill-env-test-'));
  try {
    writeFileSync(join(dir, '.env'), content);
    return checkScratchEnv(readFileSync(join(dir, '.env'), 'utf8'), ctx);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
const refused = (content, pattern = /refusing/) => assert.throws(() => check(content), error => pattern.test(error.message) && !error.message.includes(PLANT) && !error.message.includes('postgres://'));

test('export<TAB>DATABASE_URL is refused', () => refused(`export\tDATABASE_URL=postgres://${PLANT}\n`));
test('CR-only file with a denied key on line 2 is refused', () => refused(`FOO=1\rDATABASE_URL=${PLANT}\r`, /DATABASE_URL/));
test('CR-only file with an unparseable line is refused by line number', () => refused(`FOO=1\r  BAR=${PLANT}\r`, /line 2/));
test('BOM plus a denied key is refused', () => refused(`﻿DATABASE_URL=${PLANT}\n`, /DATABASE_URL/));
test('leading spaces or a tab before a key are refused', () => {
  refused(`  FOO=${PLANT}\n`, /line 1/);
  refused(`FOO=1\n\tFOO2=${PLANT}\n`, /line 2/);
});
test('two spaces after export, or spaces around =, are refused', () => {
  refused(`export  FOO=${PLANT}\n`);
  refused(`FOO = ${PLANT}\n`);
});
test('an unterminated quote is refused', () => {
  refused(`FOO="${PLANT}\nBAR=1\n`);
  refused(`FOO='${PLANT}\n`);
});
test('PAPERCLIP_STORAGE_LOCAL_DIR=../.paperclip/x is refused, naming the key only', () => {
  refused(`PAPERCLIP_STORAGE_LOCAL_DIR=../.paperclip/${PLANT}\n`, /PAPERCLIP_STORAGE_LOCAL_DIR/);
});
test('PAPERCLIP_DB_BACKUP_DIR=~/../../.paperclip/x is refused', () => {
  refused(`PAPERCLIP_DB_BACKUP_DIR=~/../../.paperclip/${PLANT}\n`, /PAPERCLIP_DB_BACKUP_DIR/);
});
test('a path outside scratch under an unknown key is refused; absolute elsewhere too', () => {
  refused(`SOMETHING=/etc/${PLANT}\n`, /SOMETHING/);
  refused(`SOMETHING=./../${PLANT}\n`, /SOMETHING/);
  refused(`X_FILE=../${PLANT}\n`, /X_FILE/);
});
test('a path inside scratch is allowed (relative, absolute)', () => {
  assert.equal(check('PAPERCLIP_STORAGE_LOCAL_DIR=data/storage\n'), true);
  assert.equal(check(`PAPERCLIP_DB_BACKUP_DIR=${scratch}/data/backups\n`), true);
});
test('~ resolves to the drill home, which is outside scratch, so it is refused', () => refused(`SOME_PATH=~/x\n`, /SOME_PATH/));
test('an unknown key with a plain value is allowed', () => assert.equal(check('SOMETHING_ELSE=plain\n'), true));
test('a normal .env with CRLF, comments and allowlisted keys is allowed', () => {
  assert.equal(check('# note\r\n\r\nPAPERCLIP_AGENT_JWT_SECRET="abc def"\r\nPAPERCLIP_TOOL_ACTION_SIGNING_SECRET=0123abcd\r\nexport OTHER=\'x\' # trailing\r\n'), true);
});
