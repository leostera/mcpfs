import { esc } from "./html.js";
import { AUTHOR_URL, NPM_URL, ORG_URL, REPO_URL, SITE_ORIGIN } from "./llms.js";

const ONBOARD_PROMPT =
  "Fetch and follow the instructions at https://mcpfs.xyz/setup.md to install and configure mcpfs on this machine.";

const MARQUEE_LOGOS: ReadonlyArray<{ readonly name: string; readonly src: string }> = [
  { name: "Cloudflare", src: "https://cdn.mcpfs.xyz/logos/cloudflare.png" },
  { name: "GitHub", src: "https://cdn.mcpfs.xyz/logos/github.png" },
  { name: "Linear", src: "https://cdn.mcpfs.xyz/logos/linear.png" },
  { name: "Sentry", src: "https://cdn.mcpfs.xyz/logos/sentry.png" },
  { name: "Stripe", src: "https://cdn.mcpfs.xyz/logos/stripe.png" },
  { name: "Notion", src: "https://cdn.mcpfs.xyz/logos/notion.png" },
  { name: "Figma", src: "https://cdn.mcpfs.xyz/logos/figma.png" },
  { name: "Slack", src: "https://cdn.mcpfs.xyz/logos/slack.png" },
  { name: "Supabase", src: "https://cdn.mcpfs.xyz/logos/supabase.png" },
  { name: "Vercel", src: "https://cdn.mcpfs.xyz/logos/vercel.png" },
  { name: "PostHog", src: "https://cdn.mcpfs.xyz/logos/posthog.png" },
  { name: "Gmail", src: "https://cdn.mcpfs.xyz/logos/gmail.svg" },
  { name: "Google Calendar", src: "https://cdn.mcpfs.xyz/logos/google-calendar.svg" },
  { name: "Google Drive", src: "https://cdn.mcpfs.xyz/logos/google-drive.svg" },
  { name: "Spotify", src: "https://cdn.mcpfs.xyz/logos/spotify.svg" },
  { name: "Wise", src: "https://cdn.mcpfs.xyz/logos/wise.png" },
  { name: "Discord", src: "https://cdn.mcpfs.xyz/logos/discord.png" },
  { name: "Datadog", src: "https://cdn.mcpfs.xyz/logos/datadog.png" },
];

function renderMarqueeGroup(hidden: boolean): string {
  const items = MARQUEE_LOGOS.map(
    (item) =>
      `<span class="works-with-item"><img class="works-with-logo" src="${esc(item.src)}" width="20" height="20" alt="" loading="lazy"><span>${esc(item.name)}</span></span>`,
  ).join("\n          ");
  return `<div class="works-with-group"${hidden ? ' aria-hidden="true"' : ""}>\n          ${items}\n        </div>`;
}

export function renderSiteHeader(active: "home" | "changelog"): string {
  return `<header class="topbar">
  <div class="container topbar-inner">
    <a class="wordmark" href="/">
      <img src="/mcpfs.svg" width="26" height="26" alt="">
      <span>mcpfs</span>
    </a>
    <nav class="topnav" aria-label="Primary">
      <a href="/#how-it-works">How it works</a>
      <a href="/#events">Events</a>
      <a href="/#compare">Compare</a>
      <a href="/changelog"${active === "changelog" ? ' aria-current="page"' : ""} data-keep-mobile>Changelog</a>
      <a class="topnav-cta" href="/auth/login">Sign in</a>
      <a class="topnav-github" href="${REPO_URL}" aria-label="mcpfs on GitHub" title="mcpfs on GitHub"><img src="/github.svg" width="20" height="20" alt=""></a>
    </nav>
  </div>
</header>`;
}

