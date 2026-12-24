import { describe, expect, it } from "vitest";
import type { OAuthAppProviderPreset, OAuthAppView } from "../../web/oauth-apps-types";
import {
  applyProviderPresetSelection,
  buildCreateOAuthAppPayload,
  buildUpdateOAuthAppPayload,
  createInitialOAuthAppForm,
  DEFAULT_OAUTH_APP_PROVIDERS,
  formatOAuthAppUsage,
  getOAuthAppDialogSessionKey,
  getOAuthProviderBrand,
  mergeProviderPresets,
  removeOAuthAppFromList,
  resolveOAuthRedirectUris,
  upsertOAuthAppInList,
  validateOAuthAppForm,
} from "../../web/oauth-apps-model";

const SAMPLE_GOOGLE_APP: OAuthAppView = {
  id: "app_google_1",
  provider: "google",
  name: "Google Workspace",
  clientId: "123456.apps.googleusercontent.com",
  hasClientSecret: true,
  authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
  tokenEndpoint: "https://oauth2.googleapis.com/token",
  createdAt: "2026-12-24T10:00:00.000Z",
  updatedAt: "2026-12-24T12:00:00.000Z",
  usage: {
    connectors: ["gmail", "google-calendar"],
    servers: ["google-maps"],
  },
};

