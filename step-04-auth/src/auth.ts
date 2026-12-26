import { betterAuth } from "better-auth";
import { authOptions } from "./auth-options.ts";
import type { CompanyMember, Identity } from "./notes.ts";

export function createAuth(env: Env) {
  return betterAuth({
    ...authOptions(env.AUTH_ORIGIN, env.OAUTH_PROVISIONER_USER_ID),
    database: env.AUTH_DB,
    secret: env.BETTER_AUTH_SECRET,
  });
}

export async function resolveIdentity(db: D1Database, userId: string): Promise<Identity | null> {
  // Step 04 uses the personal organization assigned at account creation.
  const orgId = `personal_${userId}`;
  const member = await db.prepare(
    'SELECT m.role FROM "member" m JOIN "user" u ON u.id = m.userId WHERE m.organizationId = ? AND m.userId = ?',
  ).bind(orgId, userId).first<{ role: string }>();
  if (!member) return null;
  return { userId, orgId, role: member.role };
}

export async function companyMembers(db: D1Database, orgId: string): Promise<CompanyMember[]> {
  const result = await db.prepare(
    'SELECT userId, role FROM "member" WHERE organizationId = ? ORDER BY userId',
  ).bind(orgId).all<CompanyMember>();
  return result.results;
}
