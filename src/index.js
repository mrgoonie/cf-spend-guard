// Cron Worker: đọc usage D1 + Workers của chu kỳ billing hiện tại qua GraphQL Analytics,
// gửi cảnh báo ở 50% ngưỡng và bật cờ KV "SPEND_KILL" khi vượt 100% ngưỡng.
const GQL = "https://api.cloudflare.com/client/v4/graphql";

const QUERY = `query($acc: string!, $start: Date!, $end: Date!, $startTs: Time!, $endTs: Time!) {
  viewer { accounts(filter: {accountTag: $acc}) {
    d1: d1AnalyticsAdaptiveGroups(limit: 10000, filter: {date_geq: $start, date_leq: $end}) {
      sum { rowsRead rowsWritten }
    }
    workers: workersInvocationsAdaptive(limit: 10000, filter: {datetime_geq: $startTs, datetime_leq: $endTs}) {
      sum { requests }
    }
  } }
}`;

// Ngày bắt đầu chu kỳ billing (UTC) theo BILLING_DAY
function periodStart(now, day) {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), day));
  if (d > now) d.setUTCMonth(d.getUTCMonth() - 1);
  return d;
}

async function getUsage(env) {
  const now = new Date();
  const start = periodStart(now, Number(env.BILLING_DAY || 1));
  const res = await fetch(GQL, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.CF_API_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query: QUERY, variables: {
      acc: env.CF_ACCOUNT_ID,
      start: start.toISOString().slice(0, 10), end: now.toISOString().slice(0, 10),
      startTs: start.toISOString(), endTs: now.toISOString(),
    } }),
  });
  const json = await res.json();
  if (json.errors?.length) throw new Error(JSON.stringify(json.errors));
  const a = json.data.viewer.accounts[0] || {};
  const sum = (rows, k) => (rows || []).reduce((t, r) => t + (r.sum?.[k] || 0), 0);
  return {
    d1RowsRead: sum(a.d1, "rowsRead"),
    d1RowsWritten: sum(a.d1, "rowsWritten"),
    workerRequests: sum(a.workers, "requests"),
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

async function check(env) {
  const u = await getUsage(env);
  const limits = {
    d1RowsRead: Number(env.MAX_D1_ROWS_READ),
    d1RowsWritten: Number(env.MAX_D1_ROWS_WRITTEN),
    workerRequests: Number(env.MAX_WORKER_REQUESTS),
  };
  const over = Object.keys(limits).filter((k) => u[k] >= limits[k]);
  const warn = Object.keys(limits).filter((k) => u[k] >= limits[k] * 0.5 && !over.includes(k));
  const line = (k) => `${k}: ${u[k].toLocaleString()} / ${limits[k].toLocaleString()}`;

  if (over.length && !(await env.GUARD_KV.get("SPEND_KILL"))) {
    await env.GUARD_KV.put("SPEND_KILL", JSON.stringify({ at: new Date().toISOString(), over }));
    await alert(env, `🛑 [${env.CF_ACCOUNT_ID}] Vượt ngưỡng, đã bật SPEND_KILL\n${over.map(line).join("\n")}`);
  } else if (warn.length && !(await env.GUARD_KV.get("SPEND_WARNED"))) {
    // Cảnh báo 1 lần / 24h
    await env.GUARD_KV.put("SPEND_WARNED", "1", { expirationTtl: 86400 });
    await alert(env, `⚠️ [${env.CF_ACCOUNT_ID}] Đã dùng ≥50% ngưỡng\n${warn.map(line).join("\n")}`);
  }
  return { usage: u, limits, over, warn };
}

export default {
  async scheduled(_e, env, ctx) { ctx.waitUntil(check(env)); },
  // GET /status để xem nhanh (cần header x-guard-key); POST /reset (header x-guard-key = CF_API_TOKEN) để gỡ kill switch
  async fetch(req, env) {
    const url = new URL(req.url);
    // Mọi request đều cần khóa: tránh người lạ đọc usage hoặc kích hoạt check()
    if (!env.CF_API_TOKEN || req.headers.get("x-guard-key") !== env.CF_API_TOKEN) {
      return new Response("forbidden", { status: 403 });
    }
    if (url.pathname === "/reset" && req.method === "POST") {
      await env.GUARD_KV.delete("SPEND_KILL");
      return new Response("reset ok");
    }
    return Response.json(await check(env));
  },
};
