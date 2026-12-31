/**
 * Route dispatcher for /changelog and /changelog/:slug (e.g. /changelog/v0.13).
 *
 * Adding a future release (e.g. v0.14):
 *   1. Add src/changelog/posts/v0.14.ts.
 *   2. Prepend it to RELEASES below.
 * Index rows, /changelog/v0.14, /changelog/v0.14.0 -> 301, and prev/next pagination
 * are all derived automatically.
 */
import { V0_9 } from './posts/v0.9.ts';
import { V0_10 } from './posts/v0.10.ts';
import { V0_11 } from './posts/v0.11.ts';
import { V0_12 } from './posts/v0.12.ts';
import { V0_13 } from './posts/v0.13.ts';
import { V0_14 } from './posts/v0.14.ts';
import { V0_15 } from './posts/v0.15.ts';
import { V0_16 } from './posts/v0.16.ts';
import { V0_17 } from './posts/v0.17.ts';
import { V0_18 } from './posts/v0.18.ts';
import { changelogIndex, changelogNotFound, changelogPost } from './render.ts';
import type { ReleasePost } from './types.ts';

export const RELEASES: readonly ReleasePost[] = [V0_18, V0_17, V0_16, V0_15, V0_14, V0_13, V0_12, V0_11, V0_10, V0_9];

export interface ChangelogPage {
  readonly status: number;
  readonly html?: string;
  readonly redirect?: string;
}

export function resolveChangelog(pathname: string): ChangelogPage | null {
  if (pathname === '/changelog') {
    return { status: 200, html: changelogIndex(RELEASES) };
  }
  if (pathname === '/changelog/') {
    return { status: 301, redirect: '/changelog' };
  }
  if (!pathname.startsWith('/changelog/')) {
    return null;
  }
  const rest = pathname.slice('/changelog/'.length);
  if (rest.endsWith('/') && rest.length > 1) {
    return { status: 301, redirect: `/changelog/${rest.slice(0, -1)}` };
  }
  const idx = RELEASES.findIndex((r) => r.slug === rest);
  const post = idx !== -1 ? RELEASES[idx] : undefined;
  if (post) {
    const newer = idx > 0 ? RELEASES[idx - 1] : undefined;
    const older = idx + 1 < RELEASES.length ? RELEASES[idx + 1] : undefined;
    return { status: 200, html: changelogPost(post, older, newer) };
  }
  // Canonicalize tag/version aliases like /changelog/v0.13.0 or /changelog/0.13 -> /changelog/v0.13.
  const normalized = rest.replace(/^v/, '').replace(/\.0$/, '');
  const alias = RELEASES.find((r) => r.slug === `v${normalized}`);
  if (alias) {
    return { status: 301, redirect: `/changelog/${alias.slug}` };
  }
  return { status: 404, html: changelogNotFound(pathname) };
}
