export const ACCOUNT_EVENT_TOPICS = [
  "resources",
  "workspaces",
  "servers",
  "agents",
  "sessions",
  "activity",
  "upstream",
  "elicitations",
] as const;

export type AccountEventTopic = (typeof ACCOUNT_EVENT_TOPICS)[number];

export interface ResourceChangedEvent {
  readonly type: "resource.changed";
  readonly topic: "resources";
  readonly at: string;
  readonly scope: "skills" | "workspace" | "upstream";
  readonly server?: string;
  readonly workspace?: string;
  readonly path: string;
  readonly uri: string;
  readonly effect: "created" | "updated" | "deleted";
  readonly revision?: string;
  readonly previousRevision?: string;
  readonly commit?: string;
}

export interface WorkspaceChangedEvent {
  readonly type: "workspace.changed";
  readonly topic: "workspaces";
  readonly at: string;
  readonly workspace: string;
  readonly effect: "created" | "deleted";
}

export interface ServerChangedEvent {
  readonly type: "server.changed";
  readonly topic: "servers";
  readonly at: string;
  readonly server?: string;
  readonly effect: "upserted" | "deleted" | "synced" | "oauth_updated";
}

export interface AgentChangedEvent {
  readonly type: "agent.changed";
  readonly topic: "agents";
  readonly at: string;
  readonly agentId?: string;
  readonly effect: "created" | "updated" | "deleted" | "run_completed";
}

export interface SessionChangedEvent {
  readonly type: "session.changed";
  readonly topic: "sessions";
  readonly at: string;
  readonly deviceId?: string;
  readonly effect: "created" | "revoked" | "revoked_all";
}

export interface ActivityRecordedEvent {
  readonly type: "activity.recorded";
  readonly topic: "activity";
  readonly at: string;
  readonly server: string;
  readonly tool: string;
  readonly status: "ok" | "error";
}

export const EVENT_DISPLAY_META_KEY = "io.modelcontextprotocol/display" as const;

export type EventDisplayTone = "neutral" | "info" | "success" | "warning" | "danger";

export interface EventDisplayMetadata {
  readonly title: string;
  readonly detail?: string;
  readonly tone?: EventDisplayTone;
  readonly icon?: string;
  readonly url?: string;
}

const NAMED_DISPLAY_ICONS: ReadonlySet<string> = new Set([
  "mail",
  "bell",
  "check",
  "warning",
  "clock",
  "bolt",
  "doc",
  "folder",
  "message",
]);

const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/g;

function cleanDisplayText(raw: unknown, maxLen: number): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw.replace(CONTROL_CHARS_RE, " ").replace(/\s+/g, " ").trim();
  if (cleaned.length === 0) return undefined;
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

function cleanDisplayIcon(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw.replace(CONTROL_CHARS_RE, "").trim();
  if (cleaned.length === 0) return undefined;
  if (NAMED_DISPLAY_ICONS.has(cleaned)) return cleaned;
  if (cleaned.length <= 8 && !/[<>"'\\/\s]/.test(cleaned)) {
    return cleaned;
  }
  return undefined;
}

function cleanDisplayUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 512) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return undefined;
    if (parsed.username !== "" || parsed.password !== "") return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function parseDisplayTone(raw: unknown): EventDisplayTone | undefined {
  switch (raw) {
    case "neutral":
    case "info":
    case "success":
    case "warning":
    case "danger":
      return raw;
    default:
      return undefined;
  }
}

export function sanitizeEventDisplayMetadata(raw: unknown): EventDisplayMetadata | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const obj = Object.fromEntries(Object.entries(raw));
  const title = cleanDisplayText(obj.title, 120);
  if (!title) return undefined;
  const detail = cleanDisplayText(obj.detail, 80);
  const tone = parseDisplayTone(obj.tone);
  const icon = cleanDisplayIcon(obj.icon);
  const url = cleanDisplayUrl(obj.url);
  return {
    title,
    ...(detail !== undefined ? { detail } : {}),
    ...(tone !== undefined ? { tone } : {}),
    ...(icon !== undefined ? { icon } : {}),
    ...(url !== undefined ? { url } : {}),
  };
}

export interface UpstreamWebhookEvent {
  readonly type: "upstream.event";
  readonly topic: "upstream";
  readonly at: string;
  readonly server: string;
  readonly subscriptionId: string;
  readonly eventType: string;
  readonly deliveryId?: string;
  readonly uri?: string;
  readonly display?: EventDisplayMetadata;
  readonly payload: Readonly<Record<string, unknown>>;
}

export type ElicitationAccountEvent =
  | {
      readonly type: "elicitation.requested";
      readonly topic: "elicitations";
      readonly at: string;
      readonly id: string;
      readonly server: string;
      readonly tool: string;
      readonly mode: "form" | "url";
      readonly message: string;
      readonly requestedSchema?: Record<string, unknown>;
      readonly url?: string;
      readonly expiresAt: string;
    }
  | {
      readonly type: "elicitation.resolved";
      readonly topic: "elicitations";
      readonly at: string;
      readonly id: string;
      readonly server: string;
      readonly tool: string;
      readonly action: "accept" | "decline" | "cancel" | "timeout";
    };

export type AccountEvent =
  | ResourceChangedEvent
  | WorkspaceChangedEvent
  | ServerChangedEvent
  | AgentChangedEvent
  | SessionChangedEvent
  | ActivityRecordedEvent
  | UpstreamWebhookEvent
  | ElicitationAccountEvent;

export interface WsServerHelloMessage {
  readonly type: "hello";
  readonly version: 1;
  readonly topics: readonly AccountEventTopic[];
  readonly serverTime: string;
}

export interface WsServerSubscribedMessage {
  readonly type: "subscribed";
  readonly topics: readonly AccountEventTopic[];
}

export interface WsServerPongMessage {
  readonly type: "pong";
  readonly serverTime: string;
}

export interface WsServerErrorMessage {
  readonly type: "error";
  readonly code: string;
  readonly message: string;
}

export type WsServerMessage =
  | AccountEvent
  | WsServerHelloMessage
  | WsServerSubscribedMessage
  | WsServerPongMessage
  | WsServerErrorMessage;
