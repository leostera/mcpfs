/**
 * Public Privacy Policy page served at GET /privacy on mcpfs.leostera.dev.
 */
import { APP_ORIGIN, AUTHOR_URL, NPM_URL, ORG_URL, REPO_URL, SETUP_GUIDE_URL } from './onboarding.ts';

export const PRIVACY_UPDATED_DATE = '2026-04-17';

export function privacyPage(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Privacy Policy — mcpfs</title>
<meta name="description" content="How mcpfs collects, protects, exports, and deletes your personal data.">
<meta name="theme-color" content="#f7f6f2" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#101412" media="(prefers-color-scheme: dark)">
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<link rel="stylesheet" href="/site.css">
</head>
<body>
<div class="page privacy-page">
<header class="privacy-head">
  <a class="privacy-brand" href="/">mcpfs</a>
  <nav class="privacy-nav" aria-label="Privacy navigation">
    <a href="/">Home</a>
    <a href="/changelog">Changelog</a>
    <a href="${APP_ORIGIN}/auth/login">Sign in</a>
    <a href="${APP_ORIGIN}/settings">Settings</a>
  </nav>
</header>
<main class="privacy-body">
  <h1>Privacy Policy</h1>
  <p class="privacy-meta">Last updated: ${PRIVACY_UPDATED_DATE} · Applies to <code>mcpfs.xyz</code> and <code>mcpfs.leostera.dev</code></p>

  <div class="privacy-callout">
    <strong>Summary:</strong> We collect the minimum data needed to run your mcpfs account.
    Upstream API keys and OAuth tokens are encrypted at rest with AES-256-GCM.
    We do not sell data, run ad trackers, or log tool arguments or tool outputs in analytics.
    You can export your data or permanently delete your account at any time in <a href="${APP_ORIGIN}/settings">Settings</a>.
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
    <li><strong>Device &amp; web sessions (Contract / Legitimate Interest — Art. 6(1)(f)):</strong> Revocable session tokens (stored hashed), device labels, creation/expiry timestamps, and approximate request region/IP metadata shown in Devices so you can spot and revoke unauthorized sessions.</li>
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
    <li><strong>Export your data (Art. 20):</strong> Download a machine-readable JSON export from <a href="${APP_ORIGIN}/settings">Settings → Data &amp; privacy → Export my data</a> (or <code>GET /api/account/export</code>).</li>
    <li><strong>Delete your account (Art. 17):</strong> Permanently erase your account, identity link, waitlist record, connected servers, encrypted credentials, workspaces, and skills from <a href="${APP_ORIGIN}/settings">Settings → Danger zone → Delete my account</a> (or <code>DELETE /api/account</code>).</li>
    <li><strong>Other requests &amp; complaints:</strong> Email <a href="mailto:leandro@ostera.io">leandro@ostera.io</a>. You also have the right to lodge a complaint with your local data protection supervisory authority.</li>
  </ul>
</main>
<footer>
  <p>made with &lt;3 by <a href="${AUTHOR_URL}">@leostera</a> at <a href="${ORG_URL}">@cloudflare</a></p>
  <p class="links"><a href="${REPO_URL}">GitHub</a><a href="${NPM_URL}">npm</a><a href="/changelog">Changelog</a><a href="${SETUP_GUIDE_URL}">setup.md</a><a href="/llms.txt">llms.txt</a><a href="/install.sh">install.sh</a><a href="/privacy">Privacy</a></p>
</footer>
</div>
</body>
</html>`;
}
