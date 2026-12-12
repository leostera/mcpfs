/**
 * Strictly GDPR-compliant, zero-PII product analytics backed by Workers Analytics Engine
 * (`mcpfs_events` dataset).
 *
 * Invariants:
 * - NEVER records email, username, IP address, User-Agent, cookies, persistent user IDs,
 *   tool arguments/inputs, tool outputs/results, prompt text, file paths/contents, or secrets.
 * - Only records normalized event names, server/tool identifiers, route templates, status codes,
 *   counts, and durations.
 */

export interface AnalyticsDataPoint {
  readonly indexes?: readonly string[];
  readonly blobs?: readonly string[];
  readonly doubles?: readonly number[];
}

export interface AnalyticsDatasetLike {
  writeDataPoint(event?: AnalyticsDataPoint): void;
}

export type AnalyticsEvent =
  | {
      readonly event: "site_view";
      readonly route: "/" | "/privacy" | "/llms.txt" | "/setup.md" | "/install.sh";
    }
  | {
      readonly event: "app_page_view";
      readonly routeTemplate: string;
    }
  | {
      readonly event: "signup_attempt";
      readonly source: "cli" | "web";
      readonly outcome: "returning" | "admitted" | "waitlisted" | "blocked";
    }
  | {
      readonly event: "account_created";
      readonly source: "cli" | "web";
    }
  | {
      readonly event: "username_check";
      readonly outcome: "available" | "taken" | "invalid";
    }
  | {
      readonly event: "tool_call";
      readonly server: string;
      readonly tool: string;
      readonly transport: "cli" | "mcp-http" | "run_code" | "agent";
      readonly status: "ok" | "error" | "needs_sign_in" | "forbidden";
      readonly durationMs: number;
    }
  | {
      readonly event: "run_code";
      readonly status: "ok" | "error" | "cap_exceeded";
      readonly durationMs: number;
      readonly subToolCalls: number;
    }
  | {
      readonly event: "server_lifecycle";
      readonly action: "added" | "removed" | "oauth_connected";
      readonly kind: "mcp" | "oauth_api" | "apikey_api" | "local";
      readonly server: string;
      readonly source: "cli" | "web" | "mcp";
    }
  | {
      readonly event: "device_event";
      readonly action: "registered" | "revoked" | "bootstrap";
      readonly clientKind: "cli" | "web" | "oauth_as";
      readonly activeDeviceCount?: number;
    }
  | {
      readonly event: "sync_run";
      readonly status: "ok" | "partial" | "error";
      readonly durationMs: number;
      readonly serversOk: number;
      readonly serversFailed: number;
    }
  | {
      readonly event: "feature_use";
      readonly feature:
        | "skill_save"
        | "skill_import"
        | "workspace_create"
        | "workspace_import"
        | "workspace_export"
        | "workspace_save"
        | "agent_create"
        | "agent_run"
        | "account_export"
        | "account_delete";
      readonly kind: string;
      readonly status: "ok" | "error";
      readonly durationMs?: number;
    }
  | {
      readonly event: "guard_event";
      readonly kind: "rate_limited" | "secret_blocked" | "auth_rejected";
      readonly routeTemplate: string;
    };

function sanitizeToken(raw: string, maxLen = 64): string {
  const cleaned = raw.trim().toLowerCase().replace(/[^a-z0-9._:/-]/g, "_").slice(0, maxLen);
  return cleaned || "unknown";
}

function toFiniteNonNegative(n: number | undefined): number {
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0) return 0;
  return n;
}

/**
 * Normalize an app pathname into a privacy-safe route template (never includes workspace names,
 * file paths, or activity IDs).
 */
export function normalizeAppRouteTemplate(pathname: string): string {
  const clean = pathname.replace(/\/+$/, "") || "/";
  if (clean === "/mcp_servers" || clean === "/apps") return "/mcp_servers";
  if (clean === "/agents" || clean === "/agents/new") return clean;
  if (clean.startsWith("/agents/")) return "/agents/:id";
  if (clean === "/skills" || clean.startsWith("/skills/")) return "/skills";
  if (clean === "/workspaces" || clean.startsWith("/workspaces/")) return "/workspaces";
  if (clean.startsWith("/w/")) return "/w/:name";
  if (clean === "/access") return "/access";
  if (clean === "/devices") return "/access";
  if (clean === "/activity") return "/activity";
  if (clean.startsWith("/activity/")) return "/activity/:id";
  if (clean === "/settings") return "/settings";
  if (clean === "/auth/login") return "/auth/login";
  if (clean === "/setup.md") return "/setup.md";
  if (clean === "/privacy") return "/privacy";
  return "/other";
}

