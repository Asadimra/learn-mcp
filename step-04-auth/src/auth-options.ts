import { mcp } from "@better-auth/mcp";
import { jwt, organization } from "better-auth/plugins";

export const notesScope = "mcp:notes";

export function authOptions(origin: string, provisionerId?: string) {
  return {
    baseURL: origin,
    basePath: "/api/auth",
    trustedOrigins: [origin],
    emailAndPassword: { enabled: true, requireEmailVerification: false },
    // All HTTP auth routes are limited by the shared D1 middleware.
    rateLimit: { enabled: false },
    disabledPaths: ["/token"],
    plugins: [
      jwt({ disableSettingJwtHeader: true }),
      mcp({
        loginPage: "/sign-in",
        consentPage: "/consent",
        resource: `${origin}/mcp`,
        scopes: ["openid", "profile", "email", "offline_access", notesScope],
        grantTypes: ["authorization_code", "refresh_token"],
        allowDynamicClientRegistration: false,
        // Reject every reuse of a rotated refresh token, including retries.
        refreshTokenReuseInterval: 0,
        // Client provisioning is restricted to trusted server-side administration.
        clientPrivileges: ({ user, action }) =>
          Boolean(provisionerId && user?.id === provisionerId && action === "create"),
      }),
      organization({ creatorRole: "admin", allowUserToCreateOrganization: false }),
    ],
  };
}
