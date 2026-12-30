import { z } from "zod";
import { googleTemplates } from "./google/index.js";
import { isRecord } from "../types.js";
import { defineConnectorTool, type ConnectorTemplate } from "./types.js";

function httpsUrl(host: string, path = ""): string {
  return `https://${host}${path}`;
}

function cdnLogo(file: string): string {
  return httpsUrl("cdn.mcpfs.xyz", `/logos/${file}`);
}

const safeId = z.string().regex(/^[A-Za-z0-9._-]{1,256}$/, "Invalid identifier");

async function adaptGitHubTokenResponse(response: Response): Promise<Response> {
  if (response.status !== 200) return response;
  const raw: unknown = await response.json().catch(() => null);
  const body = isRecord(raw) ? raw : null;
  const status = body && typeof body.error === "string" ? 400 : 200;
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const SLACK_UNAUTH_ERRORS = new Set([
  "invalid_auth",
  "not_authed",
  "token_revoked",
  "token_expired",
  "account_inactive",
]);

function checkSlackAnswerError(json: unknown) {
  if (!isRecord(json) || json.ok !== false) return null;
  const code = typeof json.error === "string" ? json.error : "unknown_error";
  if (SLACK_UNAUTH_ERRORS.has(code)) {
    return { unauthorized: true as const };
  }
  return { unauthorized: false as const, status: 400, message: code };
}

export const CONNECTOR_TEMPLATES: readonly ConnectorTemplate[] = [
  ...googleTemplates,
  {
    id: "spotify",
    name: "spotify",
    title: "Spotify",
    category: "productivity",
    kind: "oauth_api",
    apiOrigin: httpsUrl("api.spotify.com"),
    hosts: ["api.spotify.com"],
    reference: httpsUrl("developer.spotify.com", "/documentation/web-api"),
    badge: "SP",
    color: "#1db954",
    logoUrl: cdnLogo("spotify.svg"),
    description: "Inspect playback, search tracks, browse playlists, and control Spotify.",
    oauth: {
      authorizeUrl: httpsUrl("accounts.spotify.com", "/authorize"),
      tokenUrl: httpsUrl("accounts.spotify.com", "/api/token"),
      consoleUrl: httpsUrl("developer.spotify.com", "/dashboard"),
      scopes: [
        "user-read-playback-state",
        "user-modify-playback-state",
        "user-read-currently-playing",
        "playlist-read-private",
        "user-library-read",
      ],
      scopeSeparator: " ",
      authorizeParams: { show_dialog: "true" },
      tokenAuth: "basic",
      pkce: true,
      envClientIdKey: "OAUTH_SPOTIFY_CLIENT_ID",
      envClientSecretKey: "OAUTH_SPOTIFY_CLIENT_SECRET",
    },
    tools: [
      defineConnectorTool({
        name: "get_me",
        description: "Get the signed-in Spotify user profile.",
        schema: z.object({}).strict(),
        idempotent: true,
        run: (api) => api.request("GET", "/v1/me"),
      }),
      defineConnectorTool({
        name: "currently_playing",
        description: "Get the track or episode currently playing on Spotify.",
        schema: z.object({}).strict(),
        idempotent: true,
        run: (api) =>
          api.request("GET", "/v1/me/player/currently-playing", {
            query: { additional_types: "track,episode" },
          }),
      }),
      defineConnectorTool({
        name: "list_playlists",
        description: "List the signed-in user's Spotify playlists.",
        schema: z
          .object({
            limit: z.number().int().min(1).max(50).optional(),
            offset: z.number().int().min(0).optional(),
          })
          .strict(),
        idempotent: true,
        run: (api, input) =>
          api.request("GET", "/v1/me/playlists", {
            query: {
              limit: String(input.limit ?? 20),
              offset: input.offset !== undefined ? String(input.offset) : undefined,
            },
          }),
      }),
      defineConnectorTool({
        name: "search",
        description: "Search Spotify tracks, albums, artists, or playlists.",
        schema: z
          .object({
            query: z.string().min(1).max(256),
            type: z.enum(["track", "album", "artist", "playlist"]).optional().describe("Default track."),
            limit: z.number().int().min(1).max(50).optional(),
          })
          .strict(),
        idempotent: true,
        run: (api, input) =>
          api.request("GET", "/v1/search", {
            query: {
              q: input.query,
              type: input.type ?? "track",
              limit: String(input.limit ?? 10),
            },
          }),
      }),
      defineConnectorTool({
        name: "pause",
        description: "Pause Spotify playback on the active device.",
        schema: z.object({ deviceId: z.string().max(128).optional() }).strict(),
        idempotent: true,
        async run(api, input) {
          await api.request("PUT", "/v1/me/player/pause", {
            query: { device_id: input.deviceId },
          });
          return { ok: true };
        },
      }),
    ],
  },
  {
    id: "strava",
    name: "strava",
    title: "Strava",
    category: "productivity",
    kind: "oauth_api",
    apiOrigin: httpsUrl("www.strava.com"),
    hosts: ["www.strava.com"],
    reference: httpsUrl("developers.strava.com", "/docs/reference/"),
    badge: "SV",
    color: "#fc4c02",
    logoUrl: cdnLogo("strava.svg"),
    description: "Inspect athlete profile, recent workouts, and activity stats.",
    oauth: {
      authorizeUrl: httpsUrl("www.strava.com", "/oauth/authorize"),
      tokenUrl: httpsUrl("www.strava.com", "/oauth/token"),
      consoleUrl: httpsUrl("www.strava.com", "/settings/api"),
      scopes: ["read", "activity:read_all"],
      scopeSeparator: ",",
      tokenAuth: "body",
      pkce: false,
      envClientIdKey: "OAUTH_STRAVA_CLIENT_ID",
      envClientSecretKey: "OAUTH_STRAVA_CLIENT_SECRET",
    },
    tools: [
      defineConnectorTool({
        name: "get_athlete",
        description: "Get the authenticated Strava athlete profile.",
        schema: z.object({}).strict(),
        idempotent: true,
        run: (api) => api.request("GET", "/api/v3/athlete"),
      }),
      defineConnectorTool({
        name: "list_activities",
        description: "List recent Strava activities for the authenticated athlete.",
        schema: z
          .object({
            perPage: z.number().int().min(1).max(100).optional().describe("Default 20."),
            page: z.number().int().min(1).optional(),
            after: z.number().int().optional().describe("Epoch seconds lower bound."),
            before: z.number().int().optional().describe("Epoch seconds upper bound."),
          })
          .strict(),
        idempotent: true,
        run: (api, input) =>
          api.request("GET", "/api/v3/athlete/activities", {
            query: {
              per_page: String(input.perPage ?? 20),
              page: input.page !== undefined ? String(input.page) : undefined,
              after: input.after !== undefined ? String(input.after) : undefined,
              before: input.before !== undefined ? String(input.before) : undefined,
            },
          }),
      }),
      defineConnectorTool({
        name: "get_activity",
        description: "Get detailed telemetry for one Strava activity by ID.",
        schema: z.object({ id: z.number().int().positive() }).strict(),
        idempotent: true,
        run: (api, input) => api.request("GET", `/api/v3/activities/${input.id}`),
      }),
    ],
  },
  {
    id: "github-rest",
    name: "github-rest",
    title: "GitHub REST",
    category: "developer",
    kind: "oauth_api",
    apiOrigin: httpsUrl("api.github.com"),
    hosts: ["api.github.com"],
    reference: httpsUrl("docs.github.com", "/en/rest"),
    badge: "GR",
    color: "#24292f",
    logoUrl: cdnLogo("github.png"),
    description: "Call GitHub REST API v3 with OAuth 2.0 for repos, issues, PRs, and search.",
    defaultHeaders: {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    },
    oauth: {
      authorizeUrl: httpsUrl("github.com", "/login/oauth/authorize"),
      tokenUrl: httpsUrl("github.com", "/login/oauth/access_token"),
      consoleUrl: httpsUrl("github.com", "/settings/developers"),
      scopes: ["repo", "read:user", "notifications"],
      scopeSeparator: " ",
      authorizeParams: { prompt: "select_account" },
      tokenAuth: "body",
      pkce: true,
      envClientIdKey: "OAUTH_GITHUB_CLIENT_ID",
      envClientSecretKey: "OAUTH_GITHUB_CLIENT_SECRET",
      adaptTokenResponse: adaptGitHubTokenResponse,
    },
    tools: [
      defineConnectorTool({
        name: "get_me",
        description: "Get the authenticated GitHub user.",
        schema: z.object({}).strict(),
        idempotent: true,
        run: (api) => api.request("GET", "/user"),
      }),
      defineConnectorTool({
        name: "list_repos",
        description: "List repositories accessible to the authenticated GitHub user.",
        schema: z
          .object({
            perPage: z.number().int().min(1).max(100).optional(),
            page: z.number().int().min(1).optional(),
          })
          .strict(),
        idempotent: true,
        run: (api, input) =>
          api.request("GET", "/user/repos", {
            query: {
              sort: "pushed",
              per_page: String(input.perPage ?? 30),
              page: input.page !== undefined ? String(input.page) : undefined,
            },
          }),
      }),
      defineConnectorTool({
        name: "list_issues",
        description: "List issues and pull requests in a GitHub repository.",
        schema: z
          .object({
            owner: safeId,
            repo: safeId,
            state: z.enum(["open", "closed", "all"]).optional(),
            perPage: z.number().int().min(1).max(100).optional(),
          })
          .strict(),
        idempotent: true,
        run: (api, input) =>
          api.request(
            "GET",
            `/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/issues`,
            {
              query: {
                state: input.state ?? "open",
                per_page: String(input.perPage ?? 30),
              },
            },
          ),
      }),
      defineConnectorTool({
        name: "create_issue",
        description: "Open a new issue in a GitHub repository.",
        schema: z
          .object({
            owner: safeId,
            repo: safeId,
            title: z.string().min(1).max(256),
            body: z.string().max(65_536).optional(),
            labels: z.array(z.string().max(50)).max(20).optional(),
          })
          .strict(),
        idempotent: false,
        run: (api, input) =>
          api.request(
            "POST",
            `/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/issues`,
            {
              body: {
                title: input.title,
                ...(input.body !== undefined ? { body: input.body } : {}),
                ...(input.labels ? { labels: input.labels } : {}),
              },
            },
          ),
      }),
    ],
  },
  {
    id: "discord",
    name: "discord",
    title: "Discord",
    category: "comms",
    kind: "oauth_api",
    apiOrigin: httpsUrl("discord.com"),
    hosts: ["discord.com"],
    reference: httpsUrl("discord.com", "/developers/docs/reference"),
    badge: "DC",
    color: "#5865f2",
    logoUrl: cdnLogo("discord.png"),
    description: "Read Discord user profile, servers (guilds), and channels.",
    oauth: {
      authorizeUrl: httpsUrl("discord.com", "/oauth2/authorize"),
      tokenUrl: httpsUrl("discord.com", "/api/oauth2/token"),
      consoleUrl: httpsUrl("discord.com", "/developers/applications"),
      scopes: ["identify", "guilds"],
      scopeSeparator: " ",
      tokenAuth: "body",
      pkce: true,
      envClientIdKey: "OAUTH_DISCORD_CLIENT_ID",
      envClientSecretKey: "OAUTH_DISCORD_CLIENT_SECRET",
    },
    tools: [
      defineConnectorTool({
        name: "get_me",
        description: "Get the signed-in Discord user.",
        schema: z.object({}).strict(),
        idempotent: true,
        run: (api) => api.request("GET", "/api/v10/users/@me"),
      }),
      defineConnectorTool({
        name: "list_guilds",
        description: "List Discord guilds (servers) the signed-in user belongs to.",
        schema: z.object({ limit: z.number().int().min(1).max(200).optional() }).strict(),
        idempotent: true,
        run: (api, input) =>
          api.request("GET", "/api/v10/users/@me/guilds", {
            query: { limit: String(input.limit ?? 50) },
          }),
      }),
    ],
  },
  {
    id: "slack",
    name: "slack",
    title: "Slack REST",
    category: "comms",
    kind: "oauth_api",
    apiOrigin: httpsUrl("slack.com"),
    hosts: ["slack.com"],
    reference: httpsUrl("api.slack.com", "/methods"),
    badge: "SL",
    color: "#4a154b",
    logoUrl: cdnLogo("slack.png"),
    description: "List channels, read messages, and post updates to Slack.",
    oauth: {
      authorizeUrl: httpsUrl("slack.com", "/oauth/v2/authorize"),
      tokenUrl: httpsUrl("slack.com", "/api/oauth.v2.access"),
      consoleUrl: httpsUrl("api.slack.com", "/apps"),
      scopes: ["channels:read", "channels:history", "chat:write", "users:read"],
      scopeSeparator: ",",
      tokenAuth: "body",
      pkce: false,
      envClientIdKey: "OAUTH_SLACK_CLIENT_ID",
      envClientSecretKey: "OAUTH_SLACK_CLIENT_SECRET",
    },
    answerError: checkSlackAnswerError,
    tools: [
      defineConnectorTool({
        name: "auth_test",
        description: "Verify Slack workspace authentication and identity.",
        schema: z.object({}).strict(),
        idempotent: true,
        run: (api) => api.request("POST", "/api/auth.test"),
      }),
      defineConnectorTool({
        name: "list_channels",
        description: "List public and private Slack channels.",
        schema: z
          .object({
            types: z.string().max(128).optional().describe("Default 'public_channel,private_channel'."),
            limit: z.number().int().min(1).max(200).optional(),
          })
          .strict(),
        idempotent: true,
        run: (api, input) =>
          api.request("GET", "/api/conversations.list", {
            query: {
              types: input.types ?? "public_channel,private_channel",
              limit: String(input.limit ?? 50),
            },
          }),
      }),
      defineConnectorTool({
        name: "get_channel_history",
        description: "Fetch recent messages from a Slack channel.",
        schema: z
          .object({
            channel: safeId,
            limit: z.number().int().min(1).max(100).optional(),
          })
          .strict(),
        idempotent: true,
        run: (api, input) =>
          api.request("GET", "/api/conversations.history", {
            query: { channel: input.channel, limit: String(input.limit ?? 20) },
          }),
      }),
      defineConnectorTool({
        name: "post_message",
        description: "Post a message to a Slack channel.",
        schema: z
          .object({
            channel: safeId,
            text: z.string().min(1).max(4000),
            threadTs: z.string().max(64).optional(),
          })
          .strict(),
        idempotent: false,
        run: (api, input) =>
          api.request("POST", "/api/chat.postMessage", {
            body: {
              channel: input.channel,
              text: input.text,
              ...(input.threadTs ? { thread_ts: input.threadTs } : {}),
            },
          }),
      }),
    ],
  },
  {
    id: "hetzner",
    name: "hetzner",
    title: "Hetzner Cloud",
    category: "cloud",
    kind: "apikey_api",
    apiOrigin: httpsUrl("api.hetzner.cloud"),
    hosts: ["api.hetzner.cloud"],
    reference: httpsUrl("docs.hetzner.cloud", "/"),
    badge: "HZ",
    color: "#d50c2d",
    logoUrl: cdnLogo("hetzner.svg"),
    description: "Manage Hetzner Cloud servers, volumes, locations, and firewalls.",
    apiKey: {
      helpUrl: httpsUrl("console.hetzner.cloud", "/"),
      authHeaderName: "Authorization",
      authHeaderPrefix: "Bearer ",
      placeholder: "Hetzner Cloud API token",
    },
    tools: [
      defineConnectorTool({
        name: "list_servers",
        description: "List all Hetzner Cloud servers in the project.",
        schema: z.object({ page: z.number().int().min(1).optional(), perPage: z.number().int().min(1).max(50).optional() }).strict(),
        idempotent: true,
        run: (api, input) =>
          api.request("GET", "/v1/servers", {
            query: {
              page: input.page !== undefined ? String(input.page) : undefined,
              per_page: input.perPage !== undefined ? String(input.perPage) : undefined,
            },
          }),
      }),
      defineConnectorTool({
        name: "get_server",
        description: "Get details for a single Hetzner Cloud server by ID.",
        schema: z.object({ id: z.number().int().positive() }).strict(),
        idempotent: true,
        run: (api, input) => api.request("GET", `/v1/servers/${input.id}`),
      }),
      defineConnectorTool({
        name: "list_volumes",
        description: "List Hetzner Cloud block storage volumes.",
        schema: z.object({}).strict(),
        idempotent: true,
        run: (api) => api.request("GET", "/v1/volumes"),
      }),
    ],
  },
  {
    id: "wise",
    name: "wise",
    title: "Wise",
    category: "finance",
    kind: "apikey_api",
    apiOrigin: httpsUrl("api.wise.com"),
    hosts: ["api.wise.com"],
    reference: httpsUrl("docs.wise.com", "/api-docs/api-reference"),
    badge: "WS",
    color: "#163300",
    logoUrl: cdnLogo("wise.png"),
    description: "Inspect Wise profiles, multi-currency balances, exchange rates, and transfers.",
    apiKey: {
      helpUrl: httpsUrl("wise.com", "/settings/api-tokens"),
      authHeaderName: "Authorization",
      authHeaderPrefix: "Bearer ",
      placeholder: "Wise API token",
    },
    tools: [
      defineConnectorTool({
        name: "list_profiles",
        description: "List personal and business Wise profiles.",
        schema: z.object({}).strict(),
        idempotent: true,
        run: (api) => api.request("GET", "/v2/profiles"),
      }),
      defineConnectorTool({
        name: "list_balances",
        description: "List currency balances for a Wise profile.",
        schema: z.object({ profileId: z.number().int().positive() }).strict(),
        idempotent: true,
        run: (api, input) =>
          api.request("GET", `/v4/profiles/${input.profileId}/balances`, {
            query: { types: "STANDARD" },
          }),
      }),
      defineConnectorTool({
        name: "get_exchange_rate",
        description: "Get the current Wise mid-market exchange rate between two currencies.",
        schema: z
          .object({
            source: z.string().regex(/^[A-Z]{3}$/, "3-letter ISO currency code"),
            target: z.string().regex(/^[A-Z]{3}$/, "3-letter ISO currency code"),
          })
          .strict(),
        idempotent: true,
        run: (api, input) =>
          api.request("GET", "/v1/rates", {
            query: { source: input.source, target: input.target },
          }),
      }),
    ],
  },
];

export function findConnectorTemplate(templateId: string | null | undefined): ConnectorTemplate | null {
  if (!templateId) return null;
  return CONNECTOR_TEMPLATES.find((t) => t.id === templateId) ?? null;
}
