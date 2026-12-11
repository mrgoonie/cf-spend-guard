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
// Bindings are read from the version that is live now: /settings reflects the latest
// uploaded version, which after a kill/restore is the stub and has no bindings.
// Scripts that define Durable Object classes cannot be replaced by a stub (migrations would break).
export async function liveBindings(env, name) {
  const dep = await cf(env, `/workers/scripts/${name}/deployments`);
  const ids = (dep.deployments?.[0]?.versions || []).map((v) => v.version_id);
  const versions = await Promise.all(ids.map((id) => cf(env, `/workers/scripts/${name}/versions/${id}`)));
  return versions.flatMap((v) => v.resources?.bindings || []);
}

export async function listScripts(env) {
  const scripts = await cf(env, "/workers/scripts");
  return Promise.all(scripts.map(async (s) => {
    const bindings = await liveBindings(env, s.id).catch((e) => {
      console.error("bindings failed", s.id, String(e).slice(0, 300));
      return [];
    });
    return {
      name: s.id,
      d1: bindings.filter((b) => b.type === "d1").map((b) => b.id || b.database_id),
      ownsDurableObjects: bindings.some((b) => b.type === "durable_object_namespace" && (!b.script_name || b.script_name === s.id)),
    };
  }));
}
