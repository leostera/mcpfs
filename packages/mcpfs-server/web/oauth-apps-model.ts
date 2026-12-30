import { buildCatalogLogoUrl } from "../src/account/catalog/types";
import type {
  CreateOAuthAppPayload,
  OAuthAppConnectionTarget,
  OAuthAppProviderKey,
  OAuthAppProviderPreset,
  OAuthAppRedirectUris,
  OAuthAppUsage,
  OAuthAppView,
  UpdateOAuthAppPayload,
} from "./oauth-apps-types";

export const OAUTH_APP_PROVIDER_KEYS: readonly OAuthAppProviderKey[] = [
  "google",
  "github",
  "gitlab",
  "slack",
  "discord",
  "spotify",
  "strava",
  "custom",
] as const;

export interface OAuthProviderBrand {
  readonly key: OAuthAppProviderKey;
  readonly label: string;
  readonly color: string;
  readonly logoUrl?: string;
  readonly consoleUrl?: string;
  readonly hint: string;
}

function httpsUrl(host: string, path = ""): string {
  return `https://${host}${path}`;
}

export const OAUTH_PROVIDER_BRANDS: Readonly<Record<OAuthAppProviderKey, OAuthProviderBrand>> = {
  google: {
    key: "google",
    label: "Google",
    color: "#4285f4",
    logoUrl: buildCatalogLogoUrl("google", "svg"),
    consoleUrl: httpsUrl("console.cloud.google.com", "/apis/credentials"),
    hint: "Share one client across Google services. Choose write access separately.",
  },
  github: {
    key: "github",
    label: "GitHub",
    color: "#24292f",
    logoUrl: buildCatalogLogoUrl("github", "png"),
    consoleUrl: httpsUrl("github.com", "/settings/developers"),
    hint: "Repositories, issues, pull requests, and Actions",
  },
  gitlab: {
    key: "gitlab",
    label: "GitLab",
    color: "#e24329",
    logoUrl: buildCatalogLogoUrl("gitlab", "png"),
    consoleUrl: httpsUrl("gitlab.com", "/-/user_settings/applications"),
    hint: "Projects, merge requests, and CI pipelines",
  },
  slack: {
    key: "slack",
    label: "Slack",
    color: "#4a154b",
    logoUrl: buildCatalogLogoUrl("slack", "png"),
    consoleUrl: httpsUrl("api.slack.com", "/apps"),
    hint: "Channels, messages, and workspace tools",
  },
  discord: {
    key: "discord",
    label: "Discord",
    color: "#5865f2",
    logoUrl: buildCatalogLogoUrl("discord", "png"),
    consoleUrl: httpsUrl("discord.com", "/developers/applications"),
    hint: "Servers, channels, and community tools",
  },
  spotify: {
    key: "spotify",
    label: "Spotify",
    color: "#1db954",
    logoUrl: buildCatalogLogoUrl("spotify", "svg"),
    consoleUrl: httpsUrl("developer.spotify.com", "/dashboard"),
    hint: "Playback, library, and playlists",
  },
  strava: {
    key: "strava",
    label: "Strava",
    color: "#fc4c02",
    logoUrl: buildCatalogLogoUrl("strava", "svg"),
    consoleUrl: httpsUrl("www.strava.com", "/settings/api"),
    hint: "Athlete profile and activity stats",
  },
  custom: {
    key: "custom",
    label: "Custom",
    color: "#188c7b",
    hint: "Any OAuth 2.0 or OpenID Connect provider",
  },
};

