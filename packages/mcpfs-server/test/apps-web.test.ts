import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class DurableObject {},
  RpcTarget: class RpcTarget {},
  WorkerEntrypoint: class WorkerEntrypoint {},
}));

import {
  APP_CATEGORIES,
  buildCatalogServerUrl,
  CURATED_MCP_APPS,
  findCuratedAppByUrl,
  normalizeMcpUrl,
  serializeCatalogForClient,
  suggestNextConnectionAlias,
} from "../src/account/catalog/apps-catalog";
import { CONNECTOR_TEMPLATES } from "../src/connectors/templates";
import { runAuditedRpcCall } from "../src/account/repos";
import {
  ensureAccountSchema,
  getAuditCallOrThrow,
  insertDeviceSessionAtomic,
  pruneExpiredSessionsAndPauseAgentsAtomic,
  queryAuditCalls,
  readAuditCallById,
  revokeSessionAndPauseAgentAtomic,
  shouldRefreshSessionActivity,
  type SqlExecLike,
} from "../src/account/store";
import {
  extractSessionRequestMeta,
  generateWebHandoffToken,
  parseWebHandoffToken,
  sanitizeWebReturnTo,
  SESSION_COOKIE_NAME,
  summarizeClientUserAgent,
} from "../src/account/web-auth";
import type { AuthEmailMessage } from "../src/email-auth";
import { handleWorkerRequest, type AccountStub, type DirectoryStub } from "../src/index";
import { generateOAuthFlowToken, OAUTH_FLOW_COOKIE_NAME, sealFlowState } from "../src/mcp-oauth";
import {
  ACTIVITY_ID_RE,
  generateActivityId,
  generateDeviceToken,
  resolveMasterKeyMaterial,
  sha256Hex,
} from "../src/secrets";
import { AsyncMutex } from "../src/sync-lock";
import { HttpError, isRecord, type AuditCallEntry } from "../src/types";

function makeStub(overrides: Partial<AccountStub>): AccountStub {
  const unimplemented = () => {
    throw new Error("Unexpected stub method call");
  };
  return {
    login: unimplemented,
    verifyDeviceToken: unimplemented,
    listSessions: unimplemented,
    mcpOAuthCode: unimplemented,
    webHandoff: unimplemented,
    revokeSession: unimplemented,
    revokeAllSessions: unimplemented,
    bootstrap: unimplemented,
    listServers: unimplemented,
    upsertServer: unimplemented,
    deleteServer: unimplemented,
    setServerOAuthClient: unimplemented,
    prepareServerSignIn: unimplemented,
    getOAuthFlowStatus: unimplemented,
    openOAuthFlow: unimplemented,
    completeOAuthFlow: unimplemented,
    syncNow: unimplemented,
    enqueueSync: unimplemented,
    getSyncOperation: unimplemented,
    listWorkspaces: unimplemented,
    ensureWorkspace: unimplemented,
    deleteWorkspace: unimplemented,
    repoFiles: unimplemented,
    agents: unimplemented,
    invokeTool: unimplemented,
    providers: unimplemented,
    listAuditCalls: unimplemented,
    getAuditCall: unimplemented,
    queryToolCatalog: unimplemented,
    ...overrides,
  };
}

function makeDirectoryStub(overrides: Partial<DirectoryStub>): DirectoryStub {
  const unimplemented = () => {
    throw new Error("Unexpected DirectoryStub call");
  };
  return {
    createChallenge: unimplemented,
    verifyChallenge: unimplemented,
    claimUsername: unimplemented,
    registerOAuthClient: unimplemented,
    getOAuthClient: unimplemented,
    ...overrides,
  };
}

const WAVE3_IDS: ReadonlySet<string> = new Set([
  "100hires", "1099policy", "15five", "actionstep", "activecampaign", "affinity", "agorapulse",
  "airbyte", "aircall", "akiflow", "aleph", "amie", "amperity", "anrok", "apaleo", "apicontext",
  "appcircle", "appsignal", "appsmith", "argos", "arize-ax", "articulate", "ashby", "askmyev",
  "astronomer-astro", "attest", "attom", "avoma", "aws-mcp", "bamboohr", "baseten", "baz",
  "beamery", "beeceptor", "bettermode", "bideasy-india-tenders", "bigcommerce", "binary",
  "bitrix24", "blacksmith", "bling", "bloomreach-loomi", "bonsai", "brandfetch", "breeze",
  "breezy-hr", "brevo", "brex", "bright-data", "brightlocal", "browser-use", "btree-beekeeping",
  "bubble", "buildpulse", "bullmarket", "candid", "carta", "cast-ai", "causevox", "cayzu",
  "censys-platform", "channel3", "checkly", "checkoutpage", "churnkey", "clari", "clay",
  "cleartrip", "clevertap", "clinical-trials", "commercetools-knowledge", "commonroom",
  "confident-ai", "connecteam", "consensus", "constructable", "constructor", "cooperbuild",
  "coralogix", "coreweave-mission-control", "coveralls", "crazyegg", "crelate", "criminalip",
  "crisp", "crossbeam", "crunchbase", "crunched-energy", "crypto-com", "ctms-container-tracking",
  "cube", "currents", "dagster-cloud", "daloopa", "dana", "dappier", "dash0", "databox", "datahub",
  "datarails", "decodo", "deepsource", "deployhq", "depot", "detectify", "dialpad", "diffbot",
  "digits", "directcase", "dockoptimizer", "document360", "domo-ai", "double", "draftbit",
  "dremio", "dropcontact", "drugbank", "dust", "easygenerator", "electricitymaps",
  "elfsight-chatbot", "ellipsis", "employmenthero", "encord-merlin", "escape", "escavador",
  "eselt", "esri-developer-docs", "estuary-flow", "expensify", "factorial", "fellow", "fergus",
  "fieldproxy", "finalpos", "financial-datasets", "finout", "fleetsight", "flexpa", "flexport",
  "flint-pay", "float", "fly-io", "folk", "freee", "freightright", "freshservice", "front",
  "fundraiseup", "g2", "gem", "gemfury-docs", "gitguardian", "givebutter", "globalcell",
  "globalping", "gmass", "go1", "gocardless", "gondola", "gorgias", "grain", "greynoise",
  "gridbert", "gridstatus", "groundcover", "groww", "gumloop", "gusto", "harvest", "hedra",
  "help-scout", "hex", "hey", "hibob", "higgsfield", "hive", "holded", "homesage", "hookdeck",
  "hootsuite-perch", "hosttools", "hotelumo", "housedata", "hubstaff", "humaans", "huntress",
  "hyperbrowser", "hyperping", "icd10-codes", "icypeas", "ifttt", "ilert", "infisical", "insided",
  "insightly", "inspectmind", "instacart", "instantly", "instrumentl", "invertironline", "iqvia",
  "irisagent", "jasper", "jibble", "julius-ai", "jumpseat", "justum", "kaggle", "kajabi",
  "kameleoon", "kapa-docs", "kapwing", "katana", "keboola", "kernel", "kinsta", "kiwi",
  "kloudmate", "komodor", "koreaaitel", "kustomer", "langwatch", "lark", "leadiq", "leandata",
  "leantime", "leapsome", "learnworlds", "lemonade-insurance", "leonardo", "lexgraph", "lightdash",
  "lightrun", "limacharlie", "listrak", "lottiefiles", "loxo", "loyaltylion", "lumahealth",
  "lyssna", "magalu", "magnific", "mailerlite", "mailshake", "manatal", "mapre", "marginedge",
  "medplum", "medusa-cloud", "meetgeek", "mem0", "memgraph-docs", "mend", "mermaid", "meshy",
  "meterload", "metriport", "mews", "mezmo", "middleware", "missive", "mixmax", "modernmes",
  "momentic", "monitask", "monte-carlo", "moomoo", "morgen", "motifyme", "motive", "motivosity",
  "mubert", "myob", "namespace", "navan", "nebius-ai-cloud", "nem-explorer-aemo", "netlify-hosted",
  "nexhealth", "nfe", "nifty", "northflank", "nowistay", "npi-registry", "nubank", "numeric",
  "omnisend", "oneuptime", "openparldata", "openstatus", "openstax", "orca", "orderful", "outline",
  "ovhcloud", "pampaia", "pantheon", "payhawk", "paymob", "peek", "pendo", "pennylane",
  "pentest-tools", "personio", "pharmeasy", "pipe17", "pipedrive", "placid", "plain-insurance",
  "plane", "planradar", "pleo", "pluralsight", "polar", "porter", "postscript", "productive-io",
  "protocols-io", "pubmed", "pulumi", "pumble", "puzzle", "pydantic-logfire", "pylon", "qawolf",
  "qdrant-cloud", "qonto", "qovery", "quriobot", "razorpay", "readme-docs", "recharge-analytics",
  "reclaim", "recordedfuture", "redox", "reducto", "rentmachine", "replay-mcp", "replit-mcp",
  "reponly", "retool", "revolution-re", "rho", "richpanel", "rillet", "rime", "rippit", "roam",
  "roboflow", "rydoo", "salesflare", "salesforce", "saleslayer", "savvycal", "scalar", "scalr",
  "schooldigger", "scite", "scrapfly", "seamless-ai", "secureframe", "seges-ai", "sellerfile",
  "semaphore", "semrush", "sendcloud", "serpstat", "servicem8", "sezzle", "sg-parking-live",
  "shenton-brokers", "ship24", "shiphero", "siemens", "sift", "signoz-cloud", "signwell",
  "silentpush", "sisense", "skilljar", "skio", "slab", "slicktrip", "smartsupp", "snowmachine",
  "snowplow-console", "snyk-evo", "socialpilot", "socket", "soda-cloud", "softr",
  "sonarqube-cloud", "sourcery", "spam-i-am", "spekit", "spock-cloud", "sprinto", "sproutsocial",
  "spycloud", "steel", "stockbit", "sumologic", "sumup", "sunsama", "supermemory", "supermetrics",
  "superthread", "supovia", "survicate", "swimlane", "synq", "tabela-fipe", "taskade", "tavus",
  "terraform-remote", "teslemetry", "tesorio", "testgrid", "testingbot", "testlio", "there-there",
  "thinkific", "thousandeyes", "ticktick", "timecamp", "timelog", "timequip", "tipalti", "toggl",
  "tomtom-maps", "trackingtime", "traversal", "trello", "trengo", "trint", "tripletex",
  "tripworks", "trivago", "trmlabs", "truelayer", "trunk", "turquoise-health", "udacity", "udemy",
  "unitq", "upstox", "upwind", "uservane", "vantage", "vapi", "veed", "voiceflow", "vultr",
  "warpbuild", "wasabil", "wealthsimple", "weatherwrx", "webex", "wego", "windsor-ai",
  "wireless-choices", "wiza", "wodby", "wrike", "writer", "xano-docs", "xero-developer-remote-mcp",
  "xweather", "yardstick", "yoco", "yoho-mobile-esim", "yugabyte-aeon", "zapiet-eats",
  "zeffy-nonprofits", "zenml", "zenrows", "zinc", "zomato", "zuora", "zuper", "zyte",
]);

