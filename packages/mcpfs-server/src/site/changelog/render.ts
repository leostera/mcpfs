import { esc, paintCode } from "../html.js";
import { renderSiteFooter, renderSiteHeader } from "../landing.js";
import { REPO_URL, SITE_ORIGIN } from "../llms.js";
import type { PostBlock, PostSection, ReleasePost } from "./types.js";

function renderInline(src: string): string {
  const tokenPattern = /`([^`]+)`|\*\*([^*]+)\*\*|\*([^*]+)\*|\[([^\]]+)\]\(([^)]+)\)/g;
  let out = "";
  let last = 0;
  for (const match of src.matchAll(tokenPattern)) {
    const start = match.index ?? 0;
    if (start > last) out += esc(src.slice(last, start));
    if (match[1] !== undefined) {
      out += `<code>${esc(match[1])}</code>`;
    } else if (match[2] !== undefined) {
      out += `<strong>${esc(match[2])}</strong>`;
    } else if (match[3] !== undefined) {
      out += `<em>${esc(match[3])}</em>`;
    } else if (match[4] !== undefined && match[5] !== undefined) {
      out += `<a class="cl-link" href="${esc(match[5])}">${esc(match[4])}</a>`;
    }
    last = start + match[0].length;
  }
  if (last < src.length) out += esc(src.slice(last));
  return out;
}

function renderCodeBlock(code: string, lang: string, caption?: string): string {
  const isTerm = lang === "terminal" || lang === "sh";
  const rendered = isTerm
    ? code
        .split("\n")
        .map((line) => {
          if (line.startsWith("$ ")) {
            return `<span class="p">$</span> <span class="cmd">${esc(line.slice(2))}</span>`;
          }
          if (line.startsWith("#")) {
            return `<span class="c">${esc(line)}</span>`;
          }
          return esc(line);
        })
        .join("\n")
    : paintCode(code);
  const label = lang === "ts" ? "TypeScript" : lang === "json" ? "JSON" : "Terminal";
  return `<figure class="cl-code">
    <div class="cl-code-bar">
      <span>${caption ? renderInline(caption) : ""}</span>
      <span>${esc(label)}</span>
    </div>
    <pre><code>${rendered}</code></pre>
  </figure>`;
}

function renderBlock(block: PostBlock): string {
  switch (block.kind) {
    case "p":
      return `<p class="cl-p">${renderInline(block.text)}</p>`;
    case "bullets":
      return `<ul class="cl-items">\n      ${block.items.map((item) => `<li>${renderInline(item)}</li>`).join("\n      ")}\n    </ul>`;
    case "code":
      return renderCodeBlock(block.code, block.lang, block.caption);
    case "callout":
      return `<aside class="cl-callout">
      <p class="cl-callout-title">${esc(block.title)}</p>
      <p class="cl-callout-body">${renderInline(block.text)}</p>
    </aside>`;
    case "links":
      return `<p class="cl-p">${block.items
        .map((l) => `<a class="cl-link" href="${esc(l.href)}">${esc(l.label)}</a>`)
        .join(" · ")}</p>`;
  }
}

function renderSection(sec: PostSection): string {
  return `<section class="cl-post-sec" id="${esc(sec.id)}" aria-labelledby="sec-${esc(sec.id)}">
    <h2 id="sec-${esc(sec.id)}">${esc(sec.heading)}</h2>
    ${sec.blocks.map(renderBlock).join("\n    ")}
  </section>`;
}

function renderChangelogShell(opts: {
  readonly title: string;
  readonly description: string;
  readonly ogUrl: string;
  readonly ogType?: "website" | "article";
  readonly body: string;
}): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#faf8f4" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#0e1211" media="(prefers-color-scheme: dark)">
<meta name="description" content="${esc(opts.description)}">
<meta property="og:title" content="${esc(opts.title)}">
<meta property="og:description" content="${esc(opts.description)}">
<meta property="og:type" content="${opts.ogType ?? "website"}">
<meta property="og:url" content="${esc(opts.ogUrl)}">
<link rel="icon" type="image/svg+xml" href="/mcpfs.svg">
<link rel="preload" href="/fonts/bricolage.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="/landing.css">
<script src="/landing.js" defer></script>
<title>${esc(opts.title)}</title>
</head>
<body>
${renderSiteHeader("changelog")}
<main class="container cl-main">
${opts.body}
</main>
${renderSiteFooter()}
<div id="landing-toast" class="toast" role="status" aria-live="polite"></div>
</body>
</html>`;
}