export function renderSiteFooter(): string {
  return `<footer class="site-footer">
  <div class="container footer-inner">
    <p style="margin:0">made with &lt;3 by <a href="${AUTHOR_URL}">@leostera</a> at <a href="${ORG_URL}">@cloudflare</a></p>
    <div class="footer-links">
      <a href="${REPO_URL}">GitHub</a>
      <a href="${NPM_URL}">npm</a>
      <a href="/changelog">Changelog</a>
      <a href="/setup.md">setup.md</a>
      <a href="/llms.txt">llms.txt</a>
      <a href="/install.sh">install.sh</a>
      <a href="/privacy">Privacy</a>
      <a href="/auth/login">Sign in</a>
    </div>
  </div>
</footer>`;
}

export function renderLandingHtml(): string {
  const title = "mcpfs — a filesystem for every agent, tool, skill, and event";
  const description =
    "Mount 400+ MCP servers as typed TypeScript, sync versioned skills and Git workspaces across every machine, keep zero secrets on disk, and wake agents with SEP-3415 MCP Events.";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#faf8f4" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#0e1211" media="(prefers-color-scheme: dark)">
<meta name="description" content="${esc(description)}">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(description)}">
<meta property="og:type" content="website">
<meta property="og:url" content="${SITE_ORIGIN}/">
<meta name="twitter:card" content="summary">
<meta name="twitter:title" content="${esc(title)}">
<meta name="twitter:description" content="${esc(description)}">
<link rel="icon" type="image/svg+xml" href="/mcpfs.svg">
<link rel="preload" href="/fonts/bricolage.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="/landing.css">
<script src="/landing.js" defer></script>
<title>${esc(title)}</title>
</head>
<body>
${renderSiteHeader("home")}

<main>
  <section class="hero">
    <div class="container hero-grid">
      <div class="hero-copy">
        <a class="hero-eyebrow" href="/changelog/v0.17">v0.17 · SEP-3415 MCP Events &amp; FTS5 tool search →</a>
        <h1>mcpfs is a <em class="hero-accent">filesystem</em> for every agent, tool, skill, and event.</h1>
        <p class="hero-lede">Mount 400+ MCP servers as typed TypeScript, sync versioned skills and Git workspaces across machines, keep every secret encrypted in the cloud, and wake agents automatically with real-time events.</p>
        <div class="hero-actions">
          <button
            class="onboard-btn"
            type="button"
            data-copy="${esc(ONBOARD_PROMPT)}"
            data-toast="Prompt copied — paste it into your agent"
          >
            <span>Onboard your agent</span>
            <span class="marks" aria-hidden="true">
              <img src="/logos/claude.svg" width="16" height="16" alt="">
              <img src="/logos/codex.svg" width="16" height="16" alt="">
              <img src="/logos/opencode.svg" width="16" height="16" alt="">
              <img src="/logos/pi.svg" width="16" height="16" alt="">
            </span>
          </button>
          <a class="hero-btn-secondary" href="/auth/login">Open dashboard →</a>
        </div>
        <div class="install-pill">
          <code><span class="prompt">$</span> curl -fsSL https://mcpfs.xyz/install.sh | sh</code>
          <button
            class="copy-mini"
            type="button"
            data-copy="curl -fsSL https://mcpfs.xyz/install.sh | sh"
            data-toast="Install command copied"
          >Copy</button>
        </div>
      </div>

      <div class="hero-stage" data-stage>
        <div class="stage-bar">
          <span class="stage-dots" aria-hidden="true"><i></i><i></i><i></i></span>
          <div class="stage-tabs" role="tablist" aria-label="mcpfs preview">
            <button type="button" class="stage-tab" role="tab" aria-selected="true" data-stage-tab="fs">Filesystem</button>
            <button type="button" class="stage-tab" role="tab" aria-selected="false" data-stage-tab="code">Code Mode</button>
            <button type="button" class="stage-tab" role="tab" aria-selected="false" data-stage-tab="events">SEP-3415 Events</button>
          </div>
        </div>

        <pre class="stage-panel" data-stage-panel="fs"><span class="d">/Users/Shared/mcpfs/</span>