describe("Web handoff, HttpOnly cookie auth, CSRF guard, /api/sessions, and /apps UI", () => {
  it("mints a single-use web handoff token and redeems it into an HttpOnly Secure cookie", async () => {
    const deviceToken = generateDeviceToken("alice");
    const webToken = generateDeviceToken("alice");
    const handoffToken = generateWebHandoffToken("alice");
    expect(parseWebHandoffToken(handoffToken)?.userId).toBe("alice");

    let redeemedOnce = false;
    const stub = makeStub({
      verifyDeviceToken: vi.fn(async (tok) =>
        tok === deviceToken
          ? { deviceId: "dev-1", deviceName: "macbook", userId: "alice" }
          : tok === webToken
            ? { deviceId: "web-1", deviceName: "Web browser", userId: "alice" }
            : null,
      ),
      webHandoff: vi.fn(async (userId, action) => {
        if (action.mode === "create") {
          return {
            ok: true as const,
            value: {
              webLoginUrl: `https://${userId}.mcpfs.xyz/auth/session?t=${encodeURIComponent(handoffToken)}`,
              expiresAt: "2026-06-01T00:01:00.000Z",
            },
          };
        }
        if (redeemedOnce || action.handoffToken !== handoffToken) {
          return {
            ok: false as const,
            status: 401,
            error: "Web sign-in link is invalid, expired, or already used",
          };
        }
        redeemedOnce = true;
        return {
          ok: true as const,
          value: {
            userId: "alice",
            deviceId: "web-1",
            deviceName: "Web browser",
            token: webToken,
            expiresAt: "2026-07-01T00:00:00.000Z",
          },
        };
      }),
    });

    // 1. Create handoff URL via device token
    const createRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/auth/web-handoff", {
        method: "POST",
        headers: { Authorization: `Bearer ${deviceToken}` },
      }),
      {},
      () => stub,
    );
    expect(createRes.status).toBe(200);
    const created: unknown = await createRes.json();
    expect(isRecord(created) && typeof created.webLoginUrl === "string").toBe(true);
    const webLoginUrl = isRecord(created) && typeof created.webLoginUrl === "string" ? created.webLoginUrl : "";
    expect(webLoginUrl).toContain("https://alice.mcpfs.xyz/auth/session?t=");

    // 2. Cross-tenant subdomain redemption is blocked (403)
    const wrongSubRes = await handleWorkerRequest(
      new Request(`https://bob.mcpfs.xyz/auth/session?t=${encodeURIComponent(handoffToken)}`),
      {},
      () => stub,
    );
    expect(wrongSubRes.status).toBe(403);

    // 3. First redemption sets HttpOnly Secure SameSite=Lax cookie and redirects 302 -> /mcp_servers
    const redeemRes = await handleWorkerRequest(new Request(webLoginUrl), {}, () => stub);
    expect(redeemRes.status).toBe(302);
    expect(redeemRes.headers.get("Location")).toBe("/mcp_servers");
    const setCookie = redeemRes.headers.get("Set-Cookie") ?? "";
    expect(setCookie).toContain(`${SESSION_COOKIE_NAME}=${webToken}`);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain("SameSite=Lax");
    expect(setCookie).toContain("Path=/");

    // 4. Replay of single-use handoff token fails with 401
    const replayRes = await handleWorkerRequest(new Request(webLoginUrl), {}, () => stub);
    expect(replayRes.status).toBe(401);
  });

  it("enforces cookie auth + same-origin CSRF guard + tenant subdomain isolation on /api/*", async () => {
    const webToken = generateDeviceToken("alice");
    const syncNow = vi.fn(async () => ({
      ok: true as const,
      value: {
        repo: "u-alice-servers",
        remote: "https://r/s",
        commit: "abc",
        configVersion: 1,
        changed: false,
        syncedAt: "2026-06-01T00:00:00.000Z",
        summary: { servers: 1, tools: 2, files: 3 },
      },
    }));
    const listSessions = vi.fn(async () => ({
      sessions: [
        {
          deviceId: "web-1",
          deviceName: "Web browser",
          kind: "web" as const,
          createdAt: "2026-06-01T00:00:00.000Z",
          expiresAt: "2026-07-01T00:00:00.000Z",
        },
      ],
    }));
    const revokeSession = vi.fn(async (deviceId: string) => ({
      ok: true as const,
      value: { revoked: true as const, deviceId },
    }));
    const stub = makeStub({
      verifyDeviceToken: vi.fn(async (tok) =>
        tok === webToken ? { deviceId: "web-1", deviceName: "Web browser", userId: "alice" } : null,
      ),
      syncNow,
      listSessions,
      revokeSession,
    });

    // GET /api/sessions with cookie succeeds and returns public session fields (never tokenHash)
    const sessRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/sessions", {
        headers: { Cookie: `${SESSION_COOKIE_NAME}=${webToken}` },
      }),
      {},
      () => stub,
    );
    expect(sessRes.status).toBe(200);
    const sessBody: unknown = await sessRes.json();
    expect(sessBody).toEqual({
      sessions: [
        {
          deviceId: "web-1",
          deviceName: "Web browser",
          kind: "web",
          createdAt: "2026-06-01T00:00:00.000Z",
          expiresAt: "2026-07-01T00:00:00.000Z",
          isCurrent: true,
        },
      ],
    });

    // Cross-subdomain cookie auth fails with 403
    const crossSubRes = await handleWorkerRequest(
      new Request("https://bob.mcpfs.xyz/api/sessions", {
        headers: { Cookie: `${SESSION_COOKIE_NAME}=${webToken}` },
      }),
      {},
      () => stub,
    );
    expect(crossSubRes.status).toBe(403);

    // Mutating cookie request WITHOUT X-Requested-With or Origin fails with 403
    const noCsrfRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/sync", {
        method: "POST",
        headers: { Cookie: `${SESSION_COOKIE_NAME}=${webToken}` },
      }),
      {},
      () => stub,
    );
    expect(noCsrfRes.status).toBe(403);
    expect(syncNow).not.toHaveBeenCalled();

    // Mutating cookie request WITH cross-origin Origin fails with 403 even with X-Requested-With
    const evilOriginRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/sync", {
        method: "POST",
        headers: {
          Cookie: `${SESSION_COOKIE_NAME}=${webToken}`,
          Origin: "https://evil.example",
          "X-Requested-With": "mcpfs-web",
        },
      }),
      {},
      () => stub,
    );
    expect(evilOriginRes.status).toBe(403);
    expect(syncNow).not.toHaveBeenCalled();

    // Mutating cookie request WITH X-Requested-With: mcpfs-web succeeds
    const okCsrfHeader = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/sync", {
        method: "POST",
        headers: {
          Cookie: `${SESSION_COOKIE_NAME}=${webToken}`,
          "X-Requested-With": "mcpfs-web",
        },
      }),
      {},
      () => stub,
    );
    expect(okCsrfHeader.status).toBe(200);
    expect(syncNow).toHaveBeenCalledTimes(1);

    // Mutating cookie request WITH matching same-origin Origin succeeds
    const okOrigin = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/sync", {
        method: "POST",
        headers: {
          Cookie: `${SESSION_COOKIE_NAME}=${webToken}`,
          Origin: "https://alice.mcpfs.xyz",
        },
      }),
      {},
      () => stub,
    );
    expect(okOrigin.status).toBe(200);
    expect(syncNow).toHaveBeenCalledTimes(2);

    // POST /api/auth/logout revokes session and clears cookie
    const logoutRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/auth/logout", {
        method: "POST",
        headers: {
          Cookie: `${SESSION_COOKIE_NAME}=${webToken}`,
          "X-Requested-With": "mcpfs-web",
        },
      }),
      {},
      () => stub,
    );
    expect(logoutRes.status).toBe(200);
    expect(revokeSession).toHaveBeenCalledWith("web-1");
    expect(logoutRes.headers.get("Set-Cookie") ?? "").toContain("Max-Age=0");
  });

  it("blocks scoped device tokens from web-handoff and /api/sessions", async () => {
    const scopedToken = generateDeviceToken("alice");
    const stub = makeStub({
      verifyDeviceToken: vi.fn(async () => ({
        deviceId: "scoped-1",
        deviceName: "sandbox",
        userId: "alice",
        allowedServers: ["linear"],
      })),
    });

    const handoffRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/auth/web-handoff", {
        method: "POST",
        headers: { Authorization: `Bearer ${scopedToken}` },
      }),
      {},
      () => stub,
    );
    expect(handoffRes.status).toBe(403);

    const sessionsRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/sessions", {
        headers: { Authorization: `Bearer ${scopedToken}` },
      }),
      {},
      () => stub,
    );
    expect(sessionsRes.status).toBe(403);
  });

  it("serves SPA routes (/mcp_servers, /access, /activity, /auth/login), /favicon.svg, /api/me, and redirects legacy /apps & /devices", async () => {
    const webToken = generateDeviceToken("alice");
    const stub = makeStub({
      verifyDeviceToken: vi.fn(async (tok) =>
        tok === webToken ? { deviceId: "web-1", deviceName: "Web browser", userId: "alice" } : null,
      ),
    });

    // Legacy /apps redirects 302 -> /mcp_servers (and ?tab=devices -> /access)
    const legacyApps = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/apps"),
      {},
      () => stub,
    );
    expect(legacyApps.status).toBe(302);
    expect(legacyApps.headers.get("Location")).toBe("/mcp_servers");

    const legacyDevicesTab = await handleWorkerRequest(
      new Request("https://mcpfs.xyz/apps?tab=devices"),
      {},
      () => stub,
    );
    expect(legacyDevicesTab.status).toBe(302);
    expect(legacyDevicesTab.headers.get("Location")).toBe("/access");

    const legacyDevicesPath = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/devices"),
      {},
      () => stub,
    );
    expect(legacyDevicesPath.status).toBe(302);
    expect(legacyDevicesPath.headers.get("Location")).toBe("/access");

    // GET /api/me returns 200 { authenticated: false } (no-store) when unauthenticated,
    // and profile JSON when authenticated (avoiding noisy 401 console errors on /auth/login)
    const anonMe = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/me"),
      {},
      () => stub,
    );
    expect(anonMe.status).toBe(200);
    expect(anonMe.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await anonMe.json()).toEqual({ authenticated: false });

    const authedMe = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/me", {
        headers: { Cookie: `${SESSION_COOKIE_NAME}=${webToken}` },
      }),
      {},
      () => stub,
    );
    expect(authedMe.status).toBe(200);
    expect(await authedMe.json()).toEqual({
      authenticated: true,
      authMode: "web-cookie",
      username: "alice",
      deviceId: "web-1",
      accountUrl: "https://alice.mcpfs.xyz",
      mcpUrl: "https://alice.mcpfs.xyz/mcp",
    });

    // GET /favicon.svg serves the exact SVG logo
    const favRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/favicon.svg"),
      {},
      () => stub,
    );
    expect(favRes.status).toBe(200);
    expect(favRes.headers.get("Content-Type")).toContain("image/svg+xml");
    const favSvg = await favRes.text();
    expect(favSvg).toContain("#4ecbb9");
    expect(favSvg).toContain("#131615");

    // SPA routes serve 200 HTML shell via ASSETS binding
    const mockAssets = {
      fetch: vi.fn(
        async () =>
          new Response('<!doctype html><html><body><div id="root"></div></body></html>', {
            status: 200,
            headers: { "Content-Type": "text/html; charset=utf-8" },
          }),
      ),
    };
    for (const path of [
      "/mcp_servers", "/mcp_servers/google-calendar", "/mcp_servers/server%3Acustom", "/mcp_servers/connector%3Agmail",
      "/oauth_apps/app_google", "/skills/my-skill", "/skills/review%2FSKILL.md?file=review%2Fnotes.txt&at=abcdef123",
      "/workspaces/project", "/w/project?file=src%2Fmain.ts&branch=feature%2Fui",
      "/access", "/activity",
    ]) {
      const spaRes = await handleWorkerRequest(
        new Request(`https://alice.mcpfs.xyz${path}`),
        {},
        () => stub,
        { assets: mockAssets },
      );
      expect(spaRes.status, `SPA route ${path} must return 200`).toBe(200);
      expect(spaRes.headers.get("Content-Type")).toContain("text/html");
      expect(spaRes.headers.get("Cache-Control")).toBe("private, no-cache");
    }

    const loginSpaRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/auth/login"),
      {},
      () => stub,
      { assets: mockAssets },
    );
    expect(loginSpaRes.status).toBe(200);
    expect(loginSpaRes.headers.get("Content-Type")).toContain("text/html");
    expect(loginSpaRes.headers.get("Cache-Control")).toBe("no-store");

    expect(CURATED_MCP_APPS.length).toBe(895);
  });

  it("serves catalog logos from cdn.mcpfs.xyz backed by R2 with ETag/304 and path validation", async () => {
    const stub = makeStub({});
    const fakePng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const cdnGet = vi.fn(async (key: string) =>
      key === "logos/cloudflare.png"
        ? {
            body: fakePng,
            httpEtag: '"cf-logo-v1"',
            size: fakePng.byteLength,
            httpMetadata: { contentType: "image/png" },
          }
        : null,
    );
    const cdn = { get: cdnGet };

    const okRes = await handleWorkerRequest(
      new Request("https://cdn.mcpfs.xyz/logos/cloudflare.png"),
      {},
      () => stub,
      { cdn },
    );
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("Content-Type")).toBe("image/png");
    expect(okRes.headers.get("Cache-Control")).toContain("immutable");
    expect(okRes.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(okRes.headers.get("ETag")).toBe('"cf-logo-v1"');
    expect(new Uint8Array(await okRes.arrayBuffer())).toEqual(fakePng);

    const notModified = await handleWorkerRequest(
      new Request("https://cdn.mcpfs.xyz/logos/cloudflare.png", {
        headers: { "If-None-Match": '"cf-logo-v1"' },
      }),
      {},
      () => stub,
      { cdn },
    );
    expect(notModified.status).toBe(304);

    const headRes = await handleWorkerRequest(
      new Request("https://cdn.mcpfs.xyz/logos/cloudflare.png", { method: "HEAD" }),
      {},
      () => stub,
      { cdn },
    );
    expect(headRes.status).toBe(200);
    expect((await headRes.arrayBuffer()).byteLength).toBe(0);

    const postRes = await handleWorkerRequest(
      new Request("https://cdn.mcpfs.xyz/logos/cloudflare.png", { method: "POST" }),
      {},
      () => stub,
      { cdn },
    );
    expect(postRes.status).toBe(405);

    cdnGet.mockClear();
    const badPath = await handleWorkerRequest(
      new Request("https://cdn.mcpfs.xyz/private.json"),
      {},
      () => stub,
      { cdn },
    );
    expect(badPath.status).toBe(404);
    expect(cdnGet).not.toHaveBeenCalled();

    const traversal = await handleWorkerRequest(
      new Request("https://cdn.mcpfs.xyz/logos/%2e%2e/secret.png"),
      {},
      () => stub,
      { cdn },
    );
    expect(traversal.status).toBe(404);
    expect(cdnGet).not.toHaveBeenCalled();

    // Edge cache HIT avoids hitting R2 on subsequent requests
    const cacheStore = new Map<string, Response>();
    const pending: Promise<unknown>[] = [];
    const cache = {
      async match(req: Request): Promise<Response | undefined> {
        const hit = cacheStore.get(req.url);
        return hit ? hit.clone() : undefined;
      },
      async put(req: Request, res: Response): Promise<void> {
        cacheStore.set(req.url, res.clone());
      },
    };
    const waitUntil = (p: Promise<unknown>) => {
      pending.push(p);
    };

    cdnGet.mockClear();
    const missRes = await handleWorkerRequest(
      new Request("https://cdn.mcpfs.xyz/logos/cloudflare.png"),
      {},
      () => stub,
      { cdn, cache, waitUntil },
    );
    expect(missRes.status).toBe(200);
    expect(missRes.headers.get("X-Cache")).toBe("MISS");
    expect(cdnGet).toHaveBeenCalledTimes(1);
    await Promise.all(pending);

    const hitRes = await handleWorkerRequest(
      new Request("https://cdn.mcpfs.xyz/logos/cloudflare.png"),
      {},
      () => stub,
      { cdn, cache, waitUntil },
    );
    expect(hitRes.status).toBe(200);
    expect(hitRes.headers.get("X-Cache")).toBe("HIT");
    expect(cdnGet).toHaveBeenCalledTimes(1);
    expect(new Uint8Array(await hitRes.arrayBuffer())).toEqual(fakePng);

    const cached304 = await handleWorkerRequest(
      new Request("https://cdn.mcpfs.xyz/logos/cloudflare.png", {
        headers: { "If-None-Match": '"cf-logo-v1"' },
      }),
      {},
      () => stub,
      { cdn, cache, waitUntil },
    );
    expect(cached304.status).toBe(304);
    expect(cached304.headers.get("X-Cache")).toBe("HIT");
    expect(cdnGet).toHaveBeenCalledTimes(1);
  });

  it("serves paginated /api/catalog backed by Workers Cache with filtering and ETag/304", async () => {
    const stub = makeStub({});
    const cacheStore = new Map<string, Response>();
    const pending: Promise<unknown>[] = [];
    const cache = {
      async match(req: Request): Promise<Response | undefined> {
        const hit = cacheStore.get(req.url);
        return hit ? hit.clone() : undefined;
      },
      async put(req: Request, res: Response): Promise<void> {
        cacheStore.set(req.url, res.clone());
      },
    };
    const waitUntil = (p: Promise<unknown>) => {
      pending.push(p);
    };

    const page1Res = await handleWorkerRequest(
      new Request("https://mcpfs.xyz/api/catalog?category=all&offset=0&limit=24"),
      {},
      () => stub,
      { cache, waitUntil },
    );
    expect(page1Res.status).toBe(200);
    expect(page1Res.headers.get("X-Cache")).toBe("MISS");
    expect(page1Res.headers.get("Cache-Control")).toContain("s-maxage=86400");
    const etag = page1Res.headers.get("ETag");
    expect(etag).toBeTruthy();

    if (!etag) throw new Error("Expected ETag header on /api/catalog");

    const page1: {
      items: Array<{ id: string; logoUrl: string }>;
      total: number;
      offset: number;
      limit: number;
      hasMore: boolean;
      counts: Record<string, number>;
    } = await page1Res.json();
    expect(page1.items.length).toBe(24);
    expect(page1.total).toBe(CURATED_MCP_APPS.length);
    expect(page1.hasMore).toBe(true);
    expect(page1.counts.all).toBe(CURATED_MCP_APPS.length);
    expect(page1.items[0]?.logoUrl).toBe(`https://cdn.mcpfs.xyz/logos/${page1.items[0]?.id}.png`);
    await Promise.all(pending);

    const hitRes = await handleWorkerRequest(
      new Request("https://mcpfs.xyz/api/catalog?offset=0&limit=24"),
      {},
      () => stub,
      { cache, waitUntil },
    );
    expect(hitRes.status).toBe(200);
    expect(hitRes.headers.get("X-Cache")).toBe("HIT");

    const notModified = await handleWorkerRequest(
      new Request("https://mcpfs.xyz/api/catalog?offset=0&limit=24", {
        headers: { "If-None-Match": etag },
      }),
      {},
      () => stub,
      { cache, waitUntil },
    );
    expect(notModified.status).toBe(304);
    expect(notModified.headers.get("X-Cache")).toBe("HIT");

    const searchRes = await handleWorkerRequest(
      new Request("https://mcpfs.xyz/api/catalog?category=cloud&q=cloudflare&limit=999"),
      {},
      () => stub,
      { cache, waitUntil },
    );
    expect(searchRes.status).toBe(200);
    const searchData: {
      items: Array<{ id: string; category: string }>;
      limit: number;
    } = await searchRes.json();
    expect(searchData.limit).toBe(60);
    expect(searchData.items.length).toBeGreaterThan(0);
    expect(searchData.items.every((i) => i.category === "cloud")).toBe(true);
    expect(searchData.items.some((i) => i.id === "cloudflare")).toBe(true);
  });

  it("lists hosted search providers with their connection mode under AI, Search & Data", async () => {
    const response = await handleWorkerRequest(
      new Request("https://mcpfs.xyz/api/catalog?category=ai-data&q=web%20search&limit=60"),
      {},
      () => makeStub({}),
    );
    expect(response.status).toBe(200);
    const page = await response.json();
    if (!isRecord(page) || !Array.isArray(page.items)) throw new Error("Expected catalog items");
    for (const [id, url, auth] of [
      ["kagi", "https://mcp.kagi.com/mcp", "bearer"],
      ["linkup", "https://mcp.linkup.so/mcp", "bearer"],
      ["perplexity", "https://api.perplexity.ai/mcp", "bearer"],
      ["valyu", "https://mcp.valyu.ai/mcp", "oauth"],
    ]) {
      expect(page.items).toContainEqual(expect.objectContaining({ id, url, auth, logoUrl: "" }));
    }
    expect(page.items).not.toContainEqual(expect.objectContaining({ id: "perplexity-docs" }));
  });

  it("requires OAuth for Exa while preserving its existing MCP URL and profile matching", () => {
    const entry = findCuratedAppByUrl("https://mcp.exa.ai/mcp");
    expect(entry).toMatchObject({ id: "exa", auth: "oauth", host: "mcp.exa.ai", path: "/mcp" });
    expect(buildCatalogServerUrl(entry!)).toBe("https://mcp.exa.ai/mcp");
    expect(findCuratedAppByUrl("https://mcp.exa.ai/mcp/")?.id).toBe("exa");
    expect(serializeCatalogForClient()).toContainEqual(expect.objectContaining({ id: "exa", auth: "oauth", url: "https://mcp.exa.ai/mcp" }));
  });

  it("maintains a deduplicated, well-formed remote MCP catalog across all categories", () => {
    const validCategories = new Set(APP_CATEGORIES.map((c) => c.id));
    const categoryCounts = new Map<string, number>();
    const seenIds = new Set<string>();
    const seenNames = new Set<string>();
    const seenUrls = new Set<string>();

    for (const entry of CURATED_MCP_APPS) {
      expect(seenIds.has(entry.id), `duplicate id ${entry.id}`).toBe(false);
      seenIds.add(entry.id);

      expect(seenNames.has(entry.name), `duplicate name ${entry.name}`).toBe(false);
      seenNames.add(entry.name);

      expect(validCategories.has(entry.category), `invalid category ${entry.category}`).toBe(true);
      categoryCounts.set(entry.category, (categoryCounts.get(entry.category) ?? 0) + 1);

      expect(entry.host, `host for ${entry.id}`).toMatch(/^[a-z0-9.-]+\.[a-z]{2,}$/);
      expect(entry.path.startsWith("/"), `path for ${entry.id} must start with /`).toBe(true);
      expect(["oauth", "instant", "bearer"]).toContain(entry.auth);
      expect(entry.description.trim().length, `description for ${entry.id}`).toBeGreaterThan(10);
      expect(entry.description.length, `description length for ${entry.id}`).toBeLessThanOrEqual(120);
      expect(entry.description.includes("\n"), `single-line description for ${entry.id}`).toBe(false);
      if (["kagi", "linkup", "perplexity", "valyu"].includes(entry.id) || WAVE3_IDS.has(entry.id)) {
        expect(entry.logoUrl).toBe("");
      } else {
        expect(entry.logoUrl).toBe(`https://cdn.mcpfs.xyz/logos/${entry.id}.png`);
      }

      const url = buildCatalogServerUrl(entry);
      const parsed = new URL(url);
      expect(parsed.protocol).toBe("https:");

      const norm = normalizeMcpUrl(url);
      expect(seenUrls.has(norm), `duplicate normalized URL ${norm} (${entry.id})`).toBe(false);
      seenUrls.add(norm);
    }

    for (const cat of APP_CATEGORIES) {
      expect(categoryCounts.get(cat.id) ?? 0, `category ${cat.id} should be populated`).toBeGreaterThanOrEqual(5);
    }

    expect(findCuratedAppByUrl("https://mcp.stripe.com")?.id).toBe("stripe");
    expect(findCuratedAppByUrl("https://mcp.stripe.com/")?.id).toBe("stripe");
    expect(findCuratedAppByUrl("https://mcp.vercel.com")?.id).toBe("vercel");
    expect(serializeCatalogForClient().length).toBe(CURATED_MCP_APPS.length);

    for (const tpl of CONNECTOR_TEMPLATES) {
      expect(tpl.logoUrl, `logoUrl for connector ${tpl.id}`).toMatch(
        /^https:\/\/cdn\.mcpfs\.xyz\/logos\/[a-z0-9-]+\.(?:png|svg)$/,
      );
    }
  });

  it("ships the wave-3 catalog expansion and keeps gated upstreams out", () => {
    const ids = new Set(CURATED_MCP_APPS.map((entry) => entry.id));

    // Accepted wave-3 rows must be present in the shipped catalog.
    for (const id of [
      "100hires", "1099policy", "15five", "actionstep", "activecampaign", "affinity", "agorapulse",
      "airbyte", "aircall", "akiflow", "aleph", "amie", "amperity", "anrok", "apaleo", "apicontext",
      "appcircle", "appsignal", "appsmith", "argos", "arize-ax", "articulate", "ashby", "askmyev",
      "astronomer-astro", "attest", "attom", "avoma", "aws-mcp", "bamboohr", "baseten", "baz", "beamery",
      "beeceptor", "bettermode", "bideasy-india-tenders", "bigcommerce", "binary", "bitrix24",
      "blacksmith", "bling", "bloomreach-loomi", "bonsai", "brandfetch", "breeze", "breezy-hr", "brevo",
      "brex", "bright-data", "brightlocal", "browser-use", "btree-beekeeping", "bubble", "buildpulse",
      "bullmarket", "candid", "carta", "cast-ai", "causevox", "cayzu", "censys-platform", "channel3",
      "checkly", "checkoutpage", "churnkey", "clari", "clay", "cleartrip", "clevertap",
      "clinical-trials", "commercetools-knowledge", "commonroom", "confident-ai", "connecteam",
      "consensus", "constructable", "constructor", "cooperbuild", "coralogix",
      "coreweave-mission-control", "coveralls", "crazyegg", "crelate", "criminalip", "crisp",
      "crossbeam", "crunchbase", "crunched-energy", "crypto-com", "ctms-container-tracking", "cube",
      "currents", "dagster-cloud", "daloopa", "dana", "dappier", "dash0", "databox", "datahub",
      "datarails", "decodo", "deepsource", "deployhq", "depot", "detectify", "dialpad", "diffbot",
      "digits", "directcase", "dockoptimizer", "document360", "domo-ai", "double", "draftbit", "dremio",
      "dropcontact", "drugbank", "dust", "easygenerator", "electricitymaps", "elfsight-chatbot",
      "ellipsis", "employmenthero", "encord-merlin", "escape", "escavador", "eselt",
      "esri-developer-docs", "estuary-flow", "expensify", "factorial", "fellow", "fergus", "fieldproxy",
      "finalpos", "financial-datasets", "finout", "fleetsight", "flexpa", "flexport", "flint-pay",
      "float", "fly-io", "folk", "freee", "freightright", "freshservice", "front", "fundraiseup", "g2",
      "gem", "gemfury-docs", "gitguardian", "givebutter", "globalcell", "globalping", "gmass", "go1",
      "gocardless", "gondola", "gorgias", "grain", "greynoise", "gridbert", "gridstatus", "groundcover",
      "groww", "gumloop", "gusto", "harvest", "hedra", "help-scout", "hex", "hey", "hibob", "higgsfield",
      "hive", "holded", "homesage", "hookdeck", "hootsuite-perch", "hosttools", "hotelumo", "housedata",
      "hubstaff", "humaans", "huntress", "hyperbrowser", "hyperping", "icd10-codes", "icypeas", "ifttt",
      "ilert", "infisical", "insided", "insightly", "inspectmind", "instacart", "instantly",
      "instrumentl", "invertironline", "iqvia", "irisagent", "jasper", "jibble", "julius-ai", "jumpseat",
      "justum", "kaggle", "kajabi", "kameleoon", "kapa-docs", "kapwing", "katana", "keboola", "kernel",
      "kinsta", "kiwi", "kloudmate", "komodor", "koreaaitel", "kustomer", "langwatch", "lark", "leadiq",
      "leandata", "leantime", "leapsome", "learnworlds", "lemonade-insurance", "leonardo", "lexgraph",
      "lightdash", "lightrun", "limacharlie", "listrak", "lottiefiles", "loxo", "loyaltylion",
      "lumahealth", "lyssna", "magalu", "magnific", "mailerlite", "mailshake", "manatal", "mapre",
      "marginedge", "medplum", "medusa-cloud", "meetgeek", "mem0", "memgraph-docs", "mend", "mermaid",
      "meshy", "meterload", "metriport", "mews", "mezmo", "middleware", "missive", "mixmax", "modernmes",
      "momentic", "monitask", "monte-carlo", "moomoo", "morgen", "motifyme", "motive", "motivosity",
      "mubert", "myob", "namespace", "navan", "nebius-ai-cloud", "nem-explorer-aemo", "netlify-hosted",
      "nexhealth", "nfe", "nifty", "northflank", "nowistay", "npi-registry", "nubank", "numeric",
      "omnisend", "oneuptime", "openparldata", "openstatus", "openstax", "orca", "orderful", "outline",
      "ovhcloud", "pampaia", "pantheon", "payhawk", "paymob", "peek", "pendo", "pennylane",
      "pentest-tools", "personio", "pharmeasy", "pipe17", "pipedrive", "placid", "plain-insurance",
      "plane", "planradar", "pleo", "pluralsight", "polar", "porter", "postscript", "productive-io",
      "protocols-io", "pubmed", "pulumi", "pumble", "puzzle", "pydantic-logfire", "pylon", "qawolf",
      "qdrant-cloud", "qonto", "qovery", "quriobot", "razorpay", "readme-docs", "recharge-analytics",
      "reclaim", "recordedfuture", "redox", "reducto", "rentmachine", "replay-mcp", "replit-mcp",
      "reponly", "retool", "revolution-re", "rho", "richpanel", "rillet", "rime", "rippit", "roam",
      "roboflow", "rydoo", "salesflare", "salesforce", "saleslayer", "savvycal", "scalar", "scalr",
      "schooldigger", "scite", "scrapfly", "seamless-ai", "secureframe", "seges-ai", "sellerfile",
      "semaphore", "semrush", "sendcloud", "serpstat", "servicem8", "sezzle", "sg-parking-live",
      "shenton-brokers", "ship24", "shiphero", "siemens", "sift", "signoz-cloud", "signwell",
      "silentpush", "sisense", "skilljar", "skio", "slab", "slicktrip", "smartsupp", "snowmachine",
      "snowplow-console", "snyk-evo", "socialpilot", "socket", "soda-cloud", "softr", "sonarqube-cloud",
      "sourcery", "spam-i-am", "spekit", "spock-cloud", "sprinto", "sproutsocial", "spycloud", "steel",
      "stockbit", "sumologic", "sumup", "sunsama", "supermemory", "supermetrics", "superthread",
      "supovia", "survicate", "swimlane", "synq", "tabela-fipe", "taskade", "tavus", "terraform-remote",
      "teslemetry", "tesorio", "testgrid", "testingbot", "testlio", "there-there", "thinkific",
      "thousandeyes", "ticktick", "timecamp", "timelog", "timequip", "tipalti", "toggl", "tomtom-maps",
      "trackingtime", "traversal", "trello", "trengo", "trint", "tripletex", "tripworks", "trivago",
      "trmlabs", "truelayer", "trunk", "turquoise-health", "udacity", "udemy", "unitq", "upstox",
      "upwind", "uservane", "vantage", "vapi", "veed", "voiceflow", "vultr", "warpbuild", "wasabil",
      "wealthsimple", "weatherwrx", "webex", "wego", "windsor-ai", "wireless-choices", "wiza", "wodby",
      "wrike", "writer", "xano-docs", "xero-developer-remote-mcp", "xweather", "yardstick", "yoco",
      "yoho-mobile-esim", "yugabyte-aeon", "zapiet-eats", "zeffy-nonprofits", "zenml", "zenrows", "zinc",
      "zomato", "zuora", "zuper", "zyte",
    ]) {
      expect(ids.has(id), `missing accepted wave-3 entry ${id}`).toBe(true);
    }

    // oauth-discovery-failed: runtime OAuth discovery does not resolve a usable authorization server.
    for (const id of [
      "azure-foundry", "bitso", "confluent-cloud", "dbt", "freshdesk", "handoff", "hostedscan",
      "infobip", "kijiji", "kong-konnect", "mheducation", "nhost-cloud", "ordergroove",
      "powerstationplatform", "prowler-cloud", "rappi", "rippling", "unsplash", "youtrack", "zentail",
    ]) {
      expect(ids.has(id), `gated entry ${id} (wave-3 gate: oauth-discovery-failed) must stay out of the catalog`).toBe(false);
    }

    // pre-registered-client: upstream requires a vendor-registered OAuth client (no DCR/CIMD, no self-serve path).
    for (const id of [
      "adp", "coursera", "darwinbox", "donorbox", "eightfold-ai", "goodrx", "hostaway", "housecallpro",
      "jobber", "keka", "meistertask", "sage-intacct", "salsify", "spscommerce",
    ]) {
      expect(ids.has(id), `gated entry ${id} (wave-3 gate: pre-registered-client) must stay out of the catalog`).toBe(false);
    }

    // non-bearer-auth: needs a non-Bearer scheme, an extra header or query credentials the curated bearer form cannot send.
    for (const id of [
      "apideck", "cloudways", "criteo", "devin", "geoapify", "pipedream", "protyus", "rentcast",
      "sematext", "weaviate-query-agent",
    ]) {
      expect(ids.has(id), `gated entry ${id} (wave-3 gate: non-bearer-auth) must stay out of the catalog`).toBe(false);
    }

    // google-byo-client: Google BYO OAuth client, and its connector template id already ships.
    for (const id of [
      "google-calendar", "google-chat", "google-docs", "google-drive", "google-gmail", "google-sheets",
      "google-tasks",
    ]) {
      expect(ids.has(id), `gated entry ${id} (wave-3 gate: google-byo-client) must stay out of the catalog`).toBe(false);
    }

    // access-gated: waitlist, invite-only, allowlist or limited availability.
    for (const id of [
      "akamai-mcp-gateway", "booking-demand-api", "hirebridge", "swiggy-food", "swiggy-instamart",
      "weather-com",
    ]) {
      expect(ids.has(id), `gated entry ${id} (wave-3 gate: access-gated) must stay out of the catalog`).toBe(false);
    }

    // third-party-evidence-only: only third-party directory evidence, no first-party docs.
    for (const id of [
      "shutterstock", "wiz", "zillow",
    ]) {
      expect(ids.has(id), `gated entry ${id} (wave-3 gate: third-party-evidence-only) must stay out of the catalog`).toBe(false);
    }

    // auth-unknown: auth scheme could not be verified.
    for (const id of [
      "bolduc-logistique", "terraplot",
    ]) {
      expect(ids.has(id), `gated entry ${id} (wave-3 gate: auth-unknown) must stay out of the catalog`).toBe(false);
    }

    // unverified-no-docs: no verifiable first-party documentation.
    for (const id of [
      "datagouv-mcp",
    ]) {
      expect(ids.has(id), `gated entry ${id} (wave-3 gate: unverified-no-docs) must stay out of the catalog`).toBe(false);
    }

    // template-url: per-tenant placeholder URL.
    for (const id of [
      "workday",
    ]) {
      expect(ids.has(id), `gated entry ${id} (wave-3 gate: template-url) must stay out of the catalog`).toBe(false);
    }
  });

  it("normalizes upstream MCP URLs for multi-connection grouping, suggests aliases, and serves /api/servers/:name/tools", async () => {
    expect(normalizeMcpUrl("https://MCP.CLOUDFLARE.COM:443/mcp/")).toBe("https://mcp.cloudflare.com/mcp");
    expect(findCuratedAppByUrl("https://api.githubcopilot.com/mcp")?.id).toBe("github");
    expect(findCuratedAppByUrl("https://api.githubcopilot.com/mcp/")?.id).toBe("github");
    expect(findCuratedAppByUrl("https://custom.example.com/mcp")).toBeNull();

    expect(suggestNextConnectionAlias("linear", [])).toBe("linear");
    expect(suggestNextConnectionAlias("linear", ["linear"])).toBe("linear-work");
    expect(suggestNextConnectionAlias("linear", ["linear", "linear-work"])).toBe("linear-2");
    expect(suggestNextConnectionAlias("linear", ["linear", "linear-work", "linear-2"])).toBe("linear-3");

    const webToken = generateDeviceToken("alice");
    const scopedToken = generateDeviceToken("alice");
    const stub = makeStub({
      verifyDeviceToken: vi.fn(async (tok) =>
        tok === webToken
          ? { deviceId: "web-1", deviceName: "Web browser", userId: "alice" }
          : tok === scopedToken
            ? { deviceId: "scoped-1", deviceName: "sandbox", userId: "alice", allowedServers: ["cf"] }
            : null,
      ),
      queryToolCatalog: vi.fn(async (_userId, _query, _origin, scopedServers) => ({
        ok: true as const,
        value: {
          totalMatches: 1,
          tools: [
            {
              server: scopedServers?.[0] ?? "cf",
              tool: "list_zones",
              description: "List Cloudflare DNS zones",
            },
          ],
        },
      })),
    });

    const toolsRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/servers/cf-work/tools", {
        headers: { Cookie: `${SESSION_COOKIE_NAME}=${webToken}` },
      }),
      {},
      () => stub,
    );
    expect(toolsRes.status).toBe(200);
    expect(await toolsRes.json()).toEqual({
      server: "cf-work",
      total: 1,
      tools: [
        {
          name: "list_zones",
          description: "List Cloudflare DNS zones",
        },
      ],
    });

    // Scoped device cannot inspect tools of disallowed server
    const blockedRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/servers/cf-work/tools", {
        headers: { Authorization: `Bearer ${scopedToken}` },
      }),
      {},
      () => stub,
    );
    expect(blockedRes.status).toBe(403);
  });

  it("supports direct browser email sign-in via /api/auth/start (web: true) and /auth/click", async () => {
    const sentEmails: AuthEmailMessage[] = [];
    const webToken = generateDeviceToken("alice");
    const dirStub = makeDirectoryStub({
      createChallenge: vi.fn(async (email) => ({
        ok: true as const,
        value: { email, code: "654321", expiresInSeconds: 600 },
      })),
      verifyChallenge: vi.fn(async () => ({
        ok: true as const,
        value: { status: "existing_user" as const, email: "alice@example.com", username: "alice" },
      })),
    });
    const acctStub = makeStub({
      login: vi.fn(async (userId, deviceName, _ttl, _allowed, kind) => {
        expect(kind).toBe("web");
        return {
          ok: true as const,
          value: {
            userId,
            deviceId: "web-email-1",
            deviceName,
            token: webToken,
            expiresAt: "2026-07-01T00:00:00.000Z",
          },
        };
      }),
    });

    const startRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/auth/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "alice@example.com", web: true }),
      }),
      {},
      () => acctStub,
      {
        resolveDirectoryStub: () => dirStub,
        emailSender: {
          send: async (msg) => {
            sentEmails.push(msg);
          },
        },
      },
    );
    expect(startRes.status).toBe(200);
    expect(sentEmails.length).toBe(1);
    const text = sentEmails[0]?.text ?? "";
    expect(text).toContain("/auth/click?email=alice%40example.com&code=654321");

    const clickRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/auth/click?email=alice%40example.com&code=654321"),
      {},
      () => acctStub,
      { resolveDirectoryStub: () => dirStub },
    );
    expect(clickRes.status).toBe(302);
    expect(clickRes.headers.get("Location")).toBe("/mcp_servers");
    expect(clickRes.headers.get("Set-Cookie") ?? "").toContain(`${SESSION_COOKIE_NAME}=${webToken}`);
  });

  it("handles brand-new user magic-link -> /auth/login inline username claim -> <username>.mcpfs.xyz/apps", async () => {
    const handoffToken = generateWebHandoffToken("newuser");
    const webToken = generateDeviceToken("newuser");
    const dirStub = makeDirectoryStub({
      verifyChallenge: vi.fn(async () => ({
        ok: true as const,
        value: {
          status: "needs_username" as const,
          email: "new@example.com",
          claimToken: "claim-new-123",
          suggestedUsername: "newuser",
        },
      })),
      claimUsername: vi.fn(async (claimToken, username) => {
        expect(claimToken).toBe("claim-new-123");
        expect(username).toBe("newuser");
        return { ok: true as const, value: { email: "new@example.com", username: "newuser" } };
      }),
    });
    const acctStub = makeStub({
      webHandoff: vi.fn(async (userId, action) => {
        if (action.mode === "create") {
          return {
            ok: true as const,
            value: {
              webLoginUrl: `https://${userId}.mcpfs.xyz/auth/session?t=${encodeURIComponent(handoffToken)}`,
              expiresAt: "2026-06-01T00:01:00.000Z",
            },
          };
        }
        return {
          ok: true as const,
          value: {
            userId,
            deviceId: "web-new-1",
            deviceName: "Web browser",
            token: webToken,
            expiresAt: "2026-07-01T00:00:00.000Z",
          },
        };
      }),
    });

    // 1. Clicking email link on apex redirects to /auth/login?claim=...&suggested=...
    const clickRes = await handleWorkerRequest(
      new Request("https://mcpfs.xyz/auth/click?email=new%40example.com&code=112233"),
      {},
      () => acctStub,
      { resolveDirectoryStub: () => dirStub },
    );
    expect(clickRes.status).toBe(302);
    expect(clickRes.headers.get("Location")).toBe(
      "/auth/login?claim=claim-new-123&suggested=newuser",
    );

    // 2. Submitting username claim from /auth/login returns handoff redirect to https://newuser.mcpfs.xyz/auth/session?t=...
    const claimRes = await handleWorkerRequest(
      new Request("https://mcpfs.xyz/api/auth/complete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          claimToken: "claim-new-123",
          username: "newuser",
          web: true,
          returnTo: "/apps",
        }),
      }),
      {},
      () => acctStub,
      { resolveDirectoryStub: () => dirStub },
    );
    expect(claimRes.status).toBe(200);
    const claimBody = await claimRes.json();
    expect(claimBody).toMatchObject({
      status: "authenticated",
      username: "newuser",
      redirectUrl: `https://newuser.mcpfs.xyz/auth/session?t=${encodeURIComponent(handoffToken)}`,
    });

    // 3. Redeeming handoff on newuser.mcpfs.xyz sets HttpOnly cookie and lands on /mcp_servers
    const redeemRes = await handleWorkerRequest(
      new Request(`https://newuser.mcpfs.xyz/auth/session?t=${encodeURIComponent(handoffToken)}`),
      {},
      () => acctStub,
    );
    expect(redeemRes.status).toBe(302);
    expect(redeemRes.headers.get("Location")).toBe("/mcp_servers");
    expect(redeemRes.headers.get("Set-Cookie") ?? "").toContain(`${SESSION_COOKIE_NAME}=${webToken}`);
  });

  it.each([
    { returnTo: "/apps", expected: "/mcp_servers?connected=linear", error: false, syncError: false },
    { returnTo: "/mcp_servers/server%3Alinear", expected: "/mcp_servers/server%3Alinear?connected=linear", error: false, syncError: false },
    { returnTo: "/mcp_servers/server%3Alinear", expected: "/mcp_servers/server%3Alinear?error=Sync%20failed", error: false, syncError: true },
    { returnTo: "/mcp_servers/server%3Alinear", expected: "/mcp_servers/server%3Alinear?error=Sign-in%20cancelled", error: true, syncError: false },
  ])("returns MCP OAuth callbacks to $returnTo (error=$error, syncError=$syncError)", async ({ returnTo, expected, error, syncError }) => {
    const flowToken = generateOAuthFlowToken("alice");
    const flowHash = await sha256Hex(flowToken);
    const cookieNonce = "nonce-apps-callback-test";
    const nonceHash = await sha256Hex(cookieNonce);
    const masterKey = resolveMasterKeyMaterial("test-master-key-apps", "alice.mcpfs.xyz");
    const sealedState = await sealFlowState(
      {
        v: 1,
        accountId: "alice",
        serverName: "linear",
        flowHash,
        nonceHash,
        exp: Date.now() + 60_000,
      },
      masterKey,
    );

    const stub = makeStub({
      completeOAuthFlow: vi.fn(async () => error ? ({
        ok: false as const, status: 400, error: "Sign-in cancelled", errorCode: "oauth_declined", extra: { returnTo },
      }) : ({
        ok: true as const,
        value: {
          serverName: "linear",
          generation: 1,
          toolsCount: 7,
          returnTo,
          ...(syncError ? { syncError: "Sync failed" } : {}),
        },
      })),
    });

    const cbRes = await handleWorkerRequest(
      new Request(
        `https://alice.mcpfs.xyz/auth/mcp/callback?code=auth-code&state=${encodeURIComponent(sealedState)}`,
        { headers: { Cookie: `${OAUTH_FLOW_COOKIE_NAME}=${cookieNonce}` } },
      ),
      { MCPFS_MASTER_KEY: "test-master-key-apps" },
      () => stub,
    );
    expect(cbRes.status).toBe(302);
    expect(cbRes.headers.get("Location")).toBe(expected);
    expect(cbRes.headers.get("Set-Cookie") ?? "").toContain("Max-Age=0");
  });

  it("extracts enriched Devices metadata (ip, location, userAgent) and marks isCurrent in /api/sessions", async () => {
    const req = new Request("https://alice.mcpfs.xyz/api/sessions", {
      headers: {
        "CF-Connecting-IP": "203.0.113.42",
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/131.0.0.0",
      },
    });
    Object.defineProperty(req, "cf", {
      value: { city: "London", regionCode: "ENG", country: "GB" },
    });
    expect(extractSessionRequestMeta(req)).toEqual({
      ip: "203.0.113.42",
      location: "London, GB",
      userAgent: "macOS · Chrome",
    });

    expect(summarizeClientUserAgent("mcpfs-cli/0.2.0 (darwin arm64)")).toBe("mcpfs-cli/0.2.0");
    expect(summarizeClientUserAgent("ChatGPT-User/1.0")).toBe("ChatGPT");
    expect(summarizeClientUserAgent("Claude-User/1.0")).toBe("Claude");

    const xffReq = new Request("https://alice.mcpfs.xyz/api/sessions", {
      headers: {
        "X-Forwarded-For": "198.51.100.7, 10.0.0.1",
        "User-Agent": "mcpfs-cli/0.2.0",
      },
    });
    Object.defineProperty(xffReq, "cf", { value: { country: "US" } });
    expect(extractSessionRequestMeta(xffReq)).toEqual({
      ip: "198.51.100.7",
      location: "US",
      userAgent: "mcpfs-cli/0.2.0",
    });

    const baseMs = Date.parse("2026-06-01T12:00:00.000Z");
    const prev = {
      lastSeenAt: new Date(baseMs).toISOString(),
      ip: "203.0.113.42",
      location: "London, GB",
    };
    expect(
      shouldRefreshSessionActivity(prev, baseMs + 60_000, {
        ip: "203.0.113.42",
        location: "London, GB",
      }),
    ).toBe(false);
    expect(
      shouldRefreshSessionActivity(prev, baseMs + 60_000, {
        ip: "198.51.100.9",
        location: "London, GB",
      }),
    ).toBe(true);
    expect(
      shouldRefreshSessionActivity(prev, baseMs + 60_000, {
        ip: "203.0.113.42",
        location: "Paris, FR",
      }),
    ).toBe(true);
    expect(
      shouldRefreshSessionActivity(prev, baseMs + 5 * 60_000, {
        ip: "203.0.113.42",
        location: "London, GB",
      }),
    ).toBe(true);

    const webToken = generateDeviceToken("alice");
    const stub = makeStub({
      verifyDeviceToken: vi.fn(async (tok) =>
        tok === webToken ? { deviceId: "web-1", deviceName: "Web browser", userId: "alice" } : null,
      ),
      listSessions: vi.fn(async () => ({
        sessions: [
          {
            deviceId: "web-1",
            deviceName: "Web browser",
            kind: "web" as const,
            createdAt: "2026-06-01T00:00:00.000Z",
            lastSeenAt: "2026-06-01T00:10:00.000Z",
            expiresAt: "2026-07-01T00:00:00.000Z",
            ip: "203.0.113.42",
            location: "London, ENG, GB",
            userAgent: "Chrome",
          },
          {
            deviceId: "cli-1",
            deviceName: "macbook",
            kind: "cli" as const,
            createdAt: "2026-06-01T00:00:00.000Z",
            lastSeenAt: "2026-06-01T00:05:00.000Z",
            expiresAt: "2026-07-01T00:00:00.000Z",
          },
          {
            deviceId: "oauth-1",
            deviceName: "ChatGPT",
            kind: "oauth" as const,
            createdAt: "2026-06-01T00:00:00.000Z",
            expiresAt: "2026-07-01T00:00:00.000Z",
            allowedServers: ["linear"],
          },
        ],
      })),
    });

    const res = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/sessions", {
        headers: { Cookie: `${SESSION_COOKIE_NAME}=${webToken}` },
      }),
      {},
      () => stub,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      sessions: [
        {
          deviceId: "web-1",
          deviceName: "Web browser",
          kind: "web",
          createdAt: "2026-06-01T00:00:00.000Z",
          lastSeenAt: "2026-06-01T00:10:00.000Z",
          expiresAt: "2026-07-01T00:00:00.000Z",
          ip: "203.0.113.42",
          location: "London, ENG, GB",
          userAgent: "Chrome",
          isCurrent: true,
        },
        {
          deviceId: "cli-1",
          deviceName: "macbook",
          kind: "cli",
          createdAt: "2026-06-01T00:00:00.000Z",
          lastSeenAt: "2026-06-01T00:05:00.000Z",
          expiresAt: "2026-07-01T00:00:00.000Z",
          isCurrent: false,
        },
        {
          deviceId: "oauth-1",
          deviceName: "ChatGPT",
          kind: "oauth",
          createdAt: "2026-06-01T00:00:00.000Z",
          expiresAt: "2026-07-01T00:00:00.000Z",
          allowedServers: ["linear"],
          isCurrent: false,
        },
      ],
    });
  });

  it("serves /settings SPA with private, no-cache and enriches GET /api/me with account email", async () => {
    const token = generateDeviceToken("alice");
    const stub = makeStub({
      verifyDeviceToken: vi.fn(async (t) =>
        t === token
          ? { userId: "alice", deviceId: "web-1", deviceName: "Browser", kind: "web" as const }
          : null,
      ),
    });
    const dirStub: DirectoryStub = {
      createChallenge: vi.fn(),
      verifyChallenge: vi.fn(),
      claimUsername: vi.fn(),
      registerOAuthClient: vi.fn(),
      getOAuthClient: vi.fn(),
      getAccountProfile: vi.fn(async (username: string) => ({
        username,
        email: "alice@example.com",
        createdAt: "2026-01-15T12:00:00.000Z",
      })),
    };
    const fakeAssets = {
      fetch: async () =>
        new Response("<!doctype html><div id='root'></div>", {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        }),
    };

    const settingsRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/settings"),
      {},
      () => stub,
      { assets: fakeAssets, resolveDirectoryStub: () => dirStub },
    );
    expect(settingsRes.status).toBe(200);
    expect(settingsRes.headers.get("Cache-Control")).toBe("private, no-cache");

    const meRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/me", {
        headers: { Cookie: `${SESSION_COOKIE_NAME}=${token}` },
      }),
      {},
      () => stub,
      { assets: fakeAssets, resolveDirectoryStub: () => dirStub },
    );
    expect(meRes.status).toBe(200);
    expect(meRes.headers.get("Cache-Control")).toBe("private, no-store");
    const meJson: {
      authenticated: boolean;
      username?: string;
      email?: string;
      accountUrl?: string;
      mcpUrl?: string;
    } = await meRes.json();
    expect(meJson).toMatchObject({
      authenticated: true,
      username: "alice",
      email: "alice@example.com",
      accountUrl: "https://alice.mcpfs.xyz",
      mcpUrl: "https://alice.mcpfs.xyz/mcp",
    });
  });

  it("revokes only other sessions on POST /api/sessions/revoke-others with CSRF + scope guards, and clears cookie on DELETE /api/sessions", async () => {
    const webToken = generateDeviceToken("alice");
    const scopedToken = generateDeviceToken("alice");
    const revokeAllSpy = vi.fn(async (exceptDeviceId?: string) => ({
      revoked: exceptDeviceId ? 2 : 3,
    }));
    const stub = makeStub({
      verifyDeviceToken: vi.fn(async (t) => {
        if (t === webToken) {
          return {
            userId: "alice",
            deviceId: "web-current",
            deviceName: "Browser",
            kind: "web" as const,
          };
        }
        if (t === scopedToken) {
          return {
            userId: "alice",
            deviceId: "oauth-scoped",
            deviceName: "Scoped",
            kind: "oauth" as const,
            allowedServers: ["linear"],
          };
        }
        return null;
      }),
      revokeAllSessions: revokeAllSpy,
    });

    // Unauthenticated rejected with 401
    const unauthRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/sessions/revoke-others", { method: "POST" }),
      {},
      () => stub,
    );
    expect(unauthRes.status).toBe(401);

    // Cross-origin CSRF blocked with 403
    const csrfRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/sessions/revoke-others", {
        method: "POST",
        headers: {
          Cookie: `${SESSION_COOKIE_NAME}=${webToken}`,
          Origin: "https://evil.example",
          "X-Requested-With": "mcpfs-web",
        },
      }),
      {},
      () => stub,
    );
    expect(csrfRes.status).toBe(403);

    // Scoped OAuth token blocked with 403
    const scopedRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/sessions/revoke-others", {
        method: "POST",
        headers: { Authorization: `Bearer ${scopedToken}` },
      }),
      {},
      () => stub,
    );
    expect(scopedRes.status).toBe(403);

    // Legitimate same-origin web cookie call revokes all EXCEPT current session
    const okRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/sessions/revoke-others", {
        method: "POST",
        headers: {
          Cookie: `${SESSION_COOKIE_NAME}=${webToken}`,
          Origin: "https://alice.mcpfs.xyz",
          "X-Requested-With": "mcpfs-web",
        },
      }),
      {},
      () => stub,
    );
    expect(okRes.status).toBe(200);
    const okJson: { revoked: number; keptDeviceId: string } = await okRes.json();
    expect(okJson).toEqual({ revoked: 2, keptDeviceId: "web-current" });
    expect(revokeAllSpy).toHaveBeenCalledWith("web-current");

    // DELETE /api/sessions revokes all and clears browser cookie
    const deleteAllRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/sessions", {
        method: "DELETE",
        headers: {
          Cookie: `${SESSION_COOKIE_NAME}=${webToken}`,
          Origin: "https://alice.mcpfs.xyz",
          "X-Requested-With": "mcpfs-web",
        },
      }),
      {},
      () => stub,
    );
    expect(deleteAllRes.status).toBe(200);
    expect(deleteAllRes.headers.get("Set-Cookie")).toContain("Max-Age=0");
    expect(revokeAllSpy).toHaveBeenCalledWith();
  });
});

