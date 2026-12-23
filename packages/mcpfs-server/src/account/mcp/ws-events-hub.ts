import {
  isSkillPathAllowed,
  isWorkspaceAllowed,
} from "../../auth.js";
import {
  HttpError,
  isRecord,
  type RepoFileAction,
  type RepoFileActionResult,
} from "../../types.js";
import {
  ACCOUNT_EVENT_TOPICS,
  type AccountEvent,
  type AccountEventTopic,
  type ResourceChangedEvent,
  type WsServerMessage,
} from "./ws-events-types.js";

export {
  ACCOUNT_EVENT_TOPICS,
  type AccountEvent,
  type AccountEventTopic,
  type ActivityRecordedEvent,
  type AgentChangedEvent,
  type ResourceChangedEvent,
  type ServerChangedEvent,
  type SessionChangedEvent,
  type UpstreamWebhookEvent,
  type WorkspaceChangedEvent,
  type WsServerErrorMessage,
  type WsServerHelloMessage,
  type WsServerMessage,
  type WsServerPongMessage,
  type WsServerSubscribedMessage,
} from "./ws-events-types.js";

const TOPIC_SET: ReadonlySet<string> = new Set<string>(ACCOUNT_EVENT_TOPICS);

export const INTERNAL_EVENTS_WS_PATH = "/internal/events";
export const WS_INTERNAL_DEVICE_ID_HEADER = "X-Mcpfs-Ws-Device-Id";
export const WS_INTERNAL_AUTH_MODE_HEADER = "X-Mcpfs-Ws-Auth-Mode";
export const WS_INTERNAL_ALLOWED_SERVERS_HEADER = "X-Mcpfs-Ws-Allowed-Servers";
export const WS_INTERNAL_ALLOWED_SKILLS_HEADER = "X-Mcpfs-Ws-Allowed-Skills";
export const WS_INTERNAL_ALLOWED_WORKSPACES_HEADER = "X-Mcpfs-Ws-Allowed-Workspaces";
export const WS_INTERNAL_TOPICS_HEADER = "X-Mcpfs-Ws-Topics";

export const WS_PING_TEXT = "ping";
export const WS_PONG_TEXT = "pong";
export const WS_MAX_CONNECTIONS_PER_ACCOUNT = 64;
export const WS_MAX_CLIENT_MESSAGE_BYTES = 4096;
export const WS_CLOSE_SESSION_REVOKED = 4401;

export type WsAuthMode =
  | "device-token"
  | "web-cookie"
  | "cloudflare-access"
  | "bearer"
  | "local-dev";

const VALID_AUTH_MODES: ReadonlySet<string> = new Set<string>([
  "device-token",
  "web-cookie",
  "cloudflare-access",
  "bearer",
  "local-dev",
]);

export interface WsEventAttachment {
  readonly v: 1;
  readonly deviceId: string;
  readonly authMode: WsAuthMode;
  readonly allowedServers?: readonly string[];
  readonly allowedSkills?: readonly string[];
  readonly allowedWorkspaces?: readonly string[];
  readonly topics: readonly AccountEventTopic[];
  readonly connectedAt: string;
}



export interface WebSocketHostContext {
  acceptWebSocket(ws: WebSocket, tags?: string[]): void;
  getWebSockets(tag?: string): WebSocket[];
}

function isAccountEventTopic(value: string): value is AccountEventTopic {
  return TOPIC_SET.has(value);
}

function isWsAuthMode(value: string): value is WsAuthMode {
  return VALID_AUTH_MODES.has(value);
}

export function deviceSocketTag(deviceId: string): string {
  return `device:${deviceId}`;
}

