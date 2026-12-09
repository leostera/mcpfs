import { z } from "zod";
import { isRecord } from "../types.js";
import { defineConnectorTool, type ConnectorTemplate } from "./types.js";

function httpsUrl(host: string, path = ""): string {
  return `https://${host}${path}`;
}

const GOOGLE_SCOPE_PREFIX = httpsUrl("www.googleapis.com", "/auth/");

const googleOAuthBase = {
  authorizeUrl: httpsUrl("accounts.google.com", "/o/oauth2/v2/auth"),
  tokenUrl: httpsUrl("oauth2.googleapis.com", "/token"),
  consoleUrl: httpsUrl("console.cloud.google.com", "/apis/credentials"),
  scopeSeparator: " " as const,
  authorizeParams: { access_type: "offline", prompt: "consent select_account" },
  tokenAuth: "body" as const,
  pkce: true,
  envClientIdKey: "OAUTH_GOOGLE_CLIENT_ID",
  envClientSecretKey: "OAUTH_GOOGLE_CLIENT_SECRET",
};

const safeId = z.string().regex(/^[A-Za-z0-9._-]{1,256}$/, "Invalid identifier");
const safeHeaderLine = z.string().max(998).regex(/^[^\r\n\0]*$/, "May not contain line breaks");

function encodeBase64UrlUtf8(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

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
  {
    id: "gmail",
    name: "gmail",
    title: "Gmail",
    category: "comms",
    kind: "oauth_api",
    apiOrigin: httpsUrl("gmail.googleapis.com"),
    hosts: ["gmail.googleapis.com"],
    reference: httpsUrl("developers.google.com", "/gmail/api/reference/rest"),
    badge: "GM",
    color: "#ea4335",
    iconSvg:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"/></svg>',
    description: "Search, read, label, and send Gmail messages via OAuth 2.0.",
    oauth: {
      ...googleOAuthBase,
      scopes: [
        `${GOOGLE_SCOPE_PREFIX}gmail.readonly`,
        `${GOOGLE_SCOPE_PREFIX}gmail.send`,
        `${GOOGLE_SCOPE_PREFIX}gmail.modify`,
      ],
    },
    tools: [
      defineConnectorTool({
        name: "get_profile",
        description: "Get the signed-in Gmail user profile (emailAddress, messagesTotal, threadsTotal).",
        schema: z.object({}).strict(),
        idempotent: true,
        run: (api) => api.request("GET", "/gmail/v1/users/me/profile"),
      }),
      defineConnectorTool({
        name: "list_messages",
        description: "Search or list Gmail messages using Gmail query syntax (e.g. 'is:unread newer_than:7d').",
        schema: z
          .object({
            query: z.string().max(1024).optional().describe("Gmail search query."),
            labelIds: z.array(z.string().min(1).max(128)).max(20).optional(),
            maxResults: z.number().int().min(1).max(50).optional().describe("Default 10."),
            pageToken: z.string().max(512).optional(),
          })
          .strict(),
        idempotent: true,
        run: (api, input) =>
          api.request("GET", "/gmail/v1/users/me/messages", {
            query: {
              q: input.query,
              labelIds: input.labelIds,
              maxResults: String(input.maxResults ?? 10),
              pageToken: input.pageToken,
            },
          }),
      }),
      defineConnectorTool({
        name: "get_message",
        description: "Fetch a single Gmail message by ID.",
        schema: z
          .object({
            id: safeId.describe("Gmail message ID."),
            format: z.enum(["full", "metadata", "minimal", "raw"]).optional().describe("Default full."),
          })
          .strict(),
        idempotent: true,
        run: (api, input) =>
          api.request("GET", `/gmail/v1/users/me/messages/${encodeURIComponent(input.id)}`, {
            query: { format: input.format ?? "full" },
          }),
      }),
      defineConnectorTool({
        name: "list_labels",
        description: "List all Gmail labels for the account.",
        schema: z.object({}).strict(),
        idempotent: true,
        run: (api) => api.request("GET", "/gmail/v1/users/me/labels"),
      }),
      defineConnectorTool({
        name: "send_message",
        description: "Send a plain-text email via Gmail.",
        schema: z
          .object({
            to: safeHeaderLine.min(3).describe("Recipient email address."),
            subject: safeHeaderLine.min(1).describe("Email subject."),
            text: z.string().max(200_000).describe("Plain-text body."),
            cc: safeHeaderLine.optional(),
            threadId: safeId.optional(),
          })
          .strict(),
        idempotent: false,
        run(api, input) {
          const lines = [
            `To: ${input.to}`,
            ...(input.cc ? [`Cc: ${input.cc}`] : []),
            `Subject: ${input.subject}`,
            'Content-Type: text/plain; charset="UTF-8"',
            "",
            input.text,
          ];
          const raw = encodeBase64UrlUtf8(lines.join("\r\n"));
          return api.request("POST", "/gmail/v1/users/me/messages/send", {
            body: { raw, ...(input.threadId ? { threadId: input.threadId } : {}) },
          });
        },
      }),
    ],
  },
  {
    id: "google-calendar",
    name: "google-calendar",
    title: "Google Calendar",
    category: "productivity",
    kind: "oauth_api",
    apiOrigin: httpsUrl("www.googleapis.com"),
    hosts: ["www.googleapis.com"],
    reference: httpsUrl("developers.google.com", "/calendar/api/v3/reference"),
    badge: "GC",
    color: "#4285f4",
    iconSvg:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4"/><path d="M8 2v4"/><path d="M3 10h18"/></svg>',
    description: "List calendars, inspect upcoming events, and create events.",
    oauth: {
      ...googleOAuthBase,
      scopes: [
        `${GOOGLE_SCOPE_PREFIX}calendar.readonly`,
        `${GOOGLE_SCOPE_PREFIX}calendar.events`,
      ],
    },
    tools: [
      defineConnectorTool({
        name: "list_calendars",
        description: "List Google Calendars accessible by the signed-in account.",
        schema: z.object({}).strict(),
        idempotent: true,
        run: (api) => api.request("GET", "/calendar/v3/users/me/calendarList"),
      }),
      defineConnectorTool({
        name: "list_events",
        description: "List events on a Google Calendar within a time range.",
        schema: z
          .object({
            calendarId: z.string().min(1).max(256).optional().describe("Default 'primary'."),
            timeMin: z.string().max(64).optional().describe("RFC3339 lower bound."),
            timeMax: z.string().max(64).optional().describe("RFC3339 upper bound."),
            query: z.string().max(256).optional().describe("Free text search."),
            maxResults: z.number().int().min(1).max(100).optional().describe("Default 20."),
          })
          .strict(),
        idempotent: true,
        run: (api, input) =>
          api.request(
            "GET",
            `/calendar/v3/calendars/${encodeURIComponent(input.calendarId ?? "primary")}/events`,
            {
              query: {
                singleEvents: "true",
                orderBy: "startTime",
                timeMin: input.timeMin,
                timeMax: input.timeMax,
                q: input.query,
                maxResults: String(input.maxResults ?? 20),
              },
            },
          ),
      }),
      defineConnectorTool({
        name: "create_event",
        description: "Create a new Google Calendar event.",
        schema: z
          .object({
            calendarId: z.string().min(1).max(256).optional().describe("Default 'primary'."),
            summary: z.string().min(1).max(512),
            description: z.string().max(8192).optional(),
            location: z.string().max(512).optional(),
            startIso: z.string().min(10).max(64).describe("Start RFC3339 timestamp."),
            endIso: z.string().min(10).max(64).describe("End RFC3339 timestamp."),
            attendees: z.array(z.string().email()).max(50).optional(),
          })
          .strict(),
        idempotent: false,
        run: (api, input) =>
          api.request(
            "POST",
            `/calendar/v3/calendars/${encodeURIComponent(input.calendarId ?? "primary")}/events`,
            {
              body: {
                summary: input.summary,
                ...(input.description ? { description: input.description } : {}),
                ...(input.location ? { location: input.location } : {}),
                start: { dateTime: input.startIso },
                end: { dateTime: input.endIso },
                ...(input.attendees ? { attendees: input.attendees.map((email) => ({ email })) } : {}),
              },
            },
          ),
      }),
    ],
  },
  {
    id: "google-drive",
    name: "google-drive",
    title: "Google Drive",
    category: "productivity",
    kind: "oauth_api",
    apiOrigin: httpsUrl("www.googleapis.com"),
    hosts: ["www.googleapis.com", "*.googleapis.com"],
    reference: httpsUrl("developers.google.com", "/drive/api/reference/rest/v3"),
    badge: "GD",
    color: "#0f9d58",
    iconSvg:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3 3 19h6l9-16Z"/><path d="m12 3 9 16h-6l-6-10.5"/><path d="M3 19h18"/></svg>',
    description: "Search and inspect Google Drive files and folders.",
    oauth: {
      ...googleOAuthBase,
      scopes: [
        `${GOOGLE_SCOPE_PREFIX}drive.readonly`,
        `${GOOGLE_SCOPE_PREFIX}drive.file`,
      ],
    },
    tools: [
      defineConnectorTool({
        name: "list_files",
        description: "List or search files in Google Drive.",
        schema: z
          .object({
            query: z.string().max(1024).optional().describe("Drive q syntax (e.g. \"name contains 'Q4'\")."),
            pageSize: z.number().int().min(1).max(100).optional().describe("Default 20."),
            pageToken: z.string().max(512).optional(),
          })
          .strict(),
        idempotent: true,
        run: (api, input) =>
          api.request("GET", "/drive/v3/files", {
            query: {
              q: input.query,
              pageSize: String(input.pageSize ?? 20),
              pageToken: input.pageToken,
              fields: "nextPageToken,files(id,name,mimeType,modifiedTime,size,webViewLink)",
            },
          }),
      }),
      defineConnectorTool({
        name: "get_file_metadata",
        description: "Get metadata for a single Google Drive file.",
        schema: z.object({ fileId: safeId }).strict(),
        idempotent: true,
        run: (api, input) =>
          api.request("GET", `/drive/v3/files/${encodeURIComponent(input.fileId)}`, {
            query: { fields: "id,name,mimeType,modifiedTime,size,parents,webViewLink,owners" },
          }),
      }),
    ],
  },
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
    iconSvg:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M8 10.5c2.5-.8 5.5-.5 8 .8"/><path d="M8.5 13.5c2-.6 4.5-.4 6.5.6"/><path d="M9 16.5c1.5-.4 3.5-.2 5 .5"/></svg>',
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
    iconSvg:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 15 4-9 4 9"/><path d="m13 15 2.5 5 2.5-5"/></svg>',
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
    iconSvg:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="6" r="3"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M6 9v6"/><path d="M18 9a9 9 0 0 1-9 9"/></svg>',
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
    iconSvg:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 9a5 5 0 0 0-3-1.5l-.5 1a10 10 0 0 0-5 0L9 7.5A5 5 0 0 0 6 9c-1.5 2.5-2 5-1.5 8a6 6 0 0 0 4 2l1-1.5c1.5.3 3.5.3 5 0l1 1.5a6 6 0 0 0 4-2c.5-3 0-5.5-1.5-8Z"/><circle cx="9.5" cy="13" r="1"/><circle cx="14.5" cy="13" r="1"/></svg>',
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
    iconSvg:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="13" y="2" width="3" height="8" rx="1.5"/><path d="M19 8.5V10h1.5A1.5 1.5 0 1 0 19 8.5"/><rect x="8" y="14" width="3" height="8" rx="1.5"/><path d="M5 15.5V14H3.5A1.5 1.5 0 1 0 5 15.5"/><rect x="14" y="13" width="8" height="3" rx="1.5"/><rect x="2" y="8" width="8" height="3" rx="1.5"/></svg>',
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
    iconSvg:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="6" rx="1"/><rect x="3" y="14" width="18" height="6" rx="1"/><path d="M7 7h.01"/><path d="M7 17h.01"/></svg>',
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
    iconSvg:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2v20"/><path d="M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/></svg>',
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
