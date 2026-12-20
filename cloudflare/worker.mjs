import { timingSafeEqual } from 'node:crypto';

const DAY = 86400;
const MAX_BYTES = 600000;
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
    WHERE excluded.at > snapshots.at`)
    .bind(id.toLowerCase(), since, at, totalsOnly ? TOTALS_MARKER : JSON.stringify(domains), total, dropped).run();
  return ok();
}

async function history(url, db) {
  const value = url.searchParams.get('days') ?? '7';
  if (!['1', '7', '30'].includes(value)) return reply(400);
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
    // A newer PUT during compression/upload must stay pending.
    await DB.prepare('UPDATE snapshots SET archived=1 WHERE id=? AND at=?').bind(row.id, row.at).run();
  }
  await DB.prepare('DELETE FROM snapshots WHERE archived=1 AND at < ?').bind(time - 30 * DAY).run();
}

export default {
  async fetch(request, env) {
    try { return await route(request, env); } catch { return reply(503); }
  },
  async scheduled(_, env) {
    try { await archive(env); } catch { throw new Error('Archive failed'); }
  },
};
