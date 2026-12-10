# cf-spend-guard

A spending kill switch for Cloudflare Workers + D1.

Cloudflare has no hard spending cap. Billing budget alerts and usage alerts only send an email. One unindexed D1 query hit by crawlers can read hundreds of billions of rows in a month (D1 bills $0.001 per million rows read past the included 25 billion).

`cf-spend-guard` is a cron Worker that checks your account's usage every 15 minutes through the GraphQL Analytics API. When usage crosses a threshold it sets a `SPEND_KILL` flag in KV. Your app Workers read that flag and return `503` before touching D1.

## How it works

- Every 15 minutes the guard sums D1 rows read, D1 rows written and Worker requests since the start of the billing period.
- At 50% of any threshold it sends one warning per 24h (Telegram or webhook, optional).
- At 100% it writes `SPEND_KILL` to KV and sends an alert.
- App Workers call `spendGuard(env)` at the top of `fetch()`. The flag is cached for 60s per isolate, so KV is not read on every request.
- The kill flag stays on until you reset it.

## Setup

1. Create a KV namespace and put its id in `wrangler.toml`:
   ```bash
   wrangler kv namespace create SPEND_GUARD
   ```
2. Set `CF_ACCOUNT_ID`, `BILLING_DAY` (from your Billing page, UTC) and the `MAX_*` thresholds in `wrangler.toml`.
3. Create an API token (My Profile → API Tokens → Custom token) with **Account Analytics: Read** on that account.
4. Deploy, then add secrets:
   ```bash
   wrangler deploy
   wrangler secret put CF_API_TOKEN
   # optional alerts
   wrangler secret put TG_BOT_TOKEN
   wrangler secret put TG_CHAT_ID
   wrangler secret put ALERT_WEBHOOK
   ```
5. In every app Worker that uses D1, bind the same KV namespace as `GUARD_KV` and add the guard:
   ```js
   import { spendGuard } from "./spend-guard.js"; // copy of src/app-middleware-snippet.js

   export default {
     async fetch(req, env, ctx) {
       const blocked = await spendGuard(env);
       if (blocked) return blocked;
       // ...your app
     },
   };
   ```

Several Cloudflare accounts? Use one `[env.<name>]` block per account with its own `account_id`, KV id and `CF_ACCOUNT_ID`, then `wrangler deploy --env <name>`.

## Status and reset

Every HTTP request needs the header `x-guard-key: <CF_API_TOKEN>`; anything else gets `403`.

```bash
# current usage, thresholds, and what is over
curl https://<guard>.workers.dev -H "x-guard-key: $CF_API_TOKEN"

# turn the kill switch off after you fixed the cause
curl -X POST https://<guard>.workers.dev/reset -H "x-guard-key: $CF_API_TOKEN"
```

## Limits

- Analytics data lags a few minutes and the period is computed in UTC, so numbers are estimates, not your invoice.
- With a 15-minute cron plus 60s flag cache, a runaway loop can still spend for up to ~16 minutes after crossing the threshold. Set thresholds with that margin.
- It only protects Workers that call `spendGuard()`. Direct D1 access through the REST API is not covered.
- Use it together with Cloudflare's own Billing budget and Usage based billing alerts.

## License

MIT
