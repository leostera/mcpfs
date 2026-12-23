/**
 * Permanent redirector from mcpfs.leostera.dev to mcpfs.xyz.
 * All documentation, landing pages, /changelog, /llms.txt, /install.sh,
 * /setup.md, and /privacy now live directly on https://mcpfs.xyz.
 */

export const CANONICAL_ORIGIN = 'https://mcpfs.xyz';

const REDIRECT_CACHE_CONTROL = 'public, max-age=3600';

export function handle(request: Request): Response {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method not allowed', {
      status: 405,
      headers: {
        allow: 'GET, HEAD',
        'x-content-type-options': 'nosniff',
      },
    });
  }
  const url = new URL(request.url);
  const destination = `${CANONICAL_ORIGIN}${url.pathname}${url.search}`;
  return new Response(null, {
    status: 301,
    headers: {
      location: destination,
      'cache-control': REDIRECT_CACHE_CONTROL,
      'x-content-type-options': 'nosniff',
    },
  });
}

export default {
  async fetch(request: Request): Promise<Response> {
    return handle(request);
  },
} satisfies ExportedHandler<Env>;
