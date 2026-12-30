import type { ControlPlaneAuthEnv } from "../auth.js";
import { parseConnectorConfigJson } from "../connectors/config.js";
import {
  HttpError,
  isRecord,
  parseValidName,
  type DiscoveredServer,
  type McpUpstreamEventDefinition,
  type UpstreamServerConfig,
} from "../types.js";
import { discoverOneServer } from "./discover.js";
import {
  listEventSubscriptionsForServer,
  listRecentAccountEventsForServer,
  recordAndFanoutAccountEvent,
  upsertEventSubscriptionRecord,
  type CreatedEventSubscription,
  type PublicEventSubscription,
  type RecentServerEventEntry,
} from "./event-subscriptions.js";
import {
  broadcastRecordedAccountEvent,
  type WebSocketHostContext,
} from "./mcp/ws-events-hub.js";
import type { UpstreamWebhookEvent } from "./mcp/ws-events-types.js";
import { fanoutSep3415Event } from "./sep3415-events.js";
import {
  listUpstreamSep3415SubscriptionsForServer,
  reconcileUpstreamSep3415ForDiscoveredServers,
  type PublicUpstreamSep3415Subscription,
  type UpstreamSep3415ClientFactory,
} from "./sep3415-upstream.js";
import {
  readServerRow,
  resolveEffectiveServerStatus,
  serverRowLacksRequiredOAuthGrant,
  type ServerRow,
  type SqlExecLike,
} from "./store.js";
import {
  createUpstreamWebhookRecord,
  listUpstreamWebhooksForServer,
  type PublicWebhookRecord,
} from "./upstream-webhooks.js";

export const INTERNAL_SERVER_EVENTS_PREFIX = "/internal/server-events";
export const SERVER_EVENTS_USER_ID_HEADER = "X-Mcpfs-ServerEvents-User-Id";
export const SERVER_EVENTS_ORIGIN_HEADER = "X-Mcpfs-ServerEvents-Origin";
export const SERVER_EVENTS_ALLOWED_SERVERS_HEADER = "X-Mcpfs-ServerEvents-Allowed-Servers";

export type ServerEventsMode = "sep3415_upstream" | "webhook" | "unconfigured";
export type ServerEventsSetupRequestedMode = "auto" | "sep3415" | "webhook";

export interface ServerWebhookHint {
  readonly signatureHeader: string;
  readonly signatureFormat: string;
  readonly consoleUrl?: string;
}

export interface ServerMcpSubscribeInfo {
  readonly mcpUrl: string;
  readonly eventName: "upstream.event";
  readonly arguments: { readonly server: string };
  readonly pollRequest: {
    readonly jsonrpc: "2.0";
    readonly id: 1;
    readonly method: "events/poll";
    readonly params: {
      readonly name: "upstream.event";
      readonly arguments: { readonly server: string };
      readonly cursor: string;
    };
  };
  readonly cliWatchCommand: string;
}

export interface ServerEventsStatusResponse {
  readonly server: string;
  readonly serverStatus: "ready" | "needs_sign_in" | "needs_client" | "error";
  readonly ready: boolean;
  readonly kind: string;
  readonly mode: ServerEventsMode;
  readonly upstreamSubscriptions: readonly PublicUpstreamSep3415Subscription[];
  readonly webhooks: readonly PublicWebhookRecord[];
  readonly eventSubscriptions: readonly PublicEventSubscription[];
  readonly recentEvents: readonly RecentServerEventEntry[];
  readonly webhookHint: ServerWebhookHint;
  readonly mcpSubscribe: ServerMcpSubscribeInfo;
}

export interface DiscoveredUpstreamEventSummary {
  readonly name: string;
  readonly title?: string;
  readonly description?: string;
}

export interface ServerEventsSetupResponse extends ServerEventsStatusResponse {
  readonly created: boolean;
  readonly webhook?: PublicWebhookRecord;
  readonly webhookSecret?: string;
  readonly eventSubscription?: CreatedEventSubscription;
  readonly discoveredEvents?: readonly DiscoveredUpstreamEventSummary[];
}

export interface ServerEventsTestResponse {
  readonly ok: true;
  readonly server: string;
  readonly eventType: string;
  readonly eventId: string;
  readonly seq: number;
  readonly deliveryId: string;
  readonly at: string;
}

function privateJson(body: unknown, status = 200): Response {
  return Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store", Pragma: "no-cache" },
  });
}

function parseServerEventsAllowedServers(raw: string | null): readonly string[] | undefined {
  if (raw === null) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpError(400, "Invalid allowedServers header");
  }
  if (!Array.isArray(parsed)) {
    throw new HttpError(400, "Invalid allowedServers header");
  }
  return parsed.filter((item): item is string => typeof item === "string");
}

