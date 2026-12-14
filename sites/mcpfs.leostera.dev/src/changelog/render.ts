/**
 * HTML renderer for /changelog (index) and /changelog/:slug (editorial release posts).
 * Mirrors the clean editorial layout of spock.leostera.dev/changelog using mcpfs.leostera.dev tokens.
 */
import { esc } from '../html.ts';
import { APP_ORIGIN, AUTHOR_URL, NPM_URL, ORG_URL, ORIGIN, REPO_URL, SETUP_GUIDE_URL } from '../onboarding.ts';
import { paint } from '../sessions.ts';
import type { PostBlock, PostSection, ReleasePost } from './types.ts';

function renderInline(src: string): string {
  const tokenPattern = /`([^`]+)`|\*\*([^*]+)\*\*|\*([^*]+)\*|\[([^\]]+)\]\(([^)]+)\)/g;
  let out = '';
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

function renderCodeBlock(code: string, lang: 'ts' | 'terminal' | 'json', caption?: string): string {
  const isTerm = lang === 'terminal';
  const rendered = isTerm
    ? code
        .split('\n')
        .map((line) => {
          if (line.startsWith('$ ')) {
            return `<span class="p">$</span> <span class="cmd">${esc(line.slice(2))}</span>`;
          }
          if (line.startsWith('#')) {
            return `<span class="c">${esc(line)}</span>`;
          }
          return esc(line);
        })
        .join('\n')
    : paint(code);
  const label = lang === 'ts' ? 'TypeScript' : lang === 'json' ? 'JSON' : 'Terminal';
  return `<figure class="cl-code${isTerm ? ' cl-code-term' : ''}">
    <div class="cl-code-bar">
      <span class="cl-code-cap">${caption ? renderInline(caption) : ''}</span>
      <span class="cl-code-lang">${esc(label)}</span>
    </div>
    <pre><code>${rendered}</code></pre>
  </figure>`;
}

function renderBlock(block: PostBlock): string {
  switch (block.kind) {
    case 'p':
      return `<p class="cl-p">${renderInline(block.text)}</p>`;
    case 'bullets':
      return `<ul class="cl-items">
        ${block.items.map((item) => `<li>${renderInline(item)}</li>`).join('\n        ')}
      </ul>`;
    case 'code':
      return renderCodeBlock(block.code, block.lang, block.caption);
    case 'callout':
      return `<aside class="cl-callout">
        <p class="cl-callout-title">${esc(block.title)}</p>
        <p class="cl-callout-body">${renderInline(block.text)}</p>
      </aside>`;
    case 'links':
      return `<p class="cl-group-links">${block.items
        .map((l) => `<a class="cl-link" href="${esc(l.href)}">${esc(l.label)}</a>`)
        .join(' · ')}</p>`;
  }
}

function renderSection(sec: PostSection): string {
  return `<section class="cl-post-sec" id="${esc(sec.id)}" aria-labelledby="sec-${esc(sec.id)}">
    <h2 id="sec-${esc(sec.id)}">${esc(sec.heading)}</h2>
    ${sec.blocks.map(renderBlock).join('\n    ')}
  </section>`;
}

function renderShell(opts: {
  readonly title: string;
  readonly description: string;
  readonly ogUrl: string;
  readonly ogType?: 'website' | 'article';
  readonly body: string;
}): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#faf8f4" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#111413" media="(prefers-color-scheme: dark)">
<meta name="description" content="${esc(opts.description)}">
<meta property="og:title" content="${esc(opts.title)}">
<meta property="og:description" content="${esc(opts.description)}">
<meta property="og:type" content="${opts.ogType ?? 'website'}">
<meta property="og:url" content="${esc(opts.ogUrl)}">
<link rel="icon" type="image/svg+xml" href="/mcpfs.svg">
<link rel="stylesheet" href="/site.css">
<script type="module" src="/site.js"></script>
<title>${esc(opts.title)}</title>
</head>
<body>
<div class="page cl-page">
<header class="cl-head">
  <a class="cl-brand" href="/"><img src="/mcpfs.svg" width="22" height="22" alt=""><span>mcpfs</span></a>
  <nav class="cl-nav" aria-label="Site navigation">
    <a href="/">Home</a>
    <a href="/changelog" aria-current="page">Changelog</a>
    <a href="${APP_ORIGIN}/auth/login">Sign in</a>
    <a href="${REPO_URL}">GitHub</a>
  </nav>
</header>
<main class="cl-main">
${opts.body}
</main>
<footer>
  <p>made with &lt;3 by <a href="${AUTHOR_URL}">@leostera</a> at <a href="${ORG_URL}">@cloudflare</a></p>
  <p class="links"><a href="${REPO_URL}">GitHub</a><a href="${NPM_URL}">npm</a><a href="/changelog">Changelog</a><a href="${SETUP_GUIDE_URL}">setup.md</a><a href="/llms.txt">llms.txt</a><a href="/install.sh">install.sh</a><a href="/privacy">Privacy</a></p>
</footer>
</div>
</body>
</html>`;
}

