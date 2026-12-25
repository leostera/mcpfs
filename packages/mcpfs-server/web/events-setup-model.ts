export type ServerEventsMode = "sep3415_upstream" | "webhook" | "unconfigured";

export interface UpstreamSep3415View {
  readonly id: string;
  readonly server: string;
  readonly eventName: string;
  readonly remoteSubscriptionId: string;
  readonly callbackUrl: string;
  readonly status: string;
  readonly cursor: string | null;
  readonly expiresAt: string | null;
  readonly refreshBefore: string | null;
  readonly lastError: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface PublicWebhookView {
  readonly id: string;
  readonly server: string;
  readonly uri: string;
  readonly webhookUrl: string;
  readonly createdAt: string;
}

export interface EventSubscriptionView {
  readonly id: string;
  readonly externalId?: string;
  readonly label: string;
  readonly callbackUrl: string;
  readonly topics: readonly string[];
  readonly filters: {
    readonly servers?: readonly string[];
    readonly eventTypes?: readonly string[];
    readonly uriPrefixes?: readonly string[];
  };
  readonly active: boolean;
  readonly lastDeliveredSeq: number;
  readonly lastError?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly secret?: string;
}

export interface RecentServerEventView {
  readonly id: string;
  readonly seq: number;
  readonly eventType: string;
  readonly occurredAt: string;
  readonly uri?: string;
}

export interface ServerWebhookHintView {
  readonly signatureHeader: string;
  readonly signatureFormat: string;
  readonly consoleUrl?: string;
}

export interface ServerMcpSubscribeView {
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

export interface ServerEventsStatus {
  readonly server: string;
  readonly serverStatus: "ready" | "needs_sign_in" | "needs_client" | "error";
  readonly ready: boolean;
  readonly kind: string;
  readonly mode: ServerEventsMode;
  readonly upstreamSubscriptions: readonly UpstreamSep3415View[];
  readonly webhooks: readonly PublicWebhookView[];
  readonly eventSubscriptions: readonly EventSubscriptionView[];
  readonly recentEvents: readonly RecentServerEventView[];
  readonly webhookHint: ServerWebhookHintView;
  readonly mcpSubscribe: ServerMcpSubscribeView;
}

export interface DiscoveredEventSummaryView {
  readonly name: string;
  readonly title?: string;
  readonly description?: string;
}

export interface ServerEventsSetupResponse extends ServerEventsStatus {
  readonly created: boolean;
  readonly webhook?: PublicWebhookView;
  readonly webhookSecret?: string;
  readonly eventSubscription?: EventSubscriptionView;
  readonly discoveredEvents?: readonly DiscoveredEventSummaryView[];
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

export interface IncomingWebhookSourceView {
  readonly id: string;
  readonly name: string;
  readonly server: string;
  readonly uri: string;
  readonly webhookUrl: string;
  readonly active: boolean;
  readonly createdAt: string;
  readonly webhookSecret?: string;
}

export interface IncomingWebhookSourcesResponse {
  readonly sources: readonly IncomingWebhookSourceView[];
}

export interface EventTargetOption {
  readonly serverName: string;
  readonly label: string;
}

export interface ServerEventsBadge {
  readonly label: string;
  readonly tone: "ok" | "warn" | "neutral";
}

export function summarizeServerEventsBadge(
  status: Pick<ServerEventsStatus, "mode" | "upstreamSubscriptions" | "webhooks">,
): ServerEventsBadge {
  if (status.mode === "sep3415_upstream") {
    const activeCount = status.upstreamSubscriptions.filter((s) => s.status === "active").length;
    const errorCount = status.upstreamSubscriptions.filter(
      (s) => s.status === "error" || s.status === "terminated",
    ).length;
    if (activeCount > 0) {
      return {
        label: `MCP events active (${activeCount})`,
        tone: "ok",
      };
    }
    if (errorCount > 0) {
      return {
        label: "Subscription needs retry",
        tone: "warn",
      };
    }
    return {
      label: "Verifying MCP events",
      tone: "warn",
    };
  }
  if (status.mode === "webhook" && status.webhooks.length > 0) {
    return {
      label:
        status.webhooks.length === 1
          ? "Webhook ready"
          : `${status.webhooks.length} webhooks ready`,
      tone: "ok",
    };
  }
  return {
    label: "Not configured",
    tone: "neutral",
  };
}

export function formatMcpPollSnippet(status: Pick<ServerEventsStatus, "mcpSubscribe">): string {
  return JSON.stringify(status.mcpSubscribe.pollRequest, null, 2);
}

export function formatMcpSubscribeSnippet(serverName: string): string {
  const placeholderHost = "your-receiver.example";
  return JSON.stringify(
    {
      jsonrpc: "2.0",
      id: 2,
      method: "events/subscribe",
      params: {
        name: "upstream.event",
        arguments: { server: serverName },
        delivery: {
          mode: "webhook",
          url: `https://${placeholderHost}/mcp-events`,
          secret: "whsec_<32-byte-base64-secret>",
        },
      },
    },
    null,
    2,
  );
}

export function buildIncomingSourcePollSnippet(sourceName: string): string {
  return JSON.stringify(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "events/poll",
      params: {
        name: "upstream.event",
        arguments: { server: `incoming:${sourceName}` },
        cursor: "seq:0",
      },
    },
    null,
    2,
  );
}

export function validateOptionalCallbackUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return "Enter a valid https:// webhook callback URL.";
  }
  if (parsed.protocol !== "https:" && parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") {
    return "Callback URL must use https://.";
  }
  if (parsed.username || parsed.password) {
    return "Callback URL must not include embedded credentials.";
  }
  return null;
}

const INCOMING_SOURCE_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/;

export function validateIncomingSourceName(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return "Enter a lowercase source name (for example, orders or stripe).";
  }
  if (!INCOMING_SOURCE_NAME_RE.test(trimmed)) {
    return "Use lowercase letters, digits, '.', '_' or '-' (1–63 characters).";
  }
  return null;
}

export function pickInitialEventTarget(
  targets: readonly EventTargetOption[],
  preferred?: string | null,
): string | null {
  if (targets.length === 0) return null;
  if (preferred && targets.some((t) => t.serverName === preferred)) {
    return preferred;
  }
  return targets[0]?.serverName ?? null;
}