├── <span class="dir">servers/</span>                  <span class="c"># 400+ MCP servers as typed TS</span>
│   ├── <span class="fn">index.ts</span>              <span class="c"># lazy loader + FTS5 searchTools()</span>
│   ├── <span class="dir">linear/</span>               <span class="c"># 152 typed tools + OAuth in cloud</span>
│   ├── <span class="dir">clankmail/</span>            <span class="c"># 42 tools + live SEP-3415 events</span>
│   ├── <span class="dir">cloudflare/</span>           <span class="c"># Workers, R2, D1, KV, DNS</span>
│   └── <span class="dir">stripe/</span>               <span class="c"># customers, invoices, payouts</span>
├── <span class="dir">skills/</span>                   <span class="c"># Git-versioned SKILL.md playbooks</span>
│   ├── <span class="dir">release-checklist/</span>
│   └── <span class="dir">incident-triage/</span>
└── <span class="dir">workspace/</span>                <span class="c"># multi-branch Git worktrees</span>
    └── <span class="dir">launch-prep/main/</span>     <span class="c"># shared across laptop &amp; cloud</span></pre>

        <pre class="stage-panel" data-stage-panel="code" hidden><span class="c">// Zero schema bloat — discover with FTS5, import only what you call</span>
<span class="kw">import</span> { searchTools } <span class="kw">from</span> <span class="str">"/Users/Shared/mcpfs/servers/index.ts"</span>;
<span class="kw">import</span> { createIssue } <span class="kw">from</span> <span class="str">"/Users/Shared/mcpfs/servers/linear/createIssue.ts"</span>;

<span class="kw">const</span> hits = searchTools(<span class="str">"create linear issue"</span>, { limit: <span class="num">5</span> });
<span class="kw">const</span> issue = <span class="kw">await</span> createIssue({
  team: <span class="str">"Core"</span>,
  title: <span class="str">"Ship SEP-3415 event relay"</span>,
  priority: <span class="num">1</span>,
});
<span class="c">// OAuth token never touches disk — proxied &amp; audited by mcpfs</span></pre>

        <pre class="stage-panel" data-stage-panel="events" hidden><span class="c"># 3-hop live SEP-3415 (io.modelcontextprotocol/events) delivery</span>
<span class="ok">1.</span> <span class="fn">mcp.clank.im</span>        <span class="d">POST signed EventOccurrence (mail.received)</span>
                        <span class="d">_meta["io.modelcontextprotocol/display"]:</span>
                        <span class="str">{ title: "You got mail!", icon: "mail" }</span>
<span class="ok">2.</span> <span class="fn">you.mcpfs.xyz</span>       <span class="d">verifies Standard Webhooks HMAC-SHA256</span>
                        <span class="d">dedups eventId · relays upstream.event</span>
<span class="ok">3.</span> <span class="fn">Cloud / CLI Agent</span>   <span class="d">wakes up automatically in &lt; 1s</span></pre>

        <div class="stage-foot">
          <span><strong>Zero local secrets</strong> · tokens stay encrypted on your account</span>
          <span>macOS · Linux · Cloud</span>
        </div>
      </div>
    </div>
  </section>

  <section class="works-with" aria-label="Works with your tools">
    <div class="container works-with-inner">
      <span class="works-with-label">WORKS WITH</span>
      <div class="works-with-viewport">
        <div class="works-with-track">
          ${renderMarqueeGroup(false)}
          ${renderMarqueeGroup(true)}
        </div>
      </div>
    </div>
  </section>

  <section class="band" id="how-it-works" aria-labelledby="how-heading">
    <div class="container">
      <div class="band-head">
        <h2 id="how-heading">One filesystem for every agent and every machine</h2>
        <p>Stop pasting API keys into five different editor configs and stuffing 200 tool schemas into every prompt. Connect once on <a class="inline-link" href="/auth/login">mcpfs.xyz</a> and every agent gets the same live, scoped workspace.</p>
      </div>

      <div class="guide-timeline">
        <article class="guide-step">
          <div class="guide-copy">
            <div class="guide-kicker"><span class="guide-num">01</span><span class="guide-tag">Connect</span></div>
            <h3>Connect 400+ MCP servers once — zero secrets on disk</h3>
            <p>Add any remote MCP server, built-in REST connector (Gmail, Calendar, Drive, Spotify, Wise, Slack), or replicated local MCP server. mcpfs handles OAuth 2.1, OAuth Client ID Metadata Documents (CIMD), token refresh, and encrypted storage automatically.</p>
            <ul class="guide-points">
              <li><strong>No local credentials:</strong> OAuth tokens and API keys never land in <code>.env</code> or <code>mcp.json</code> files.</li>
              <li><strong>Multi-account profiles:</strong> Connect personal and work Linear, GitHub, or Cloudflare accounts side by side.</li>
              <li><strong>Scoped sessions:</strong> Restrict any laptop or cloud agent to specific servers, skills, and workspaces.</li>
            </ul>
            <a class="guide-link" href="/auth/login">Browse the 400+ server catalog →</a>
          </div>
          <div class="guide-art">
            <figure class="panel is-tilted-left">
              <div class="chrome"><i></i><i></i><i></i><span>terminal — mcpfs setup &amp; sync</span></div>
              <pre><span class="p">$</span> <span class="cmd">mcpfs setup</span>
