import { Hono } from "hono";
import { resolveChangelogPage } from "../site/changelog/index.js";
import { INSTALL_SH } from "../site/install-script.js";
import { renderLandingHtml } from "../site/landing.js";
import { LLMS_TXT } from "../site/llms.js";
import type { McpfsAppEnv } from "./context.js";

const SITE_HTML_CSP =
  "default-src 'none'; style-src 'self' 'unsafe-inline'; script-src 'self'; img-src 'self' https://cdn.mcpfs.xyz; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

function htmlHeaders(extra?: Record<string, string>): Record<string, string> {
  return {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "public, max-age=300",
    "Content-Security-Policy": SITE_HTML_CSP,
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    ...(extra ?? {}),
  };
}

export function renderLandingResponse(request: Request): Response {
  const isHead = request.method === "HEAD";
  return new Response(isHead ? null : renderLandingHtml(), {
    status: 200,
    headers: htmlHeaders({ Vary: "Accept" }),
  });
}

export function createSiteRoutes(): Hono<McpfsAppEnv> {
  const app = new Hono<McpfsAppEnv>();

  const serveChangelog = (c: { req: { raw: Request }; get: (k: "reqUrl") => URL }): Response => {
    const url = c.get("reqUrl");
    const resolved = resolveChangelogPage(url.pathname);
    if (!resolved) {
      return new Response("Not found", { status: 404 });
    }
    if (resolved.redirect) {
      return new Response(null, {
        status: resolved.status,
        headers: {
          Location: resolved.redirect,
          "Cache-Control": "public, max-age=300",
          "X-Content-Type-Options": "nosniff",
        },
      });
    }
    const isHead = c.req.raw.method === "HEAD";
    return new Response(isHead ? null : (resolved.html ?? ""), {
      status: resolved.status,
      headers: htmlHeaders(),
    });
  };

  app.on(["GET", "HEAD"], "/changelog", (c) => serveChangelog(c));
  app.on(["GET", "HEAD"], "/changelog/", (c) => serveChangelog(c));
  app.on(["GET", "HEAD"], "/changelog/*", (c) => serveChangelog(c));

  app.on(["GET", "HEAD"], "/llms.txt", (c) => {
    const isHead = c.req.raw.method === "HEAD";
    return new Response(isHead ? null : LLMS_TXT, {
      status: 200,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "public, max-age=300",
        "X-Content-Type-Options": "nosniff",
      },
    });
  });

  app.on(["GET", "HEAD"], "/install.sh", (c) => {
    const isHead = c.req.raw.method === "HEAD";
    return new Response(isHead ? null : INSTALL_SH, {
      status: 200,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "public, max-age=300",
        "X-Content-Type-Options": "nosniff",
      },
    });
  });

  return app;
}