export const DEFAULT_OAUTH_APP_PROVIDERS: readonly OAuthAppProviderPreset[] = [
  {
    key: "google",
    label: "Google",
    authorizationEndpoint: httpsUrl("accounts.google.com", "/o/oauth2/v2/auth"),
    tokenEndpoint: httpsUrl("oauth2.googleapis.com", "/token"),
    tokenAuth: "body",
    envConfigured: false,
  },
  {
    key: "github",
    label: "GitHub",
    authorizationEndpoint: httpsUrl("github.com", "/login/oauth/authorize"),
    tokenEndpoint: httpsUrl("github.com", "/login/oauth/access_token"),
    tokenAuth: "body",
    envConfigured: false,
  },
  {
    key: "gitlab",
    label: "GitLab",
    authorizationEndpoint: httpsUrl("gitlab.com", "/oauth/authorize"),
    tokenEndpoint: httpsUrl("gitlab.com", "/oauth/token"),
    tokenAuth: "body",
    envConfigured: false,
  },
  {
    key: "slack",
    label: "Slack",
    authorizationEndpoint: httpsUrl("slack.com", "/oauth/v2/authorize"),
    tokenEndpoint: httpsUrl("slack.com", "/api/oauth.v2.access"),
    tokenAuth: "body",
    envConfigured: false,
  },
  {
    key: "discord",
    label: "Discord",
    authorizationEndpoint: httpsUrl("discord.com", "/oauth2/authorize"),
    tokenEndpoint: httpsUrl("discord.com", "/api/oauth2/token"),
    tokenAuth: "body",
    envConfigured: false,
  },
  {
    key: "spotify",
    label: "Spotify",
    authorizationEndpoint: httpsUrl("accounts.spotify.com", "/authorize"),
    tokenEndpoint: httpsUrl("accounts.spotify.com", "/api/token"),
    tokenAuth: "basic",
    envConfigured: false,
  },
  {
    key: "strava",
    label: "Strava",
    authorizationEndpoint: httpsUrl("www.strava.com", "/oauth/authorize"),
    tokenEndpoint: httpsUrl("www.strava.com", "/oauth/token"),
    tokenAuth: "body",
    envConfigured: false,
  },
  {
    key: "custom",
    label: "Custom",
    authorizationEndpoint: "",
    tokenEndpoint: "",
    tokenAuth: "body",
    envConfigured: false,
  },
];

export function isOAuthAppProviderKey(value: string): value is OAuthAppProviderKey {
  return Object.prototype.hasOwnProperty.call(OAUTH_PROVIDER_BRANDS, value);
}

export function getOAuthProviderBrand(provider: string): OAuthProviderBrand {
  if (isOAuthAppProviderKey(provider)) {
    return OAUTH_PROVIDER_BRANDS[provider];
  }
  return {
    key: "custom",
    label: provider || "Custom",
    color: "#188c7b",
    hint: "Custom OAuth 2.0 provider",
  };
}

export function mergeProviderPresets(
  remote: readonly OAuthAppProviderPreset[] | null | undefined,
): readonly OAuthAppProviderPreset[] {
  if (!remote || remote.length === 0) {
    return DEFAULT_OAUTH_APP_PROVIDERS;
  }
  const byKey = new Map<string, OAuthAppProviderPreset>();
  for (const preset of remote) {
    byKey.set(preset.key, preset);
  }
  const ordered: OAuthAppProviderPreset[] = [];
  for (const fallback of DEFAULT_OAUTH_APP_PROVIDERS) {
    ordered.push(byKey.get(fallback.key) ?? fallback);
    byKey.delete(fallback.key);
  }
  for (const extra of byKey.values()) {
    ordered.push(extra);
  }
  return ordered;
}

export function resolveOAuthRedirectUris(
  redirectUris: OAuthAppRedirectUris | null | undefined,
  origin: string,
): OAuthAppRedirectUris {
  const cleanOrigin = origin.replace(/\/+$/, "");
  return {
    connector: redirectUris?.connector || `${cleanOrigin}/api/auth/connector/callback`,
    mcp: redirectUris?.mcp || `${cleanOrigin}/auth/mcp/callback`,
  };
}

export interface FormattedOAuthUsage {
  readonly items: readonly string[];
  readonly summary: string;
}

export function formatOAuthAppUsage(usage: OAuthAppUsage | undefined): FormattedOAuthUsage | null {
  if (!usage) return null;
  const seen = new Set<string>();
  const items: string[] = [];
  for (const name of [...usage.connectors, ...usage.servers]) {
    const trimmed = name.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    items.push(trimmed);
  }
  if (items.length === 0) return null;
  return {
    items,
    summary: items.join(", "),
  };
}

export interface OAuthAppFormState {
  readonly provider: OAuthAppProviderKey;
  readonly name: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly clearClientSecret: boolean;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly discoveryUrl: string;
}

export function getOAuthAppDialogSessionKey(
  open: boolean,
  editingApp: Pick<OAuthAppView, "id"> | null,
  initialProvider: OAuthAppProviderKey,
): string | null {
  if (!open) return null;
  if (editingApp) return `edit:${editingApp.id}`;
  return `add:${initialProvider}`;
}

export function findProviderPreset(
  presets: readonly OAuthAppProviderPreset[],
  key: OAuthAppProviderKey,
): OAuthAppProviderPreset | undefined {
  return presets.find((p) => p.key === key);
}

