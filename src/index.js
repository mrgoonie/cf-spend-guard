// Cron Worker: reads per-database D1 usage and per-script request counts for the current
// billing period, then replaces the offending Workers with a 503 stub via the Cloudflare API.
// No change is needed in the app Workers themselves.
import { graphql, listScripts } from "./cloudflare-api.js";
import { killScript, restoreScript, listKilled } from "./worker-kill-switch.js";

const QUERY = `query($acc: string!, $start: Date!, $end: Date!, $startTs: Time!, $endTs: Time!) {
  viewer { accounts(filter: {accountTag: $acc}) {
    d1: d1AnalyticsAdaptiveGroups(limit: 10000, filter: {date_geq: $start, date_leq: $end}) {
      dimensions { databaseId } sum { rowsRead rowsWritten }
    }
    workers: workersInvocationsAdaptive(limit: 10000, filter: {datetime_geq: $startTs, datetime_leq: $endTs}) {
      dimensions { scriptName } sum { requests }
    }
  } }
}`;

// Billing period start (UTC) from BILLING_DAY
function periodStart(now, day) {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), day));
  if (d > now) d.setUTCMonth(d.getUTCMonth() - 1);
  return d;
}

function groupSum(rows, dim, fields) {
  const out = {};
  for (const r of rows || []) {
    const k = r.dimensions[dim];
    out[k] ||= Object.fromEntries(fields.map((f) => [f, 0]));
    for (const f of fields) out[k][f] += r.sum[f] || 0;
  }
  return out;
}

async function getUsage(env) {
  const now = new Date();
  const start = periodStart(now, Number(env.BILLING_DAY || 1));
  const a = await graphql(env, QUERY, {
    acc: env.CF_ACCOUNT_ID,
    start: start.toISOString().slice(0, 10), end: now.toISOString().slice(0, 10),
    startTs: start.toISOString(), endTs: now.toISOString(),
  });
  return {
    databases: groupSum(a.d1, "databaseId", ["rowsRead", "rowsWritten"]),
    scripts: groupSum(a.workers, "scriptName", ["requests"]),
  };
}

async function alert(env, text) {
  const jobs = [];
  if (env.ALERT_WEBHOOK) jobs.push(fetch(env.ALERT_WEBHOOK, { method: "POST",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ content: text, text }) }));
  if (env.TG_BOT_TOKEN && env.TG_CHAT_ID) jobs.push(fetch(
    `https://api.telegram.org/bot${env.TG_BOT_TOKEN}/sendMessage`, { method: "POST",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ chat_id: env.TG_CHAT_ID, text }) }));
  await Promise.allSettled(jobs);
}

// Which scripts the guard may touch: never itself, and only names matching GUARD_SCOPE (regex) if set.
function inScope(env, name) {
  if (name.startsWith("cf-spend-guard")) return false;
  return env.GUARD_SCOPE ? new RegExp(env.GUARD_SCOPE).test(name) : true;
}

async function check(env) {
  const usage = await getUsage(env);
  const maxRead = Number(env.MAX_D1_ROWS_READ);
  const maxWrite = Number(env.MAX_D1_ROWS_WRITTEN);
  const maxReq = Number(env.MAX_WORKER_REQUESTS);

  // Reason per script: a database it binds is over limit, or its own request count is.
  const overDb = Object.entries(usage.databases)
    .filter(([, u]) => u.rowsRead >= maxRead || u.rowsWritten >= maxWrite);
  const reasons = {};
  if (overDb.length) {
    for (const s of await listScripts(env)) {
      const hit = overDb.find(([id]) => s.d1.includes(id));
      if (hit) reasons[s.name] = { reason: `D1 ${hit[0]} read=${hit[1].rowsRead} written=${hit[1].rowsWritten}`, ...s };
    }
  }
  for (const [name, u] of Object.entries(usage.scripts)) {
    if (u.requests >= maxReq) reasons[name] ||= { reason: `requests=${u.requests}`, name };
  }

  const actions = [];
  for (const [name, r] of Object.entries(reasons)) {
    if (!inScope(env, name)) { actions.push({ name, skipped: "out of scope", reason: r.reason }); continue; }
    if (r.ownsDurableObjects) { actions.push({ name, skipped: "defines Durable Objects, cannot stub", reason: r.reason }); continue; }
    if (env.DRY_RUN === "true") { actions.push({ name, dryRun: true, reason: r.reason }); continue; }
    actions.push(await killScript(env, name, r.reason).catch((e) => ({ name, error: String(e) })));
  }

  const notify = actions.filter((a) => a.killed || a.error || a.skipped === "defines Durable Objects, cannot stub");
  if (notify.length && !(await env.GUARD_KV.get(`ALERTED:${notify.map((a) => a.name).join(",")}`))) {
    await env.GUARD_KV.put(`ALERTED:${notify.map((a) => a.name).join(",")}`, "1", { expirationTtl: 86400 });
    await alert(env, `🛑 [${env.CF_ACCOUNT_ID}] spend guard\n${notify.map((a) => JSON.stringify(a)).join("\n")}`);
  }
  return { usage, limits: { maxRead, maxWrite, maxReq }, actions, killed: await listKilled(env) };
}

export default {
  async scheduled(_e, env, ctx) {
    ctx.waitUntil(check(env).then(
      (r) => console.log(JSON.stringify({ actions: r.actions, killed: r.killed })),
      (e) => console.error("check failed:", String(e)),
    ));
  },
  // Every request needs header x-guard-key = CF_API_TOKEN.
  // GET /            run a check and return usage + actions
  // POST /kill?script=NAME     manual kill (for testing)
  // POST /restore?script=NAME  restore one script; without script: restore all killed scripts
  async fetch(req, env) {
    if (!env.CF_API_TOKEN || req.headers.get("x-guard-key") !== env.CF_API_TOKEN) {
      return new Response("forbidden", { status: 403 });
    }
    const url = new URL(req.url);
    const script = url.searchParams.get("script");
    if (req.method === "POST" && url.pathname === "/kill" && script) {
      if (!inScope(env, script)) return new Response("out of scope", { status: 400 });
      return Response.json(await killScript(env, script, "manual"));
    }
    if (req.method === "POST" && url.pathname === "/restore") {
      const names = script ? [script] : await listKilled(env);
      return Response.json(await Promise.all(names.map((n) => restoreScript(env, n))));
    }
    return Response.json(await check(env));
  },
};
