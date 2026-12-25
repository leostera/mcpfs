# Account OAuth Apps

Store reusable OAuth 2.0 client credentials at the account level so multiple built-in REST connectors (such as Gmail, Google Calendar, and Google Drive) and remote MCP servers can share one OAuth application instead of re-entering client IDs and secrets per service.

## Storage & security model

- OAuth apps live in the per-account `oauth_apps` Durable Object SQLite table with generated `oa_<random>` IDs.
- `clientSecret` is write-only: encrypted at rest with AES-256-GCM envelope encryption (`purpose = "oauth-app-secret"`, AAD bound to `(accountId, oauth-app:<id>)`), never returned by any API response, never written to audit logs, and included in account secret-redaction patterns.
- `GET /api/account/export` exports non-secret OAuth app metadata (`hasClientSecret: boolean`, never secrets). `DELETE /api/account` purges the `oauth_apps` table along with all other account tables.
- Deleting an OAuth app removes the registry entry only; existing server OAuth grants remain active.

## Supported providers

Preset keys: `google`, `github`, `gitlab`, `slack`, `discord`, `spotify`, `strava`, and `custom`.

- For presets, `authorizationEndpoint`, `tokenEndpoint`, and `discoveryUrl` are filled from the built-in preset table; overriding endpoints on non-`custom` apps is rejected with `400`.
- For `custom`, callers must provide either both `authorizationEndpoint` and `tokenEndpoint`, or `discoveryUrl` (public HTTPS URLs only).

## Redirect URIs

Register the callback URL(s) returned by `GET /api/oauth-apps/providers` in your provider console:

- Built-in REST connectors: `<origin>/api/auth/connector/callback`
- Remote MCP servers: `<origin>/auth/mcp/callback`

## HTTP API

All routes require an authenticated session. `GET /api/oauth-apps`, `POST /api/oauth-apps`, `PATCH /api/oauth-apps/:id`, and `DELETE /api/oauth-apps/:id` additionally require an unscoped session (scoped device tokens receive `403`).

### `GET /api/oauth-apps/providers`

Returns provider presets, whether each provider has a Worker-level `OAUTH_<PROVIDER>_CLIENT_ID` configured (`envConfigured`, never exposing credentials), and the exact `redirectUris` for the request origin:

```json
{
  "providers": [
    {
      "key": "google",
      "label": "Google",
      "authorizationEndpoint": "https://accounts.google.com/o/oauth2/v2/auth",
      "tokenEndpoint": "https://oauth2.googleapis.com/token",
      "tokenAuth": "body",
      "envConfigured": false
    }
  ],
  "redirectUris": {
    "connector": "https://alice.mcpfs.xyz/api/auth/connector/callback",
    "mcp": "https://alice.mcpfs.xyz/auth/mcp/callback"
  }
}
```

### `GET /api/oauth-apps`

Lists account OAuth apps (`{ apps: OAuthAppView[] }`) with best-effort `usage: { connectors, servers }` showing connectors and remote MCP servers that resolve to each app:

```json
{
  "apps": [
    {
      "id": "oa_...",
      "provider": "google",
      "name": "Personal Google Cloud",
      "clientId": "123456.apps.googleusercontent.com",
      "hasClientSecret": true,
      "authorizationEndpoint": "https://accounts.google.com/o/oauth2/v2/auth",
      "tokenEndpoint": "https://oauth2.googleapis.com/token",
      "discoveryUrl": "https://accounts.google.com/.well-known/openid-configuration",
      "createdAt": "2026-12-24T00:00:00.000Z",
      "updatedAt": "2026-12-24T00:00:00.000Z",
      "usage": {
        "connectors": ["gmail", "google-calendar", "google-drive"],
        "servers": []
      }
    }
  ]
}
```

### `POST /api/oauth-apps`

Creates an OAuth app (`201 Created`, `{ app }`).

Body: `{ provider, name, clientId, clientSecret?, authorizationEndpoint?, tokenEndpoint?, discoveryUrl? }`.

### `PATCH /api/oauth-apps/:id`

Partially updates an OAuth app (`200 OK`, `{ app }`; `404` for unknown ID).

Body: `{ provider?, name?, clientId?, clientSecret?, authorizationEndpoint?, tokenEndpoint?, discoveryUrl? }`.

- Passing the existing `provider` is accepted as a no-op; changing `provider` to a different value returns `400`.
- Omitting `clientSecret` preserves the stored secret.
- Sending a non-empty `clientSecret` replaces it.
- Sending `clientSecret: null` clears it (`hasClientSecret: false`).
- For `custom` apps created with only `discoveryUrl`, `authorizationEndpoint` and `tokenEndpoint` are serialized as `""` (empty strings).

### `DELETE /api/oauth-apps/:id`

Deletes the OAuth app (`200 OK`, `{ deleted: true }`; `404` for unknown ID). Does not revoke existing OAuth grants.

## Resolution precedence

Existing per-server clients (`/api/servers/:name/oauth-client`), Worker env vars, and Dynamic Client Registration remain backward compatible when no account app matches.

### Built-in REST connectors (`oauth_api`)

1. Explicit per-connector `clientId`/`clientSecret` (or existing stored `servers.oauth_client_enc`)
2. Explicit `oauthAppId` binding (when provided on server upsert or sign-in)
3. Account OAuth app uniquely matching the template's provider (or matching endpoints for custom `oauth_api` connectors); if multiple apps match, auto-match is skipped
4. Worker environment `OAUTH_<PROVIDER>_CLIENT_ID` / `OAUTH_<PROVIDER>_CLIENT_SECRET`
5. Existing `needs_client` response

Token exchange and refresh use the resolved client credentials while preserving each template's `tokenAuth` mode (`basic` vs form `body`).

### Remote MCP servers (`mcp`)

1. Existing per-server `servers.oauth_client_enc`
2. Explicit `oauthAppId` binding (when provided)
3. Account OAuth app auto-match:
   - Preset apps match when both discovered `authorizationEndpoint` and `tokenEndpoint` use HTTPS on the preset's trusted hosts (e.g. Google: `accounts.google.com`, `oauth2.googleapis.com`, `www.googleapis.com`; GitHub: `github.com`; GitLab: `gitlab.com`; Slack: `slack.com`; Discord: `discord.com`; Spotify: `accounts.spotify.com`; Strava: `www.strava.com`).
   - `custom` apps match on exact normalized HTTPS endpoint equality (`authorizationEndpoint` + `tokenEndpoint`, port 443, no embedded credentials or fragments) or exact normalized issuer equality from `discoveryUrl` with both discovered `authorizationEndpoint` and `tokenEndpoint` pinned to the `discoveryUrl`'s HTTPS host (port 443, no embedded credentials or fragments).
   - Auto-match applies **only when exactly one** account app matches; multiple matches skip auto-match to avoid ambiguity.
   - When an account app supplies the client, Client ID Metadata Document and Dynamic Client Registration are skipped.
4. Existing CIMD / Dynamic Client Registration / `needs_client` fallback

## Post-connect webhook & MCP event setup

After connecting services via an OAuth app (including the Connect All flow), click **Set up events** on the completion banner or **Events** on the app card (or call `POST /api/servers/:name/events/setup` / `mcpfs events setup <server>`). Connected MCP servers advertising SEP-3415 events subscribe automatically; REST connectors and non-SEP-3415 servers receive a signed webhook URL, one-time encrypted signing secret, optional outbound callback forwarding, test event trigger, and ready-to-use MCP `events/poll` / `events/subscribe` snippets. See `docs/api/incoming-webhooks.md` for endpoint details.