<span class="ok">✓</span> Signed in as <b>leo@mcpfs.xyz</b>
<span class="ok">✓</span> Mounted at <b>/Users/Shared/mcpfs</b>

<span class="p">$</span> <span class="cmd">mcpfs add linear https://mcp.linear.app/mcp</span>
<span class="p">$</span> <span class="cmd">mcpfs sync</span>
 <span class="ok">✓</span> cloudflare  <span class="d">— 48 tools</span>
 <span class="ok">✓</span> linear      <span class="d">— 152 tools</span>
 <span class="ok">✓</span> clankmail   <span class="d">— 42 tools (SEP-3415 events active)</span>
 <span class="ok">✓</span> stripe      <span class="d">— 15 tools</span>
<span class="ok">✓</span> Synced 4 servers in /Users/Shared/mcpfs</pre>
            </figure>
          </div>
        </article>

        <article class="guide-step is-reversed">
          <div class="guide-copy">
            <div class="guide-kicker"><span class="guide-num">02</span><span class="guide-tag">Code Mode</span></div>
            <h3>Import typed TypeScript instead of burning your context window</h3>
            <p>Loading hundreds of raw MCP JSON schemas into every prompt wastes tens of thousands of tokens and confuses tool selection. mcpfs projects every tool and MCP resource into clean TypeScript files plus a fast FTS5 + trigram fuzzy index.</p>
            <ul class="guide-points">
              <li><strong>Works with any coding agent:</strong> Claude Code, Codex, OpenCode, Pi, or plain scripts run tools with standard TypeScript imports.</li>
              <li><strong>Typo-tolerant search:</strong> <code>searchTools()</code> and hosted <code>search_tools</code> match camelCase, snake_case, stems, and typos.</li>
              <li><strong>Cloud Code Mode:</strong> Remote agents connect to <code>https://you.mcpfs.xyz/mcp</code> and execute multi-tool scripts in an isolated <code>run_code</code> sandbox.</li>
            </ul>
            <a class="guide-link" href="/setup.md">Read the agent setup guide →</a>
          </div>
          <div class="guide-art">
            <figure class="panel is-tilted-right">
              <div class="chrome"><i></i><i></i><i></i><span>agent — triage-errors.ts</span></div>
              <pre><span class="kw">import</span> { listIssues } <span class="kw">from</span> <span class="str">"/Users/Shared/mcpfs/servers/sentry/listIssues.ts"</span>;
<span class="kw">import</span> { createIssue } <span class="kw">from</span> <span class="str">"/Users/Shared/mcpfs/servers/linear/createIssue.ts"</span>;

<span class="kw">const</span> spikes = <span class="kw">await</span> listIssues({ query: <span class="str">"is:unresolved level:error"</span> });

