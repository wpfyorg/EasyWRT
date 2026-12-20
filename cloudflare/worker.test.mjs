import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import worker from './worker.mjs';

const day = 86400;
const at = Math.floor(Date.now() / 1000);
const sample = { id: crypto.randomUUID(), since: at - day, at, domains: { 'a.example': 3 }, dropped: 1 };
function setup() {
  const sql = new DatabaseSync(':memory:');
  sql.exec(readFileSync(new URL('schema.sql', import.meta.url), 'utf8'));
  const objects = new Map();
  const env = {
    EASYWRT_TOKEN: 'a'.repeat(64),
    DB: {
      prepare(query) {
        const statement = sql.prepare(query);
        let params = [];
        return {
          bind(...args) { params = args; return this; },
          first: () => statement.get(...params), run: () => statement.run(...params),
          all: () => ({ results: statement.all(...params) }),
        };
      },
      batch: statements => statements.map(s => s.all()),
    },
    ARCHIVE: { list: () => ({}), put: (key, data) => objects.set(key, data) },
  };
  const call = (path, options = {}) => worker.fetch(new Request('https://local/v1/' + path, {
    headers: { Authorization: 'Bearer ' + env.EASYWRT_TOKEN }, ...options,
  }), env);
  const put = changes => call('snapshots', { method: 'PUT', body: JSON.stringify({ ...sample, ...changes }) });
  const cron = () => worker.scheduled({}, env);
  return { sql, objects, env, call, put, cron };
}

test('fails closed and checks both stores', async () => {
  const { call, env, sql } = setup();
  assert.equal((await call('status', { headers: {} })).status, 401);
  assert.equal((await worker.fetch(new Request('http://local/v1/status'), env)).status, 403);
  assert.deepEqual(await (await call('status')).json(), { ok: true });
  env.EASYWRT_TOKEN = 'test';
  assert.equal((await call('status')).status, 401);
  env.EASYWRT_TOKEN = 'a'.repeat(64);
  sql.exec('DROP TABLE snapshots');
  assert.equal((await call('status')).status, 503);
  env.ARCHIVE = null;
  assert.equal((await call('history')).status, 503);
});

test('bounds payload, counts, timestamps and history range', async () => {
  const { call, put } = setup();
  for (const invalid of [{ id: 'x' }, { since: at + 1 }, { dropped: -1 }, { domains: [] },
    { domains: { 'bad..example': 1 } }, { domains: { 'a.example': 0 } },
    { domains: Object.fromEntries(Array.from({ length: 2001 }, (_, i) => [`${i}.example`, 1])) }]) {
    assert.equal((await put(invalid)).status, 400);
  }
  assert.equal((await put({ extra: 'a'.repeat(600000) })).status, 413);
  assert.equal((await call('history?days=2')).status, 400);
});

test('latest cumulative snapshot replaces hosts; retry and stale arrival do not add counts', async () => {
  const { put, call } = setup();
  await put({ at: at - 300, domains: { 'old.example': 9 } });
  assert.deepEqual(await (await put()).json(), { ok: true });
  await put();
  await put({ at: at - 100, dropped: 9 });
  await put({ id: crypto.randomUUID(), since: at - 2 * day - 60, at: at - day - 60 });
  assert.deepEqual(await (await call('history')).json(), {
    days: 7, windows: 2, total: 6, dropped: 2, domains: [{ name: 'a.example', queries: 6 }],
  });
  assert.equal((await (await call('history?days=1')).json()).windows, 1);
  await put({ domains: Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`${i}.example`, i + 1])), id: crypto.randomUUID() });
  const result = await (await call('history?days=30')).json();
  assert.equal(result.domains.length, 50);
  assert.equal(result.domains[0].queries, 60);
  assert.equal(result.total, 1836);
});

test('scope changes replace names and totals only on newer timestamps', async () => {
  const { put, call } = setup();
  await put({ at: at - 2 });
  const totals = { scope: 'totals', domains: {}, total: 11, at: at - 1 };
  assert.equal((await put(totals)).status, 200);
  await put({ at: totals.at });
  const history = async () => (await call('history')).json();
  assert.deepEqual(await history(), { days: 7, windows: 1, total: 11, dropped: 1, domains: [] });
  assert.equal((await put({ scope: 'domains' })).status, 200);
  await put(totals);
  await put({ ...totals, id: crypto.randomUUID() });
  assert.deepEqual(await history(), { days: 7, windows: 2, total: 14, dropped: 2,
    domains: [{ name: 'a.example', queries: 3 }] });
});

test('totals require an empty map and an explicit nonnegative safe integer', async () => {
  const { put } = setup();
  for (const invalid of [{ scope: 'other' }, { total: 2 }, { scope: 'domains', total: 2 },
    { scope: 'totals', total: 2 }, ...[undefined, -1, 1.5, '1', 2 ** 53].map(total =>
      ({ scope: 'totals', domains: {}, total }))]) {
    assert.equal((await put(invalid)).status, 400);
  }
});

test('zero and positive totals roundtrip without names in history and gzip', async () => {
  for (const total of [0, 42]) {
    const { put, call, cron, objects } = setup();
    const payload = { ...sample, since: at - 2 * day, at: at - day - 10,
      scope: 'totals', domains: {}, total };
    assert.equal((await put(payload)).status, 200);
    await cron();
    assert.deepEqual(JSON.parse(gunzipSync([...objects.values()][0])), payload);
    assert.deepEqual(await (await call('history')).json(),
      { days: 7, windows: 1, total, dropped: 1, domains: [] });
  }
});

test('archive failure preserves expired data; successful retry gzips before pruning', async () => {
  const { put, sql, env, cron, objects } = setup();
  await put();
  await cron();
  assert.equal(objects.size, 0);
  sql.exec('UPDATE snapshots SET since=1, at=2');
  const save = env.ARCHIVE.put;
  env.ARCHIVE.put = () => { throw Error('offline'); };
  await assert.rejects(cron);
  assert.equal(sql.prepare('SELECT archived FROM snapshots').get().archived, 0);
  env.ARCHIVE.put = save;
  await cron();
  assert.deepEqual(JSON.parse(gunzipSync([...objects.values()][0])), { ...sample, since: 1, at: 2 });
  assert.equal(sql.prepare('SELECT count(*) AS n FROM snapshots').get().n, 0);
});

test('concurrent update cannot be marked archived by older upload', async () => {
  const { put, sql, env, cron } = setup();
  await put({ since: at - 2 * day, at: at - day - 1 });
  env.ARCHIVE.put = () => put();
  await cron();
  assert.equal(sql.prepare('SELECT archived FROM snapshots').get().archived, 0);
});