function toSqliteParam(v: SqlStorageValue): string | number | Uint8Array | null {
  if (v === null) return null;
  if (typeof v === "string" || typeof v === "number") return v;
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  return String(v);
}

function isRecordOfSqlValues(value: unknown): value is Record<string, SqlStorageValue> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function makeRealSqliteStorage(): { db: DatabaseSync; sql: SqlExecLike } {
  const db = new DatabaseSync(":memory:");
  const sql: SqlExecLike = {
    exec<T extends Record<string, SqlStorageValue> = Record<string, SqlStorageValue>>(
      query: string,
      ...bindings: unknown[]
    ): { toArray(): T[] } {
      const trimmed = query.trim();
      const isMultiStatement = trimmed.includes(";") && bindings.length === 0;
      if (isMultiStatement && !trimmed.toUpperCase().startsWith("SELECT")) {
        db.exec(trimmed);
        return { toArray: () => [] };
      }
      const stmt = db.prepare(trimmed);
      const params = bindings.map((b) =>
        b === null || typeof b === "string" || typeof b === "number" || b instanceof ArrayBuffer
          ? toSqliteParam(b)
          : null,
      );
      const upper = trimmed.toUpperCase();
      const rawRows: unknown[] =
        upper.startsWith("SELECT") ||
        upper.startsWith("PRAGMA") ||
        upper.includes(" RETURNING ")
          ? stmt.all(...params)
          : (stmt.run(...params), []);
      const rows: T[] = [];
      for (const r of rawRows) {
        if (isRecordOfSqlValues(r)) {
          const plain: Record<string, SqlStorageValue> = {};
          for (const [k, v] of Object.entries(r)) {
            plain[k] = v;
          }
          rows.push(Object.assign(Object.create(null), plain));
        }
      }
      return { toArray: () => rows };
    },
  };
  return { db, sql };
}

