import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { randomUUID } from "node:crypto";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

test("two independent Workers share atomic authentication limits", async () => {
  const source = stripTypeScriptTypes(readFileSync(new URL("../src/auth-rate-limit.ts", import.meta.url), "utf8"));
  const script = source + `
    export default { async fetch(request, env) {
      return await enforceAuthRateLimit(request, env) ?? new Response("allowed");
    } };`;
  const database = randomUUID();
  const bindings = { BETTER_AUTH_SECRET: randomUUID() + randomUUID() };
  const mf = new Miniflare(convertV4MiniflareOptions({
    workers: ["first", "second"].map((name) => ({
      name, modules: true, script, compatibilityDate: "2026-12-26",
      d1Databases: { AUTH_DB: database }, bindings,
    })),
  }));
  try {
    const db = await mf.getD1Database("AUTH_DB", "first");
    const migration = readFileSync(new URL("../migrations/0003_auth_rate_limit.sql", import.meta.url), "utf8");
    for (const sql of migration.split(";").map((s) => s.trim()).filter(Boolean)) await db.prepare(sql).run();
    const workers = await Promise.all([mf.getWorker("first"), mf.getWorker("second")]);
    const send = (index, path, ip = "192.0.2.10") => workers[index % 2].fetch(
      "https://test.example" + path, { headers: { "cf-connecting-ip": ip } },
    );
    const responses = await Promise.all(Array.from({ length: 12 }, (_, i) => send(i, "/api/auth/sign-in/email")));
    assert.equal(responses.filter((r) => r.status === 200).length, 5);
    assert.equal(responses.filter((r) => r.status === 429).length, 7);
    assert.ok(responses.find((r) => r.status === 429).headers.get("retry-after"));
    assert.equal((await send(1, "/api/auth/sign-in/email", "192.0.2.11")).status, 200);
    assert.equal((await send(0, "/api/auth/sign-up/email")).status, 200);
    for (let i = 0; i < 5; i++) assert.equal((await send(i, "/api/auth/request-password-reset")).status, 200);
    assert.equal((await send(1, "/api/auth/request-password-reset")).status, 429);
  } finally {
    await mf.dispose();
  }
});
