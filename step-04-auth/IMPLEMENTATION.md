# Step 04 OAuth setup

The Worker requires an explicitly configured origin and a private
`BETTER_AUTH_SECRET` of at least 32 characters. Without them it returns 503.
The default origin is `http://localhost:5173` for local development.
Set `STEP04_AUTH_ORIGIN` in the environment used to build the Worker to its
actual HTTPS origin before a future authorized deployment. Do not include a
trailing slash or a path. The MCP resource is that origin followed by `/mcp`.

## Local setup

Copy `.dev.vars.example` to the ignored `.dev.vars` and fill in
`BETTER_AUTH_SECRET` privately using a cryptographically random value.
Never commit the file or share its contents. Apply the migrations locally
from this folder with the existing D1 ID.

```powershell
npx cf d1 migrations apply 24f672c7-5fee-4376-a80a-dbdbdfe6538c --local --dir migrations
npm run typecheck
npm test
npm run build
```

`0001_auth.sql` is generated from the shared plugin configuration using
`npx auth generate --config auth.schema.config.ts --output migrations/0001_auth.sql`.
Review generated changes before using them. The hand-written
`0002_personal_organization.sql` trigger creates the organization and admin
membership atomically on user insertion. It does not backfill existing users
or restore removed memberships. Review any existing accounts before a remote
migration. Apply reviewed migrations to the existing remote database only when
authorized. No remote migration or deployment was performed for this change.

## Security controls

The MCP route first uses Better Auth to verify the signature, issuer,
audience and required scope. It then requires an `at+jwt` header and valid
expiration, subject, authorized party and scope claims. Only verified
requests reach this additional check.

The MCP plugin uses `refreshTokenReuseInterval: 0`. A rotated refresh token
cannot be retried, even after a lost response. Reuse can invalidate the
refresh-token family. Users may need to reconnect after a failed refresh.
Self-contained access tokens can remain valid until expiration after refresh
token revocation. Current organization membership is still checked on each
new MCP request.

Authentication requests use atomic counters in the existing `AUTH_DB`.
Migration `0003_auth_rate_limit.sql` creates the counter table and index.
Apply it locally using the command above. A future authorized remote
migration is required before deploying this version. No additional Cloudflare
resource is needed. Requests fail closed if the counter write fails.

The limiter uses Cloudflare's `cf-connecting-ip` header, HMACs the address
with the private auth secret, and shares a fallback bucket when the header
is absent. Use the Worker behind Cloudflare so that the edge supplies the
header. Fixed windows allow bursts at boundaries and per-IP limits do not
stop distributed attacks. Monitor D1 write volume and consider additional
Cloudflare edge abuse controls for public traffic. Local tests use separate
simulated Workers sharing a local D1 database.

## Trusted client registration

Obtain each connector's exact redirect URI and confirm its supported token
authentication method from its configuration screen or official documentation.
Claude and ChatGPT may present different registration options. Do not guess
IDs or redirect URIs. This implementation supports manually provisioned public
clients using `none` and PKCE S256. If a client requires a confidential client
or a client ID it chooses itself, review that requirement before registering.
No CIMD fetch or dynamic registration is enabled.

1. Once the Worker is authorized and configured, create a dedicated
   operator account at `/sign-up`. Obtain its user ID from
   `/api/auth/get-session` while signed in.
2. Set `STEP04_OAUTH_PROVISIONER_USER_ID` to that exact ID in the Worker build
   environment. Only that account may create OAuth clients. Keep the account
   and its password under operator control.
3. Sign in as that operator on the same origin. From the browser console on
   that origin, submit one registration per connector using its verified
   redirect URI. The following prompts require real values from the client.

```javascript
const name = prompt("Connector name");
const redirect = prompt("Exact redirect URI supplied by the connector");
const response = await fetch("/api/auth/oauth2/create-client", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    client_name: name,
    redirect_uris: [redirect],
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    scope: "openid offline_access mcp:notes"
  })
});
if (!response.ok) throw new Error("Client registration failed");
console.log((await response.json()).client_id);
```

4. Enter the returned client ID in the connector's manual OAuth settings.
   Confirm the client uses the same redirect URI, requests `mcp:notes`, and
   uses authorization code with PKCE. Enable offline access only if needed.
5. Add the public `/mcp` URL in each client and manually verify sign-in,
   consent, tool calls, resources and prompts. If a client cannot use manual
   public-client registration, stop and review the supported options.

## Boundaries

Notes in step 03 are untouched. Step 04 reads only its own organization/user
prefix and does not import unowned notes. Pagination cursors from the previous
format must be restarted. Access resolves the user's personal organization and
current membership on every MCP request. Shared-company switching is outside
this step.

List-change notifications are scoped to live subscriptions for the same user
and organization. In-process delivery is best effort and does not cross Worker
isolates. Clients can always refresh the resource list.

Email verification and SSO are deferred. Unverified email addresses are
unsuitable for establishing real-world identity. Configure verification,
account recovery and production abuse controls before accepting real users.