function providerConsoleUrl(host: string, path: string): string {
  return `https://${host}${path}`;
}

function resolveWebhookHintForServer(row: ServerRow): ServerWebhookHint {
  const connector = parseConnectorConfigJson(row.connector_config_json);
  const templateId = connector?.templateId?.toLowerCase() ?? "";
  const lowerName = row.name.toLowerCase();
  const lowerUrl = row.url.toLowerCase();

  if (
    templateId === "github" ||
    lowerName === "github" ||
    lowerUrl.includes("github.com") ||
    lowerUrl.includes("githubcopilot.com")
  ) {
    return {
      signatureHeader: "X-Hub-Signature-256",
      signatureFormat: "sha256=<hmac-sha256-hex>",
      consoleUrl: providerConsoleUrl("github.com", "/settings/developers"),
    };
  }
  if (lowerName === "clankmail" || lowerUrl.includes("clank.im")) {
    return {
      signatureHeader: "X-Clankmail-Signature-256",
      signatureFormat: "sha256=<hmac-sha256-hex>",
    };
  }
  if (templateId === "slack" || lowerName === "slack" || lowerUrl.includes("slack.com")) {
    return {
      signatureHeader: "X-Mcpfs-Signature-256",
      signatureFormat: "sha256=<hmac-sha256-hex>",
      consoleUrl: providerConsoleUrl("api.slack.com", "/apps"),
    };
  }
  if (templateId === "gitlab" || lowerName === "gitlab" || lowerUrl.includes("gitlab.com")) {
    return {
      signatureHeader: "X-Mcpfs-Signature-256",
      signatureFormat: "sha256=<hmac-sha256-hex>",
      consoleUrl: providerConsoleUrl("gitlab.com", "/-/user_settings/applications"),
    };
  }
  if (lowerName === "linear" || lowerUrl.includes("linear.app")) {
    return {
      signatureHeader: "X-Mcpfs-Signature-256",
      signatureFormat: "sha256=<hmac-sha256-hex>",
      consoleUrl: providerConsoleUrl("linear.app", "/settings/api"),
    };
  }
  if (lowerName === "stripe" || lowerUrl.includes("stripe.com")) {
    return {
      signatureHeader: "X-Mcpfs-Signature-256",
      signatureFormat: "sha256=<hmac-sha256-hex>",
      consoleUrl: providerConsoleUrl("dashboard.stripe.com", "/webhooks"),
    };
  }
  return {
    signatureHeader: "X-Mcpfs-Signature-256",
    signatureFormat: "sha256=<hmac-sha256-hex>",
  };
}

function buildMcpSubscribeInfo(origin: string, server: string): ServerMcpSubscribeInfo {
  const cleanOrigin = origin.replace(/\/+$/, "");
  return {
    mcpUrl: `${cleanOrigin}/mcp`,
    eventName: "upstream.event",
    arguments: { server },
    pollRequest: {
      jsonrpc: "2.0",
      id: 1,
      method: "events/poll",
      params: {
        name: "upstream.event",
        arguments: { server },
        cursor: "seq:0",
      },
    },
    cliWatchCommand: `mcpfs events watch --server ${server}`,
  };
}

function buildServerEventsStatus(params: {
  readonly sql: SqlExecLike;
  readonly origin: string;
  readonly row: ServerRow;
  readonly allowedServers?: readonly string[];
}): ServerEventsStatusResponse {
  const { sql, origin, row, allowedServers } = params;
  const serverStatus = resolveEffectiveServerStatus(row);
  const ready = serverStatus === "ready" && !serverRowLacksRequiredOAuthGrant(row);
  const upstreamSubscriptions = listUpstreamSep3415SubscriptionsForServer(sql, origin, row.name);
  const webhooks = listUpstreamWebhooksForServer(sql, origin, row.name);
  const eventSubscriptions = listEventSubscriptionsForServer(
    sql,
    row.name,
    allowedServers !== undefined ? { allowedServers } : {},
  );
  const recentEvents = listRecentAccountEventsForServer(sql, row.name, 10);

  const mode: ServerEventsMode =
    upstreamSubscriptions.length > 0
      ? "sep3415_upstream"
      : webhooks.length > 0
        ? "webhook"
        : "unconfigured";

  return {
    server: row.name,
    serverStatus,
    ready,
    kind: row.kind,
    mode,
    upstreamSubscriptions,
    webhooks,
    eventSubscriptions,
    recentEvents,
    webhookHint: resolveWebhookHintForServer(row),
    mcpSubscribe: buildMcpSubscribeInfo(origin, row.name),
  };
}

