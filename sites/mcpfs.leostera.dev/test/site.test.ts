import { describe, expect, test } from 'bun:test';
import { CANONICAL_ORIGIN, handle } from '../src/worker.ts';

describe('mcpfs.leostera.dev permanent redirect to mcpfs.xyz', () => {
  test('301-redirects root, changelog, install.sh, llms.txt, setup.md, and privacy with query strings preserved', () => {
    const cases = [
      ['https://mcpfs.leostera.dev/', `${CANONICAL_ORIGIN}/`],
      ['https://mcpfs.leostera.dev/changelog', `${CANONICAL_ORIGIN}/changelog`],
      ['https://mcpfs.leostera.dev/changelog/v0.17', `${CANONICAL_ORIGIN}/changelog/v0.17`],
      ['https://mcpfs.leostera.dev/install.sh', `${CANONICAL_ORIGIN}/install.sh`],
      ['https://mcpfs.leostera.dev/llms.txt', `${CANONICAL_ORIGIN}/llms.txt`],
      ['https://mcpfs.leostera.dev/setup.md', `${CANONICAL_ORIGIN}/setup.md`],
      ['https://mcpfs.leostera.dev/privacy?ref=footer', `${CANONICAL_ORIGIN}/privacy?ref=footer`],
    ] as const;

    for (const [from, expected] of cases) {
      const getRes = handle(new Request(from, { method: 'GET' }));
      expect(getRes.status).toBe(301);
      expect(getRes.headers.get('location')).toBe(expected);

      const headRes = handle(new Request(from, { method: 'HEAD' }));
      expect(headRes.status).toBe(301);
      expect(headRes.headers.get('location')).toBe(expected);
    }
  });

  test('rejects non-GET/HEAD methods with 405', () => {
    const res = handle(new Request('https://mcpfs.leostera.dev/', { method: 'POST' }));
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe('GET, HEAD');
  });
});
