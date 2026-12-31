// Public metadata observed 2026-12-31; no tokens, client credentials, or live
// registration. Keep endpoint discovery separate from anonymous MCP initialize.
export const exaOAuthMetadata = {
  protectedResourceUrl: "https://mcp.exa.ai/.well-known/oauth-protected-resource/mcp",
  authorizationServerUrl: "https://auth.exa.ai/.well-known/oauth-authorization-server",
  protectedResource: {
    resource: "https://mcp.exa.ai/mcp",
    authorization_servers: ["https://auth.exa.ai"],
    scopes_supported: ["mcp:tools"],
    bearer_methods_supported: ["header"],
  },
  authorizationServer: {
    issuer: "https://auth.exa.ai",
    authorization_endpoint: "https://auth.exa.ai/oauth/authorize",
    token_endpoint: "https://auth.exa.ai/api/oauth/token",
    registration_endpoint: "https://auth.exa.ai/api/oauth/register",
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: ["mcp:tools", "mcp:monitors:read", "mcp:monitors:write"],
    client_id_metadata_document_supported: true,
  },
} as const;
