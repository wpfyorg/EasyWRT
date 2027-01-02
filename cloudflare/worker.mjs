import { timingSafeEqual } from 'node:crypto';

const DAY = 86400;
const MAX_BYTES = 600000;
const MAX_THROUGHPUT_ROWS = 500;
const DEVICE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$/;
// Reserved non-host key distinguishes zero totals from legacy empty maps in D1.
const TOTALS_MARKER = '{"scope":"totals"}';
const encoder = new TextEncoder();
const now = () => Math.floor(Date.now() / 1000);
const reply = (status, data = { ok: false }) => Response.json(data, {
  status, headers: { 'Cache-Control': 'no-store' },
});
const ok = () => reply(200, { ok: true });

function authorized(request, token) {
  if (typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token)) return false;
  const expected = encoder.encode(`Bearer ${token}`);
  const actual = encoder.encode(request.headers.get('Authorization') || '');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function hostValid(host) {
  return host.length <= 253 && /^[a-z0-9.-]+$/.test(host) && /\.[a-z][^.]*$/.test(host) &&
    host.split('.').every(s => s.length && s.length <= 63 && !s.startsWith('-') && !s.endsWith('-'));
}

async function ingest(request, db) {
  if (Number(request.headers.get('Content-Length')) > MAX_BYTES) return reply(413);
  if (!request.body) return reply(400);
  const bytes = new Uint8Array(MAX_BYTES);
  let length = 0;
  for await (const chunk of request.body) {
    if (length + chunk.length > MAX_BYTES) return reply(413);
    bytes.set(chunk, length);
    length += chunk.length;
  }
  let data;
  try {
    data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length)));
  } catch { return reply(400); }
  const { id, since, at, domains, dropped, scope = 'domains' } = data ?? {};
  if (typeof id !== 'string' || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id) ||
      !Number.isSafeInteger(since) || !Number.isSafeInteger(at) || since < 0 || since > at ||
      at < now() - 30 * DAY || at > now() + 300 ||
      !Number.isSafeInteger(dropped) || dropped < 0 ||
      !domains || typeof domains !== 'object' || Array.isArray(domains) ||
      Object.keys(domains).length > 2000) return reply(400);

  const totalsOnly = scope === 'totals';
  if (totalsOnly) {
    if (Object.keys(domains).length || Object.keys(data).length !== 7 ||
        !Number.isSafeInteger(data.total) || data.total < 0) return reply(400);
  } else if (scope !== 'domains' || Object.keys(data).length !== ('scope' in data ? 6 : 5)) {
    return reply(400);
  }

  let total = totalsOnly ? data.total : 0;
  for (const [name, count] of Object.entries(domains)) {
    if (!hostValid(name) || !Number.isSafeInteger(count) || count <= 0) return reply(400);
    total += count;
  }
  if (!Number.isSafeInteger(total)) return reply(400);
  // One row per window makes replacement atomic, including removed hosts.
  await db.prepare(`INSERT INTO snapshots(id, since, at, domains, total, dropped)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET since=excluded.since, at=excluded.at,
      domains=excluded.domains, total=excluded.total, dropped=excluded.dropped, archived=0
    WHERE excluded.at > snapshots.at OR (excluded.at = snapshots.at AND (
      excluded.total > snapshots.total OR (excluded.total = snapshots.total
        AND excluded.domains = '${TOTALS_MARKER}' AND excluded.domains != snapshots.domains)))`)
    .bind(id.toLowerCase(), since, at, totalsOnly ? TOTALS_MARKER : JSON.stringify(domains), total, dropped).run();
  return ok();
}

async function history(url, db) {
  const value = url.searchParams.get('days') ?? '7';
  if (!['1', '7', '30', '90', '365'].includes(value)) return reply(400);
  const days = Number(value);
  const cutoff = now() - days * DAY;
  const [summary, hosts] = await db.batch([
    db.prepare(`SELECT count(*) AS windows, coalesce(sum(total),0) AS total,
      coalesce(sum(dropped),0) AS dropped FROM snapshots WHERE at >= ?`).bind(cutoff),
    db.prepare(`SELECT j.key AS name, sum(j.value) AS queries
      FROM snapshots s, json_each(s.domains) j WHERE s.at >= ? AND j.type = 'integer'
      GROUP BY j.key ORDER BY queries DESC, name LIMIT 50`).bind(cutoff),
  ]);
  return reply(200, { days, ...summary.results[0], domains: hosts.results });
}

