import test from 'node:test';
import assert from 'node:assert/strict';
import { createClient, createReporter, judgeRunCountUnchanged, listRuns, loadEnv, mask, missing, must } from './lib.mjs';
import { mockFetch } from './mock-fetch.mjs';

test('loadEnv defaults to the :3200 test copy and strips a trailing slash', () => {
  assert.equal(loadEnv({}).url, 'http://localhost:3200');
  assert.equal(loadEnv({ STAPLE_URL: 'http://x:1/' }).url, 'http://x:1');
});
test('mask hides every secret and ignores empty ones', () => {
  assert.equal(mask('Bearer abcd1234 and abcd1234', ['abcd1234', '']), 'Bearer *** and ***');
});
test('missing names the env vars', () => {
  assert.deepEqual(missing(loadEnv({}), ['companyId', 'boardKey']), ['STAPLE_COMPANY_ID', 'STAPLE_BOARD_KEY']);
});
test('reporter prints PASS and FAIL lines and masks keys', () => {
  const lines = []; const r = createReporter({ log: (l) => lines.push(l), secrets: ['topsecret'] });
  r.check('one', { ok: true, reason: 'fine' }); r.check('two', { ok: false, reason: 'bad topsecret' });
  assert.deepEqual(lines, ['PASS one (fine)', 'FAIL two: bad ***']);
  assert.equal(r.allOk(), false);
});
test('a network error is a status 0 response, not a throw, and the key is masked', async () => {
  const c = createClient({ url: 'http://localhost:1', key: 'topsecret', fetcher: async () => { throw new TypeError('fetch failed topsecret', { cause: { code: 'ECONNREFUSED' } }); }, secrets: ['topsecret'] });
  const res = await c.get('/api/x');
  assert.equal(res.status, 0); assert.match(res.error, /ECONNREFUSED/); assert.doesNotMatch(res.error, /topsecret/);
  assert.throws(() => must(res, 'read'), /read: .*ECONNREFUSED/);
});
test('listRuns reads the run list and refuses a truncated one', async () => {
  const ok = createClient({ url: 'http://h', fetcher: mockFetch(() => [200, [{ id: 1 }, { id: 2 }]]) });
  assert.equal((await listRuns(ok, 'c')).length, 2);
  const big = createClient({ url: 'http://h', fetcher: mockFetch(() => [200, { data: Array.from({ length: 1000 }, (_, i) => ({ id: i })) }]) });
  await assert.rejects(() => listRuns(big, 'c'), /1000 limit/);
  const bad = createClient({ url: 'http://h', fetcher: mockFetch(() => [500, {}]) });
  await assert.rejects(() => listRuns(bad, 'c'), /HTTP 500/);
});
test('judgeRunCountUnchanged', () => {
  assert.equal(judgeRunCountUnchanged(3, 3).ok, true);
  assert.equal(judgeRunCountUnchanged(3, 4).ok, false);
});
