import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import migration from "../migrations/0001_auth.sql?raw";
import personalOrganizationMigration from "../migrations/0002_personal_organization.sql?raw";
import rateLimitMigration from "../migrations/0003_auth_rate_limit.sql?raw";
import worker from "../src/index.ts";
import { createAuth, resolveIdentity } from "../src/auth.ts";
import { requireMcpAuth } from "@better-auth/mcp";
import { notesHarness } from "./notes-harness.ts";
import { symmetricDecrypt } from "better-auth/crypto";

const origin = "http://localhost:5173";
const testEnv = {
  ...env,
  AUTH_ORIGIN: origin,
  BETTER_AUTH_SECRET: crypto.randomUUID() + crypto.randomUUID(),
  OAUTH_PROVISIONER_USER_ID: "",
} as Env;
const context = {} as ExecutionContext;

beforeAll(async () => {
  const statements = migration.split(";").map((s) => s.trim()).filter(Boolean);
  for (const sql of statements) await testEnv.AUTH_DB.prepare(sql).run();
  await testEnv.AUTH_DB.prepare(personalOrganizationMigration).run();
  for (const sql of rateLimitMigration.split(";").map((s) => s.trim()).filter(Boolean)) {
    await testEnv.AUTH_DB.prepare(sql).run();
  }
});

async function request(path: string, body?: unknown, cookie?: string) {
  return worker.fetch(new Request(origin + path, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      origin,
      host: "localhost:5173",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(cookie ? { cookie } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: "manual",
  }), testEnv, context);
}

async function signup(email: string) {
  const response = await request("/api/auth/sign-up/email", { name: "Test user", email, password: "test-password-123" });
  expect(response.status, "sign-up").toBe(200);
  const data = await response.json() as { user: { id: string } };
  const cookie = response.headers.get("set-cookie")?.split(";")[0];
  expect(cookie).toBeTruthy();
  return { userId: data.user.id, cookie: cookie! };
}

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

async function registerClient(provisioner: { userId: string; cookie: string }) {
  testEnv.OAUTH_PROVISIONER_USER_ID = provisioner.userId;
  const response = await request("/api/auth/oauth2/create-client", {
    client_name: "Test connector",
    redirect_uris: ["https://client.example.test/callback"],
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    scope: "openid offline_access mcp:notes",
  }, provisioner.cookie);
  expect(response.status).toBe(201);
  return (await response.json() as { client_id: string }).client_id;
}

async function issueTokens(clientId: string, cookie: string, testCodeReplay = true) {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const params = new URLSearchParams({
    client_id: clientId, redirect_uri: "https://client.example.test/callback",
    response_type: "code", scope: "openid offline_access mcp:notes", state: "test-state",
    code_challenge: base64url(new Uint8Array(digest)), code_challenge_method: "S256",
    resource: origin + "/mcp",
  });
  const authorize = await request("/api/auth/oauth2/authorize?" + params, undefined, cookie);
  expect([302, 303]).toContain(authorize.status);
  const location = new URL(authorize.headers.get("location")!, origin);
  let redirect = location;
  if (location.pathname === "/consent") {
    const oauthQuery = location.search.slice(1);
    expect(location.searchParams.has("sig")).toBe(true);
    const consent = await request("/api/auth/oauth2/consent", { accept: true, oauth_query: oauthQuery }, cookie);
    expect(consent.status, "consent").toBe(200);
    redirect = new URL((await consent.json() as { url: string }).url);
  } else {
    expect(location.origin + location.pathname).toBe("https://client.example.test/callback");
  }
  if (!redirect.searchParams.has("code")) {
    throw new Error("Consent redirect: " + redirect.pathname + " " +
      (redirect.searchParams.get("error") || "") + " " + (redirect.searchParams.get("error_description") || "") +
      " keys=" + [...redirect.searchParams.keys()].join(","));
  }
  expect(redirect.searchParams.get("state")).toBe("test-state");
  const code = redirect.searchParams.get("code");
  expect(code).toBeTruthy();
  const exchange = (codeVerifier: string) => worker.fetch(new Request(origin + "/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code", client_id: clientId,
      redirect_uri: "https://client.example.test/callback", code: code!, code_verifier: codeVerifier,
      resource: origin + "/mcp",
    }),
  }), testEnv, context);
  expect((await exchange("incorrect-verifier")).status).not.toBe(200);
  const token = await exchange(verifier);
  expect(token.status, "authorization code exchange").toBe(200);
  if (testCodeReplay) expect((await exchange(verifier)).status).not.toBe(200);
  return await token.json() as { access_token: string; refresh_token: string };
}