export function createInitialOAuthAppForm(
  editingApp: OAuthAppView | null,
  presets: readonly OAuthAppProviderPreset[],
  initialProvider: OAuthAppProviderKey = "google",
): OAuthAppFormState {
  if (editingApp) {
    const provider: OAuthAppProviderKey = isOAuthAppProviderKey(editingApp.provider)
      ? editingApp.provider
      : "custom";
    return {
      provider,
      name: editingApp.name,
      clientId: editingApp.clientId,
      clientSecret: "",
      clearClientSecret: false,
      authorizationEndpoint: editingApp.authorizationEndpoint,
      tokenEndpoint: editingApp.tokenEndpoint,
      discoveryUrl: editingApp.discoveryUrl ?? "",
    };
  }
  const preset = findProviderPreset(presets, initialProvider);
  return {
    provider: initialProvider,
    name: initialProvider === "custom" ? "" : (preset?.label ?? getOAuthProviderBrand(initialProvider).label),
    clientId: "",
    clientSecret: "",
    clearClientSecret: false,
    authorizationEndpoint: preset?.authorizationEndpoint ?? "",
    tokenEndpoint: preset?.tokenEndpoint ?? "",
    discoveryUrl: "",
  };
}

export function applyProviderPresetSelection(
  current: OAuthAppFormState,
  nextProvider: OAuthAppProviderKey,
  presets: readonly OAuthAppProviderPreset[],
  nameTouched: boolean,
): OAuthAppFormState {
  const preset = findProviderPreset(presets, nextProvider);
  const nextDefaultName =
    nextProvider === "custom"
      ? ""
      : (preset?.label ?? getOAuthProviderBrand(nextProvider).label);
  return {
    ...current,
    provider: nextProvider,
    name: nameTouched ? current.name : nextDefaultName,
    authorizationEndpoint:
      nextProvider === "custom"
        ? (current.provider === "custom" ? current.authorizationEndpoint : "")
        : (preset?.authorizationEndpoint ?? ""),
    tokenEndpoint:
      nextProvider === "custom"
        ? (current.provider === "custom" ? current.tokenEndpoint : "")
        : (preset?.tokenEndpoint ?? ""),
    discoveryUrl: nextProvider === "custom" ? current.discoveryUrl : "",
  };
}

export function validateOAuthAppForm(form: OAuthAppFormState): string | null {
  if (!form.name.trim()) {
    return "Display name is required.";
  }
  if (!form.clientId.trim()) {
    return "Client ID is required.";
  }
  if (form.provider === "custom") {
    const hasDiscovery = form.discoveryUrl.trim().length > 0;
    const hasAuth = form.authorizationEndpoint.trim().length > 0;
    const hasToken = form.tokenEndpoint.trim().length > 0;
    if (hasAuth !== hasToken) {
      return "Provide both authorization and token endpoints, or leave both blank.";
    }
    if (!hasDiscovery && !hasAuth) {
      return "Provide both authorization and token endpoints, or a discovery URL.";
    }
  }
  return null;
}

export function buildCreateOAuthAppPayload(form: OAuthAppFormState): CreateOAuthAppPayload {
  const name = form.name.trim();
  const clientId = form.clientId.trim();
  const clientSecret = form.clientSecret.trim();
  const authorizationEndpoint = form.authorizationEndpoint.trim();
  const tokenEndpoint = form.tokenEndpoint.trim();
  const discoveryUrl = form.discoveryUrl.trim();

  if (form.provider === "custom") {
    return {
      provider: "custom",
      name,
      clientId,
      ...(clientSecret ? { clientSecret } : {}),
      ...(authorizationEndpoint ? { authorizationEndpoint } : {}),
      ...(tokenEndpoint ? { tokenEndpoint } : {}),
      ...(discoveryUrl ? { discoveryUrl } : {}),
    };
  }

  return {
    provider: form.provider,
    name,
    clientId,
    ...(clientSecret ? { clientSecret } : {}),
  };
}

export function buildUpdateOAuthAppPayload(form: OAuthAppFormState): UpdateOAuthAppPayload {
  const name = form.name.trim();
  const clientId = form.clientId.trim();
  const clientSecret = form.clientSecret.trim();
  const authorizationEndpoint = form.authorizationEndpoint.trim();
  const tokenEndpoint = form.tokenEndpoint.trim();
  const discoveryUrl = form.discoveryUrl.trim();

  const secretPatch: { readonly clientSecret?: string | null } = form.clearClientSecret
    ? { clientSecret: null }
    : clientSecret
      ? { clientSecret }
      : {};

  if (form.provider === "custom") {
    return {
      name,
      clientId,
      ...secretPatch,
      authorizationEndpoint: authorizationEndpoint || null,
      tokenEndpoint: tokenEndpoint || null,
      discoveryUrl: discoveryUrl || null,
    };
  }

  return {
    name,
    clientId,
    ...secretPatch,
  };
}

