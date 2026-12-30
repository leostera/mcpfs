import { requiresSearchApiKey, type CuratedAppEntry } from "../src/account/catalog/types";

export type WebServerStatus = "ready" | "needs_sign_in" | "needs_client" | "error";

type StatusCatalogEntry = Pick<CuratedAppEntry, "auth"> & Partial<Pick<CuratedAppEntry, "id">>;

export interface ServerStatusSubject {
  readonly status?: WebServerStatus;
  readonly kind?: "mcp" | "oauth_api" | "apikey_api" | "local";
  readonly hasOAuth?: boolean;
  readonly hasOAuthConfig?: boolean;
  readonly hasHeaders?: boolean;
  readonly curated?: StatusCatalogEntry | null;
}

export interface StatusBadge {
  readonly text: string;
  readonly tone: "ok" | "warn" | "err";
}

export function effectiveServerStatus(
  server: ServerStatusSubject,
  curated?: StatusCatalogEntry | null,
): WebServerStatus | "needs_api_key" {
  const raw = server.status ?? "ready";
  const isBearerMcp = (!server.kind || server.kind === "mcp") &&
    requiresSearchApiKey(server.curated ?? curated) && !server.hasOAuth && !server.hasOAuthConfig;
  if (isBearerMcp && (!server.hasHeaders || raw === "needs_sign_in" || raw === "needs_client")) {
    return "needs_api_key";
  }
  if (raw !== "ready") return raw;
  const isOAuthApi = server.kind === "oauth_api";
  const isCuratedOAuthMcp =
    (!server.kind || server.kind === "mcp") &&
    !server.hasHeaders &&
    (server.curated?.auth === "oauth" || curated?.auth === "oauth");
  if ((isOAuthApi || isCuratedOAuthMcp) && !server.hasOAuth) {
    return "needs_sign_in";
  }
  return "ready";
}

export function formatServerStatusBadge(status: ReturnType<typeof effectiveServerStatus>): StatusBadge {
  if (status === "needs_api_key") return { text: "API key needed", tone: "warn" };
  if (status === "needs_sign_in") return { text: "Sign in needed", tone: "warn" };
  if (status === "needs_client") return { text: "Needs OAuth client", tone: "warn" };
  if (status === "error") return { text: "Error", tone: "err" };
  return { text: "Connected", tone: "ok" };
}

export function formatCardConnectionsBadge(
  connections: readonly ServerStatusSubject[],
  curated?: StatusCatalogEntry | null,
): { readonly badge: StatusBadge; readonly allReady: boolean } {
  const statuses = connections.map((c) => effectiveServerStatus(c, curated));
  const actionStatuses = statuses.filter((s) => s !== "ready");
  if (actionStatuses.includes("needs_api_key")) {
    return {
      badge: actionStatuses.every((s) => s === "needs_api_key")
        ? formatServerStatusBadge("needs_api_key")
        : { text: "Action needed", tone: "warn" },
      allReady: false,
    };
  }
  const needsSignIn = statuses.some((s) => s === "needs_sign_in");
  const needsClient = statuses.some((s) => s === "needs_client");
  const hasError = statuses.some((s) => s === "error");

  if (!needsSignIn && !needsClient && !hasError) {
    return {
      badge: {
        text: connections.length === 1 ? "Connected" : `${connections.length} profiles`,
        tone: "ok",
      },
      allReady: true,
    };
  }
  if (needsSignIn && !needsClient && !hasError) {
    return { badge: { text: "Sign in needed", tone: "warn" }, allReady: false };
  }
  if (needsClient && !needsSignIn && !hasError) {
    return { badge: { text: "Needs OAuth client", tone: "warn" }, allReady: false };
  }
  if (hasError && !needsSignIn && !needsClient) {
    return { badge: { text: "Error", tone: "err" }, allReady: false };
  }
  return { badge: { text: "Action needed", tone: "warn" }, allReady: false };
}