async function issueToken(clientId: string, cookie: string) {
  return (await issueTokens(clientId, cookie)).access_token;
}

async function rpc(token: string, method: string, params: Record<string, unknown> = {}) {
  const response = await worker.fetch(new Request(origin + "/mcp", {
    method: "POST",
    headers: { host: "localhost:5173", authorization: "Bearer " + token, accept: "application/json, text/event-stream", "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: crypto.randomUUID(), method, params }),
  }), testEnv, context);
  const body = await response.text();
  const json = response.headers.get("content-type")?.includes("application/json")
    ? body : body.split(/\r?\n/).find((line) => line.startsWith("data: "))?.slice(6);
  return { status: response.status, data: json ? JSON.parse(json) as { result?: any; error?: unknown } : {} };
}

async function subscribe(token: string) {
  const response = await worker.fetch(new Request(origin + "/mcp", {
    method: "POST",
    headers: {
      host: "localhost:5173", authorization: "Bearer " + token,
      accept: "application/json, text/event-stream", "content-type": "application/json",
      "mcp-protocol-version": "2026-07-28", "mcp-method": "subscriptions/listen",
    },
    body: JSON.stringify({
      jsonrpc: "2.0", id: "listen", method: "subscriptions/listen",
      params: {
        notifications: { resourcesListChanged: true },
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  }), testEnv, context);
  expect(response.headers.get("content-type")).toContain("text/event-stream");
  return response.body!.getReader();
}

describe("OAuth and D1", () => {
  it("rejects signed tokens with missing or invalid access-token claims", async () => {
    const user = await signup("claim-tests@example.test");
    const client = await registerClient(user);
    const token = await issueToken(client, user.cookie);
    const [headerPart, payloadPart] = token.split(".");
    const decode = (part: string) => JSON.parse(atob(part.replace(/-/g, "+").replace(/_/g, "/")));
    const header = decode(headerPart) as { alg: string; kid: string; typ: string };
    const payload = decode(payloadPart) as Record<string, unknown>;
    const row = await testEnv.AUTH_DB.prepare('SELECT privateKey FROM jwks WHERE id = ?')
      .bind(header.kid).first<{ privateKey: string }>();
    expect(row).toBeTruthy();
    const authContext = await createAuth(testEnv).$context;
    const jwk = JSON.parse(await symmetricDecrypt({
      key: authContext.secretConfig, data: JSON.parse(row!.privateKey),
    })) as JsonWebKey;
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "Ed25519" }, false, ["sign"]);
    const encode = (value: unknown) => base64url(new TextEncoder().encode(JSON.stringify(value)));
    const sign = async (h: object, p: object) => {
      const input = encode(h) + "." + encode(p);
      const signature = await crypto.subtle.sign("Ed25519", key, new TextEncoder().encode(input));
      return input + "." + base64url(new Uint8Array(signature));
    };
    const { exp: _exp, ...withoutExp } = payload;
    const { typ: _typ, ...withoutTyp } = header;
    const cases: Array<[object, object]> = [
      [header, withoutExp],
      [withoutTyp, payload],
      [{ ...header, typ: "JWT" }, payload],
      [header, { ...payload, exp: Math.floor(Date.now() / 1000) - 60 }],
      [header, { ...payload, iss: "https://wrong.example/api/auth" }],
      [header, { ...payload, exp: "9999999999" }],
      [header, { ...payload, sub: "" }],
      [header, { ...payload, client_id: "different-client" }],
      [header, { ...payload, scope: "mcp:notes  openid" }],
    ];
    expect((await rpc(token, "tools/list")).status).toBe(200);
    for (const [index, [h, p]] of cases.entries()) {
      expect((await rpc(await sign(h, p), "tools/list")).status, `invalid claim case ${index}`).toBe(401);
    }
  }, 30000);

  it("rotates refresh tokens without a reuse window and revokes refresh tokens", async () => {
    const user = await signup("refresh-tests@example.test");
    const client = await registerClient(user);
    const initial = await issueTokens(client, user.cookie, false);
    const form = (path: string, fields: Record<string, string>) => worker.fetch(new Request(origin + path, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: client, ...fields }),
    }), testEnv, context);
    const refresh = (token: string) => form("/api/auth/oauth2/token", {
      grant_type: "refresh_token", refresh_token: token, resource: origin + "/mcp",
    });
    const rotated = await refresh(initial.refresh_token);
    if (rotated.status !== 200) {
      const error = await rotated.json() as { error?: string; error_description?: string; message?: string };
      throw new Error(`Refresh failed: ${rotated.status} ${error.error} ${error.error_description ?? error.message}`);
    }
    const replacement = await rotated.json() as { refresh_token: string };
    expect(replacement.refresh_token).not.toBe(initial.refresh_token);
    expect((await refresh(initial.refresh_token)).status).not.toBe(200);
    expect((await refresh(replacement.refresh_token)).status).not.toBe(200);

    const fresh = await issueTokens(client, user.cookie, false);
    const revoked = await form("/api/auth/oauth2/revoke", {
      token: fresh.refresh_token, token_type_hint: "refresh_token",
    });
    if (revoked.status !== 200) {
      const error = await revoked.json() as { error?: string; error_description?: string; message?: string };
      throw new Error(`Revocation failed: ${revoked.status} ${error.error} ${error.error_description ?? error.message}`);
    }
    expect((await refresh(fresh.refresh_token)).status).not.toBe(200);
    // Self-contained access tokens remain valid until expiry.
    expect((await rpc(fresh.access_token, "tools/list")).status).toBe(200);
  }, 30000);

  it("challenges unauthenticated MCP and exposes discovery", async () => {
    const response = await request("/mcp", {});
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain("resource_metadata");
    const resource = await request("/.well-known/oauth-protected-resource/mcp");
    expect(resource.status).toBe(200);
    expect(await resource.json()).toMatchObject({ resource: origin + "/mcp" });
    const issuer = await request("/.well-known/oauth-authorization-server/api/auth");
    expect(issuer.status).toBe(200);
    const metadata = await issuer.json() as Record<string, unknown>;
    expect(metadata.authorization_endpoint).toBeTruthy();
    expect(metadata.registration_endpoint).toBeUndefined();
  });

  it("creates one personal organization and rechecks current membership", async () => {
    const user = await signup("personal@example.test");
    const identity = await resolveIdentity(testEnv.AUTH_DB, user.userId);
    expect(identity).toMatchObject({ userId: user.userId, role: "admin" });
    const signedIn = await request("/api/auth/sign-in/email", { email: "personal@example.test", password: "test-password-123" });
    expect(signedIn.status).toBe(200);
    const count = await testEnv.AUTH_DB.prepare('SELECT count(*) AS n FROM "member" WHERE userId = ?').bind(user.userId).first<{ n: number }>();
    expect(count?.n).toBe(1);
    await testEnv.AUTH_DB.prepare('UPDATE "member" SET role = ? WHERE userId = ?').bind("member", user.userId).run();
    expect((await resolveIdentity(testEnv.AUTH_DB, user.userId))?.role).toBe("member");
    await testEnv.AUTH_DB.prepare('DELETE FROM "member" WHERE userId = ?').bind(user.userId).run();
    expect(await resolveIdentity(testEnv.AUTH_DB, user.userId)).toBeNull();
    expect((await request("/api/auth/sign-in/email", { email: "personal@example.test", password: "wrong-password" })).status).not.toBe(200);
  });

  it("rejects unregistered clients and public registration", async () => {
    const response = await request("/api/auth/oauth2/register", { redirect_uris: ["https://client.example.test/callback"] });
    expect(response.status).not.toBe(200);
    const authorize = await request("/api/auth/oauth2/authorize?client_id=unknown&response_type=code");
    expect(authorize.status).not.toBe(200);
  });

  it("serves sign-in pages and resumes authorization after password sign-in", async () => {
    const user = await signup("login-flow@example.test");
    const client = await registerClient(user);
    const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
    const params = new URLSearchParams({
      client_id: client, redirect_uri: "https://client.example.test/callback",
      response_type: "code", scope: "openid mcp:notes", state: "login-state",
      code_challenge: base64url(new Uint8Array(digest)), code_challenge_method: "S256", resource: origin + "/mcp",
    });
    const authorize = await request("/api/auth/oauth2/authorize?" + params);
    const login = new URL(authorize.headers.get("location")!, origin);
    expect(login.pathname).toBe("/sign-in");
    const page = await request("/sign-in" + login.search);
    expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    const response = await request("/api/auth/sign-in/email", {
      email: "login-flow@example.test", password: "test-password-123", oauth_query: login.search.slice(1),
    });
    expect(response.status).toBe(200);
    const data = await response.json() as { redirect?: boolean; url?: string };
    expect(data.redirect).toBe(true);
    expect(new URL(data.url!, origin).pathname).toBe("/consent");
  });

  it("runs PKCE and isolates tools and resources across organizations", async () => {
    const first = await signup("first@example.test");
    const second = await signup("second@example.test");
    const client = await registerClient(first);
    const forbiddenRegistration = await request("/api/auth/oauth2/create-client", {
      client_name: "Untrusted", redirect_uris: ["https://client.example.test/callback"],
      token_endpoint_auth_method: "none",
    }, second.cookie);
    expect(forbiddenRegistration.status).toBe(401);
    const invalidRedirect = await request("/api/auth/oauth2/authorize?" + new URLSearchParams({
      client_id: client, redirect_uri: "https://untrusted.example.test/callback",
      response_type: "code", scope: "mcp:notes",
    }), undefined, first.cookie);
    expect(invalidRedirect.headers.get("location") ?? "").not.toContain("untrusted.example.test");
    const firstToken = await issueToken(client, first.cookie);
    const secondToken = await issueToken(client, second.cookie);
    const protectedElsewhere = requireMcpAuth(createAuth(testEnv), async () => new Response("accepted"), {
      resource: "https://other.example.test/mcp",
    });
    expect((await protectedElsewhere(new Request(origin + "/mcp", {
      headers: { authorization: "Bearer " + firstToken },
    }))).status).toBe(401);
    expect((await rpc(firstToken.slice(0, -12) + "invalid", "tools/list")).status).toBe(401);
    const call = (token: string, name: string, args: Record<string, unknown> = {}) =>
      rpc(token, "tools/call", { name, arguments: args });
    const created = await call(firstToken, "create_note", { title: "Private", body: "First user's note" });
    expect(created.status).toBe(200);
    const id = created.data.result.structuredContent.id as string;
    const stream = await subscribe(firstToken);
    const decoder = new TextDecoder();
    try {
      expect(decoder.decode((await stream.read()).value)).toContain("subscriptions/acknowledged");
      const pending = stream.read();
      await call(secondToken, "create_note", { title: "Other", body: "Other user's note" });
      const leaked = await Promise.race([
        pending.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 30)),
      ]);
      expect(leaked).toBe(false);
      await call(firstToken, "create_note", { title: "Another", body: "First user's note" });
      expect(decoder.decode((await pending).value)).toContain("resources/list_changed");
    } finally {
      await stream.cancel();
    }
    expect((await call(secondToken, "list_notes")).data.result.structuredContent.notes)
      .toMatchObject([{ title: "Other" }]);
    expect((await call(secondToken, "get_note", { id })).data.result.isError).toBe(true);
    expect((await call(secondToken, "delete_note", { id })).data.result.isError).toBe(true);
    expect((await rpc(secondToken, "resources/list")).data.result.resources).toMatchObject([{ title: "Other" }]);
    expect((await rpc(secondToken, "resources/read", { uri: "note://" + id })).data.error).toBeDefined();
    expect((await rpc(firstToken, "prompts/get", { name: "summarize_notes", arguments: {} })).data.result.messages).toHaveLength(1);
    expect((await call(secondToken, "list_company_members")).data.result.structuredContent.members)
      .toEqual([{ userId: second.userId, role: "admin" }]);
    await testEnv.AUTH_DB.prepare('UPDATE "member" SET role = ? WHERE userId = ?').bind("member", second.userId).run();
    expect((await call(secondToken, "list_company_members")).data.result.isError).toBe(true);
    await testEnv.AUTH_DB.prepare('DELETE FROM "member" WHERE userId = ?').bind(second.userId).run();
    expect((await call(secondToken, "list_notes")).status).toBe(403);
    expect((await call(firstToken, "get_note", { id })).data.result.structuredContent.id).toBe(id);
  }, 30000);

  it("keeps users in the same organization isolated in the notes server", async () => {
    const first = notesHarness({ orgId: "shared", userId: "one", role: "admin" });
    const second = notesHarness({ orgId: "shared", userId: "two", role: "member" });
    const call = async (harness: typeof first, name: string, args: Record<string, unknown> = {}) => {
      const response = await harness.fetch(new Request(origin + "/mcp", {
        method: "POST", headers: { host: "localhost:5173", accept: "application/json, text/event-stream", "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      }), testEnv, context);
      const body = await response.text();
      expect(response.ok, body).toBe(true);
      const json = response.headers.get("content-type")?.includes("application/json")
        ? body : body.split(/\r?\n/).find((line) => line.startsWith("data: "))?.slice(6);
      return (JSON.parse(json!) as { result: any }).result;
    };
    const created = await call(first, "create_note", { title: "Same company", body: "Private" });
    const id = created.structuredContent.id as string;
    expect((await call(second, "list_notes")).structuredContent.notes).toEqual([]);
    expect((await call(second, "get_note", { id })).isError).toBe(true);
    expect((await call(second, "delete_note", { id })).isError).toBe(true);
    expect((await call(second, "list_company_members")).isError).toBe(true);
    expect((await call(first, "get_note", { id })).structuredContent.id).toBe(id);
  });
});
