const script = `const params = new URLSearchParams(location.search);
const oauthQuery = params.has("sig") ? location.search.slice(1) : "";
const status = document.querySelector("#status");
const form = document.querySelector("#auth-form");
const page = document.body.dataset.page;
if (page === "consent") {
  const requested = new URLSearchParams(oauthQuery);
  document.querySelector("#request").textContent =
    "Client: " + (requested.get("client_id") || "unknown") +
    " | Requested scopes: " + (requested.get("scope") || "none");
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const accept = event.submitter?.value === "allow";
    try {
      const response = await fetch("/api/auth/oauth2/consent", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ accept, oauth_query: oauthQuery })
      });
      const data = await response.json();
      if (!response.ok || !data.url) throw new Error("Consent could not be processed.");
      location.assign(data.url);
    } catch (error) { status.textContent = error.message; }
  });
} else {
  document.querySelector("#switch").href =
    (page === "sign-in" ? "/sign-up" : "/sign-in") + location.search;
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const fields = new FormData(form);
    const body = { email: fields.get("email"), password: fields.get("password") };
    if (page === "sign-up") body.name = fields.get("name");
    if (oauthQuery) body.oauth_query = oauthQuery;
    try {
      const response = await fetch("/api/auth/" + (page === "sign-up" ? "sign-up/email" : "sign-in/email"), {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body)
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.message || "Sign-in failed.");
      if (data.redirect && data.url) location.assign(data.url);
      else if (oauthQuery) status.textContent = "Sign-in succeeded. Restart the connector authorization.";
      else status.textContent = "Signed in. You can now add the connector.";
    } catch (error) { status.textContent = error.message; }
  });
}`;

export function authPage(path: string): Response {
  if (path === "/auth-ui.js") {
    return new Response(script, { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" } });
  }
  const page = path.slice(1);
  const title = page === "consent" ? "Authorize Stockroom access" : page === "sign-up" ? "Create a Stockroom account" : "Sign in to Stockroom";
  const fields = page === "consent"
    ? '<p id="request"></p><button value="allow">Allow</button> <button value="deny">Deny</button>'
    : (page === "sign-up" ? '<p><label>Name <input name="name" required autocomplete="name"></label></p>' : "") +
      '<p><label>Email <input type="email" name="email" required autocomplete="email"></label></p>' +
      '<p><label>Password <input type="password" name="password" required minlength="8" autocomplete="' +
      (page === "sign-up" ? "new-password" : "current-password") + '"></label></p><button>Continue</button>';
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title>
    <script src="/auth-ui.js" defer></script></head><body data-page="${page}"><main><h1>${title}</h1>
    <form id="auth-form">${fields}</form>
    ${page === "consent" ? "" : '<p><a id="switch" href="/sign-up">Switch sign-in or sign-up</a></p>'}
    <p id="status" role="status"></p></main></body></html>`, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": "default-src 'none'; script-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    },
  });
}
