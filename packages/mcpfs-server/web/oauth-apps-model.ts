import { buildCatalogLogoUrl } from "../src/account/catalog/types";
import type {
  CreateOAuthAppPayload,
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
    hint: "Shared across Gmail, Calendar, Drive, and Google MCP servers",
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
