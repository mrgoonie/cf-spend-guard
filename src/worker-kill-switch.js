// Kill = upload a stub version (503 for HTTP, delayed retry for queues) and deploy it at 100%.
// Restore = redeploy the exact versions that were live before the kill (saved in KV).
import { cf } from "./cloudflare-api.js";

const STUB = `export default {
  fetch() {
    return new Response("Service paused: spending limit reached", { status: 503, headers: { "Retry-After": "3600" } });
  },
  queue(batch) { batch.retryAll({ delaySeconds: 43200 }); },
  scheduled() {},
};`;

const key = (name) => `KILLED:${name}`;

export async function killScript(env, name, reason) {
  if (await env.GUARD_KV.get(key(name))) return { name, skipped: "already killed" };
  const live = await cf(env, `/workers/scripts/${name}/deployments`);
  const previous = live.deployments?.[0]?.versions;
  if (!previous?.length) throw new Error(`${name}: no live deployment to save`);

  const form = new FormData();
  form.append("metadata", JSON.stringify({
    main_module: "index.js",
    compatibility_date: "2026-12-01",
    bindings: [],
    annotations: { "workers/message": `cf-spend-guard stub: ${reason}`.slice(0, 100) },
  }));
  form.append("index.js", new Blob([STUB], { type: "application/javascript+module" }), "index.js");
  const version = await cf(env, `/workers/scripts/${name}/versions`, { method: "POST", body: form });

  // Save before switching so a failed deploy never loses the restore point.
  await env.GUARD_KV.put(key(name), JSON.stringify({ previous, at: new Date().toISOString(), reason }));
  await deploy(env, name, [{ version_id: version.id, percentage: 100 }], "cf-spend-guard kill");
  return { name, killed: true, stubVersion: version.id };
}

export async function restoreScript(env, name) {
  const saved = await env.GUARD_KV.get(key(name), "json");
  if (!saved) return { name, skipped: "not killed" };
  await deploy(env, name, saved.previous.map((v) => ({ version_id: v.version_id, percentage: v.percentage })), "cf-spend-guard restore");
  await env.GUARD_KV.delete(key(name));
  return { name, restored: true };
}

export async function listKilled(env) {
  const { keys } = await env.GUARD_KV.list({ prefix: "KILLED:" });
  return keys.map((k) => k.name.slice("KILLED:".length));
}

function deploy(env, name, versions, message) {
  return cf(env, `/workers/scripts/${name}/deployments?force=true`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ strategy: "percentage", versions, annotations: { "workers/message": message } }),
  });
}
