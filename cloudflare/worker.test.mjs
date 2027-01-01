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
    ARCHIVE: {
      list: ({ prefix = '' } = {}) => ({ objects: [...objects.keys()].filter(key => key.startsWith(prefix)).map(key => ({ key })) }),
      put: (key, data) => objects.set(key, data),
      delete: key => objects.delete(key),
    },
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
  for (const days of ['2', '31', '366']) assert.equal((await call(`history?days=${days}`)).status, 400);
  for (const days of ['90', '365']) assert.equal((await call(`history?days=${days}`)).status, 200);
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

test('equal timestamps prefer higher totals, then totals-only on a tie', async () => {
  const { put, call } = setup();
  const id = crypto.randomUUID();
  const snap = { id, since: at - day, at, domains: { 'a.example': 3 } };
  await put(snap);
  await put({ ...snap, domains: { 'a.example': 5 } });
  assert.equal((await (await call('history')).json()).total, 5);
  await put({ ...snap, domains: { 'a.example': 1 } });
  await put({ ...snap, domains: { 'a.example': 5 } });
  assert.deepEqual(await (await call('history')).json(), {
    days: 7, windows: 1, total: 5, dropped: 1, domains: [{ name: 'a.example', queries: 5 }],
  });
  // A replay must not restore names after switching to totals in the same second.
  await put({ ...snap, scope: 'totals', total: 5, domains: {} });
  await put({ ...snap, domains: { 'a.example': 5 } });
  assert.deepEqual((await (await call('history')).json()).domains, []);
  assert.equal((await (await call('history')).json()).total, 5);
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
  sql.exec(`UPDATE snapshots SET since=${at - 2 * day}, at=${at - day - 10}`);
  const save = env.ARCHIVE.put;
  env.ARCHIVE.put = () => { throw Error('offline'); };
  await assert.rejects(cron);
  assert.equal(sql.prepare('SELECT archived FROM snapshots').get().archived, 0);
  env.ARCHIVE.put = save;
  await cron();
  assert.deepEqual(JSON.parse(gunzipSync([...objects.values()][0])), { ...sample, since: at - 2 * day, at: at - day - 10 });
  assert.equal(sql.prepare('SELECT archived FROM snapshots').get().archived, 1);
});

test('same-second replacement during upload gets archived instead of stale names', async () => {
  const { put, sql, env, cron, objects } = setup();
  const snap = { since: at - 2 * day, at: at - day - 1 };
  await put(snap);
  const save = env.ARCHIVE.put;
  env.ARCHIVE.put = async (key, data) => {
    env.ARCHIVE.put = save;
    await put({ ...snap, scope: 'totals', total: 3, domains: {} });
    return save(key, data);
  };
  await cron();
  assert.equal(sql.prepare('SELECT archived FROM snapshots').get().archived, 1);
  assert.deepEqual(JSON.parse(gunzipSync([...objects.values()][0])),
    { ...sample, ...snap, scope: 'totals', total: 3, domains: {} });
});

test('concurrent update cannot be marked archived by older upload', async () => {
  const { put, sql, env, cron } = setup();
  await put({ since: at - 2 * day, at: at - day - 1 });
  env.ARCHIVE.put = () => put();
  await cron();
  assert.equal(sql.prepare('SELECT archived FROM snapshots').get().archived, 0);
});

test('archived rows stay for 365 days and older R2 archives are pruned in bounded runs', async () => {
  const { sql, cron, objects } = setup();
  const insert = sql.prepare('INSERT INTO snapshots (id, since, at, domains, total, dropped, archived) VALUES (?, ?, ?, ?, 0, 0, 1)');
  insert.run(crypto.randomUUID(), at - 366 * day, at - 366 * day, '{"scope":"totals"}');
  insert.run(crypto.randomUUID(), at - 364 * day, at - 364 * day, '{"scope":"totals"}');
  const oldKey = 'windows/2020-01-01/' + crypto.randomUUID() + '.json.gz';
  const newKey = 'windows/' + new Date((at - 10 * day) * 1000).toISOString().slice(0, 10) + '/new.json.gz';
  objects.set(oldKey, new Uint8Array());
  objects.set(newKey, new Uint8Array());
  await cron();
  assert.equal(sql.prepare('SELECT count(*) AS n FROM snapshots').get().n, 1);
  assert.equal(objects.has(oldKey), false);
  assert.equal(objects.has(newKey), true);
  for (let i = 0; i < 150; i++) objects.set(`windows/2020-01-02/${i}.json.gz`, new Uint8Array());
  await cron();
  assert.equal([...objects.keys()].filter(key => key.startsWith('windows/2020-01-02/')).length, 50);
  await cron();
  assert.equal([...objects.keys()].filter(key => key.startsWith('windows/2020-01-02/')).length, 0);
});