describe("oauth-apps web model", () => {
  it("merges remote provider presets while preserving canonical order", () => {
    const remote: readonly OAuthAppProviderPreset[] = [
      {
        key: "spotify",
        label: "Spotify",
        authorizationEndpoint: "https://accounts.spotify.com/authorize",
        tokenEndpoint: "https://accounts.spotify.com/api/token",
        tokenAuth: "basic",
        envConfigured: true,
      },
      {
        key: "google",
        label: "Google",
        authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
        tokenEndpoint: "https://oauth2.googleapis.com/token",
        tokenAuth: "body",
        envConfigured: true,
      },
    ];
    const merged = mergeProviderPresets(remote);
    expect(merged.map((p) => p.key)).toEqual(DEFAULT_OAUTH_APP_PROVIDERS.map((p) => p.key));
    expect(merged.find((p) => p.key === "google")?.envConfigured).toBe(true);
    expect(merged.find((p) => p.key === "spotify")?.envConfigured).toBe(true);
    expect(merged.find((p) => p.key === "github")?.envConfigured).toBe(false);
  });

  it("resolves redirect URIs from server response or falls back to origin", () => {
    expect(resolveOAuthRedirectUris(null, "https://alice.mcpfs.xyz/")).toEqual({
      connector: "https://alice.mcpfs.xyz/api/auth/connector/callback",
      mcp: "https://alice.mcpfs.xyz/auth/mcp/callback",
    });
    expect(
      resolveOAuthRedirectUris(
        {
          connector: "https://custom.example/connector/cb",
          mcp: "https://custom.example/mcp/cb",
        },
        "https://alice.mcpfs.xyz",
      ),
    ).toEqual({
      connector: "https://custom.example/connector/cb",
      mcp: "https://custom.example/mcp/cb",
    });
  });

  it("formats deduplicated usage summary across connectors and servers", () => {
    expect(formatOAuthAppUsage(undefined)).toBeNull();
    expect(formatOAuthAppUsage({ connectors: [], servers: [] })).toBeNull();
    expect(
      formatOAuthAppUsage({
        connectors: ["gmail", "google-calendar"],
        servers: ["google-calendar", "google-maps"],
      }),
    ).toEqual({
      items: ["gmail", "google-calendar", "google-maps"],
      summary: "gmail, google-calendar, google-maps",
    });
  });

  it("never pre-populates clientSecret when initializing edit form", () => {
    const form = createInitialOAuthAppForm(SAMPLE_GOOGLE_APP, DEFAULT_OAUTH_APP_PROVIDERS);
    expect(form.provider).toBe("google");
    expect(form.name).toBe("Google Workspace");
    expect(form.clientId).toBe("123456.apps.googleusercontent.com");
    expect(form.clientSecret).toBe("");
    expect(form.clearClientSecret).toBe(false);
  });

  it("updates default name on preset switch only when untouched", () => {
    const initial = createInitialOAuthAppForm(null, DEFAULT_OAUTH_APP_PROVIDERS, "google");
    expect(initial.name).toBe("Google");

    const switchedUntouched = applyProviderPresetSelection(
      initial,
      "github",
      DEFAULT_OAUTH_APP_PROVIDERS,
      false,
    );
    expect(switchedUntouched.name).toBe("GitHub");
    expect(switchedUntouched.authorizationEndpoint).toBe(
      "https://github.com/login/oauth/authorize",
    );

    const switchedTouched = applyProviderPresetSelection(
      { ...initial, name: "Corp Google App" },
      "slack",
      DEFAULT_OAUTH_APP_PROVIDERS,
      true,
    );
    expect(switchedTouched.name).toBe("Corp Google App");
    expect(switchedTouched.authorizationEndpoint).toBe("https://slack.com/oauth/v2/authorize");
  });

  it("validates required fields for presets and custom providers", () => {
    const base = createInitialOAuthAppForm(null, DEFAULT_OAUTH_APP_PROVIDERS, "google");
    expect(validateOAuthAppForm({ ...base, name: "   ", clientId: "id" })).toBe(
      "Display name is required.",
    );
    expect(validateOAuthAppForm({ ...base, name: "Google", clientId: "" })).toBe(
      "Client ID is required.",
    );
    expect(validateOAuthAppForm({ ...base, name: "Google", clientId: "cid" })).toBeNull();

    const custom = createInitialOAuthAppForm(null, DEFAULT_OAUTH_APP_PROVIDERS, "custom");
    expect(
      validateOAuthAppForm({ ...custom, name: "Internal", clientId: "cid" }),
    ).toBe("Provide both authorization and token endpoints, or a discovery URL.");
    expect(
      validateOAuthAppForm({
        ...custom,
        name: "Internal",
        clientId: "cid",
        authorizationEndpoint: "https://idp.example.com/authorize",
      }),
    ).toBe("Provide both authorization and token endpoints, or leave both blank.");
    expect(
      validateOAuthAppForm({
        ...custom,
        name: "Internal",
        clientId: "cid",
        tokenEndpoint: "https://idp.example.com/token",
        discoveryUrl: "https://idp.example.com/.well-known/openid-configuration",
      }),
    ).toBe("Provide both authorization and token endpoints, or leave both blank.");
    expect(
      validateOAuthAppForm({
        ...custom,
        name: "Internal",
        clientId: "cid",
        authorizationEndpoint: "https://idp.example.com/authorize",
        discoveryUrl: "https://idp.example.com/.well-known/openid-configuration",
      }),
    ).toBe("Provide both authorization and token endpoints, or leave both blank.");
    expect(
      validateOAuthAppForm({
        ...custom,
        name: "Internal",
        clientId: "cid",
        discoveryUrl: "https://idp.example.com/.well-known/openid-configuration",
      }),
    ).toBeNull();
    expect(
      validateOAuthAppForm({
        ...custom,
        name: "Internal",
        clientId: "cid",
        authorizationEndpoint: "https://idp.example.com/authorize",
        tokenEndpoint: "https://idp.example.com/token",
      }),
    ).toBeNull();
  });

  it("omits provider on update and handles secret keep/replace/clear semantics", () => {
    const editForm = createInitialOAuthAppForm(SAMPLE_GOOGLE_APP, DEFAULT_OAUTH_APP_PROVIDERS);
    const keepSecretPayload = buildUpdateOAuthAppPayload({
      ...editForm,
      name: "Google Updated",
      clientSecret: "   ",
      clearClientSecret: false,
    });
    expect(keepSecretPayload).toEqual({
      name: "Google Updated",
      clientId: "123456.apps.googleusercontent.com",
    });
    expect("provider" in keepSecretPayload).toBe(false);
    expect("clientSecret" in keepSecretPayload).toBe(false);
    expect("authorizationEndpoint" in keepSecretPayload).toBe(false);
    expect("tokenEndpoint" in keepSecretPayload).toBe(false);
    expect("discoveryUrl" in keepSecretPayload).toBe(false);

    const rotateSecretPayload = buildUpdateOAuthAppPayload({
      ...editForm,
      clientSecret: "new-secret-value",
      clearClientSecret: false,
    });
    expect(rotateSecretPayload.clientSecret).toBe("new-secret-value");
    expect("provider" in rotateSecretPayload).toBe(false);

    const clearSecretPayload = buildUpdateOAuthAppPayload({
      ...editForm,
      clientSecret: "",
      clearClientSecret: true,
    });
    expect(clearSecretPayload).toEqual({
      name: "Google Workspace",
      clientId: "123456.apps.googleusercontent.com",
      clientSecret: null,
    });
    expect("provider" in clearSecretPayload).toBe(false);

    const customCreatePayload = buildCreateOAuthAppPayload({
      provider: "custom",
      name: "Corp IdP",
      clientId: "corp-client",
      clientSecret: "",
      clearClientSecret: false,
      authorizationEndpoint: "https://idp.example.com/auth",
      tokenEndpoint: "https://idp.example.com/token",
      discoveryUrl: "https://idp.example.com/.well-known/openid-configuration",
    });
    expect(customCreatePayload).toEqual({
      provider: "custom",
      name: "Corp IdP",
      clientId: "corp-client",
      authorizationEndpoint: "https://idp.example.com/auth",
      tokenEndpoint: "https://idp.example.com/token",
      discoveryUrl: "https://idp.example.com/.well-known/openid-configuration",
    });
    expect("clientSecret" in customCreatePayload).toBe(false);
  });

  it("preserves discoveryUrl and sends null for cleared custom fields on update", () => {
    const discoveryOnlyApp: OAuthAppView = {
      id: "app_custom_oidc",
      provider: "custom",
      name: "Corp OIDC",
      clientId: "corp-oidc-client",
      hasClientSecret: true,
      authorizationEndpoint: "",
      tokenEndpoint: "",
      discoveryUrl: "https://idp.example.com/.well-known/openid-configuration",
      createdAt: "2026-12-24T10:00:00.000Z",
      updatedAt: "2026-12-24T12:00:00.000Z",
    };

    const form = createInitialOAuthAppForm(discoveryOnlyApp, DEFAULT_OAUTH_APP_PROVIDERS);
    expect(form.discoveryUrl).toBe("https://idp.example.com/.well-known/openid-configuration");
    expect(form.clientSecret).toBe("");
    expect(validateOAuthAppForm(form)).toBeNull();

    const updatedDiscoveryOnly = buildUpdateOAuthAppPayload({
      ...form,
      name: "Corp OIDC Renamed",
    });
    expect(updatedDiscoveryOnly).toEqual({
      name: "Corp OIDC Renamed",
      clientId: "corp-oidc-client",
      authorizationEndpoint: null,
      tokenEndpoint: null,
      discoveryUrl: "https://idp.example.com/.well-known/openid-configuration",
    });
    expect("provider" in updatedDiscoveryOnly).toBe(false);
    expect("clientSecret" in updatedDiscoveryOnly).toBe(false);

    // Switching custom app from discoveryUrl to explicit endpoints clears discoveryUrl with null
    const switchedToExplicit = buildUpdateOAuthAppPayload({
      ...form,
      authorizationEndpoint: "https://idp.example.com/oauth/authorize",
      tokenEndpoint: "https://idp.example.com/oauth/token",
      discoveryUrl: "",
    });
    expect(switchedToExplicit).toEqual({
      name: "Corp OIDC",
      clientId: "corp-oidc-client",
      authorizationEndpoint: "https://idp.example.com/oauth/authorize",
      tokenEndpoint: "https://idp.example.com/oauth/token",
      discoveryUrl: null,
    });

    // Switching custom app from explicit endpoints to discoveryUrl clears both endpoints with null
    const switchedToDiscovery = buildUpdateOAuthAppPayload({
      ...form,
      authorizationEndpoint: "",
      tokenEndpoint: "",
      discoveryUrl: "https://new-idp.example.com/.well-known/openid-configuration",
    });
    expect(switchedToDiscovery).toEqual({
      name: "Corp OIDC",
      clientId: "corp-oidc-client",
      authorizationEndpoint: null,
      tokenEndpoint: null,
      discoveryUrl: "https://new-idp.example.com/.well-known/openid-configuration",
    });
  });

  it("keeps dialog session key stable across background preset/data refreshes", () => {
    expect(getOAuthAppDialogSessionKey(false, null, "google")).toBeNull();
    expect(getOAuthAppDialogSessionKey(false, SAMPLE_GOOGLE_APP, "google")).toBeNull();

    const addKey1 = getOAuthAppDialogSessionKey(true, null, "google");
    const addKey2 = getOAuthAppDialogSessionKey(true, null, "google");
    expect(addKey1).toBe("add:google");
    expect(addKey1).toBe(addKey2);
    expect(getOAuthAppDialogSessionKey(true, null, "github")).toBe("add:github");

    // Same app ID across refreshed OAuthAppView object references yields identical session key
    const refreshedGoogleApp: OAuthAppView = {
      ...SAMPLE_GOOGLE_APP,
      updatedAt: "2026-12-24T13:00:00.000Z",
    };
    const editKey1 = getOAuthAppDialogSessionKey(true, SAMPLE_GOOGLE_APP, "google");
    const editKey2 = getOAuthAppDialogSessionKey(true, refreshedGoogleApp, "google");
    expect(editKey1).toBe("edit:app_google_1");
    expect(editKey1).toBe(editKey2);
  });

  it("handles unknown provider labels and list mutations cleanly", () => {
    expect(getOAuthProviderBrand("unknown-idp").label).toBe("unknown-idp");
    const secondApp: OAuthAppView = { ...SAMPLE_GOOGLE_APP, id: "app_google_2", name: "Second" };
    const firstList = upsertOAuthAppInList([], SAMPLE_GOOGLE_APP);
    expect(firstList).toHaveLength(1);
    const appended = upsertOAuthAppInList(firstList, secondApp);
    expect(appended.map((a) => a.id)).toEqual(["app_google_1", "app_google_2"]);
    const updated = upsertOAuthAppInList(appended, { ...SAMPLE_GOOGLE_APP, name: "Renamed" });
    expect(updated.map((a) => a.name)).toEqual(["Renamed", "Second"]);
    expect(removeOAuthAppFromList(updated, SAMPLE_GOOGLE_APP.id).map((a) => a.id)).toEqual([
      "app_google_2",
    ]);
  });
});
