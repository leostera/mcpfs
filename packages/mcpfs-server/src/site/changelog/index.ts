import { renderChangelogIndex, renderChangelogNotFound, renderChangelogPost } from "./render.js";
import { V0_9 } from "./posts/v0.9.js";
import { V0_10 } from "./posts/v0.10.js";
import { V0_11 } from "./posts/v0.11.js";
import { V0_12 } from "./posts/v0.12.js";
import { V0_13 } from "./posts/v0.13.js";
import { V0_14 } from "./posts/v0.14.js";
import { V0_15 } from "./posts/v0.15.js";
import { V0_16 } from "./posts/v0.16.js";
import { V0_17 } from "./posts/v0.17.js";
import { V0_18 } from "./posts/v0.18.js";
import type { ReleasePost } from "./types.js";

export const RELEASES: readonly ReleasePost[] = [
  V0_18,
  V0_17,
  V0_16,
  V0_15,
  V0_14,
  V0_13,
  V0_12,
  V0_11,
  V0_10,
  V0_9,
];

export interface ChangelogResolution {
  readonly status: number;
  readonly html?: string;
  readonly redirect?: string;
}

export function resolveChangelogPage(pathname: string): ChangelogResolution | null {
  if (pathname === "/changelog") {
    return { status: 200, html: renderChangelogIndex(RELEASES) };
  }
  if (pathname === "/changelog/") {
    return { status: 301, redirect: "/changelog" };
  }
  if (!pathname.startsWith("/changelog/")) {
    return null;
  }
  const rest = pathname.slice("/changelog/".length);
  if (rest.endsWith("/") && rest.length > 1) {
    return { status: 301, redirect: `/changelog/${rest.replace(/\/+$/, "")}` };
  }
  const byTag = RELEASES.find((r) => r.tag === rest || r.version === rest);
  if (byTag && byTag.slug !== rest) {
    return { status: 301, redirect: `/changelog/${byTag.slug}` };
  }
  const idx = RELEASES.findIndex((r) => r.slug === rest);
  if (idx < 0) {
    return { status: 404, html: renderChangelogNotFound() };
  }
  const post = RELEASES[idx];
  if (!post) {
    return { status: 404, html: renderChangelogNotFound() };
  }
  return {
    status: 200,
    html: renderChangelogPost(post, RELEASES[idx - 1] ?? null, RELEASES[idx + 1] ?? null),
  };
}