/**
 * Convert a typed non-PII AnalyticsEvent into an Analytics Engine data point.
 *
 * Column schema (`mcpfs_events`):
 * - `index1`: event name (for fast per-event queries; never a user identifier)
 * - `blob1`: event name
 * - `blob2`: primary target (server, route, feature, or guard kind)
 * - `blob3`: secondary target (tool name, action, or provider/kind)
 * - `blob4`: transport / source (`cli`, `web`, `mcp-http`, `run_code`, `agent`)
 * - `blob5`: status / outcome (`ok`, `error`, `admitted`, `waitlisted`, etc.)
 * - `double1`: count (always 1)
 * - `double2`: duration_ms (0 when not applicable)
 * - `double3`: primary numeric metric (sub_tool_calls, servers_ok, active_device_count)
 * - `double4`: secondary numeric metric (servers_failed)
 */
export function encodeAnalyticsEvent(evt: AnalyticsEvent): AnalyticsDataPoint {
  switch (evt.event) {
    case "site_view":
      return {
        indexes: [evt.event],
        blobs: [evt.event, evt.route, "", "web", "ok"],
        doubles: [1, 0, 0, 0],
      };
    case "app_page_view":
      return {
        indexes: [evt.event],
        blobs: [evt.event, normalizeAppRouteTemplate(evt.routeTemplate), "", "web", "ok"],
        doubles: [1, 0, 0, 0],
      };
    case "signup_attempt":
      return {
        indexes: [evt.event],
        blobs: [evt.event, "signup", "", evt.source, evt.outcome],
        doubles: [1, 0, 0, 0],
      };
    case "account_created":
      return {
        indexes: [evt.event],
        blobs: [evt.event, "account", "", evt.source, "ok"],
        doubles: [1, 0, 0, 0],
      };
    case "username_check":
      return {
        indexes: [evt.event],
        blobs: [evt.event, "username", "", "web", evt.outcome],
        doubles: [1, 0, 0, 0],
      };
    case "tool_call":
      return {
        indexes: [evt.event],
        blobs: [
          evt.event,
          sanitizeToken(evt.server),
          sanitizeToken(evt.tool),
          evt.transport,
          evt.status,
        ],
        doubles: [1, toFiniteNonNegative(evt.durationMs), 0, 0],
      };
    case "run_code":
      return {
        indexes: [evt.event],
        blobs: [evt.event, "codemode", "run_code", "run_code", evt.status],
        doubles: [
          1,
          toFiniteNonNegative(evt.durationMs),
          toFiniteNonNegative(evt.subToolCalls),
          0,
        ],
      };
    case "server_lifecycle":
      return {
        indexes: [evt.event],
        blobs: [evt.event, sanitizeToken(evt.server), evt.action, evt.source, evt.kind],
        doubles: [1, 0, 0, 0],
      };
    case "device_event":
      return {
        indexes: [evt.event],
        blobs: [evt.event, "device", evt.action, evt.clientKind, "ok"],
        doubles: [1, 0, toFiniteNonNegative(evt.activeDeviceCount), 0],
      };
    case "sync_run":
      return {
        indexes: [evt.event],
        blobs: [evt.event, "sync", "", "server", evt.status],
        doubles: [
          1,
          toFiniteNonNegative(evt.durationMs),
          toFiniteNonNegative(evt.serversOk),
          toFiniteNonNegative(evt.serversFailed),
        ],
      };
    case "feature_use":
      return {
        indexes: [evt.event],
        blobs: [evt.event, evt.feature, sanitizeToken(evt.kind), "app", evt.status],
        doubles: [1, toFiniteNonNegative(evt.durationMs), 0, 0],
      };
    case "guard_event":
      return {
        indexes: [evt.event],
        blobs: [evt.event, evt.kind, normalizeAppRouteTemplate(evt.routeTemplate), "server", "blocked"],
        doubles: [1, 0, 0, 0],
      };
  }
}

/**
 * Fire-and-forget GDPR-safe analytics recording. Never throws or blocks a user request.
 */
export function trackEvent(
  analytics: AnalyticsDatasetLike | undefined,
  event: AnalyticsEvent,
): void {
  if (!analytics || typeof analytics.writeDataPoint !== "function") {
    return;
  }
  try {
    analytics.writeDataPoint(encodeAnalyticsEvent(event));
  } catch {
    // Analytics must never break request handling.
  }
}