function assertServerReadyForEvents(row: ServerRow): void {
  const effectiveStatus = resolveEffectiveServerStatus(row);
  if (effectiveStatus === "needs_sign_in" || serverRowLacksRequiredOAuthGrant(row)) {
    throw new HttpError(
      409,
      `Sign in to "${row.name}" before setting up events`,
      undefined,
      "needs_sign_in",
    );
  }
  if (effectiveStatus !== "ready") {
    throw new HttpError(
      409,
      `Server "${row.name}" must be connected before setting up events (status: ${effectiveStatus})`,
      undefined,
      "server_not_ready",
    );
  }
}

interface ParsedSetupBody {
  readonly mode: ServerEventsSetupRequestedMode;
  readonly uri?: string;
  readonly createNewWebhook: boolean;
  readonly callbackUrl?: string;
  readonly callbackLabel?: string;
}

async function parseSetupRequestBody(request: Request): Promise<ParsedSetupBody> {
  const text = await request.text();
  if (!text.trim()) {
    return { mode: "auto", createNewWebhook: false };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new HttpError(400, "Body must be valid JSON");
  }
  if (!isRecord(raw)) {
    throw new HttpError(400, "Body must be a JSON object");
  }
  let mode: ServerEventsSetupRequestedMode = "auto";
  if (raw.mode !== undefined) {
    if (raw.mode !== "auto" && raw.mode !== "sep3415" && raw.mode !== "webhook") {
      throw new HttpError(400, "Field 'mode' must be 'auto', 'sep3415', or 'webhook'");
    }
    mode = raw.mode;
  }
  let uri: string | undefined;
  if (raw.uri !== undefined) {
    if (typeof raw.uri !== "string" || raw.uri.length > 1024) {
      throw new HttpError(400, "Field 'uri' must be a string up to 1024 characters");
    }
    uri = raw.uri.trim();
  }
  let createNewWebhook = false;
  if (raw.createNewWebhook !== undefined) {
    if (typeof raw.createNewWebhook !== "boolean") {
      throw new HttpError(400, "Field 'createNewWebhook' must be a boolean");
    }
    createNewWebhook = raw.createNewWebhook;
  }
  let callbackUrl: string | undefined;
  if (raw.callbackUrl !== undefined) {
    if (typeof raw.callbackUrl !== "string") {
      throw new HttpError(400, "Field 'callbackUrl' must be a string");
    }
    const trimmed = raw.callbackUrl.trim();
    if (trimmed.length > 0) {
      callbackUrl = trimmed;
    }
  }
  let callbackLabel: string | undefined;
  if (raw.callbackLabel !== undefined) {
    if (typeof raw.callbackLabel !== "string") {
      throw new HttpError(400, "Field 'callbackLabel' must be a string");
    }
    const trimmed = raw.callbackLabel.trim();
    if (trimmed.length > 0) {
      callbackLabel = trimmed;
    }
  }
  return {
    mode,
    ...(uri !== undefined ? { uri } : {}),
    createNewWebhook,
    ...(callbackUrl !== undefined ? { callbackUrl } : {}),
    ...(callbackLabel !== undefined ? { callbackLabel } : {}),
  };
}

function summarizeDiscoveredEvents(
  events: readonly McpUpstreamEventDefinition[] | undefined,
): DiscoveredUpstreamEventSummary[] | undefined {
  if (!events || events.length === 0) return undefined;
  return events.map((ev) => ({
    name: ev.name,
    ...(ev.title ? { title: ev.title } : {}),
    ...(ev.description ? { description: ev.description } : {}),
  }));
}

export interface HandleInternalServerEventsParams {
  readonly ctx: WebSocketHostContext;
  readonly sql: SqlExecLike;
  readonly env: unknown;
  readonly authEnv: ControlPlaneAuthEnv;
  readonly request: Request;
  readonly resolveReadyServerConfig?: (serverName: string) => Promise<UpstreamServerConfig | null>;
  readonly discoverServer?: (
    server: UpstreamServerConfig,
    selfOrigin: string,
    authEnv: ControlPlaneAuthEnv,
    sql: SqlExecLike,
  ) => Promise<DiscoveredServer>;
  readonly clientFactory?: UpstreamSep3415ClientFactory;
  readonly allowLoopbackHttp?: boolean;
  readonly waitUntil?: (promise: Promise<unknown>) => void;
  readonly scheduleEventsAlarm: () => Promise<void>;
}