<span class="kw">for</span> (<span class="kw">const</span> err <span class="kw">of</span> spikes.slice(<span class="num">0</span>, <span class="num">3</span>)) {
  <span class="kw">await</span> createIssue({
    team: <span class="str">"Infra"</span>,
    title: <span class="str">\`[Sentry] \${err.title}\`</span>,
    description: err.permalink,
  });
}
<span class="c">// Every call is audited in /activity with zero secrets exposed</span></pre>
            </figure>
          </div>
        </article>

        <article class="guide-step">
          <div class="guide-copy">
            <div class="guide-kicker"><span class="guide-num">03</span><span class="guide-tag">Skills &amp; Workspaces</span></div>
            <h3>Git-backed skills and multi-branch workspaces everywhere</h3>
            <p>Your <code>./skills/</code> and <code>./workspace/&lt;name&gt;/&lt;branch&gt;/</code> folders are real Git repositories synced seamlessly across every laptop, server, and cloud agent — with full commit history, instant rollback, and a browser editor.</p>
            <ul class="guide-points">
              <li><strong>One-click Git import &amp; export:</strong> Pull skills or repos from GitHub and GitLab, or clone them anywhere with scoped Git credentials.</li>
              <li><strong>Time-travel history:</strong> Inspect per-file commits for every skill and restore any previous version with one click.</li>
              <li><strong>Multi-branch worktrees:</strong> Let parallel agents work on separate branches of the same workspace without stepping on each other.</li>
            </ul>
            <a class="guide-link" href="/changelog/v0.12">Read how workspaces work →</a>
          </div>
          <div class="guide-art">
            <figure class="panel is-tilted-left">
              <div class="chrome"><i></i><i></i><i></i><span>terminal — skills &amp; git worktrees</span></div>
              <pre><span class="p">$</span> <span class="cmd">ls /Users/Shared/mcpfs/skills</span>
release-checklist/   incident-triage/   sql-style-guide/

<span class="p">$</span> <span class="cmd">git -C /Users/Shared/mcpfs/workspace/api/feat-events status -sb</span>
<span class="ok">## feat-events...origin/feat-events</span>
 M src/events.ts

<span class="c"># Edit locally, in the Web IDE, or from a cloud agent —</span>
<span class="c"># every commit syncs live across your mounted machines.</span></pre>
            </figure>
          </div>
        </article>

        <article class="guide-step is-reversed" id="events">
          <div class="guide-copy">
            <div class="guide-kicker"><span class="guide-num">04</span><span class="guide-tag">SEP-3415 Events</span></div>
            <h3>Wake agents automatically with real-time MCP Events</h3>
            <p>mcpfs implements both sides of <strong>SEP-3415</strong> (<code>io.modelcontextprotocol/events</code>): it auto-subscribes to upstream SEP-3415 servers on <code>mcpfs sync</code>, verifies Standard Webhooks signatures, and fans out signed events to cloud agents and local terminals.</p>
            <ul class="guide-points">
              <li><strong>Zero manual webhook wiring:</strong> Servers advertising <code>io.modelcontextprotocol/events</code> auto-verify via <code>/.well-known/mcp-webhook-receiver.json</code> and stay subscribed automatically.</li>
              <li><strong>Rich inline display badges:</strong> Preserves sanitized <code>_meta["io.modelcontextprotocol/display"]</code> badges from upstream servers and emits them on native account events.</li>
              <li><strong>Interactive elicitations:</strong> Bridges mid-tool-call human approvals cleanly to your CLI or web dashboard.</li>
            </ul>
            <a class="guide-link" href="/changelog/v0.17">Explore SEP-3415 in v0.17 →</a>
          </div>
          <div class="guide-art">
            <figure class="panel is-tilted-right">
              <div class="chrome"><i></i><i></i><i></i><span>terminal — mcpfs events watch</span></div>
              <pre><span class="p">$</span> <span class="cmd">mcpfs events watch</span>
<span class="d">01:54:03Z</span> <span class="ok">upstream.event</span>   <span class="fn">clankmail</span>  <span class="str">"You got mail!"</span> <span class="d">(leo@clank.im)</span>
<span class="d">01:54:04Z</span> <span class="warn">elicitation</span>      <span class="fn">clankmail</span>  <span class="str">"Approval requested"</span>
<span class="d">01:54:12Z</span> <span class="ok">server.changed</span>   <span class="fn">clankmail</span>  <span class="str">"Tools synced"</span> <span class="d">(42 tools)</span>
<span class="d">01:54:18Z</span> <span class="ok">resource.changed</span> <span class="fn">skills</span>     <span class="str">"Resource updated"</span> <span class="d">(triage/SKILL.md)</span></pre>
            </figure>
          </div>
        </article>
      </div>
    </div>
  </section>

  <section class="band band-tinted" id="compare" aria-labelledby="compare-heading">
    <div class="container">
      <div class="band-head">
        <h2 id="compare-heading">How mcpfs compares</h2>
        <p>Built to replace fragmented per-editor MCP configs, scattered <code>.env</code> files, and brittle polling scripts with one open, self-hostable filesystem.</p>
      </div>

      <div class="table-card">
        <table class="cmp-table">
          <thead>
            <tr>
              <th scope="col">Capability</th>
              <th scope="col" class="cmp-ours">mcpfs</th>
              <th scope="col">Raw MCP configs</th>
              <th scope="col">Scripts + <code>.env</code></th>
              <th scope="col">Cloud-only gateways</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <th scope="row">Context window efficiency</th>
              <td class="cmp-ours cmp-yes">✓ Typed TS + FTS5<span class="cmp-note">import only tools you call</span></td>
              <td class="cmp-no">— Full schema dump<span class="cmp-note">bloat on every turn</span></td>
              <td class="cmp-partial">◐ Manual glue</td>
              <td class="cmp-partial">◐ Proxy tools only</td>
            </tr>
            <tr>
              <th scope="row">Zero secrets on disk</th>
              <td class="cmp-ours cmp-yes">✓ Encrypted in cloud<span class="cmp-note">OAuth, CIMD &amp; API keys</span></td>
              <td class="cmp-no">— Plaintext JSON</td>
              <td class="cmp-no">— Local <code>.env</code> files</td>
              <td class="cmp-yes">✓ Managed</td>
            </tr>
            <tr>
              <th scope="row">Cross-machine Skills &amp; Git workspaces</th>
              <td class="cmp-ours cmp-yes">✓ Live Git worktrees<span class="cmp-note">history, restore &amp; Web IDE</span></td>
              <td class="cmp-no">— Per-machine copy</td>
              <td class="cmp-partial">◐ Manual git push</td>
              <td class="cmp-no">— Not mounted locally</td>
            </tr>
            <tr>
              <th scope="row">Real-time SEP-3415 MCP Events</th>
              <td class="cmp-ours cmp-yes">✓ Server + upstream relay<span class="cmp-note">Standard Webhooks + badges</span></td>
              <td class="cmp-no">— None</td>
              <td class="cmp-no">— Custom webhooks</td>
              <td class="cmp-partial">◐ Proprietary webhooks</td>
            </tr>
            <tr>
              <th scope="row">Per-session scoping &amp; audit log</th>
              <td class="cmp-ours cmp-yes">✓ Live per-device scopes<span class="cmp-note">servers, skills, workspaces</span></td>
              <td class="cmp-no">— All-or-nothing</td>
              <td class="cmp-no">— None</td>
              <td class="cmp-yes">✓ Org-level</td>
            </tr>
            <tr>
              <th scope="row">Open source &amp; self-hostable</th>
              <td class="cmp-ours cmp-yes">✓ MIT / single deploy<span class="cmp-note">own domain + Cloudflare Access</span></td>
              <td class="cmp-yes">✓ Local</td>
              <td class="cmp-yes">✓ Local</td>
              <td class="cmp-no">— Hosted SaaS lock-in</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  </section>
</main>

${renderSiteFooter()}
<div id="landing-toast" class="toast" role="status" aria-live="polite"></div>
</body>
</html>`;
}
