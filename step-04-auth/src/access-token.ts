// Called only after requireMcpAuth has verified the signature, issuer,
// audience and scope against the provider's signing keys.
export function hasAccessTokenClaims(
  request: Request, verifiedClaims: Record<string, unknown>, issuer: string, audience: string,
  now = Math.floor(Date.now() / 1000),
): boolean {
  const match = /^Bearer ([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/i
    .exec(request.headers.get("authorization") ?? "");
  if (!match || match[1].length > 2048 || match[2].length > 8192) return false;
  let claims: Record<string, unknown>;
  try {
    const decode = (part: string): unknown => {
      const encoded = part.replace(/-/g, "+").replace(/_/g, "/");
      const bytes = Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0));
      return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    };
    const header = decode(match[1]);
    if (!header || typeof header !== "object" || Array.isArray(header) ||
        !("typ" in header) || header.typ !== "at+jwt") return false;
    // Better Auth normalizes client_id from azp in its returned claims.
    // Inspect the already-verified signed payload to detect inconsistencies.
    const payload = decode(match[2]);
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
    claims = payload as Record<string, unknown>;
    if (claims.sub !== verifiedClaims.sub) return false;
  } catch {
    return false;
  }
  const nonempty = (value: unknown): value is string =>
    typeof value === "string" && value.length > 0 && !/[\s\x00-\x1f\x7f]/.test(value);
  const aud = claims.aud;
  const validAudience = nonempty(aud) ? aud === audience :
    Array.isArray(aud) && aud.length > 0 && aud.every(nonempty) && aud.includes(audience);
  const scopes = typeof claims.scope === "string" ? claims.scope.split(" ") : [];
  const allowedScopes = new Set(["openid", "profile", "email", "offline_access", "mcp:notes"]);
  return claims.iss === issuer && validAudience &&
    nonempty(claims.sub) && nonempty(claims.azp) && claims.client_id === claims.azp &&
    nonempty(claims.jti) && Number.isSafeInteger(claims.iat) &&
    (claims.iat as number) <= now + 30 && Number.isSafeInteger(claims.exp) &&
    (claims.exp as number) > now && (claims.exp as number) > (claims.iat as number) &&
    scopes.includes("mcp:notes") && scopes.every((scope) => allowedScopes.has(scope));
}
