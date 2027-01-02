# EasyWRT DNS history

Use a separate Worker, private D1 database, private R2 bucket and secret per router. Anyone with the token can read domain history and write counters. Do not enable public bucket access, request-body logging or header logging. DNS names are sensitive even without client addresses.

## Operator setup

From `cloudflare/`, with Wrangler installed and authenticated to your account:

1. Choose unique names in `wrangler.toml`. Create the database and bucket (example names below) and replace `REPLACE_WITH_D1_DATABASE_ID` with the database ID.

   ```sh
   wrangler d1 create easywrt-history
   wrangler r2 bucket create easywrt-history
   ```

2. Apply the schema, publish the Worker and set a fresh random secret (exactly 32 random bytes encoded as 64 lowercase hex characters) at the interactive prompt. Never put it in the config or a command argument. Until set, all API requests are denied.

   ```sh
   wrangler d1 execute easywrt-history --remote --file=schema.sql
   wrangler deploy
   wrangler secret put EASYWRT_TOKEN
   ```

3. On a build with Cloudflare support, install `curl` and `ca-bundle` on the router. Open **Settings → Log Storage → Cloud → Cloudflare** over HTTPS or a trusted localhost tunnel. Enter the exact `https://worker.account.workers.dev` origin and matching secret. Review the private data notice and confirm. Only the Worker status endpoint is used to validate the settings. Collection must also be enabled under **DNS Activity**. Choose an upload interval of 1, 5, 15, 30 (default) or 60 minutes. Use **1 day**, **7 days**, **30 days**, **90 days** or **1 year** to request uploaded history. The 90-day and 1-year history views and the 365-day retention need the updated Worker (redeploy `worker.mjs`); an old Worker answers only 1, 7 and 30 days. To rotate, disconnect first, change the Worker secret, then reconnect. Disable router uploads before retiring the deployment; delete both storage resources separately if you want to erase the history.

## HTTP contract

Send `Authorization: Bearer <token>` on every request. Responses are JSON, uncached, without CORS. Failures return a non-2xx status and `{"ok":false}`.

- `GET /v1/status` checks authentication, a D1 schema read and an R2 listing. Success: `{"ok":true}`. It does not test write permissions.
- `PUT /v1/snapshots` accepts up to 600000 UTF-8 JSON bytes and 2000 lowercase DNS hosts. Example shape (use current Unix seconds):

  ```json
  {"id":"0e4d7389-93d3-41b6-8b9c-a27d4c2aab09","since":1760000000,"at":1760086400,"domains":{"example.org":12},"dropped":0}
  ```

  Without `scope`, or with `"scope":"domains"`, send positive integer counts per host. The Worker computes the total. For totals only, send an empty map and a nonnegative integer total excluding drops:

  ```json
  {"id":"0e4d7389-93d3-41b6-8b9c-a27d4c2aab09","since":1760000000,"at":1760086400,"scope":"totals","domains":{},"total":12,"dropped":0}
  ```

  Use one UUID per 24-hour window. At the chosen upload interval (or after 2,000 new queries in the same window), send cumulative counts and the nonnegative dropped count. A single SQL upsert replaces the window only for a strictly newer `at`. Equal timestamps and older retries are successful no-ops. On a network failure the router retries with the latest cumulative counts and the same window UUID. `at` must be within 30 days of receipt and no more than five minutes ahead. Success: `{"ok":true}`.
- `GET /v1/history?days=7` accepts 1, 7 (default), 30, 90 or 365. Includes whole windows by latest `at` in a rolling interval, not prorated counts. Returns `{"days":7,"windows":1,"total":12,"dropped":0,"domains":[{"name":"example.org","queries":12}]}`. Total includes both scopes, excluding drops. Domains are the top 50 by count, then name, from domain uploads only.

## Data usage

The router also uploads its bandwidth monitor totals with `PUT /v1/usage` and reads earlier segments of the period with `GET /v1/usage?period=YYYY-MM-DD&exclude=<uuid>`. Existing Worker users must redeploy `worker.mjs` and apply `schema.sql` for this.

## Optional 1D throughput backup

Off by default. After connecting, enable **Back up 1D throughput history** under **Settings → Storage & Cloud → Cloud**. The router then sends interface names and 5-minute average receive and transmit rates (bytes per second) so the dashboard can restore the 1D chart after a restart. Rows are pruned after 31 days by the scheduled job; databases without the `throughput` table keep archiving normally.

- `PUT /v1/throughput` accepts up to 500 rows and 600000 UTF-8 JSON bytes. Example shape (current Unix seconds):

  ```json
  {"dev":"wan","rows":[[1760000000,1250.5,420.25]]}
  ```

  `dev` must be 1 to 32 characters matching `^[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$`. Each row is `[ts, rx, tx]`, with `ts` within the last 31 days and at most five minutes ahead, and nonnegative finite rates. Existing rows for the same device and timestamp are replaced. Success: `{"ok":true,"count":1}`.
- `GET /v1/throughput?dev=wan&since=1760000000&until=1760086400` returns `{"dev":"wan","rows":[[ts,rx,tx],...]}` ordered by timestamp ascending, up to 1000 rows. `since` defaults to 24 hours ago and `until` to now.

### Upgrading an existing deployment

Apply the schema and redeploy the Worker before turning on throughput backup. For example:

```sh
npx wrangler d1 execute <DB> --remote --file=cloudflare/schema.sql && npx wrangler deploy
```

The router settings page shows a notice when the Worker is missing the new table (404, 500 or 503). It retries after an hour, and reconnecting is not needed.

## Archives and retention

Changing scope with a newer timestamp replaces the entire D1 window, including any previous names. It does not erase earlier R2 versions or other windows. Totals-only archives retain the totals payload above; domain archives use the original shape without `scope`. No D1 migration is needed.

At 02:15 UTC daily the Worker treats snapshots quiet for over 24 hours as finalized. It writes up to 15 oldest pending windows per run as gzip JSON (`windows/YYYY-MM-DD/<id>/<at>.json.gz`, UTC date of `at`). Repeating a write uses the same key. If a late correction creates another version, restore only the largest `at` per UUID; never sum versions. Decompress once if the download client has not already processed `Content-Encoding: gzip`.

D1 history is limited to 365 days. The job deletes expired rows only after R2 confirms storage and D1 marks the matching version. Failed or interrupted uploads leave pending rows for later runs, even beyond 30 days. A concurrent newer snapshot clears the archive flag. Each scheduled run also deletes up to 100 R2 archive objects older than 365 days under `windows/`. Monitor scheduled failures and backlog if the router frequently resets windows. R2 archives are deleted after 365 days automatically; a bucket lifecycle policy can shorten that. This is not a backup against manual bucket deletion.

## Offline tests

Run `node --test worker.test.mjs` with Node 22.13+ (built-in SQLite). Tests exercise the Worker with in-memory SQLite and a fake bucket; no credentials, network, or Wrangler required.
