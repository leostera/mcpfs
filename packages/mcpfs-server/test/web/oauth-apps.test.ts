import { describe, expect, it } from "vitest";
import type { OAuthAppProviderPreset, OAuthAppView } from "../../web/oauth-apps-types";
import {
  applyProviderPresetSelection,
  buildCreateOAuthAppPayload,
  buildUpdateOAuthAppPayload,
  createInitialOAuthAppForm,
  DEFAULT_OAUTH_APP_PROVIDERS,
  formatOAuthAppUsage,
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

  it("omits blank clientSecret on update and excludes endpoint overrides for presets", () => {
    const editForm = createInitialOAuthAppForm(SAMPLE_GOOGLE_APP, DEFAULT_OAUTH_APP_PROVIDERS);
    const keepSecretPayload = buildUpdateOAuthAppPayload({
      ...editForm,
      name: "Google Updated",
      clientSecret: "   ",
    });
    expect(keepSecretPayload).toEqual({
      provider: "google",
      name: "Google Updated",
      clientId: "123456.apps.googleusercontent.com",
    });
    expect("clientSecret" in keepSecretPayload).toBe(false);

    const rotateSecretPayload = buildUpdateOAuthAppPayload({
      ...editForm,
      clientSecret: "new-secret-value",
    });
    expect(rotateSecretPayload.clientSecret).toBe("new-secret-value");

    const customPayload = buildCreateOAuthAppPayload({
      provider: "custom",
      name: "Corp IdP",
      clientId: "corp-client",
      clientSecret: "",
      authorizationEndpoint: "https://idp.example.com/auth",
      tokenEndpoint: "https://idp.example.com/token",
      discoveryUrl: "https://idp.example.com/.well-known/openid-configuration",
    });
    expect(customPayload).toEqual({
      provider: "custom",
      name: "Corp IdP",
      clientId: "corp-client",
      authorizationEndpoint: "https://idp.example.com/auth",
      tokenEndpoint: "https://idp.example.com/token",
      discoveryUrl: "https://idp.example.com/.well-known/openid-configuration",
    });
    expect("clientSecret" in customPayload).toBe(false);
  });

  it("preserves discoveryUrl when editing a discovery-only custom app", () => {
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

    const updatedPayload = buildUpdateOAuthAppPayload({
      ...form,
      name: "Corp OIDC Renamed",
    });
    expect(updatedPayload).toEqual({
      provider: "custom",
      name: "Corp OIDC Renamed",
      clientId: "corp-oidc-client",
      discoveryUrl: "https://idp.example.com/.well-known/openid-configuration",
    });
    expect("clientSecret" in updatedPayload).toBe(false);
  });

  it("handles unknown provider labels and list mutations cleanly", () => {
    expect(getOAuthProviderBrand("unknown-idp").label).toBe("unknown-idp");
    const added = upsertOAuthAppInList([], SAMPLE_GOOGLE_APP);
    expect(added).toHaveLength(1);
    const updated = upsertOAuthAppInList(added, { ...SAMPLE_GOOGLE_APP, name: "Renamed" });
    expect(updated).toHaveLength(1);
    expect(updated[0]?.name).toBe("Renamed");
    expect(removeOAuthAppFromList(updated, SAMPLE_GOOGLE_APP.id)).toEqual([]);
  });
});
