import { describe, expect, it } from "vitest";
import { RELEASES, resolveChangelogPage } from "../../src/site/changelog/index.js";
import { renderLandingHtml } from "../../src/site/landing.js";
import { LLMS_TXT } from "../../src/site/llms.js";

const INTERNAL_JARGON = [
  "Durable Object",
  "Durable Objects",
  "AccountDO",
  "IdentityDO",
  "SQLite",
  "workerd",
];

describe("mcpfs.xyz public landing page & migrated docs", () => {
  it("renders redesigned editorial landing page with zero internal infra jargon", () => {
    const html = renderLandingHtml();
    expect(html).toContain("mcpfs is a");
    expect(html).toContain("Onboard your agent");
    expect(html).toContain("https://mcpfs.xyz/install.sh");
    expect(html).toContain("/landing.css");
    expect(html).toContain("/landing.js");
    expect(html).toContain("/changelog/v0.17");
    expect(html).toContain("SEP-3415");
    expect(html).toContain("WORKS WITH");
    expect(html).toContain("How mcpfs compares");

    for (const term of INTERNAL_JARGON) {
      expect(html).not.toContain(term);
      expect(LLMS_TXT).not.toContain(term);
    }
  });

  it("resolves changelog index, individual releases, redirects, and 404s", () => {
    expect(RELEASES.length).toBeGreaterThanOrEqual(9);
    const index = resolveChangelogPage("/changelog");
    expect(index?.status).toBe(200);
    expect(index?.html).toContain("v0.17.0");

    const slash = resolveChangelogPage("/changelog/");
    expect(slash).toEqual({ status: 301, redirect: "/changelog" });

    const byTag = resolveChangelogPage("/changelog/v0.17.0");
    expect(byTag).toEqual({ status: 301, redirect: "/changelog/v0.17" });

    const post = resolveChangelogPage("/changelog/v0.17");
    expect(post?.status).toBe(200);
    expect(post?.html).toContain("SEP-3415");
    expect(post?.html).not.toContain("mcpfs.leostera.dev");

    const missing = resolveChangelogPage("/changelog/v99.99");
    expect(missing?.status).toBe(404);
  });
});