export function upsertOAuthAppInList(
  list: readonly OAuthAppView[],
  app: OAuthAppView,
): readonly OAuthAppView[] {
  const idx = list.findIndex((item) => item.id === app.id);
  if (idx === -1) {
    return [...list, app];
  }
  return list.map((item) => (item.id === app.id ? app : item));
}

export function removeOAuthAppFromList(
  list: readonly OAuthAppView[],
  id: string,
): readonly OAuthAppView[] {
  return list.filter((item) => item.id !== id);
}

export interface OAuthAppConnectionCounts {
  readonly connected: number;
  readonly needsAttention: number;
  readonly notConnected: number;
}

/** Disjoint counts keep list summaries bounded, even for apps with hundreds of services. */
export function countOAuthAppConnections(
  app: Pick<OAuthAppView, "connections">,
): OAuthAppConnectionCounts {
  const counts = { connected: 0, needsAttention: 0, notConnected: 0 };
  for (const target of app.connections ?? []) {
    if (target.connected) counts.connected += 1;
    else if (target.pending || target.status === "needs_sign_in") counts.needsAttention += 1;
    else counts.notConnected += 1;
  }
  return counts;
}

export interface OAuthAppConnectionsSummary {
  readonly all: readonly OAuthAppConnectionTarget[];
  readonly defaultTargets: readonly OAuthAppConnectionTarget[];
  readonly connected: readonly OAuthAppConnectionTarget[];
  readonly pending: readonly OAuthAppConnectionTarget[];
  readonly allConnected: boolean;
  readonly primaryActionLabel: string | null;
}

export function summarizeOAuthAppConnections(
  app: Pick<OAuthAppView, "connections">,
): OAuthAppConnectionsSummary {
  const all = app.connections ?? [];
  const defaultTargets = all.filter((item) => item.connectable && !item.connected && item.access !== "write");
  const connected = all.filter((item) => item.connected);
  const pending = all.filter((item) => item.pending && !item.connected);
  let primaryActionLabel: string | null = null;
  if (defaultTargets.length === 1 && defaultTargets[0]) {
    primaryActionLabel = `Connect ${defaultTargets[0].label}`;
  } else if (defaultTargets.length > 1) {
    primaryActionLabel = all.some((item) => item.access === "write")
      ? `Connect ${defaultTargets.length} services`
      : "Connect all";
  }
  return {
    all,
    defaultTargets,
    connected,
    pending,
    allConnected: all.length > 0 && connected.length === all.length,
    primaryActionLabel,
  };
}

export interface OAuthAppConnectSummary {
  readonly appId: string;
  readonly total: number;
  readonly done: readonly string[];
  readonly skipped: readonly string[];
  readonly failed: readonly string[];
  readonly remaining: readonly string[];
  readonly retryTargets: readonly string[];
  readonly error: string | null;
  readonly cancelled: boolean;
}

function splitCsvParam(raw: string | null): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function parseOAuthAppConnectSummary(search: string): OAuthAppConnectSummary | null {
  const cleanSearch = search.startsWith("?") ? search.slice(1) : search;
  if (!cleanSearch) return null;
  const qs = new URLSearchParams(cleanSearch);
  const appId = qs.get("connect_app")?.trim() ?? "";
  if (!appId) return null;

  const done = splitCsvParam(qs.get("connect_done"));
  const skipped = splitCsvParam(qs.get("connect_skipped"));
  const failed = splitCsvParam(qs.get("connect_failed"));
  const remaining = splitCsvParam(qs.get("connect_remaining"));
  const rawTotal = Number.parseInt(qs.get("connect_total") ?? "", 10);
  const computedTotal = done.length + failed.length + remaining.length;
  const total =
    Number.isFinite(rawTotal) && rawTotal > 0 ? rawTotal : computedTotal;

  if (total === 0 && done.length === 0 && failed.length === 0 && remaining.length === 0) {
    return null;
  }

  const retrySeen = new Set<string>();
  const retryTargets: string[] = [];
  for (const name of [...failed, ...remaining]) {
    if (!retrySeen.has(name)) {
      retrySeen.add(name);
      retryTargets.push(name);
    }
  }

  const error = qs.get("connect_error")?.trim() || null;
  const cancelled = qs.get("connect_cancelled") === "1";

  return {
    appId,
    total,
    done,
    skipped,
    failed,
    remaining,
    retryTargets,
    error,
    cancelled,
  };
}