export function renderChangelogIndex(releases: readonly ReleasePost[]): string {
  const rows = releases
    .map(
      (post) => `<article class="cl-index-row" id="${esc(post.slug)}" aria-labelledby="idx-${esc(post.slug)}">
    <div class="cl-byline">
      <time datetime="${esc(post.date)}">${esc(post.dateLabel)}</time>
      <span aria-hidden="true">·</span>
      <span class="cl-version">${esc(post.tag)}</span>
    </div>
    <h2 id="idx-${esc(post.slug)}"><a href="/changelog/${esc(post.slug)}">${esc(post.title)}</a></h2>
    <p class="cl-summary">${esc(post.summary)}</p>
  </article>`,
    )
    .join("\n");

  const body = `<header class="cl-hero">
  <h1>Changelog</h1>
  <p class="cl-lede">Release announcements for mcpfs. Full commit history and binary archives live on <a class="cl-link" href="${REPO_URL}/releases">GitHub Releases</a>.</p>
</header>
<section class="cl-index-list" aria-label="Release posts">
${rows}
</section>`;

  return renderChangelogShell({
    title: "Changelog — mcpfs",
    description: "Release announcements for mcpfs.",
    ogUrl: `${SITE_ORIGIN}/changelog`,
    body,
  });
}

export function renderChangelogPost(
  post: ReleasePost,
  newer: ReleasePost | null,
  older: ReleasePost | null,
): string {
  const introHtml = post.intro.map((p) => `<p class="cl-p">${renderInline(p)}</p>`).join("\n  ");
  const installHtml = post.installCmd
    ? `<div class="install-pill" style="margin-top:14px"><code><span class="prompt">$</span> ${esc(post.installCmd)}</code><button class="copy-mini" type="button" data-copy="${esc(post.installCmd)}" data-toast="Upgrade command copied">Copy</button></div>`
    : "";
  const sectionsHtml = post.sections.map(renderSection).join("\n");
  const pagerHtml = `<nav class="cl-pager" aria-label="Release navigation">
    <span>${newer ? `<a class="cl-link" href="/changelog/${esc(newer.slug)}">← ${esc(newer.tag)}: ${esc(newer.title)}</a>` : ""}</span>
    <span>${older ? `<a class="cl-link" href="/changelog/${esc(older.slug)}">${esc(older.tag)}: ${esc(older.title)} →</a>` : ""}</span>
  </nav>`;

  const body = `<a class="cl-back" href="/changelog">← All releases</a>
<article>
  <header class="cl-post-head">
    <div class="cl-byline">
      <time datetime="${esc(post.date)}">${esc(post.dateLabel)}</time>
      <span aria-hidden="true">·</span>
      <span class="cl-version">${esc(post.tag)}</span>
      <span aria-hidden="true">·</span>
      <a class="cl-link" href="${REPO_URL}/releases/tag/${esc(post.tag)}">GitHub Release</a>
    </div>
    <h1>${esc(post.title)}</h1>
  </header>
  ${introHtml}
  ${installHtml}
  ${sectionsHtml}
</article>
${pagerHtml}`;

  return renderChangelogShell({
    title: `${post.tag}: ${post.title} — mcpfs`,
    description: post.summary,
    ogUrl: `${SITE_ORIGIN}/changelog/${post.slug}`,
    ogType: "article",
    body,
  });
}

export function renderChangelogNotFound(): string {
  return renderChangelogShell({
    title: "Release not found — mcpfs",
    description: "Release post not found.",
    ogUrl: `${SITE_ORIGIN}/changelog`,
    body: `<header class="cl-hero">
  <h1>Release not found</h1>
  <p class="cl-lede">That release note does not exist. <a class="cl-link" href="/changelog">View all mcpfs releases →</a></p>
</header>`,
  });
}