export function changelogIndex(posts: readonly ReleasePost[]): string {
  const rows = posts
    .map(
      (p) => `<article class="cl-index-row" id="${esc(p.slug)}" aria-labelledby="idx-${esc(p.slug)}">
        <div class="cl-byline">
          <time datetime="${esc(p.date)}">${esc(p.dateLabel)}</time>
          <span class="cl-sep" aria-hidden="true">·</span>
          <span class="cl-version">${esc(p.tag)}</span>
        </div>
        <h2 id="idx-${esc(p.slug)}"><a href="/changelog/${esc(p.slug)}">${esc(p.title)}</a></h2>
        <p class="cl-summary">${esc(p.summary)}</p>
      </article>`,
    )
    .join('\n\n');

  return renderShell({
    title: 'Changelog — mcpfs',
    description: 'Release announcements for mcpfs.',
    ogUrl: `${ORIGIN}/changelog`,
    body: `<header class="cl-hero">
  <h1>Changelog</h1>
  <p class="cl-lede">Release announcements for mcpfs. Full commit history and binary archives live on <a class="cl-link" href="${REPO_URL}/releases">GitHub Releases</a>.</p>
</header>
<section class="cl-index-list" aria-label="Release posts">
${rows}
</section>`,
  });
}

export function changelogPost(
  post: ReleasePost,
  older: ReleasePost | undefined,
  newer: ReleasePost | undefined,
): string {
  const introHtml = post.intro.map((p) => `<p class="cl-p">${renderInline(p)}</p>`).join('\n  ');

  const installHtml = post.installCmd
    ? `<div class="cl-upgrade">
    <code><span class="p">$</span> ${esc(post.installCmd)}</code>
    <button type="button" class="cl-copy-btn" data-copy="${esc(post.installCmd)}" data-toast="Copied upgrade command">copy</button>
    <span class="copy-toast" role="status" hidden></span>
  </div>`
    : '';

  const releaseNotesLine = post.prevTag
    ? `<p class="cl-p">You can also read the full commit list in the <a class="cl-link" href="${REPO_URL}/compare/${esc(post.prevTag)}...${esc(post.tag)}">${esc(post.tag)} diff</a> or download prebuilt binaries from the <a class="cl-link" href="${REPO_URL}/releases/tag/${esc(post.tag)}">GitHub release</a>.</p>`
    : '';

  const toc =
    post.sections.length > 1
      ? `<section class="cl-toc" aria-labelledby="toc-heading">
    <h2 id="toc-heading">What’s in ${esc(post.version)}</h2>
    <ul>
      ${post.sections.map((s) => `<li><a class="cl-link" href="#${esc(s.id)}">${esc(s.heading)}</a></li>`).join('\n      ')}
    </ul>
  </section>`
      : '';

  const pagerItems = [
    newer
      ? `<a class="cl-pager-link" href="/changelog/${esc(newer.slug)}"><span class="cl-pager-dir">← Newer</span><span class="cl-pager-title">${esc(newer.tag)} · ${esc(newer.title)}</span></a>`
      : '<span></span>',
    older
      ? `<a class="cl-pager-link cl-pager-next" href="/changelog/${esc(older.slug)}"><span class="cl-pager-dir">Older →</span><span class="cl-pager-title">${esc(older.tag)} · ${esc(older.title)}</span></a>`
      : '<span></span>',
  ].join('\n    ');

  const pager = newer || older ? `<nav class="cl-pager" aria-label="Release navigation">\n    ${pagerItems}\n  </nav>` : '';

  return renderShell({
    title: `${post.title} — mcpfs`,
    description: post.summary,
    ogType: 'article',
    ogUrl: `${ORIGIN}/changelog/${post.slug}`,
    body: `<article class="cl-post" aria-labelledby="post-title">
  <header class="cl-hero cl-hero-post">
    <p class="cl-back"><a class="cl-link" href="/changelog">← All releases</a></p>
    <div class="cl-byline">
      <time datetime="${esc(post.date)}">${esc(post.dateLabel)}</time>
      <span class="cl-sep" aria-hidden="true">·</span>
      <span class="cl-version">mcpfs ${esc(post.version)}</span>
    </div>
    <h1 id="post-title">${esc(post.title)}</h1>
  </header>

  <div class="cl-post-content">
    ${introHtml}
    ${installHtml}
    ${releaseNotesLine}
    ${toc}
    <div class="cl-post-body">
      ${post.sections.map(renderSection).join('\n\n      ')}
    </div>
    ${pager}
  </div>
</article>`,
  });
}

export function changelogNotFound(pathname: string): string {
  return renderShell({
    title: 'Release not found — mcpfs',
    description: 'That mcpfs release post does not exist.',
    ogUrl: `${ORIGIN}${pathname}`,
    body: `<header class="cl-hero">
  <h1>Release not found</h1>
  <p class="cl-lede">There is no release post at <code>${esc(pathname)}</code>. Browse published releases on the <a class="cl-link" href="/changelog">changelog</a>.</p>
</header>`,
  });
}