export async function handleInternalServerEventsRequest(
  params: HandleInternalServerEventsParams,
): Promise<Response> {
  const {
    ctx,
    sql,
    env,
    authEnv,
    request,
    resolveReadyServerConfig,
    clientFactory,
    allowLoopbackHttp,
    waitUntil,
    scheduleEventsAlarm,
  } = params;
  const url = new URL(request.url);
  const userId = request.headers.get(SERVER_EVENTS_USER_ID_HEADER)?.trim() ?? "";
  const origin = request.headers.get(SERVER_EVENTS_ORIGIN_HEADER)?.trim() || url.origin;
  const allowedServers = parseServerEventsAllowedServers(
    request.headers.get(SERVER_EVENTS_ALLOWED_SERVERS_HEADER),
  );

  try {
    if (!userId) {
      throw new HttpError(400, "Missing server events account context");
    }
    const prefix = `${INTERNAL_SERVER_EVENTS_PREFIX}/`;
    if (!url.pathname.startsWith(prefix)) {
      throw new HttpError(404, "Not Found");
    }
    const rest = url.pathname.slice(prefix.length);
    const segments = rest.split("/").filter((s) => s.length > 0);
    if (segments.length < 1 || segments.length > 2) {
      throw new HttpError(404, "Not Found");
    }
    let decodedServer: string;
    try {
      decodedServer = decodeURIComponent(segments[0] ?? "");
    } catch {
      throw new HttpError(400, "Invalid server name encoding");
    }
    const serverName = parseValidName(decodedServer, "server name");
    const action = segments[1];

    if (allowedServers !== undefined && !allowedServers.includes(serverName)) {
      throw new HttpError(403, `This device is not authorized to access server "${serverName}"`);
    }

    const row = readServerRow(sql, serverName);
    if (!row) {
      throw new HttpError(404, `Unknown MCP server "${serverName}"`);
    }

    if (action === undefined && request.method === "GET") {
      return privateJson(buildServerEventsStatus({ sql, origin, row, allowedServers }));
    }

    if (action === "setup" && request.method === "POST") {
      assertServerReadyForEvents(row);
      const body = await parseSetupRequestBody(request);

      let usedSep3415 = false;
      let created = false;
      let webhook: PublicWebhookRecord | undefined;
      let webhookSecret: string | undefined;
      let discoveredEvents: DiscoveredUpstreamEventSummary[] | undefined;

      if (body.mode !== "webhook" && row.kind === "mcp") {
        const beforeCount = listUpstreamSep3415SubscriptionsForServer(sql, origin, row.name).length;
        const serverConfig = resolveReadyServerConfig
          ? await resolveReadyServerConfig(row.name)
          : null;
        if (resolveReadyServerConfig && !serverConfig) {
          throw new HttpError(
            409,
            `Sign in to "${row.name}" before setting up events`,
            undefined,
            "needs_sign_in",
          );
        }
        if (serverConfig) {
          const probe = params.discoverServer ?? discoverOneServer;
          let discovered: DiscoveredServer | null = null;
          try {
            discovered = await probe(serverConfig, origin, authEnv, sql);
          } catch (err) {
            if (body.mode === "sep3415" || beforeCount > 0) {
              throw new HttpError(
                502,
                `Failed to probe MCP events on "${row.name}": ${err instanceof Error ? err.message : String(err)}`,
                undefined,
                "sep3415_probe_failed",
              );
            }
          }
          if (discovered?.hasEvents && discovered.events && discovered.events.length > 0) {
            discoveredEvents = summarizeDiscoveredEvents(discovered.events);
            await reconcileUpstreamSep3415ForDiscoveredServers({
              sql,
              env,
              userId,
              selfOrigin: origin,
              authEnv,
              discovered: [discovered],
              decryptedServers: [serverConfig],
              ...(clientFactory ? { clientFactory } : {}),
            });
            await scheduleEventsAlarm();
            const afterSubs = listUpstreamSep3415SubscriptionsForServer(sql, origin, row.name);
            created = afterSubs.length > beforeCount;
            usedSep3415 = true;
          } else if (body.mode === "sep3415") {
            throw new HttpError(
              400,
              `Server "${row.name}" does not advertise MCP SEP-3415 events`,
              undefined,
              "sep3415_unsupported",
            );
          } else if (beforeCount > 0) {
            // Preserve existing SEP-3415 mode instead of silently creating an orphan webhook.
            usedSep3415 = true;
          }
        } else if (body.mode === "sep3415") {
          throw new HttpError(
            400,
            `Server "${row.name}" does not advertise MCP SEP-3415 events`,
            undefined,
            "sep3415_unsupported",
          );
        }
      } else if (body.mode === "sep3415") {
        throw new HttpError(
          400,
          `Server "${row.name}" is a ${row.kind} connector and uses webhooks rather than MCP SEP-3415 events`,
          undefined,
          "sep3415_unsupported",
        );
      }

      if (!usedSep3415) {
        const existingWebhooks = listUpstreamWebhooksForServer(sql, origin, row.name);
        if (existingWebhooks.length > 0 && !body.createNewWebhook) {
          webhook = existingWebhooks[0];
          created = false;
        } else {
          const createdWebhook = await createUpstreamWebhookRecord({
            sql,
            env,
            userId,
            origin,
            server: row.name,
            ...(body.uri !== undefined ? { uri: body.uri } : {}),
          });
          webhook = {
            id: createdWebhook.id,
            server: createdWebhook.server,
            uri: createdWebhook.uri,
            webhookUrl: createdWebhook.webhookUrl,
            createdAt: createdWebhook.createdAt,
          };
          webhookSecret = createdWebhook.webhookSecret;
          created = true;
        }
      }

      let eventSubscription: CreatedEventSubscription | undefined;
      let subscriptionCreated = false;
      if (body.callbackUrl !== undefined) {
        const subRes = await upsertEventSubscriptionRecord({
          sql,
          env,
          userId,
          origin,
          callerScopes: allowedServers !== undefined ? { allowedServers } : {},
          callbackUrl: body.callbackUrl,
          externalId: `server-events:${row.name}`,
          label: body.callbackLabel ?? `${row.name} events`,
          topics: ["upstream"],
          filters: { servers: [row.name] },
          active: true,
          rotateSecretOnUrlChange: true,
          allowLoopbackHttp,
        });
        eventSubscription = subRes.subscription;
        subscriptionCreated = subRes.created;
      }

      const status = buildServerEventsStatus({ sql, origin, row, allowedServers });
      const responseBody: ServerEventsSetupResponse = {
        ...status,
        created: created || subscriptionCreated,
        ...(webhook !== undefined ? { webhook } : {}),
        ...(webhookSecret !== undefined ? { webhookSecret } : {}),
        ...(eventSubscription !== undefined ? { eventSubscription } : {}),
        ...(discoveredEvents !== undefined ? { discoveredEvents } : {}),
      };
      return privateJson(responseBody, responseBody.created ? 201 : 200);
    }

    if (action === "test" && request.method === "POST") {
      assertServerReadyForEvents(row);
      const upstreamSubs = listUpstreamSep3415SubscriptionsForServer(sql, origin, row.name);
      const webhooks = listUpstreamWebhooksForServer(sql, origin, row.name);
      const subscriptionId =
        upstreamSubs[0]?.remoteSubscriptionId ||
        upstreamSubs[0]?.id ||
        webhooks[0]?.id ||
        `test:${row.name}`;
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const deliveryId = `test_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`;
      const event: UpstreamWebhookEvent = {
        type: "upstream.event",
        topic: "upstream",
        at: nowIso,
        server: row.name,
        subscriptionId,
        eventType: "webhook.test",
        deliveryId,
        payload: {
          test: true,
          source: "mcpfs-setup",
          server: row.name,
          triggeredAt: nowIso,
        },
      };
      const recorded = recordAndFanoutAccountEvent({
        sql,
        env,
        accountId: userId,
        origin,
        event,
        nowMs,
        allowLoopbackHttp,
        ...(waitUntil ? { waitUntil } : {}),
        scheduleNextAlarm: () => scheduleEventsAlarm(),
      });
      fanoutSep3415Event({
        sql,
        env,
        eventSeq: recorded.seq,
        eventId: recorded.id,
        event,
        origin,
        nowMs,
        allowLoopbackHttp,
        ...(waitUntil ? { waitUntil } : {}),
        scheduleNextAlarm: () => scheduleEventsAlarm(),
      });
      broadcastRecordedAccountEvent(ctx, event);
      await scheduleEventsAlarm();

      const testResponse: ServerEventsTestResponse = {
        ok: true,
        server: row.name,
        eventType: event.eventType,
        eventId: recorded.id,
        seq: recorded.seq,
        deliveryId,
        at: nowIso,
      };
      return privateJson(testResponse, 200);
    }

    throw new HttpError(404, "Not Found");
  } catch (err) {
    if (err instanceof HttpError) {
      return privateJson(
        {
          error: err.message,
          ...(err.errorCode ? { code: err.errorCode } : {}),
        },
        err.status,
      );
    }
    throw err;
  }
}
