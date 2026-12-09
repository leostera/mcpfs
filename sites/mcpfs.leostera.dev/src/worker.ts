/**
 * The mcpfs website at mcpfs.xyz (and mcpfs.leostera.dev): the landing page, /llms.txt (text
 * version of the site), /setup.md (agent setup instructions), static assets, and /api/* + /auth/*
 * proxy to the mcpfs backend Worker.
 */
import { landing } from './landing.ts';
import { llmsTxt, setupMd } from './onboarding.ts';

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

const MARKDOWN_HEADERS: Record<string, string> = {
  'content-type': 'text/markdown; charset=utf-8',
  'cache-control': 'public, max-age=300',
  'x-content-type-options': 'nosniff',
};

interface PageSpec {
  readonly body: () => string;
  readonly headers: Record<string, string>;
}

const PAGES: Record<string, PageSpec> = {
  '/': { body: landing, headers: HTML_HEADERS },
  '/llms.txt': { body: () => llmsTxt, headers: TEXT_HEADERS },
  '/setup.md': { body: () => setupMd, headers: MARKDOWN_HEADERS },
};

/** Returns true when the request should be forwarded to the mcpfs backend Worker. */
export function isApiPath(pathname: string): boolean {
  return (
    pathname === '/api' ||
    pathname.startsWith('/api/') ||
    pathname === '/auth' ||
    pathname.startsWith('/auth/')
  );
}

/** Route worker-rendered pages; returns null so static assets handle everything else. */
export function handle(request: Request): Response | null {
  const { pathname } = new URL(request.url);
  const page = PAGES[pathname];
  if (!page) return null;
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method not allowed', { status: 405, headers: { allow: 'GET, HEAD' } });
  }
  return new Response(request.method === 'HEAD' ? null : page.body(), { headers: page.headers });
}

export interface Fetchable {
  fetch(request: Request): Promise<Response>;
}

export interface SiteEnv {
  readonly API: Fetchable;
  readonly ASSETS: Fetchable;
}

/** Route all requests: proxy /api/* and /auth/* to API, serve site pages, or fall back to ASSETS. */
export async function route(request: Request, env: SiteEnv): Promise<Response> {
  const { pathname } = new URL(request.url);
  if (isApiPath(pathname)) {
    return env.API.fetch(request);
  }
  return handle(request) ?? env.ASSETS.fetch(request);
}

export default {
  async fetch(request, env): Promise<Response> {
    return route(request, env);
  },
} satisfies ExportedHandler<Env>;
