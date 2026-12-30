#!/usr/bin/env node
// Local-only real-browser audit. Starts the client-only Vite server; all APIs are fixtures.
// Run: pnpm install --frozen-lockfile && pnpm exec playwright install chromium
//      node scripts/responsive-ui-audit.mjs [artifact-directory]
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { app, fixtureResponse, googleTargets, historicalCommit, longName, sharedDetailFixture } from "./fixtures/responsive-ui.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const appRoot = process.env.AUDIT_APP_ROOT ? resolve(process.env.AUDIT_APP_ROOT) : root;
const appRevision = execFileSync("git", ["-C", appRoot, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const webRoot = resolve(appRoot, "packages/mcpfs-server");
const integrated = (await readFile(resolve(webRoot, "web/pages/McpServersPage.tsx"), "utf8")).includes("server-detail-page");
// Apply uncommitted shared CSS without modifying the read-only integrated checkout.
const styleOverride = process.env.AUDIT_STYLE_OVERRIDE
  ? await readFile(resolve(process.env.AUDIT_STYLE_OVERRIDE), "utf8") : null;
const requireWeb = createRequire(resolve(webRoot, "package.json"));
const { createServer } = await import(requireWeb.resolve("vite"));
const output = process.argv[2] ? resolve(process.argv[2]) : await mkdtemp(resolve(tmpdir(), "mcpfs-responsive-"));
await mkdir(output, { recursive: true });
const widths = process.env.AUDIT_WIDTHS?.split(",").map(Number) ?? [320, 360, 390, 430, 768, 1024, 1280];
const themes = ["light", "dark"];
const height = Number(process.env.AUDIT_HEIGHT ?? 900);
const touch = process.env.AUDIT_TOUCH === "1";
const routes = ["/mcp_servers", "/oauth_apps", "/skills", "/workspaces", "/access", "/activity",
  "/activity/fixture-call", "/settings", "/skills/import", "/workspaces/import", `/w/${longName}`,
  ...(integrated ? ["/oauth_apps/fixture-app", "/mcp_servers/fixture", "/mcp_servers/server%3Afixture-custom",
    "/skills/fixture%2FSKILL.md", "/skills/fixture%2FSKILL.md?file=fixture%2Fnotes.md",
    `/skills/fixture%2FSKILL.md?at=${historicalCommit}`, `/w/${longName}?file=README.md`] : [])];
const issues = [];
const measurements = [];
const unexpected = new Set();
const mutations = [];
const keyboardFocus = [];
let browser;
let completedContexts = 0;
const server = await createServer({
  // Keep simultaneous audit shards from replacing one another's optimized dependencies.
  cacheDir: resolve(output, "vite-cache"),
  root: webRoot, configFile: resolve(webRoot, "vite.web.config.ts"),
  server: { host: "127.0.0.1", port: 5173, strictPort: false, open: false, hmr: false },
});

function record(condition, message) {
  if (!condition) issues.push(message);
}

async function measure(page, label, width, theme) {
  await page.waitForFunction(() => !document.querySelector(
    '.dialog-content[data-starting-style], .drawer-content[data-starting-style], .menu-content[data-starting-style]',
  ));
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  // Playwright settles finite transitions before capture. Measure the captured state, not
  // the SDK's mount frame (where a drawer deliberately starts outside the viewport).
  await page.screenshot({ path: resolve(output, `${theme}-${width}-${label}.png`), fullPage: true, animations: "disabled" });
  if (label.includes("toast")) await page.screenshot({
    path: resolve(output, `${theme}-${width}-${label}-viewport.png`), animations: "disabled",
  });
  const result = await page.evaluate(() => {
    const visible = (element) => element.getClientRects().length && getComputedStyle(element).visibility !== "hidden";
    const rect = (element) => {
      const box = element.getBoundingClientRect();
      return { x: box.x, y: box.y, width: box.width, height: box.height, right: box.right, bottom: box.bottom };
    };
    const smallTargets = [...document.querySelectorAll("button, [role=menuitem], [role=tab], .nav-link, .detail-back, .entity-summary, .entity-row, .server-list-row, .repo-file-btn, .oauth-clear-secret-toggle")]
      .filter((element) => visible(element) && !element.closest("[aria-hidden=true], [inert]"))
      .filter((element) => { const r = rect(element); return r.right > 0 && r.x < innerWidth && r.bottom > 0 && r.y < innerHeight; })
      .map((element) => ({ tag: element.tagName, class: element.className, text: element.textContent?.trim().slice(0, 50), ...rect(element) }))
      .filter((box) => box.width < 43.5 || box.height < 43.5);
    const overlay = document.querySelector(".dialog-content, .drawer-content, .menu-content");
    const sidebar = document.querySelector(".apps-layout > .apps-sidebar");
    const catalog = document.querySelector(".apps-layout > .apps-main");
    const categoryRail = sidebar?.querySelector(".cat-list");
    const mobileCategoryGap = innerWidth <= 780 && sidebar && catalog && categoryRail &&
      visible(sidebar) && visible(catalog) && visible(categoryRail)
      ? rect(catalog).y - rect(sidebar).bottom : null;
    const toolbar = document.querySelector(".ide-toolbar-left");
    const back = document.querySelector(".ide-back-link");
    const clippedContent = [];
    const entityParts = document.querySelectorAll(".entity-summary *, .entity-row *, .server-list-row *, .oauth-connection-row *, .server-detail-body *, .skill-detail-head *, .dialog-content button, .dialog-content dt, .dialog-content dd, .dialog-title, .toast");
    for (const element of entityParts) {
      if (!visible(element) || element instanceof SVGElement) continue;
      const bounds = rect(element);
      if (!bounds.width || !bounds.height) continue;
      let ancestor = element.parentElement;
      while (ancestor && ancestor !== document.body) {
        if (["hidden", "clip"].includes(getComputedStyle(ancestor).overflowX)) {
          const clip = rect(ancestor);
          if (bounds.x < clip.x - 1 || bounds.right > clip.right + 1) {
            clippedContent.push({ class: element.className, clip: ancestor.className, bounds });
            break;
          }
        }
        ancestor = ancestor.parentElement;
      }
      // Ellipsis is intentional only on explicit summary/file labels. Action text must fit its hitbox.
      if (getComputedStyle(element).textOverflow === "ellipsis") continue;
      for (const node of element.childNodes) {
        if (node.nodeType !== Node.TEXT_NODE || !node.textContent.trim()) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        if ([...range.getClientRects()].some((line) => line.left < bounds.x - 1 || line.right > bounds.right + 1)) {
          clippedContent.push({ class: element.className, text: node.textContent.trim().slice(0, 40), bounds });
        }
      }
    }
    const identity = document.querySelector(".detail-page .oauth-app-identity");
    const naturalIdentityHeight = !identity || rect(identity).height <= Math.max(
      ...[...identity.children].filter(visible).map((child) => rect(child).height), 0,
    ) + 1;
    const toast = document.querySelector(".toast");
    const toastBounds = toast ? rect(toast) : null;
    const header = document.querySelector(".topbar");
    const headerBounds = header ? rect(header) : null;
    const toastInHeader = Boolean(toast?.closest(".topbar"));
    const toastControlOverlaps = toastBounds ? [...document.querySelectorAll("button, input, select, textarea, a")]
      .filter((element) => visible(element) && !element.closest("[inert], [aria-hidden=true]"))
      // Portaled dialogs/drawers paint above the header status row, not beneath it.
      .filter((element) => !(toast.closest(".topbar") && element.closest(".dialog-content, .drawer-content")))
      .filter((element) => {
        const b = rect(element);
        // The opaque sticky header already occludes this part of scrolled page content.
        // Only compare the control's exposed portion; a floating bottom toast still fails.
        const visibleTop = element.closest("main") ? Math.max(b.y, headerBounds?.bottom ?? 0) : b.y;
        return b.bottom > visibleTop && b.x < toastBounds.right && b.right > toastBounds.x &&
          visibleTop < toastBounds.bottom && b.bottom > toastBounds.y;
      })
      .map((element) => ({ class: element.className, text: element.textContent?.trim().slice(0, 40) })) : [];
    return {
      clippedContent,
      naturalIdentityHeight,
      mobileCategoryGap,
      unstyledServerRows: [...document.querySelectorAll("a.server-list-row")].some((row) => getComputedStyle(row).display !== "grid"),
      toast: toastBounds,
      toastInHeader,
      toastPosition: toast ? getComputedStyle(toast).position : null,
      toastPointerEvents: toast ? getComputedStyle(toast).pointerEvents : null,
      toastControlOverlaps,
      ideToolbar: toolbar ? {
        bounds: rect(toolbar),
        items: [...toolbar.children].filter(visible).map((element) => ({ class: element.className, ...rect(element) })),
        back: back ? rect(back) : null,
        backText: back?.querySelector("span") ? rect(back.querySelector("span")) : null,
      } : null,
      documentWidth: document.documentElement.scrollWidth,
      viewportWidth: innerWidth,
      viewportHeight: innerHeight,
      topbar: headerBounds,
      overlay: overlay && visible(overlay) ? rect(overlay) : null,
      smallTargets,
      overflowing: [...document.querySelectorAll("body *")].filter(visible)
        .filter((element) => { const r = rect(element); return r.right > innerWidth + 1 || r.x < -1; })
        .slice(0, 15).map((element) => ({ tag: element.tagName, class: String(element.className), ...rect(element) })),
    };
  });
  measurements.push({ label, width, theme, ...result });
  record(result.documentWidth <= width + 1, `${theme}/${width}/${label}: document width ${result.documentWidth}`);
  record(result.mobileCategoryGap === null || result.mobileCategoryGap <= 1,
    `${theme}/${width}/${label}: unused ${result.mobileCategoryGap}px gap beneath category rail`);
  record(result.naturalIdentityHeight, `${theme}/${width}/${label}: OAuth identity reserves empty vertical space`);
  record(!result.unstyledServerRows, `${theme}/${width}/${label}: server list is unstyled`);
  record(!result.clippedContent.length, `${theme}/${width}/${label}: clipped content ${JSON.stringify(result.clippedContent.slice(0, 6))}`);
  if (result.toast) {
    if (result.toastInHeader) record(result.toastPosition === "static" &&
      result.toast.x >= result.topbar.x && result.toast.right <= result.topbar.right &&
      result.toast.y >= result.topbar.y && result.toast.bottom <= result.topbar.bottom,
    `${theme}/${width}/${label}: status row is not contained in header flow`);
    record(result.toast.x >= 0 && result.toast.right <= width && result.toast.y >= 0 && result.toast.bottom <= height,
      `${theme}/${width}/${label}: toast escapes viewport`);
    record(result.toastPointerEvents === "none", `${theme}/${width}/${label}: toast intercepts pointer controls`);
    record(!result.toastControlOverlaps.length,
      `${theme}/${width}/${label}: toast visually overlaps controls ${JSON.stringify(result.toastControlOverlaps)}`);
  }
  // Desktop remains compact for precise pointers; touch-sized controls are required on narrow screens.
  if (width <= 1023 || touch) record(!result.smallTargets.length,
    `${theme}/${width}/${label}: small targets ${result.smallTargets.map((x) => `${x.class}=${x.width.toFixed(1)}×${x.height.toFixed(1)}`).join(", ")}`);
  if (result.ideToolbar) {
    const toolbar = result.ideToolbar;
    record(toolbar.items.every((item) => item.x >= toolbar.bounds.x - 1 && item.right <= toolbar.bounds.right + 1),
      `${theme}/${width}/${label}: IDE toolbar controls are clipped`);
    record(toolbar.items.every((item, index) => !index || item.x >= toolbar.items[index - 1].right - 1),
      `${theme}/${width}/${label}: IDE toolbar controls overlap`);
    record(!toolbar.backText || (toolbar.backText.x >= toolbar.back.x - 1 && toolbar.backText.right <= toolbar.back.right + 1),
      `${theme}/${width}/${label}: IDE back-link label overflows its target`);
  }
  if (result.overlay) {
    record(result.overlay.x >= -1 && result.overlay.right <= width + 1,
      `${theme}/${width}/${label}: overlay escapes horizontally`);
    record(result.overlay.y >= -1 && result.overlay.bottom <= result.viewportHeight + 1,
      `${theme}/${width}/${label}: overlay escapes vertically`);
  }
}

async function checkNotObstructed(button, width, theme, label) {
  const result = await button.evaluate((element) => {
    const b = element.getBoundingClientRect();
    const header = document.querySelector(".topbar").getBoundingClientRect();
    const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
    return { top: b.top, bottom: b.bottom, headerBottom: header.bottom,
      viewportHeight: innerHeight, hit: hit === element || element.contains(hit) };
  });
  keyboardFocus.push({ width, theme, label, ...result });
  record(result.top >= result.headerBottom - 1 && result.bottom <= result.viewportHeight + 1 && result.hit,
    `${theme}/${width}: ${label} is obscured after status feedback ${JSON.stringify(result)}`);
}

async function settle(page) {
  await page.locator(".topbar").waitFor();
  await page.locator("main > :not(.boot-screen)").first().waitFor();
  if (styleOverride && !await page.locator("style[data-audit-override]").count()) {
    const style = await page.addStyleTag({ content: styleOverride });
    await style.evaluate((element) => { element.dataset.auditOverride = "true"; });
  }
  await page.evaluate(() => document.fonts.ready);
  // Let fixture responses and React effects finish, without waiting for event-stream idleness.
  await page.waitForTimeout(120);
}

try {
  await server.listen();
  const address = server.httpServer.address();
  assert(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  browser = await chromium.launch({ headless: true });
  for (const theme of themes) {
    for (const width of widths) {
      const context = await browser.newContext({ viewport: { width, height }, hasTouch: touch,
        colorScheme: theme, reducedMotion: "reduce", permissions: ["clipboard-write", "clipboard-read"] });
      await context.addInitScript((theme) => localStorage.setItem("mcpfs_theme", theme), theme);
      await context.routeWebSocket("**/*", (socket) => socket.close());
      let signedOut = false;
      await context.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        if (url.origin !== origin) {
          // Never contact a CDN, identity provider, telemetry endpoint, or production API.
          await route.fulfill({ status: 200, contentType: "image/svg+xml",
            body: '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="#188c7b"/></svg>' });
          return;
        }
        if (!url.pathname.startsWith("/api/")) return route.continue();
        const method = route.request().method();
        const response = signedOut && url.pathname === "/api/me"
          ? { authenticated: false }
          : fixtureResponse(url, method);
        const fixtureExport = method === "POST" && /^\/api\/workspaces\/[^/]+\/export$/.test(url.pathname);
        const fixtureConnect = method === "POST" && url.pathname === "/api/oauth-apps/fixture-app/connect";
        if (response === undefined || (method !== "GET" && !fixtureExport && !fixtureConnect)) {
          unexpected.add(`${route.request().method()} ${url.pathname}`);
          return route.fulfill({ status: 501, json: { error: "No fixture for this request" } });
        }
        if (method === "POST") mutations.push({ width, theme, path: url.pathname, body: route.request().postDataJSON() });
        await route.fulfill({ status: 200, json: response });
      });
      const page = await context.newPage();
      page.on("pageerror", (error) => issues.push(`${theme}/${width}: browser error ${error.message}`));
      for (const path of routes) {
        await page.goto(origin + path);
        await settle(page);
        if (path.startsWith("/w/")) {
          await page.keyboard.press("Tab");
          await page.getByRole("combobox", { name: "Select branch" }).focus();
          record(await page.getByRole("combobox", { name: "Select branch" }).evaluate(
            (select) => select.matches(":focus-visible") && getComputedStyle(select).outlineStyle !== "none"),
          `${theme}/${width}: workspace branch keyboard focus is invisible`);
        }
        if (integrated && path.startsWith("/skills/fixture")) await page.locator(".repo-file-meta").waitFor();
        if (integrated && path.includes("?file=README.md")) await page.locator(".monaco-editor").waitFor();
        await measure(page, path.slice(1).replace(longName, "fixture").replace(/[^a-z0-9_-]+/gi, "-"), width, theme);
      }

      // Real shared menu/dialog/drawer components, not a screenshot of mock markup.
      await page.goto(origin + "/mcp_servers");
      await settle(page);
      await page.getByRole("button", { name: "Onboard your agent", exact: true }).click();
      await page.locator(".dialog-content").waitFor();
      await measure(page, "onboard-dialog", width, theme);
      await page.keyboard.press("Tab");
      record(await page.evaluate(() => Boolean(document.activeElement?.closest(".dialog-content"))),
        `${theme}/${width}: dialog keyboard focus escaped`);
      await page.keyboard.press("Escape");
      await page.locator(".dialog-content").waitFor({ state: "hidden" });
      record(await page.getByRole("button", { name: "Onboard your agent", exact: true }).evaluate(
        (button) => document.activeElement === button), `${theme}/${width}: dialog did not restore focus`);
      await page.getByRole("button", { name: /^Account menu for/ }).click();
      await page.locator(".menu-content").waitFor();
      await measure(page, "account-menu", width, theme);
      await page.getByRole("menuitem", { name: "Add custom MCP…" }).click();
      await page.locator(".dialog-content").waitFor();
      await measure(page, "custom-dialog", width, theme);
      await page.keyboard.press("Escape");
      await page.locator(".dialog-content").waitFor({ state: "hidden" });

      await page.goto(origin + "/access");
      await settle(page);
      await page.locator(".access-row").first().click();
      await page.locator(".drawer-content").waitFor();
      await measure(page, "access-drawer", width, theme);
      await page.getByRole("button", { name: "Close", exact: true }).click();
      await page.locator(".drawer-content").waitFor({ state: "hidden" });

      if (width <= 780) {
        await page.goto(origin + "/mcp_servers");
        await settle(page);
        const categories = page.locator(".cat-btn");
        for (const button of await categories.all()) {
          await button.focus();
          const reachable = await button.evaluate((element) => {
            const button = element.getBoundingClientRect();
            const rail = element.closest(".cat-list").getBoundingClientRect();
            return rail.height <= 54 && button.left >= rail.left - 1 && button.right <= rail.right + 1;
          });
          record(reachable, `${theme}/${width}: category cannot be fully revealed by keyboard focus`);
        }
        await categories.last().click();
        await measure(page, "mcp-category-last-active", width, theme);
        await categories.first().click();
        await measure(page, "mcp-category-first-active", width, theme);
      }
      if (integrated) {
        // Exercise real link rows, route state, native history and reload; no DOM replacement.
        const links = [
          ["/oauth_apps", "/oauth_apps/fixture-app"],
          ["/mcp_servers", "/mcp_servers/fixture"],
          ["/mcp_servers", "/mcp_servers/server%3Afixture-custom"],
          ["/skills", "/skills/fixture%2FSKILL.md"],
          ["/workspaces", `/w/${longName}`],
        ];
        for (const [listPath, detailPath] of links) {
          await page.goto(origin + listPath);
          await settle(page);
          await page.locator(`main a[href="${detailPath}"]`).first().click();
          await page.waitForURL(origin + detailPath);
          await settle(page);
          await page.reload();
          await settle(page);
          record(new URL(page.url()).pathname === detailPath,
            `${theme}/${width}: detail reload lost ${detailPath}`);
          await page.goBack();
          await page.waitForURL(origin + listPath);
          await page.goForward();
          await page.waitForURL(origin + detailPath);
        }
        await page.goto(origin + "/oauth_apps/fixture-app");
        await settle(page);
        await page.locator(".oauth-connection-row").last().waitFor();
        record(await page.locator(".oauth-connection-row").count() === 15, `${theme}/${width}: expected fifteen OAuth targets`);
        await page.getByRole("button", { name: "Edit", exact: true }).click();
        await page.locator(".dialog-content").waitFor();
        record(await page.locator('.dialog-content input[type="password"]').inputValue() === "",
          `${theme}/${width}: stored client secret must not be hydrated into the form`);
        await measure(page, "oauth-edit-dialog", width, theme);
        if (width <= 1023 || touch) {
          // measure() settles the dialog's mount transform before measuring its real hitbox.
          const toggle = await page.locator(".oauth-clear-secret-toggle").boundingBox();
          record(toggle && toggle.width >= 43.5 && toggle.height >= 43.5,
            `${theme}/${width}: native checkbox label needs a 44px hitbox: ${JSON.stringify(toggle)}`);
        }
        await page.keyboard.press("Escape");
        await page.locator(".dialog-content").waitFor({ state: "hidden" });
        await page.locator(".oauth-target-connect-btn").last().focus();
        const buttonCount = await page.locator("main button").count();
        for (let step = 0; step < buttonCount; step += 1) {
          await page.keyboard.press("Shift+Tab");
          const focus = await page.evaluate(() => {
            const element = document.activeElement;
            if (!element?.closest("main")) return null;
            const box = element.getBoundingClientRect();
            const header = document.querySelector(".topbar").getBoundingClientRect();
            return { text: element.textContent?.trim(), top: box.top, bottom: box.bottom,
              headerBottom: header.bottom, viewportHeight: innerHeight };
          });
          if (!focus) continue;
          keyboardFocus.push({ width, theme, ...focus });
          record(focus.top >= focus.headerBottom - 1 && focus.bottom <= focus.viewportHeight + 1,
            `${theme}/${width}: reverse Tab hides ${focus.text} behind sticky header or outside viewport ${JSON.stringify(focus)}`);
        }
        await page.getByRole("button", { name: `Copy client ID for ${app.name}`, exact: true }).click();
        await page.waitForFunction(async (expected) => (await navigator.clipboard.readText()) === expected, app.clientId);
        await measure(page, "oauth-client-id-copied", width, theme);
        const connect = (trigger) => Promise.all([
          page.waitForResponse((response) => response.url().endsWith("/api/oauth-apps/fixture-app/connect") && response.request().method() === "POST"),
          trigger(),
        ]).then(([response]) => response.request().postDataJSON());
        const batch = await connect(() => page.getByRole("button", { name: "Connect all read services", exact: true }).click());
        assert.deepEqual(batch, {
          targets: googleTargets.filter((target) => target.access === "read" && !target.connected).map((target) => target.serverName),
          returnTo: "/oauth_apps/fixture-app",
        });
        await page.locator(".toast").waitFor();
        await measure(page, "oauth-read-success-toast", width, theme);
        await checkNotObstructed(page.getByRole("button", { name: "Connect all read services", exact: true }), width, theme, "batch read action");
        const writeTarget = googleTargets.find((target) => target.access === "write");
        await page.goto(origin + "/oauth_apps/fixture-app");
        await settle(page);
        const writeRow = page.locator(".oauth-connection-row").filter({ hasText: writeTarget.label });
        const individual = await connect(() => writeRow.getByRole("button", { name: "Connect", exact: true }).click());
        assert.deepEqual(individual, { targets: [writeTarget.serverName], returnTo: "/oauth_apps/fixture-app" });
        await page.locator(".toast").waitFor();
        await measure(page, "oauth-write-success-toast", width, theme);
        await checkNotObstructed(writeRow.getByRole("button", { name: "Connect", exact: true }), width, theme, "individual write action");
        await page.goto(origin + "/skills/fixture%2FSKILL.md");
        await settle(page);
        await page.locator(".repo-file-meta").waitFor();
        await page.getByRole("button", { name: "Files", exact: true }).click();
        await page.getByRole("complementary", { name: "Skill files", exact: true }).waitFor();
        await measure(page, "skill-files-panel", width, theme);
        await page.locator('a.repo-file-btn[href*="notes.md"]').click();
        await page.waitForURL((url) => url.searchParams.get("file") === "fixture/notes.md");
        await page.getByRole("button", { name: "History", exact: true }).click();
        await page.getByRole("complementary", { name: "History", exact: true }).waitFor();
        await measure(page, "skill-history-panel", width, theme);
        await page.locator(".repo-history-item").filter({ hasText: "Historical fixture content" }).click();
        await page.waitForURL((url) => url.searchParams.get("at") === historicalCommit);
        await page.locator(".repo-history-banner").waitFor();
        await measure(page, "skill-history-snapshot", width, theme);
        await page.reload();
        await settle(page);
        await page.locator(".repo-history-banner").waitFor();
        record(new URL(page.url()).searchParams.get("file") === "fixture/notes.md",
          `${theme}/${width}: historical file selection lost on reload`);
        await page.goBack();
        await page.waitForURL((url) => !url.searchParams.has("at") && url.searchParams.get("file") === "fixture/notes.md");
        await page.goto(origin + `/w/${longName}?file=README.md`);
        await settle(page);
        await page.locator(".monaco-editor").waitFor();
        await page.getByRole("button", { name: "Workspace info", exact: true }).click();
        await page.getByRole("dialog", { name: "Workspace info", exact: true }).waitFor();
        await measure(page, "workspace-info-dialog", width, theme);
        await page.keyboard.press("Escape");
        await page.locator(".dialog-content").waitFor({ state: "hidden" });
        record(await page.getByRole("button", { name: "Workspace info", exact: true }).evaluate(
          (button) => document.activeElement === button), `${theme}/${width}: Workspace info did not restore focus`);
        await page.getByRole("button", { name: "Export to Git", exact: true }).click();
        await page.locator(".dialog-content").waitFor();
        await measure(page, "workspace-export-dialog", width, theme);
        await page.getByRole("button", { name: "Copy git clone", exact: true }).click();
        await page.locator(".toast").waitFor();
        await measure(page, "workspace-export-success-toast-dialog", width, theme);
        await page.keyboard.press("Escape");
        await page.locator(".dialog-content").waitFor({ state: "hidden" });
        await measure(page, "workspace-export-success-toast", width, theme);
      } else {
        // Baseline branch fallback; integrated audits above use only real detail pages.
        await page.locator("main").evaluate((main, markup) => { main.innerHTML = markup; }, sharedDetailFixture);
        await measure(page, "shared-detail-contract", width, theme);
      }

      // Direct deep link -> active tab visible, keyboard reachability, real history/back.
      await page.goto(origin + "/activity/fixture-call");
      await settle(page);
      const active = page.locator('.topbar-nav [aria-current="page"]');
      const isRevealed = await active.evaluate((link) => {
        const view = link.parentElement.getBoundingClientRect();
        const box = link.getBoundingClientRect();
        return box.left >= view.left - 1 && box.right <= view.right + 1;
      });
      record(isRevealed, `${theme}/${width}: deep-linked active navigation is clipped`);
      await page.locator('.topbar-nav a[href="/mcp_servers"]').focus();
      await page.keyboard.press("Enter");
      await page.waitForURL("**/mcp_servers");
      await page.goBack();
      await page.waitForURL("**/activity/fixture-call");
      await page.locator('.topbar-nav a[href="/activity"]').focus();
      const focus = await page.locator('.topbar-nav a[href="/activity"]').evaluate((element) => ({
        visible: element.matches(":focus-visible"), outline: getComputedStyle(element).outlineStyle,
        duration: getComputedStyle(element).transitionDuration,
      }));
      record(focus.visible && focus.outline !== "none", `${theme}/${width}: keyboard focus not visible`);
      record(focus.duration.split(",").every((value) => parseFloat(value) <= 0.001), `${theme}/${width}: reduced motion ignored`);
      signedOut = true;
      await page.goto(origin + "/login");
      await page.locator(".login-wrap").waitFor();
      await measure(page, "login", width, theme);
      await context.close();
      completedContexts += 1;
      console.log(`✓ ${theme} ${width}px`);
    }
  }
} catch (error) {
  issues.push(error.stack ?? String(error));
} finally {
  await browser?.close();
  await server.close();
  if (unexpected.size) issues.push(`Missing fixture responses: ${[...unexpected].join(", ")}`);
  const finalRevision = execFileSync("git", ["-C", appRoot, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  record(appRevision === finalRevision, "Target revision changed during the audit; rerun on the integrated snapshot");
  await writeFile(resolve(output, "measurements.json"), JSON.stringify({ appRoot, appRevision, finalRevision,
    styleOverride: process.env.AUDIT_STYLE_OVERRIDE ?? null, integrated, widths, height, touch, themes,
    completedContexts, expectedContexts: widths.length * themes.length, measurements, mutations, keyboardFocus, issues }, null, 2) + "\n");
}
console.log(`Artifacts: ${output}`);
if (issues.length) {
  console.error(issues.join("\n"));
  process.exitCode = 1;
} else console.log(`✓ ${measurements.length} screenshots: no document overflow, clipped overlays, small mobile controls, or browser errors`);