describe("activity IDs, metadata enrichment, backfill, and routes", () => {
  it("generates unique Stripe-style act_<22-char base62> activity IDs", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const id = generateActivityId();
      expect(id).toMatch(ACTIVITY_ID_RE);
      expect(id.length).toBe(26);
      expect(seen.has(id)).toBe(false);
      seen.add(id);
    }
  });

  it("captures enriched metadata on runAuditedRpcCall without persisting arguments, outputs, or secrets", async () => {
    const { db, sql } = makeRealSqliteStorage();
    ensureAccountSchema(sql);

    db.prepare(
      `INSERT INTO device_sessions
         (device_id, device_name, kind, token_hash, location, client_ip, user_agent, created_at, expires_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "dev-agent-1",
      "Agent: Triage Bot",
      "agent",
      "hash-1",
      "London, GB",
      "203.0.113.10",
      "mcpfs-cli/1.2.3",
      "2026-04-01T00:00:00.000Z",
      Date.now() + 60_000,
    );
    db.prepare(
      `INSERT INTO agents
         (id, name, provider, model, system_prompt, allowed_servers_json, skills_json, session_device_id, has_credentials, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "ag_triage_01",
      "Triage Bot",
      "openai",
      "gpt-5",
      "",
      '["github"]',
      "[]",
      "dev-agent-1",
      1,
      "active",
      "2026-04-01T00:00:00.000Z",
      "2026-04-01T00:00:00.000Z",
    );

    const secretArg = "ghp_1234567890abcdef1234567890abcdef1234";
    const secretOutput = "TOP_SECRET_TOOL_RESULT_PAYLOAD_9999";

    await runAuditedRpcCall({
      sql,
      auditLock: new AsyncMutex(),
      armPruneCallLog: async () => undefined,
      input: {
        server: "github",
        tool: "list_issues",
        arguments: { token: secretArg, repo: "leostera/mcpfs" },
      },
      deviceId: "dev-agent-1",
      requestMeta: {
        location: "San Francisco, US",
        ip: "198.51.100.42",
        userAgent: "macOS · Chrome",
      },
      executeUpstream: async () => ({
        content: [{ type: "text", text: secretOutput }],
        isError: false,
      }),
    });

    await runAuditedRpcCall({
      sql,
      auditLock: new AsyncMutex(),
      armPruneCallLog: async () => undefined,
      input: { server: "github", tool: "create_issue", arguments: { body: secretArg } },
      deviceId: "dev-agent-1",
      executeUpstream: async () => ({
        content: [{ type: "text", text: `leaked ${secretArg}` }],
        isError: true,
      }),
    });

    await expect(
      runAuditedRpcCall({
        sql,
        auditLock: new AsyncMutex(),
        armPruneCallLog: async () => undefined,
        input: { server: "github", tool: "delete_repo", arguments: {} },
        deviceId: "dev-agent-1",
        executeUpstream: async () => {
          throw new HttpError(502, `Upstream rejected Bearer ${secretArg}`);
        },
      }),
    ).rejects.toThrow();

    const calls = queryAuditCalls(sql, { limit: 10 });
    expect(calls).toHaveLength(3);

    const okCall = calls.find((c) => c.tool === "list_issues");
    expect(okCall).toBeDefined();
    expect(okCall?.id).toMatch(ACTIVITY_ID_RE);
    expect(okCall?.deviceName).toBe("Agent: Triage Bot");
    expect(okCall?.sessionKind).toBe("agent");
    expect(okCall?.agentId).toBe("ag_triage_01");
    expect(okCall?.agentName).toBe("Triage Bot");
    expect(okCall?.location).toBe("San Francisco, US");
    expect(okCall?.ip).toBe("198.51.100.42");
    expect(okCall?.userAgent).toBe("macOS · Chrome");
    expect(okCall?.isError).toBe(false);
    expect(okCall?.errorSummary).toBeUndefined();

    const detail = readAuditCallById(sql, okCall?.id ?? "");
    expect(detail).toEqual(okCall);
    expect(getAuditCallOrThrow(sql, okCall?.id ?? "")).toEqual({ call: okCall });
    expect(() => getAuditCallOrThrow(sql, okCall?.id ?? "", ["linear"])).toThrow(HttpError);

    const toolErrCall = calls.find((c) => c.tool === "create_issue");
    expect(toolErrCall?.isError).toBe(true);
    expect(toolErrCall?.errorSummary).toBe("Tool returned an error response");

    const secretErrCall = calls.find((c) => c.tool === "delete_repo");
    expect(secretErrCall?.isError).toBe(true);
    expect(secretErrCall?.errorSummary).toBe("Tool call failed (HTTP 502)");

    const rawDump = JSON.stringify(db.prepare("SELECT * FROM call_log").all());
    expect(rawDump).not.toContain(secretArg);
    expect(rawDump).not.toContain(secretOutput);
    expect(rawDump).not.toContain("leostera/mcpfs");
  });

  it("migrates legacy call_log tables safely and backfills metadata via LEFT JOIN", () => {
    const { db, sql } = makeRealSqliteStorage();

    db.exec(`
      CREATE TABLE call_log (
        id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        server TEXT NOT NULL,
        tool TEXT NOT NULL,
        at TEXT NOT NULL,
        at_ms INTEGER NOT NULL,
        duration_ms INTEGER NOT NULL,
        is_error INTEGER NOT NULL DEFAULT 0
      );
    `);
    db.prepare(
      `INSERT INTO call_log (id, device_id, server, tool, at, at_ms, duration_ms, is_error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "legacy-uuid-1234",
      "dev-laptop-1",
      "linear",
      "list_issues",
      "2026-03-01T10:00:00.000Z",
      1772359200000,
      42,
      0,
    );

    ensureAccountSchema(sql);

    db.prepare(
      `INSERT INTO device_sessions
         (device_id, device_name, kind, token_hash, location, client_ip, user_agent, created_at, expires_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "dev-laptop-1",
      "Leo's MacBook Pro",
      "device",
      "hash-laptop",
      "London, GB",
      "192.0.2.5",
      "mcpfs/0.9.0",
      "2026-03-01T09:00:00.000Z",
      Date.now() + 60_000,
    );

    const listed = queryAuditCalls(sql, { limit: 10 });
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      id: "legacy-uuid-1234",
      deviceId: "dev-laptop-1",
      deviceName: "Leo's MacBook Pro",
      sessionKind: "cli",
      location: "London, GB",
      ip: "192.0.2.5",
      userAgent: "mcpfs/0.9.0",
      server: "linear",
      tool: "list_issues",
    });

    expect(readAuditCallById(sql, "legacy-uuid-1234")).toEqual(listed[0]);
    expect(readAuditCallById(sql, "act_nonexistent00000000000")).toBeNull();
  });

  it("backfills call_log.device_name and session_kind before revoking, deduping, or pruning device_sessions", () => {
    const { sql } = makeRealSqliteStorage();
    ensureAccountSchema(sql);
    const storage = {
      sql,
      transactionSync: <T,>(fn: () => T): T => fn(),
    };
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    // 1. Revoking a session preserves device_name and session_kind on legacy call_log rows
    sql.exec(
      `INSERT INTO device_sessions (device_id, device_name, kind, token_hash, created_at, expires_at_ms)
       VALUES (?, ?, ?, ?, ?, ?)`,
      "dev-revoke-1",
      "Mac Studio",
      "device",
      "hash-revoke",
      nowIso,
      nowMs + 60_000,
    );
    sql.exec(
      `INSERT INTO call_log (id, device_id, server, tool, duration_ms, is_error, at_ms, at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      "act_revoke00000000000000",
      "dev-revoke-1",
      "github",
      "list_prs",
      15,
      0,
      nowMs,
      nowIso,
    );
    expect(revokeSessionAndPauseAgentAtomic(storage, "dev-revoke-1", nowIso)).toBe(true);
    const afterRevoke = readAuditCallById(sql, "act_revoke00000000000000");
    expect(afterRevoke?.deviceName).toBe("Mac Studio");
    expect(afterRevoke?.sessionKind).toBe("cli");

    // 2. Re-logging (dedup) preserves device_name and session_kind before replacing the old session
    sql.exec(
      `INSERT INTO device_sessions (device_id, device_name, kind, token_hash, created_at, expires_at_ms)
       VALUES (?, ?, ?, ?, ?, ?)`,
      "dev-dedup-old",
      "Work Laptop",
      "cli",
      "hash-dedup-old",
      nowIso,
      nowMs + 60_000,
    );
    sql.exec(
      `INSERT INTO call_log (id, device_id, server, tool, duration_ms, is_error, at_ms, at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      "act_dedup000000000000000",
      "dev-dedup-old",
      "linear",
      "list_issues",
      22,
      0,
      nowMs,
      nowIso,
    );
    insertDeviceSessionAtomic(storage, {
      deviceId: "dev-dedup-new",
      deviceName: "Work Laptop",
      kind: "cli",
      tokenHash: "hash-dedup-new",
      createdAt: nowIso,
      expiresAtMs: nowMs + 120_000,
      allowedServersJson: null,
    });
    const afterDedup = readAuditCallById(sql, "act_dedup000000000000000");
    expect(afterDedup?.deviceName).toBe("Work Laptop");
    expect(afterDedup?.sessionKind).toBe("cli");

    // 3. Pruning expired sessions preserves device_name and session_kind before deleting
    sql.exec(
      `INSERT INTO device_sessions (device_id, device_name, kind, token_hash, created_at, expires_at_ms)
       VALUES (?, ?, ?, ?, ?, ?)`,
      "dev-expired-1",
      "Claude Code",
      "oauth",
      "hash-exp",
      nowIso,
      nowMs - 1_000,
    );
    sql.exec(
      `INSERT INTO call_log (id, device_id, server, tool, duration_ms, is_error, at_ms, at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      "act_expired0000000000000",
      "dev-expired-1",
      "mcpfs",
      "search_tools",
      11,
      0,
      nowMs - 5_000,
      nowIso,
    );
    pruneExpiredSessionsAndPauseAgentsAtomic(storage, nowMs);
    const afterPrune = readAuditCallById(sql, "act_expired0000000000000");
    expect(afterPrune?.deviceName).toBe("Claude Code");
    expect(afterPrune?.sessionKind).toBe("oauth");
  });

  it("serves GET /api/audit/:id (200, 404, 403 scoped) and /activity/* SPA routes", async () => {
    const token = generateDeviceToken("alice");
    const actId = generateActivityId();
    const sampleCall: AuditCallEntry = {
      id: actId,
      deviceId: "dev-mac",
      deviceName: "MacBook Pro",
      sessionKind: "cli",
      location: "London, GB",
      ip: "203.0.113.9",
      userAgent: "mcpfs/1.0.0",
      server: "github",
      tool: "list_prs",
      at: "2026-04-14T12:00:00.000Z",
      durationMs: 88,
      isError: false,
    };

    const stub = makeStub({
      verifyDeviceToken: vi.fn(async (tok) =>
        tok === token
          ? { userId: "alice", deviceId: "dev-mac", deviceName: "MacBook Pro" }
          : null,
      ),
      getAuditCall: vi.fn(
        async (
          id: string,
          allowedServers?: readonly string[],
        ): ReturnType<AccountStub["getAuditCall"]> => {
          if (id !== actId) {
            return {
              ok: false,
              status: 404,
              error: `Unknown activity record "${id}"`,
              errorCode: "activity_not_found",
            };
          }
          if (allowedServers !== undefined && !allowedServers.includes(sampleCall.server)) {
            return {
              ok: false,
              status: 403,
              error: 'Device session is not allowed to view activity for server "github"',
            };
          }
          return { ok: true, value: { call: sampleCall } };
        },
      ),
    });

    const okRes = await handleWorkerRequest(
      new Request(`https://alice.mcpfs.xyz/api/audit/${actId}`, {
        headers: { Authorization: `Bearer ${token}` },
      }),
      {},
      () => stub,
    );
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ call: sampleCall });

    const notFoundRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/audit/act_0000000000000000000000", {
        headers: { Authorization: `Bearer ${token}` },
      }),
      {},
      () => stub,
    );
    expect(notFoundRes.status).toBe(404);

    const scopedToken = generateDeviceToken("alice");
    const scopedStub = makeStub({
      verifyDeviceToken: vi.fn(async (tok) =>
        tok === scopedToken
          ? {
              userId: "alice",
              deviceId: "dev-scoped",
              deviceName: "Scoped Client",
              allowedServers: ["linear"],
            }
          : null,
      ),
      getAuditCall: stub.getAuditCall,
    });
    const forbiddenRes = await handleWorkerRequest(
      new Request(`https://alice.mcpfs.xyz/api/audit/${actId}`, {
        headers: { Authorization: `Bearer ${scopedToken}` },
      }),
      {},
      () => scopedStub,
    );
    expect(forbiddenRes.status).toBe(403);

    const mockAssets = {
      fetch: vi.fn(
        async () =>
          new Response('<!doctype html><html><body><div id="root"></div></body></html>', {
            status: 200,
            headers: { "Content-Type": "text/html; charset=utf-8" },
          }),
      ),
    };
    const spaRes = await handleWorkerRequest(
      new Request(`https://alice.mcpfs.xyz/activity/${actId}`),
      {},
      () => stub,
      { assets: mockAssets },
    );
    expect(spaRes.status).toBe(200);
    expect(spaRes.headers.get("Content-Type")).toContain("text/html");
    expect(spaRes.headers.get("Cache-Control")).toBe("private, no-cache");

    expect(sanitizeWebReturnTo(`/activity/${actId}`)).toBe(`/activity/${actId}`);
  });
});
