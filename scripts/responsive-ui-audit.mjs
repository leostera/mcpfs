#!/usr/bin/env node
// Local-only real-browser audit. Starts the client-only Vite server; all APIs are fixtures.
// Run: pnpm install --frozen-lockfile && pnpm exec playwright install chromium
//      node scripts/responsive-ui-audit.mjs [artifact-directory]
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { fixtureResponse, longName, sharedDetailFixture } from "./fixtures/responsive-ui.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const webRoot = resolve(root, "packages/mcpfs-server");
const requireWeb = createRequire(resolve(webRoot, "package.json"));
const { createServer } = await import(requireWeb.resolve("vite"));
const output = process.argv[2] ? resolve(process.argv[2]) : await mkdtemp(resolve(tmpdir(), "mcpfs-responsive-"));
await mkdir(output, { recursive: true });
const widths = process.env.AUDIT_WIDTHS?.split(",").map(Number) ?? [320, 360, 390, 430, 768, 1024, 1280];
const themes = ["light", "dark"];
const height = Number(process.env.AUDIT_HEIGHT ?? 900);
const touch = process.env.AUDIT_TOUCH === "1";
const routes = ["/mcp_servers", "/oauth_apps", "/skills", "/workspaces", "/access", "/activity",
  "/activity/fixture-call", "/settings", "/skills/import", "/workspaces/import", `/w/${longName}`];
const issues = [];
const measurements = [];
const unexpected = new Set();
let browser;
const server = await createServer({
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
  const result = await page.evaluate(() => {
    const visible = (element) => element.getClientRects().length && getComputedStyle(element).visibility !== "hidden";
    const rect = (element) => {
      const box = element.getBoundingClientRect();
      return { x: box.x, y: box.y, width: box.width, height: box.height, right: box.right, bottom: box.bottom };
    };
    const smallTargets = [...document.querySelectorAll("button, [role=menuitem], [role=tab], .nav-link, .detail-back, .entity-summary")]
      .filter((element) => visible(element) && !element.closest("[aria-hidden=true], [inert]"))
      .filter((element) => { const r = rect(element); return r.right > 0 && r.x < innerWidth && r.bottom > 0 && r.y < innerHeight; })
      .map((element) => ({ tag: element.tagName, class: element.className, text: element.textContent?.trim().slice(0, 50), ...rect(element) }))
      .filter((box) => box.width < 43.5 || box.height < 43.5);
    const overlay = document.querySelector(".dialog-content, .drawer-content, .menu-content");
    const toolbar = document.querySelector(".ide-toolbar-left");
    const back = document.querySelector(".ide-back-link");
    return {
      ideToolbar: toolbar ? {
        bounds: rect(toolbar),
        items: [...toolbar.children].filter(visible).map((element) => ({ class: element.className, ...rect(element) })),
        back: back ? rect(back) : null,
        backText: back?.querySelector("span") ? rect(back.querySelector("span")) : null,
      } : null,
      documentWidth: document.documentElement.scrollWidth,
      viewportWidth: innerWidth,
      viewportHeight: innerHeight,
      topbar: document.querySelector(".topbar") ? rect(document.querySelector(".topbar")) : null,
      overlay: overlay && visible(overlay) ? rect(overlay) : null,
      smallTargets,
      overflowing: [...document.querySelectorAll("body *")].filter(visible)
        .filter((element) => { const r = rect(element); return r.right > innerWidth + 1 || r.x < -1; })
        .slice(0, 15).map((element) => ({ tag: element.tagName, class: String(element.className), ...rect(element) })),
    };
  });
  measurements.push({ label, width, theme, ...result });
  record(result.documentWidth <= width + 1, `${theme}/${width}/${label}: document width ${result.documentWidth}`);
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

async function settle(page) {
  await page.locator(".topbar").waitFor();
  await page.locator("main > :not(.boot-screen)").first().waitFor();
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
        colorScheme: theme, reducedMotion: "reduce" });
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
        const response = signedOut && url.pathname === "/api/me"
          ? { authenticated: false }
          : fixtureResponse(url);
        if (response === undefined || route.request().method() !== "GET") {
          unexpected.add(`${route.request().method()} ${url.pathname}`);
          return route.fulfill({ status: 501, json: { error: "No fixture for this request" } });
        }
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
        await measure(page, path.slice(1).replaceAll("/", "-").replace(longName, "fixture"), width, theme);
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

      // Class-contract fixture for new detail pages being implemented concurrently.
      await page.locator("main").evaluate((main, markup) => { main.innerHTML = markup; }, sharedDetailFixture);
      await measure(page, "shared-detail-contract", width, theme);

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
      console.log(`✓ ${theme} ${width}px`);
    }
  }
} finally {
  await browser?.close();
  await server.close();
  if (unexpected.size) issues.push(`Missing fixture responses: ${[...unexpected].join(", ")}`);
  await writeFile(resolve(output, "measurements.json"), JSON.stringify({ widths, height, touch, themes, measurements, issues }, null, 2) + "\n");
}
console.log(`Artifacts: ${output}`);
if (issues.length) {
  console.error(issues.join("\n"));
  process.exitCode = 1;
} else console.log(`✓ ${measurements.length} screenshots: no document overflow, clipped overlays, small mobile controls, or browser errors`);
