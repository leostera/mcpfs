export type OAuthAppProviderKey =
  | "google"
  | "github"
  | "gitlab"
  | "slack"
  | "discord"
  | "spotify"
  | "strava"
  | "custom";

export type OAuthAppConnectionKind = "connector" | "mcp";

export type OAuthAppConnectionStatus =
  | "connected"
  | "pending"
  | "needs_sign_in"
  | "not_connected";

export interface OAuthAppConnectionTarget {
  readonly id: string;
  readonly serverName: string;
  readonly label: string;
  readonly kind: OAuthAppConnectionKind;
  readonly templateId: string | null;
  readonly access?: "read" | "write";
  readonly status: OAuthAppConnectionStatus;
  readonly connected: boolean;
  readonly pending: boolean;
  readonly connectable: boolean;
  readonly matchSource: "explicit" | "provider" | "endpoint";
  readonly logoUrl?: string;
  readonly color?: string;
}

export interface OAuthAppUsage {
  readonly connectors: readonly string[];
  readonly servers: readonly string[];
}

export interface OAuthAppView {
  readonly id: string;
  readonly provider: OAuthAppProviderKey | (string & {});
  readonly name: string;
  readonly clientId: string;
  readonly hasClientSecret: boolean;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly discoveryUrl?: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly usage?: OAuthAppUsage;
  readonly connections?: readonly OAuthAppConnectionTarget[];
}

export interface OAuthAppConnectionsResponse {
  readonly appId: string;
  readonly appName: string;
  readonly provider: OAuthAppProviderKey | (string & {});
  readonly connections: readonly OAuthAppConnectionTarget[];
}

export interface OAuthAppConnectPayload {
  readonly targets?: readonly string[];
  readonly returnTo?: string;
}

export interface OAuthAppConnectStartResponse {
  readonly status: "pending_auth" | "already_connected";
  readonly appId: string;
  readonly appName: string;
  readonly batchId: string | null;
  readonly total: number;
  readonly targets: readonly string[];
  readonly skipped: readonly string[];
  readonly signInUrl: string | null;
}

export interface OAuthAppsListResponse {
  readonly apps: readonly OAuthAppView[];
}

export interface OAuthAppProviderPreset {
  readonly key: OAuthAppProviderKey;
  readonly label: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly tokenAuth: string;
  readonly envConfigured: boolean;
}

export interface OAuthAppRedirectUris {
  readonly connector: string;
  readonly mcp: string;
}

export interface OAuthAppProvidersResponse {
  readonly providers: readonly OAuthAppProviderPreset[];
  readonly redirectUris: OAuthAppRedirectUris;
}

export interface CreateOAuthAppPayload {
  readonly provider: OAuthAppProviderKey;
  readonly name: string;
  readonly clientId: string;
  readonly clientSecret?: string;
  readonly authorizationEndpoint?: string;
  readonly tokenEndpoint?: string;
  readonly discoveryUrl?: string;
}

export interface UpdateOAuthAppPayload {
  readonly name?: string;
  readonly clientId?: string;
  readonly clientSecret?: string | null;
  readonly authorizationEndpoint?: string | null;
  readonly tokenEndpoint?: string | null;
  readonly discoveryUrl?: string | null;
}

export interface OAuthAppMutationResponse {
  readonly app: OAuthAppView;
}

export interface OAuthAppDeleteResponse {
  readonly deleted: true;
}
