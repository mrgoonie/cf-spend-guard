// Thin wrapper over the Cloudflare REST + GraphQL APIs used by the guard.
const API = "https://api.cloudflare.com/client/v4";

export async function cf(env, path, init = {}) {
  const res = await fetch(`${API}/accounts/${env.CF_ACCOUNT_ID}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${env.CF_API_TOKEN}`, ...(init.headers || {}) },
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.success === false) {
    throw new Error(`${init.method || "GET"} ${path} -> ${res.status} ${JSON.stringify(json.errors || json)}`);
  }
  return json.result;
}

export async function graphql(env, query, variables) {
  const res = await fetch(`${API}/graphql`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.CF_API_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables }),
  });
  const json = await res.json();
  if (json.errors?.length) throw new Error(JSON.stringify(json.errors));
  return json.data.viewer.accounts[0] || {};
}

// Map every Worker script to its D1 database ids and whether it can be stubbed.
// Scripts that define Durable Object classes cannot be replaced by a stub (migrations would break).
export async function listScripts(env) {
  const scripts = await cf(env, "/workers/scripts");
  return Promise.all(scripts.map(async (s) => {
    const settings = await cf(env, `/workers/scripts/${s.id}/settings`).catch(() => ({ bindings: [] }));
    const bindings = settings.bindings || [];
    return {
      name: s.id,
      d1: bindings.filter((b) => b.type === "d1").map((b) => b.id || b.database_id),
      ownsDurableObjects: bindings.some((b) => b.type === "durable_object_namespace" && (!b.script_name || b.script_name === s.id)),
      queueConsumer: Array.isArray(s.consumers) ? s.consumers.length > 0 : false,
    };
  }));
}