export function parseEventTopicsParam(raw: string | null | undefined): AccountEventTopic[] {
  if (raw === null || raw === undefined || raw.trim() === "") {
    return [...ACCOUNT_EVENT_TOPICS];
  }
  const seen = new Set<AccountEventTopic>();
  for (const part of raw.split(",")) {
    const trimmed = part.trim().toLowerCase();
    if (!trimmed) continue;
    if (!isAccountEventTopic(trimmed)) {
      throw new HttpError(
        400,
        `Unknown event topic "${trimmed}" (expected one of: ${ACCOUNT_EVENT_TOPICS.join(", ")})`,
        undefined,
        "invalid_event_topic",
      );
    }
    seen.add(trimmed);
  }
  if (seen.size === 0) {
    return [...ACCOUNT_EVENT_TOPICS];
  }
  return [...seen];
}

export function parseEventTopicsArray(raw: unknown): AccountEventTopic[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const seen = new Set<AccountEventTopic>();
  for (const item of raw) {
    if (typeof item !== "string") return null;
    const trimmed = item.trim().toLowerCase();
    if (!isAccountEventTopic(trimmed)) return null;
    seen.add(trimmed);
  }
  return seen.size > 0 ? [...seen] : null;
}

function parseOptionalStringListField(raw: unknown): readonly string[] | undefined | null {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.some((item) => typeof item !== "string")) {
    return null;
  }
  return raw.filter((item): item is string => typeof item === "string");
}

export function parseWsAttachment(raw: unknown): WsEventAttachment | null {
  if (!isRecord(raw) || raw.v !== 1) return null;
  if (typeof raw.deviceId !== "string" || !raw.deviceId) return null;
  if (typeof raw.authMode !== "string" || !isWsAuthMode(raw.authMode)) return null;
  if (typeof raw.connectedAt !== "string") return null;
  const topics = parseEventTopicsArray(raw.topics);
  if (!topics) return null;

  const allowedServers = parseOptionalStringListField(raw.allowedServers);
  const allowedSkills = parseOptionalStringListField(raw.allowedSkills);
  const allowedWorkspaces = parseOptionalStringListField(raw.allowedWorkspaces);
  if (allowedServers === null || allowedSkills === null || allowedWorkspaces === null) {
    return null;
  }

  return {
    v: 1,
    deviceId: raw.deviceId,
    authMode: raw.authMode,
    ...(allowedServers !== undefined ? { allowedServers } : {}),
    ...(allowedSkills !== undefined ? { allowedSkills } : {}),
    ...(allowedWorkspaces !== undefined ? { allowedWorkspaces } : {}),
    topics,
    connectedAt: raw.connectedAt,
  };
}

export function canDeliverEventToAttachment(
  event: AccountEvent,
  attachment: WsEventAttachment,
): boolean {
  if (!attachment.topics.includes(event.topic)) {
    return false;
  }
  const isScoped =
    attachment.allowedServers !== undefined ||
    attachment.allowedSkills !== undefined ||
    attachment.allowedWorkspaces !== undefined;
  if (!isScoped) {
    return true;
  }
  // Scoped device sessions must never receive admin session/agent metadata or
  // events belonging to servers, skills, or workspaces outside their allowlists.
  if (event.topic === "sessions" || event.topic === "agents") {
    return false;
  }
  if (event.topic === "servers") {
    if (attachment.allowedServers === undefined) return true;
    return event.server !== undefined && attachment.allowedServers.includes(event.server);
  }
  if (
    event.topic === "activity" ||
    event.topic === "upstream" ||
    event.topic === "elicitations"
  ) {
    if (attachment.allowedServers === undefined) return true;
    return attachment.allowedServers.includes(event.server);
  }
  if (event.topic === "workspaces") {
    return isWorkspaceAllowed(attachment.allowedWorkspaces, event.workspace);
  }
  if (event.topic === "resources") {
    if (event.scope === "workspace") {
      return (
        event.workspace !== undefined &&
        isWorkspaceAllowed(attachment.allowedWorkspaces, event.workspace)
      );
    }
    if (event.scope === "skills") {
      return isSkillPathAllowed(attachment.allowedSkills, event.path);
    }
    if (event.scope === "upstream") {
      if (attachment.allowedServers === undefined) return true;
      return event.server !== undefined && attachment.allowedServers.includes(event.server);
    }
  }
  return true;
}

