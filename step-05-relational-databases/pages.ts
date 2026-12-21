function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

const BASE_STYLES = `
  body { font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #e2e8f0; margin: 0; padding: 2rem 1rem; }
  .card { max-width: 440px; margin: 2rem auto; background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 1.75rem; }
  h1 { margin: 0 0 0.5rem; font-size: 1.35rem; color: #f8fafc; }
  p { margin: 0 0 1rem; color: #94a3b8; font-size: 0.95rem; line-height: 1.5; }
  label { display: block; font-size: 0.85rem; margin: 0.75rem 0 0.3rem; color: #cbd5e1; }
  input { width: 100%; box-sizing: border-box; padding: 0.65rem 0.75rem; border-radius: 8px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; font-size: 0.95rem; }
  button { width: 100%; margin-top: 1rem; padding: 0.7rem 1rem; border: 0; border-radius: 8px; font-weight: 600; font-size: 0.95rem; cursor: pointer; }
  .primary { background: #3b82f6; color: white; }
  .secondary { background: #334155; color: #e2e8f0; }
  .tabs { display: flex; gap: 0.5rem; margin-bottom: 1rem; }
  .tabs button { margin-top: 0; background: #0f172a; color: #94a3b8; border: 1px solid #334155; }
  .tabs button.active { background: #3b82f6; color: white; border-color: #3b82f6; }
  .err { color: #fca5a5; font-size: 0.9rem; margin-top: 0.75rem; min-height: 1.2rem; }
  .box { background: #0f172a; border: 1px solid #334155; border-radius: 8px; padding: 0.85rem; margin: 0.75rem 0; font-size: 0.9rem; }
  .row { display: flex; gap: 0.75rem; }
`;

export function renderLoginPage(): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Stockroom MCP — Sign In</title>
  <style>${BASE_STYLES}</style>
</head>
<body>
  <div class="card">
    <h1>Stockroom Notes MCP</h1>
    <p>Sign in or create an account to connect your personal company workspace.</p>
    <div class="tabs">
      <button type="button" id="tab-in" class="active">Sign In</button>
      <button type="button" id="tab-up">Create Account</button>
    </div>
    <form id="auth-form">
      <div id="name-wrap" style="display:none;">
        <label for="name">Full Name</label>
        <input id="name" name="name" type="text" autocomplete="name" placeholder="Ali Raza" />
      </div>
      <label for="email">Work Email</label>
      <input id="email" name="email" type="email" required autocomplete="email" placeholder="ali@stockroom.example" />
      <label for="password">Password (min 8 chars)</label>
      <input id="password" name="password" type="password" required minlength="8" autocomplete="current-password" />
      <button type="submit" class="primary" id="submit-btn">Sign In</button>
      <div class="err" id="err"></div>
    </form>
  </div>
  <script>
    let mode = "signin";
    const tabIn = document.getElementById("tab-in");
    const tabUp = document.getElementById("tab-up");
    const nameWrap = document.getElementById("name-wrap");
    const submitBtn = document.getElementById("submit-btn");
    const errEl = document.getElementById("err");

    function setMode(next) {
      mode = next;
      tabIn.classList.toggle("active", mode === "signin");
      tabUp.classList.toggle("active", mode === "signup");
      nameWrap.style.display = mode === "signup" ? "block" : "none";
      submitBtn.textContent = mode === "signup" ? "Create Account & Continue" : "Sign In";
      errEl.textContent = "";
    }
    tabIn.onclick = () => setMode("signin");
    tabUp.onclick = () => setMode("signup");

    document.getElementById("auth-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      errEl.textContent = "";
      const email = document.getElementById("email").value.trim();
      const password = document.getElementById("password").value;
      const name = document.getElementById("name").value.trim();
      const oauthQuery = window.location.search.slice(1);

      const endpoint = mode === "signup" ? "/api/auth/sign-up/email" : "/api/auth/sign-in/email";
      const payload = mode === "signup"
        ? { name: name || email.split("@")[0], email, password, ...(oauthQuery ? { oauth_query: oauthQuery } : {}) }
        : { email, password, ...(oauthQuery ? { oauth_query: oauthQuery } : {}) };

      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        errEl.textContent = data.message || data.error_description || "Authentication failed.";
        return;
      }
      if (data.url) {
        window.location.href = data.url;
        return;
      }
      errEl.textContent = "Signed in. If this window did not redirect, close it and retry connecting.";
    });
  </script>
</body>
</html>`;

  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

export function renderConsentPage(params: URLSearchParams): Response {
  const clientId = escapeHtml(params.get("client_id") ?? "MCP Client");
  const scope = escapeHtml(params.get("scope") ?? "openid profile email mcp:tools");

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Authorize MCP Connector</title>
  <style>${BASE_STYLES}</style>
</head>
<body>
  <div class="card">
    <h1>Authorize Connector</h1>
    <p>An AI client wants access to your Stockroom Notes MCP server on behalf of your company account.</p>
    <div class="box">
      <div><strong>Client:</strong> <code>${clientId}</code></div>
      <div style="margin-top:0.5rem;"><strong>Requested scopes:</strong> <code>${scope}</code></div>
    </div>
    <div class="row">
      <button type="button" class="secondary" id="deny-btn">Deny</button>
      <button type="button" class="primary" id="allow-btn">Allow Access</button>
    </div>
    <div class="err" id="err"></div>
  </div>
  <script>
    const errEl = document.getElementById("err");
    async function submitConsent(accept) {
      errEl.textContent = "";
      const oauthQuery = window.location.search.slice(1);
      const res = await fetch("/api/auth/oauth2/consent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accept, ...(oauthQuery ? { oauth_query: oauthQuery } : {}) }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.url) {
        errEl.textContent = data.message || data.error_description || "Failed to process consent.";
        return;
      }
      window.location.href = data.url;
    }
    document.getElementById("allow-btn").onclick = () => submitConsent(true);
    document.getElementById("deny-btn").onclick = () => submitConsent(false);
  </script>
</body>
</html>`;

  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}
