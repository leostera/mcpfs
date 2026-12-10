/**
 * Public Privacy Notice served at GET /privacy on mcpfs.xyz.
 * Zero JavaScript, theme-aware, accessible without signing in.
 */

export const PRIVACY_UPDATED_DATE = "2026-04-17";

export function renderPrivacyHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Privacy Policy — mcpfs</title>
  <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
  <style>
    :root {
      color-scheme: light dark;
      --bg: #ffffff;
      --surface: #f7f7f8;
      --fg: #111113;
      --muted: #585862;
      --border: #e4e4e7;
      --accent: #111113;
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      --font: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif;
    }
    @media (prefers-color-scheme: dark) {
      :root:not([data-theme="light"]) {
        --bg: #0b0b0d;
        --surface: #141418;
        --fg: #f4f4f6;
        --muted: #a0a0ad;
        --border: #26262d;
        --accent: #f4f4f6;
      }
    }
    :root[data-theme="dark"] {
      --bg: #0b0b0d;
      --surface: #141418;
      --fg: #f4f4f6;
      --muted: #a0a0ad;
      --border: #26262d;
      --accent: #f4f4f6;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background: var(--bg);
      color: var(--fg);
      font-family: var(--font);
      font-size: 15px;
      line-height: 1.65;
      -webkit-font-smoothing: antialiased;
    }
    .wrap {
      max-width: 720px;
      margin: 0 auto;
      padding: 40px 20px 72px;
    }
    header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      padding-bottom: 20px;
      border-bottom: 1px solid var(--border);
      margin-bottom: 32px;
    }
    .brand {
      font-family: var(--mono);
      font-weight: 700;
      font-size: 16px;
      color: var(--fg);
      text-decoration: none;
    }
    .nav-links {
      display: flex;
      gap: 16px;
      font-size: 14px;
    }
    .nav-links a {
      color: var(--muted);
      text-decoration: none;
    }
    .nav-links a:hover { color: var(--fg); }
    h1 {
      font-size: 28px;
      line-height: 1.2;
      margin: 0 0 8px;
      letter-spacing: -0.02em;
    }
    .meta {
      color: var(--muted);
      font-size: 13px;
      margin: 0 0 28px;
    }
    h2 {
      font-size: 17px;
      margin: 28px 0 10px;
      letter-spacing: -0.01em;
    }
    p { margin: 0 0 12px; color: var(--fg); }
    ul {
      margin: 0 0 14px;
      padding-left: 20px;
    }
    li { margin: 6px 0; }
    code {
      font-family: var(--mono);
      font-size: 13px;
      background: var(--surface);
      border: 1px solid var(--border);
      padding: 1px 5px;
      border-radius: 5px;
    }
    a { color: var(--accent); }
    .callout {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 14px 16px;
      margin: 18px 0;
      font-size: 14px;
    }
    footer {
      margin-top: 44px;
      padding-top: 20px;
      border-top: 1px solid var(--border);
      color: var(--muted);
      font-size: 13px;
      display: flex;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 12px;
    }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <a class="brand" href="/">mcpfs</a>
      <nav class="nav-links" aria-label="Privacy navigation">
        <a href="/auth/login">Sign in</a>
        <a href="/settings">Settings</a>
        <a href="https://mcpfs.leostera.dev">Docs</a>
      </nav>
    </header>

    <main>
      <h1>Privacy Policy</h1>
      <p class="meta">Last updated: ${PRIVACY_UPDATED_DATE} · Applies to <code>mcpfs.xyz</code> and <code>mcpfs.leostera.dev</code></p>

      <div class="callout">
        <strong>Summary:</strong> We collect the minimum data needed to run your mcpfs account.
        Upstream API keys and OAuth tokens are encrypted at rest with AES-256-GCM.
        We do not sell data, run ad trackers, or log tool arguments or tool outputs in analytics.
        You can export your data or permanently delete your account at any time from <a href="/settings">Settings</a>.
      </div>

      <h2>1. Data Controller</h2>
      <p>
        <strong>mcpfs</strong> is operated by Leandro Ostera (<code>leandro@ostera.io</code>).
        For privacy questions, data subject requests, or waitlist removal, email
        <a href="mailto:leandro@ostera.io">leandro@ostera.io</a>.
      </p>

      <h2>2. Personal Data We Process &amp; Lawful Basis</h2>
      <ul>
        <li><strong>Account identity (Contract — GDPR Art. 6(1)(b)):</strong> Your email address and chosen username (<code>&lt;username&gt;.mcpfs.xyz</code>) used to authenticate you via one-time email sign-in links and isolate your account.</li>
        <li><strong>Connected services &amp; credentials (Contract):</strong> MCP server URLs, connector metadata, and upstream OAuth tokens or API keys you choose to connect. All secrets are encrypted at rest with AES-256-GCM and redacted from tool outputs and logs.</li>
        <li><strong>Skills &amp; workspaces (Contract):</strong> Files, skills, and workspaces you create in your account.</li>
        <li><strong>Access sessions &amp; scoped tokens (Contract / Legitimate Interest — Art. 6(1)(f)):</strong> Revocable session tokens (stored hashed), labels, server/skill/workspace access scopes, creation/expiry timestamps, and approximate request region/IP metadata shown in <a href="/access">Access</a> so you can scope or revoke any device, client, or agent.</li>
        <li><strong>Activity log (Contract / Legitimate Interest):</strong> Metadata-only records of tool invocations (server name, tool name, timestamp, duration, status). Raw tool arguments and responses are not stored in the activity log.</li>
        <li><strong>Waitlist signups (Consent — Art. 6(1)(a)):</strong> If signups are temporarily capped, we store your submitted email and desired username solely to notify you when a spot opens. You can request removal at any time by replying to the waitlist email or emailing <a href="mailto:leandro@ostera.io">leandro@ostera.io</a>.</li>
      </ul>

      <h2>3. Privacy-Preserving Analytics (No PII, No Cookies)</h2>
      <p>
        We record aggregate operational counters (page route templates, event names, MCP server/tool names, latency, and error counts) to monitor reliability and understand which connectors are used.
        Analytics events contain <strong>no personal data</strong>: no email addresses, usernames, IP addresses, user agents, cookies, persistent user identifiers, file paths, tool arguments, or tool outputs.
      </p>

      <h2>4. Cookies</h2>
      <p>
        We only set strictly necessary cookies required for authentication (<code>mcpfs_session</code>), cross-site request forgery protection (<code>mcpfs_csrf</code> and OAuth flow nonces), and your light/dark theme preference (<code>mcpfs_theme</code>). We do not use advertising or cross-site tracking cookies.
      </p>

      <h2>5. Sub-Processors &amp; International Transfers</h2>
      <ul>
        <li><strong>Cloudflare, Inc.</strong> — Application hosting, isolated account storage, encrypted secrets delivery, email delivery, and edge routing. Transfers outside the EEA/UK are protected by Standard Contractual Clauses (SCCs) under Cloudflare&apos;s Data Processing Addendum.</li>
        <li><strong>Third-party services you connect</strong> — When you connect an MCP server, OAuth connector, or AI model provider, requests are sent directly to that provider under your own agreement with them.</li>
      </ul>

      <h2>6. Data Retention</h2>
      <ul>
        <li><strong>Account data, workspaces, skills &amp; encrypted credentials:</strong> Retained while your account is active and erased immediately when you delete your account.</li>
        <li><strong>Activity log:</strong> Automatically pruned after 30 days.</li>
        <li><strong>One-time sign-in codes &amp; expired sessions:</strong> Automatically pruned upon expiry.</li>
        <li><strong>Waitlist emails:</strong> Retained until you are admitted or request removal.</li>
      </ul>

      <h2>7. Your Rights (GDPR / UK GDPR)</h2>
      <p>Depending on your location, you have the right to access, correct, export, restrict, object to processing of, or delete your personal data:</p>
      <ul>
        <li><strong>Export your data (Art. 20):</strong> Download a machine-readable JSON export from <a href="/settings">Settings → Data &amp; privacy → Export my data</a> (or <code>GET /api/account/export</code>).</li>
        <li><strong>Delete your account (Art. 17):</strong> Permanently erase your account, identity link, waitlist record, connected servers, encrypted credentials, workspaces, and skills from <a href="/settings">Settings → Danger zone → Delete my account</a> (or <code>DELETE /api/account</code>).</li>
        <li><strong>Other requests &amp; complaints:</strong> Email <a href="mailto:leandro@ostera.io">leandro@ostera.io</a>. You also have the right to lodge a complaint with your local data protection supervisory authority.</li>
      </ul>
    </main>

    <footer>
      <span>mcpfs · Self-hostable personal MCP hub</span>
      <a href="mailto:leandro@ostera.io">leandro@ostera.io</a>
    </footer>
  </div>
</body>
</html>
`;
}