test('data usage sums segments of a period, keeps the newest totals and can exclude one segment', async () => {
  const { call } = setup();
  const a = crypto.randomUUID(), b = crypto.randomUUID();
  const put = body => call('usage', { method: 'PUT', body: JSON.stringify(body) });
  const get = q => call('usage?' + q).then(r => r.json());
  assert.deepEqual(await (await put({ period: '2026-12-01', segment: a, at, rx: 100, tx: 10 })).json(), { ok: true });
  await put({ period: '2026-12-01', segment: a, at: at - 5, rx: 1, tx: 1 });
  await put({ period: '2026-12-01', segment: b, at, rx: 50, tx: 5 });
  await put({ period: '2026-11-01', segment: b, at, rx: 7, tx: 7 });
  assert.deepEqual(await get('period=2026-12-01'), { period: '2026-12-01', segments: 2, rx: 150, tx: 15 });
  assert.deepEqual(await get('period=2026-12-01&exclude=' + b), { period: '2026-12-01', segments: 1, rx: 100, tx: 10 });
  for (const bad of [{ period: '2026-12', segment: a, at, rx: 1, tx: 1 }, { period: '2026-12-01', segment: 'x', at, rx: 1, tx: 1 },
    { period: '2026-12-01', segment: a, at, rx: -1, tx: 1 }, { period: '2026-12-01', segment: a, at: at + 999, rx: 1, tx: 1 },
    { period: '2026-12-01', segment: a, at, rx: 1, tx: 1, extra: 1 }])
    assert.equal((await put(bad)).status, 400);
  assert.equal((await call('usage?period=bad')).status, 400);
});

test('throughput uploads rows, upserts duplicates, reads a range and validates input', async () => {
  const { call, sql } = setup();
  const put = body => call('throughput', { method: 'PUT', body: JSON.stringify(body) });
  const get = q => call('throughput?' + q).then(r => r.json());
  const t = at - 300;
  assert.deepEqual(await (await put({ dev: 'wan', rows: [[t, 10.5, 20], [t + 300, 1, 2]] })).json(),
    { ok: true, count: 2 });
  assert.deepEqual(await (await put({ dev: 'wan', rows: [[t, 11, 22]] })).json(), { ok: true, count: 1 });
  assert.deepEqual(await get(`dev=wan&since=${t}&until=${t + 300}`),
    { dev: 'wan', rows: [[t, 11, 22], [t + 300, 1, 2]] });
  assert.deepEqual(await get(`dev=wan&since=${t + 301}`), { dev: 'wan', rows: [] });
  assert.equal(sql.prepare('SELECT count(*) AS n FROM throughput').get().n, 2);

  for (const bad of [
    { dev: 'bad/name', rows: [] }, { dev: '', rows: [] }, { dev: '.', rows: [] }, { dev: '..', rows: [] },
    { dev: 'wan', rows: 'x' },
    { dev: 'wan', rows: [[t, 1]] }, { dev: 'wan', rows: [[t, -1, 1]] },
    { dev: 'wan', rows: [[t, 1, '2']] }, { dev: 'wan', rows: [[t, NaN, 1]] },
    { dev: 'wan', rows: [[at - 32 * day, 1, 1]] }, { dev: 'wan', rows: [[at + 400, 1, 1]] },
    { dev: 'wan', rows: Array.from({ length: 501 }, (_, i) => [t + i, 1, 1]) },
    { dev: 'wan', rows: [], extra: 1 },
  ]) assert.equal((await put(bad)).status, 400);
  for (const q of ['dev=bad/name', 'dev=..', `dev=wan&since=x`, `dev=wan&since=${t}&until=x`])
    assert.equal((await call('throughput?' + q)).status, 400);
});

test('throughput prunes rows older than 31 days in scheduled runs', async () => {
  const { sql, cron } = setup();
  const insert = sql.prepare('INSERT INTO throughput (dev, ts, rx, tx) VALUES (?, ?, ?, ?)');
  insert.run('wan', at - 32 * day, 1, 1);
  insert.run('wan', at - 30 * day, 1, 1);
  await cron();
  assert.deepEqual(sql.prepare('SELECT ts FROM throughput').all().map(r => r.ts), [at - 30 * day]);
});

test('scheduled archiving succeeds when the throughput table does not exist yet', async () => {
  const { sql, cron, objects } = setup();
  sql.exec('DROP TABLE throughput');
  await cron();
  assert.equal(objects.size, 0);
});