function safeSendJson(ws: WebSocket, message: WsServerMessage): void {
  try {
    ws.send(JSON.stringify(message));
  } catch {
    // Ignore sockets that are already closing or broken.
  }
}

function safeCloseSocket(ws: WebSocket, code: number, reason: string): void {
  try {
    ws.close(code, reason);
  } catch {
    // Ignore sockets that are already closed.
  }
}

export function buildInternalEventsRequest(params: {
  readonly origin: string;
  readonly deviceId: string;
  readonly authMode: WsAuthMode;
  readonly allowedServers?: readonly string[];
  readonly allowedSkills?: readonly string[];
  readonly allowedWorkspaces?: readonly string[];
  readonly topics: readonly AccountEventTopic[];
}): Request {
  const headers = new Headers({
    Upgrade: "websocket",
    [WS_INTERNAL_DEVICE_ID_HEADER]: params.deviceId,
    [WS_INTERNAL_AUTH_MODE_HEADER]: params.authMode,
    [WS_INTERNAL_TOPICS_HEADER]: params.topics.join(","),
  });
  if (params.allowedServers !== undefined) {
    headers.set(WS_INTERNAL_ALLOWED_SERVERS_HEADER, JSON.stringify(params.allowedServers));
  }
  if (params.allowedSkills !== undefined) {
    headers.set(WS_INTERNAL_ALLOWED_SKILLS_HEADER, JSON.stringify(params.allowedSkills));
  }
  if (params.allowedWorkspaces !== undefined) {
    headers.set(WS_INTERNAL_ALLOWED_WORKSPACES_HEADER, JSON.stringify(params.allowedWorkspaces));
  }
  return new Request(`${params.origin}${INTERNAL_EVENTS_WS_PATH}`, {
    method: "GET",
    headers,
  });
}

function parseInternalScopeListHeader(
  raw: string | null,
  headerLabel: string,
): readonly string[] | undefined {
  if (raw === null) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpError(400, `Invalid internal ${headerLabel} header`);
  }
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== "string")) {
    throw new HttpError(400, `Invalid internal ${headerLabel} header`);
  }
  return parsed.filter((item): item is string => typeof item === "string");
}