const UUID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/;
const PERIOD = /^\d{4}-\d{2}-\d{2}$/;

async function usagePut(request, db) {
  let data;
  try {
    const text = await request.text();
    if (text.length > 1000) return reply(413);
    data = JSON.parse(text);
  } catch { return reply(400); }
  const { period, segment, at, rx, tx } = data ?? {};
  if (Object.keys(data ?? {}).length !== 5 || typeof period !== 'string' || !PERIOD.test(period) ||
      typeof segment !== 'string' || !UUID.test(segment) || !Number.isSafeInteger(at) ||
      at < now() - 40 * DAY || at > now() + 300 ||
      !Number.isSafeInteger(rx) || rx < 0 || !Number.isSafeInteger(tx) || tx < 0) return reply(400);
  await db.prepare(`INSERT INTO usage(period, segment, at, rx, tx) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(period, segment) DO UPDATE SET at=excluded.at, rx=excluded.rx, tx=excluded.tx
    WHERE excluded.at > usage.at`).bind(period, segment, at, rx, tx).run();
  return ok();
}

async function usageGet(url, db) {
  const period = url.searchParams.get('period') ?? '';
  const exclude = url.searchParams.get('exclude') ?? '';
  if (!PERIOD.test(period) || (exclude && !UUID.test(exclude))) return reply(400);
  const row = await db.prepare(`SELECT count(*) AS segments, coalesce(sum(rx),0) AS rx, coalesce(sum(tx),0) AS tx
    FROM usage WHERE period = ? AND segment != ?`).bind(period, exclude).first();
  return reply(200, { period, ...row });
}

async function throughputPut(request, db) {
  let data;
  try {
    const text = await request.text();
    if (text.length > MAX_BYTES) return reply(413);
    data = JSON.parse(text);
  } catch { return reply(400); }
  const { dev, rows } = data ?? {};
  const time = now();
  if (!data || typeof data !== 'object' || Array.isArray(data) ||
      Object.keys(data).length !== 2 || typeof dev !== 'string' || !DEVICE.test(dev) ||
      !Array.isArray(rows) || rows.length > MAX_THROUGHPUT_ROWS) return reply(400);
  const values = [];
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 3) return reply(400);
    const [ts, rx, tx] = row;
    if (!Number.isSafeInteger(ts) || ts < time - 31 * DAY || ts > time + 300 ||
        typeof rx !== 'number' || !Number.isFinite(rx) || rx < 0 ||
        typeof tx !== 'number' || !Number.isFinite(tx) || tx < 0) return reply(400);
    values.push([dev, ts, rx, tx]);
  }
  if (values.length) {
    await db.batch(values.map((row) =>
      db.prepare(`INSERT INTO throughput(dev, ts, rx, tx) VALUES (?, ?, ?, ?)
        ON CONFLICT(dev, ts) DO UPDATE SET rx=excluded.rx, tx=excluded.tx`).bind(...row)));
  }
  return reply(200, { ok: true, count: values.length });
}

async function throughputGet(url, db) {
  const dev = url.searchParams.get('dev') ?? '';
  if (!DEVICE.test(dev)) return reply(400);
  const time = now();
  const parse = (value, fallback) => {
    if (value == null) return fallback;
    if (!/^\d+$/.test(value)) return null;
    const n = Number(value);
    return Number.isSafeInteger(n) ? n : null;
  };
  const since = parse(url.searchParams.get('since'), time - DAY);
  const until = parse(url.searchParams.get('until'), time);
  if (since == null || until == null) return reply(400);
  const rows = await db.prepare(`SELECT ts, rx, tx FROM throughput
    WHERE dev = ? AND ts >= ? AND ts <= ? ORDER BY ts ASC LIMIT 1000`)
    .bind(dev, since, until).all();
  return reply(200, { dev, rows: (rows.results || []).map((r) => [r.ts, r.rx, r.tx]) });
}

