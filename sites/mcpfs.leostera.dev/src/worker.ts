/**
 * The mcpfs website at mcpfs.leostera.dev: the landing page, /llms.txt (text version of the
 * site), /setup.md (agent setup instructions), and static assets.
 */
import { trackSiteView, type SiteAnalyticsDataset } from './analytics.ts';
import { resolveChangelog } from './changelog/index.ts';
import { landing } from './landing.ts';
import { llmsTxt, SETUP_GUIDE_URL } from './onboarding.ts';
import { privacyPage } from './privacy.ts';

const HTML_HEADERS: Record<string, string> = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'public, max-age=300',
  'content-security-policy':
    "default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
};

const TEXT_HEADERS: Record<string, string> = {
  'content-type': 'text/plain; charset=utf-8',
  'cache-control': 'public, max-age=300',
  'x-content-type-options': 'nosniff',
};

const REDIRECT_HEADERS: Record<string, string> = {
  location: SETUP_GUIDE_URL,
  'cache-control': 'public, max-age=300',
  'x-content-type-options': 'nosniff',
};

interface PageSpec {
  readonly body: () => string;
  readonly headers: Record<string, string>;
}

const PAGES: Record<string, PageSpec> = {
  '/': { body: landing, headers: HTML_HEADERS },
  '/privacy': { body: privacyPage, headers: HTML_HEADERS },
  '/llms.txt': { body: () => llmsTxt, headers: TEXT_HEADERS },
};

/** Route worker-rendered pages; returns null so static assets handle everything else. */
export function handle(request: Request): Response | null {
  const { pathname } = new URL(request.url);
  if (pathname === '/setup.md') {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method not allowed', { status: 405, headers: { allow: 'GET, HEAD' } });
    }
    return new Response(null, { status: 301, headers: REDIRECT_HEADERS });
  }
  const changelog = resolveChangelog(pathname);
  if (changelog) {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method not allowed', { status: 405, headers: { allow: 'GET, HEAD' } });
    }
    if (changelog.redirect) {
      return new Response(null, {
        status: changelog.status,
        headers: {
          location: changelog.redirect,
          'cache-control': 'public, max-age=300',
          'x-content-type-options': 'nosniff',
        },
      });
    }
    return new Response(request.method === 'HEAD' ? null : (changelog.html ?? ''), {
      status: changelog.status,
      headers: HTML_HEADERS,
    });
  }
  const page = PAGES[pathname];
  if (!page) return null;
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method not allowed', { status: 405, headers: { allow: 'GET, HEAD' } });
  }
  return new Response(request.method === 'HEAD' ? null : page.body(), { headers: page.headers });
}

function extractSiteAnalytics(env: unknown): SiteAnalyticsDataset | undefined {
  if (typeof env !== 'object' || env === null || !('ANALYTICS' in env)) {
    return undefined;
  }
  const candidate = env.ANALYTICS;
  if (
    typeof candidate === 'object' &&
    candidate !== null &&
    'writeDataPoint' in candidate &&
    typeof candidate.writeDataPoint === 'function'
  ) {
    const writeFn = candidate.writeDataPoint;
    return {
      writeDataPoint(event) {
        Reflect.apply(writeFn, candidate, [event]);
      },
    };
  }
  return undefined;
}

export default {
  async fetch(request, env): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (request.method === 'GET') {
      if (
        pathname === '/' ||
        pathname === '/privacy' ||
        pathname === '/changelog' ||
        pathname === '/llms.txt' ||
        pathname === '/setup.md' ||
        pathname === '/install.sh'
      ) {
        trackSiteView(extractSiteAnalytics(env), pathname);
      } else if (pathname.startsWith('/changelog/')) {
        trackSiteView(extractSiteAnalytics(env), '/changelog/:slug');
      }
    }
    return handle(request) ?? env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