export interface FormattedConnectSummaryBanner {
  readonly tone: "ok" | "error";
  readonly headline: string;
  readonly detail: string | null;
  readonly retryLabel: string | null;
}

export function formatOAuthAppConnectSummary(
  summary: OAuthAppConnectSummary,
  apps: readonly OAuthAppView[],
): FormattedConnectSummaryBanner {
  const app = apps.find((item) => item.id === summary.appId);
  const labelByName = new Map<string, string>();
  for (const target of app?.connections ?? []) {
    labelByName.set(target.serverName, target.label);
  }
  const labelOf = (serverName: string): string => labelByName.get(serverName) ?? serverName;
  const appName = app?.name ?? null;

  if (summary.failed.length === 0) {
    if (summary.done.length === 1 && summary.done[0]) {
      const targetLabel = labelOf(summary.done[0]);
      return {
        tone: "ok",
        headline: `Connected ${targetLabel}.`,
        detail: null,
        retryLabel: null,
      };
    }
    const doneLabels = summary.done.map(labelOf).join(", ");
    const prefix = appName
      ? `Connected ${summary.done.length} of ${summary.total} for ${appName}`
      : `Connected ${summary.done.length} of ${summary.total}`;
    return {
      tone: "ok",
      headline: doneLabels ? `${prefix}: ${doneLabels}.` : `${prefix}.`,
      detail: null,
      retryLabel: null,
    };
  }

  const failedLabels = summary.failed.map(labelOf).join(", ");
  const donePart =
    summary.done.length > 0
      ? `Connected ${summary.done.length} of ${summary.total}${appName ? ` for ${appName}` : ""} (${summary.done.map(labelOf).join(", ")}). `
      : appName
        ? `Could not finish connecting ${appName}. `
        : "";
  const failVerb = summary.cancelled ? "was cancelled" : "failed";
  const remainingNote =
    summary.remaining.length > 0
      ? ` ${summary.remaining.length} more not started yet.`
      : "";
  const headline = `${donePart}${failedLabels} ${failVerb}.${remainingNote}`;

  let retryLabel: string | null = null;
  if (summary.retryTargets.length === 1 && summary.retryTargets[0]) {
    retryLabel = `Retry ${labelOf(summary.retryTargets[0])}`;
  } else if (summary.retryTargets.length > 1) {
    retryLabel = `Retry remaining (${summary.retryTargets.length})`;
  }

  return {
    tone: "error",
    headline,
    detail: summary.error,
    retryLabel,
  };
}

export interface OAuthAppsRefreshDecision {
  readonly shouldLoadApps: boolean;
  readonly shouldRefreshServers: boolean;
  readonly shouldClearConnectorCache: boolean;
}

export interface OAuthAppsRefreshTracker {
  readonly evaluate: (connectSummaryKey: string | null) => OAuthAppsRefreshDecision;
}

/**
 * Coordinates initial OAuth apps loading and post-connect summary refreshes so
 * returning to `/oauth_apps?connect_app=...` triggers a single apps + servers
 * refresh rather than looping when parent server-list state re-renders.
 */
export function createOAuthAppsRefreshTracker(): OAuthAppsRefreshTracker {
  let hasLoadedInitial = false;
  let lastHandledConnectKey: string | null = null;
  return {
    evaluate(connectSummaryKey: string | null): OAuthAppsRefreshDecision {
      if (connectSummaryKey !== null) {
        if (lastHandledConnectKey === connectSummaryKey) {
          return {
            shouldLoadApps: false,
            shouldRefreshServers: false,
            shouldClearConnectorCache: false,
          };
        }
        lastHandledConnectKey = connectSummaryKey;
        hasLoadedInitial = true;
        return {
          shouldLoadApps: true,
          shouldRefreshServers: true,
          shouldClearConnectorCache: true,
        };
      }
      lastHandledConnectKey = null;
      if (!hasLoadedInitial) {
        hasLoadedInitial = true;
        return {
          shouldLoadApps: true,
          shouldRefreshServers: false,
          shouldClearConnectorCache: false,
        };
      }
      return {
        shouldLoadApps: false,
        shouldRefreshServers: false,
        shouldClearConnectorCache: false,
      };
    },
  };
}
