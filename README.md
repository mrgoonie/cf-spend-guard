# cf-spend-guard

A spending kill switch for Cloudflare Workers + D1. No change to your app code.

Cloudflare has no hard spending cap. Billing budget alerts and usage alerts only send an email. One unindexed D1 query hit by crawlers can read hundreds of billions of rows in a month (D1 bills $0.001 per million rows read past the included 25 billion).

`cf-spend-guard` is a cron Worker that checks usage every 5 minutes through the GraphQL Analytics API. When a D1 database or a Worker crosses its threshold, the guard replaces the Workers responsible with a stub that returns `503`, using the Workers Versions/Deployments API. The previous versions are saved in KV and can be put back in seconds.

## How it works

- Every 5 minutes the guard sums, since the start of the billing period, D1 rows read and written **per database** and requests **per Worker**.
- A database over `MAX_D1_ROWS_READ` or `MAX_D1_ROWS_WRITTEN`: every Worker that binds it is stubbed. A Worker over `MAX_WORKER_REQUESTS`: that Worker is stubbed.
- The stub answers HTTP with `503 Retry-After: 3600`, retries queue batches after 12 hours, and ignores cron triggers.
- Before deploying the stub, the guard stores the live versions under `KILLED:<script>` in KV. Restoring redeploys exactly those versions, with their bindings and secrets.
- Only Workers whose name matches `GUARD_SCOPE` (regex) are touched. Leave it empty to cover every Worker except the guard itself. `DRY_RUN = "true"` reports without stubbing.
- Workers that define their own Durable Object classes are never stubbed (a stub without those classes cannot be deployed). They are reported in the alert instead.

## Setup

1. Create a KV namespace and put its id in `wrangler.toml`:
   ```bash
   wrangler kv namespace create SPEND_GUARD
   ```
2. Set `CF_ACCOUNT_ID`, `BILLING_DAY` (from your Billing page, UTC), the `MAX_*` thresholds and `GUARD_SCOPE` in `wrangler.toml`.
3. Create an API token (My Profile → API Tokens → Custom token) on that account with **Account Analytics: Read** and **Workers Scripts: Edit**.
4. Deploy, then add secrets:
   ```bash
   wrangler deploy
   wrangler secret put CF_API_TOKEN
   # optional alerts
   wrangler secret put TG_BOT_TOKEN
   wrangler secret put TG_CHAT_ID
   wrangler secret put ALERT_WEBHOOK
   ```

Several Cloudflare accounts? Use one `[env.<name>]` block per account with its own `account_id`, KV id and `CF_ACCOUNT_ID`, then `wrangler deploy --env <name>`.

## Status, manual kill and restore

Every HTTP request needs the header `x-guard-key: <CF_API_TOKEN>`; anything else gets `403`.

```bash
# usage per database / per Worker, actions taken, Workers currently stubbed
curl https://<guard>.workers.dev -H "x-guard-key: $CF_API_TOKEN"

# stub one Worker by hand (must match GUARD_SCOPE)
curl -X POST "https://<guard>.workers.dev/kill?script=my-app-staging" -H "x-guard-key: $CF_API_TOKEN"

# put one Worker back, or all stubbed Workers when ?script is omitted
curl -X POST "https://<guard>.workers.dev/restore?script=my-app-staging" -H "x-guard-key: $CF_API_TOKEN"
```

Fix the cause (or raise the threshold) before restoring, otherwise the next run stubs the Worker again.

## Limits

- Analytics data lags a few minutes and the period is computed in UTC, so numbers are estimates, not your invoice. Expect 5 to 10 minutes between crossing a threshold and the stub going live; set thresholds with that margin.
- Deploying a new version of a stubbed Worker (for example from CI) replaces the stub. The next run stubs it again while the database is still over its threshold.
- After a kill, the stub stays the *latest uploaded* version even once restored. `wrangler secret put` and dashboard setting edits build on the latest version, so on a restored Worker they would ship the stub. Redeploy the Worker from source (CI) after a restore before changing its secrets or settings.
- Direct D1 access through the REST API is not covered.
- Use it together with Cloudflare's own Billing budget and Usage based billing alerts.

## License

MIT
