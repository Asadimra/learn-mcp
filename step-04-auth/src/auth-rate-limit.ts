type Rule = { group: string; limit: number; seconds: number };

function ruleFor(path: string): Rule {
  if (path.startsWith("/api/auth/sign-in/")) return { group: "sign-in", limit: 5, seconds: 60 };
  if (path.startsWith("/api/auth/sign-up/")) return { group: "sign-up", limit: 10, seconds: 300 };
  if (path === "/api/auth/oauth2/token" || path === "/api/auth/oauth2/revoke")
    return { group: "token", limit: 60, seconds: 60 };
  if (/\/api\/auth\/(request-password-reset|reset-password|forget-password|send-verification-email|verify-email)/.test(path))
    return { group: "recovery", limit: 5, seconds: 300 };
  return { group: "auth", limit: 120, seconds: 60 };
}

// Cloudflare supplies cf-connecting-ip at the edge. Missing addresses share a
// fallback bucket. HMAC keeps raw addresses out of D1.
async function bucketKey(secret: string, address: string, group: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const digest = await crypto.subtle.sign("HMAC", key, encoder.encode(`step04-rate-v1:${group}:${address}`));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function enforceAuthRateLimit(request: Request, env: Env): Promise<Response | null> {
  if (!env.BETTER_AUTH_SECRET) return new Response("Authentication unavailable.", { status: 503 });
  const rule = ruleFor(new URL(request.url).pathname.replace(/\/+$/, ""));
  const address = (request.headers.get("cf-connecting-ip") ?? "").slice(0, 64) || "unknown";
  const now = Math.floor(Date.now() / 1000);
  const expires = (Math.floor(now / rule.seconds) + 1) * rule.seconds;
  try {
    const key = await bucketKey(env.BETTER_AUTH_SECRET, address, rule.group);
    // D1 serializes the write. The counter is shared across Worker isolates.
    const results = await env.AUTH_DB.batch<{ hits: number }>([
      env.AUTH_DB.prepare("DELETE FROM authRateLimit WHERE expiresAt <= ?").bind(now),
      env.AUTH_DB.prepare(`INSERT INTO authRateLimit (bucket, hits, expiresAt) VALUES (?, 1, ?)
        ON CONFLICT(bucket) DO UPDATE SET hits = MIN(hits + 1, 1000000)
        RETURNING hits`).bind(key, expires),
    ]);
    const hits = results[1].results[0]?.hits;
    if (typeof hits !== "number") throw new Error("Missing rate limit counter");
    if (hits <= rule.limit) return null;
    return Response.json({ error: "Too many authentication requests." }, {
      status: 429, headers: { "Retry-After": String(expires - now), "Cache-Control": "no-store" },
    });
  } catch {
    return Response.json({ error: "Authentication temporarily unavailable." }, {
      status: 503, headers: { "Cache-Control": "no-store" },
    });
  }
}