export function acceptAccountEventWebSocket(params: {
  readonly ctx: WebSocketHostContext;
  readonly request: Request;
  readonly isDeviceSessionActive: (deviceId: string) => boolean;
}): Response {
  const url = new URL(params.request.url);
  if (url.pathname !== INTERNAL_EVENTS_WS_PATH) {
    return Response.json({ error: "Not Found" }, { status: 404 });
  }
  const upgrade = params.request.headers.get("Upgrade")?.trim().toLowerCase();
  if (upgrade !== "websocket") {
    return Response.json(
      { error: "Expected Upgrade: websocket" },
      { status: 426, headers: { Upgrade: "websocket" } },
    );
  }

  const deviceId = params.request.headers.get(WS_INTERNAL_DEVICE_ID_HEADER)?.trim() ?? "";
  const rawAuthMode = params.request.headers.get(WS_INTERNAL_AUTH_MODE_HEADER)?.trim() ?? "";
  if (!deviceId || !isWsAuthMode(rawAuthMode)) {
    return Response.json({ error: "Unauthorized WebSocket handshake" }, { status: 401 });
  }

  if (
    (rawAuthMode === "device-token" || rawAuthMode === "web-cookie") &&
    !params.isDeviceSessionActive(deviceId)
  ) {
    return Response.json({ error: "Session is revoked or expired" }, { status: 401 });
  }

  const existing = params.ctx.getWebSockets();
  if (existing.length >= WS_MAX_CONNECTIONS_PER_ACCOUNT) {
    return Response.json(
      { error: "Too many active WebSocket connections for this account" },
      { status: 429 },
    );
  }

  let topics: AccountEventTopic[];
  let allowedServers: readonly string[] | undefined;
  let allowedSkills: readonly string[] | undefined;
  let allowedWorkspaces: readonly string[] | undefined;
  try {
    topics = parseEventTopicsParam(params.request.headers.get(WS_INTERNAL_TOPICS_HEADER));
    allowedServers = parseInternalScopeListHeader(
      params.request.headers.get(WS_INTERNAL_ALLOWED_SERVERS_HEADER),
      "allowedServers",
    );
    allowedSkills = parseInternalScopeListHeader(
      params.request.headers.get(WS_INTERNAL_ALLOWED_SKILLS_HEADER),
      "allowedSkills",
    );
    allowedWorkspaces = parseInternalScopeListHeader(
      params.request.headers.get(WS_INTERNAL_ALLOWED_WORKSPACES_HEADER),
      "allowedWorkspaces",
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : "Invalid event parameters";
    return Response.json({ error: message }, { status: 400 });
  }

  const pair = new WebSocketPair();
  const client = pair[0];
  const server = pair[1];
  if (!client || !server) {
    return Response.json({ error: "Failed to initialize WebSocketPair" }, { status: 500 });
  }

  const nowIso = new Date().toISOString();
  const attachment: WsEventAttachment = {
    v: 1,
    deviceId,
    authMode: rawAuthMode,
    ...(allowedServers !== undefined ? { allowedServers } : {}),
    ...(allowedSkills !== undefined ? { allowedSkills } : {}),
    ...(allowedWorkspaces !== undefined ? { allowedWorkspaces } : {}),
    topics,
    connectedAt: nowIso,
  };

  params.ctx.acceptWebSocket(server, [deviceSocketTag(deviceId)]);
  server.serializeAttachment(attachment);
  safeSendJson(server, {
    type: "hello",
    version: 1,
    topics,
    serverTime: nowIso,
  });

  return new Response(null, { status: 101, webSocket: client });
}

export function handleAccountEventWebSocketMessage(
  ws: WebSocket,
  message: string | ArrayBuffer,
): void {
  if (typeof message !== "string") {
    safeSendJson(ws, {
      type: "error",
      code: "invalid_message",
      message: "Expected UTF-8 JSON text frame",
    });
    return;
  }
  if (message.length > WS_MAX_CLIENT_MESSAGE_BYTES) {
    safeSendJson(ws, {
      type: "error",
      code: "message_too_large",
      message: `Client message exceeds ${WS_MAX_CLIENT_MESSAGE_BYTES} bytes`,
    });
    return;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(message);
  } catch {
    safeSendJson(ws, {
      type: "error",
      code: "invalid_message",
      message: "Malformed JSON message",
    });
    return;
  }

  if (!isRecord(parsed) || typeof parsed.type !== "string") {
    safeSendJson(ws, {
      type: "error",
      code: "invalid_message",
      message: "Message must be an object with a string 'type' field",
    });
    return;
  }

  if (parsed.type === "ping") {
    safeSendJson(ws, { type: "pong", serverTime: new Date().toISOString() });
    return;
  }

  if (parsed.type === "subscribe") {
    const nextTopics = parseEventTopicsArray(parsed.topics);
    if (!nextTopics) {
      safeSendJson(ws, {
        type: "error",
        code: "invalid_event_topic",
        message: `Expected non-empty topics array from: ${ACCOUNT_EVENT_TOPICS.join(", ")}`,
      });
      return;
    }
    const existing = parseWsAttachment(ws.deserializeAttachment());
    if (!existing) {
      safeCloseSocket(ws, WS_CLOSE_SESSION_REVOKED, "Invalid socket state");
      return;
    }
    const updated: WsEventAttachment = {
      ...existing,
      topics: nextTopics,
    };
    ws.serializeAttachment(updated);
    safeSendJson(ws, { type: "subscribed", topics: nextTopics });
    return;
  }

  safeSendJson(ws, {
    type: "error",
    code: "unsupported_message_type",
    message: `Unsupported message type "${parsed.type}"`,
  });
}

export type AccountEventSink = (event: AccountEvent) => void;

const accountEventSinks = new WeakMap<WebSocketHostContext, AccountEventSink>();

export function registerAccountEventSink(
  ctx: WebSocketHostContext,
  sink: AccountEventSink,
): void {
  accountEventSinks.set(ctx, sink);
}

export function broadcastAccountEvent(ctx: WebSocketHostContext, event: AccountEvent): number {
  const sink = accountEventSinks.get(ctx);
  if (sink) {
    try {
      sink(event);
    } catch {
      // Event sinks (durable log / outbound webhooks) must never break primary mutations.
    }
  }

  return broadcastRecordedAccountEvent(ctx, event);
}

/** Broadcast an already-durable event without recording it a second time. */
export function broadcastRecordedAccountEvent(ctx: WebSocketHostContext, event: AccountEvent): number {
  const sockets = ctx.getWebSockets();
  if (sockets.length === 0) return 0;

  const serialized = JSON.stringify(event);
  let delivered = 0;
  for (const ws of sockets) {
    const attachment = parseWsAttachment(ws.deserializeAttachment());
    if (!attachment || !canDeliverEventToAttachment(event, attachment)) {
      continue;
    }
    try {
      ws.send(serialized);
      delivered++;
    } catch {
      // Socket is closing or broken; Hibernation API will emit webSocketClose/Error.
    }
  }
  return delivered;
}

export function closeRevokedDeviceWebSockets(
  ctx: WebSocketHostContext,
  selector:
    | { readonly kind: "device"; readonly deviceId: string }
    | { readonly kind: "all"; readonly exceptDeviceId?: string }
    | { readonly kind: "device_set"; readonly deviceIds: ReadonlySet<string> },
): number {
  let closed = 0;
  if (selector.kind === "device") {
    for (const ws of ctx.getWebSockets(deviceSocketTag(selector.deviceId))) {
      safeCloseSocket(ws, WS_CLOSE_SESSION_REVOKED, "Session revoked");
      closed++;
    }
    return closed;
  }

  for (const ws of ctx.getWebSockets()) {
    const attachment = parseWsAttachment(ws.deserializeAttachment());
    if (!attachment) continue;
    const shouldClose =
      selector.kind === "all"
        ? attachment.deviceId !== selector.exceptDeviceId
        : selector.deviceIds.has(attachment.deviceId);
    if (shouldClose) {
      safeCloseSocket(ws, WS_CLOSE_SESSION_REVOKED, "Session revoked");
      closed++;
    }
  }
  return closed;
}

function encodeResourceUri(scope: "skills" | "workspace", workspace: string | undefined, path: string): string {
  const prefix = scope === "skills" ? "skills" : `workspaces/${workspace ?? ""}`;
  const encodedPath = path
    .split("/")
    .filter((seg) => seg.length > 0)
    .map((seg) => encodeURIComponent(seg))
    .join("/");
  return `file:///${prefix}/${encodedPath}`;
}

export function buildResourceChangedEvents(
  action: RepoFileAction,
  result: RepoFileActionResult,
  at = new Date().toISOString(),
): ResourceChangedEvent[] {
  if (action.scope === "github" || action.scope === "gitlab") return [];
  const workspace = action.scope === "workspace" ? action.workspace : undefined;
  if (action.op === "write" && "changed" in result && "size" in result && result.changed) {
    const revision = result.sha256 ? `sha256:${result.sha256}` : undefined;
    const previousRevision = result.previousSha256 ? `sha256:${result.previousSha256}` : undefined;
    return [
      {
        type: "resource.changed",
        topic: "resources",
        at,
        scope: action.scope,
        ...(workspace !== undefined ? { workspace } : {}),
        path: result.path,
        uri: encodeResourceUri(action.scope, workspace, result.path),
        effect: previousRevision !== undefined ? "updated" : "created",
        ...(revision !== undefined ? { revision } : {}),
        ...(previousRevision !== undefined ? { previousRevision } : {}),
        commit: result.commit,
      },
    ];
  }

  if (action.op === "delete" && "deletedFiles" in result && result.changed) {
    const singlePrev =
      result.deletedFiles.length === 1 && result.previousSha256
        ? `sha256:${result.previousSha256}`
        : undefined;
    return result.deletedFiles.map((deletedPath): ResourceChangedEvent => ({
      type: "resource.changed",
      topic: "resources",
      at,
      scope: action.scope,
      ...(workspace !== undefined ? { workspace } : {}),
      path: deletedPath,
      uri: encodeResourceUri(action.scope, workspace, deletedPath),
      effect: "deleted",
      ...(singlePrev !== undefined ? { previousRevision: singlePrev } : {}),
      commit: result.commit,
    }));
  }

  if (action.scope === "skills" && action.op === "import" && "files" in result && Array.isArray(result.files)) {
    const commit = "commit" in result && typeof result.commit === "string" ? result.commit : undefined;
    return result.files.map((path) => ({
      type: "resource.changed",
      topic: "resources",
      at,
      scope: "skills",
      effect: "created",
      path,
      uri: encodeResourceUri("skills", undefined, path),
      ...(commit !== undefined ? { commit } : {}),
    }));
  }
  return [];
}

export function emitAccountEventNow(ctx: WebSocketHostContext, event: AccountEvent): void {
  broadcastAccountEvent(ctx, event);
}

export function emitResourceFileEvents(
  ctx: WebSocketHostContext,
  action: RepoFileAction,
  result: RepoFileActionResult,
): void {
  for (const event of buildResourceChangedEvents(action, result)) {
    broadcastAccountEvent(ctx, event);
  }
}

export function emitAgentMutationEvent(
  ctx: WebSocketHostContext,
  action: { readonly op: string; readonly id?: string },
): void {
  if (action.op === "list") return;
  const effect =
    action.op === "create"
      ? "created"
      : action.op === "update"
        ? "updated"
        : action.op === "delete"
          ? "deleted"
          : "run_completed";
  broadcastAccountEvent(ctx, {
    type: "agent.changed",
    topic: "agents",
    at: new Date().toISOString(),
    ...(action.id !== undefined ? { agentId: action.id } : {}),
    effect,
  });
}

export function updateDeviceWebSocketScopes(
  ctx: WebSocketHostContext,
  deviceId: string,
  scopes: {
    readonly allowedServers?: readonly string[];
    readonly allowedSkills?: readonly string[];
    readonly allowedWorkspaces?: readonly string[];
  },
): number {
  let updatedCount = 0;
  for (const ws of ctx.getWebSockets(deviceSocketTag(deviceId))) {
    const existing = parseWsAttachment(ws.deserializeAttachment());
    if (!existing) continue;
    const next: WsEventAttachment = {
      v: 1,
      deviceId: existing.deviceId,
      authMode: existing.authMode,
      ...(scopes.allowedServers !== undefined ? { allowedServers: scopes.allowedServers } : {}),
      ...(scopes.allowedSkills !== undefined ? { allowedSkills: scopes.allowedSkills } : {}),
      ...(scopes.allowedWorkspaces !== undefined
        ? { allowedWorkspaces: scopes.allowedWorkspaces }
        : {}),
      topics: existing.topics,
      connectedAt: existing.connectedAt,
    };
    ws.serializeAttachment(next);
    updatedCount++;
  }
  return updatedCount;
}

export function closeExpiredDeviceSockets(
  ctx: WebSocketHostContext,
  expiredRows: ReadonlyArray<{ readonly device_id: string }>,
): void {
  if (expiredRows.length === 0) return;
  const ids = new Set<string>();
  for (const row of expiredRows) {
    ids.add(row.device_id);
  }
  closeRevokedDeviceWebSockets(ctx, { kind: "device_set", deviceIds: ids });
}
