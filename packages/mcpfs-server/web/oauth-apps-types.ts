export type OAuthAppProviderKey =
  | "google"
  | "github"
  | "gitlab"
  | "slack"
  | "discord"
  | "spotify"
  | "strava"
  | "custom";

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
  readonly provider?: OAuthAppProviderKey;
  readonly name?: string;
  readonly clientId?: string;
  readonly clientSecret?: string;
  readonly authorizationEndpoint?: string;
  readonly tokenEndpoint?: string;
  readonly discoveryUrl?: string;
}

export interface OAuthAppMutationResponse {
  readonly app: OAuthAppView;
}

export interface OAuthAppDeleteResponse {
  readonly deleted: true;
}