async function route(request, env) {
  const url = new URL(request.url);
  if (url.protocol !== 'https:') return reply(403);
  if (!authorized(request, env.EASYWRT_TOKEN)) return reply(401);
  const { DB, ARCHIVE } = env;
  if (!DB || !ARCHIVE) return reply(503);
  switch (`${request.method} ${url.pathname}`) {
    case 'GET /v1/status':
      await Promise.all([DB.prepare('SELECT archived FROM snapshots LIMIT 1').first(), ARCHIVE.list({ limit: 1 })]);
      return ok();
    case 'PUT /v1/snapshots': return ingest(request, DB);
    case 'GET /v1/history': return history(url, DB);
    case 'PUT /v1/usage': return usagePut(request, DB);
    case 'GET /v1/usage': return usageGet(url, DB);
    case 'PUT /v1/throughput': return throughputPut(request, DB);
    case 'GET /v1/throughput': return throughputGet(url, DB);
    default: return reply(404);
  }
}

async function archive({ DB, ARCHIVE }) {
  const time = now();
  // Oldest first, one document in memory at a time. Bound scheduled subrequests.
  for (let i = 0; i < 15; i++) {
    const row = await DB.prepare(`SELECT id, since, at, domains, total, dropped FROM snapshots
      WHERE archived=0 AND at < ? ORDER BY at LIMIT 1`).bind(time - DAY).first();
    if (!row) break;
    const { domains, total } = row;
    if (row.domains === TOTALS_MARKER) {
      row.scope = 'totals';
      row.domains = {};
    } else {
      row.domains = JSON.parse(row.domains);
      delete row.total;
    }
    const stream = new Response(JSON.stringify(row)).body.pipeThrough(new CompressionStream('gzip'));
    const body = await new Response(stream).arrayBuffer();
    const date = new Date(row.at * 1000).toISOString().slice(0, 10);
    const saved = await ARCHIVE.put(`windows/${date}/${row.id}/${row.at}.json.gz`, body, {
      httpMetadata: { contentType: 'application/json', contentEncoding: 'gzip' },
    });
    if (!saved) throw new Error('Archive failed');
    // A replacement can have the same timestamp as the uploaded snapshot.
    await DB.prepare(`UPDATE snapshots SET archived=1
      WHERE id=? AND at=? AND since=? AND domains=? AND total=? AND dropped=?`)
      .bind(row.id, row.at, row.since, domains, total, row.dropped).run();
  }
  await DB.prepare('DELETE FROM snapshots WHERE archived=1 AND at < ?').bind(time - 365 * DAY).run();
  await DB.prepare('DELETE FROM usage WHERE at < ?').bind(time - 400 * DAY).run();
  try {
    await DB.prepare('DELETE FROM throughput WHERE ts < ?').bind(time - 31 * DAY).run();
  } catch (err) {
    if (!String(err).includes('no such table')) throw err;
  }
}

// Remove expired R2 archive objects, bounded per scheduled run.
async function pruneArchives({ ARCHIVE }, time) {
  const cutoff = new Date((time - 365 * DAY) * 1000).toISOString().slice(0, 10);
  const listing = await ARCHIVE.list({ prefix: 'windows/', limit: 1000 });
  let removed = 0;
  for (const obj of listing?.objects || []) {
    const key = obj?.key;
    if (typeof key !== 'string') continue;
    const date = key.slice(8, 18);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date >= cutoff) continue;
    await ARCHIVE.delete(key);
    if (++removed >= 100) break;
  }
}

export default {
  async fetch(request, env) {
    try { return await route(request, env); } catch { return reply(503); }
  },
  async scheduled(_, env) {
    try { await archive(env); await pruneArchives(env, now()); } catch { throw new Error('Archive failed'); }
  },
};
