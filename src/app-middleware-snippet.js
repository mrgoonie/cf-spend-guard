// Dán vào ĐẦU fetch() của mỗi Worker app (bind cùng KV namespace với tên GUARD_KV).
// Khi kill switch bật, trả 503 ngay: không chạm D1, nên không phát sinh rows read.
export async function spendGuard(env) {
  // Cache 60s trong isolate để không đọc KV mỗi request
  const now = Date.now();
  if (!globalThis.__guard || now - globalThis.__guard.t > 60_000) {
    globalThis.__guard = { t: now, kill: !!(await env.GUARD_KV.get("SPEND_KILL")) };
  }
  if (globalThis.__guard.kill)
    return new Response("Service temporarily paused", { status: 503, headers: { "Retry-After": "3600" } });
  return null;
}
// Dùng: const blocked = await spendGuard(env); if (blocked) return blocked;
