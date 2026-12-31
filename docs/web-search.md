# Web search

In **MCP servers → AI, Search & Data**, search for `web search` or a provider name. These five remote MCP servers use Streamable HTTP; you don't need to install a local server.

| Provider and setup docs | Endpoint | How to connect in mcpfs | Example tools |
| --- | --- | --- | --- |
| [Exa](https://github.com/exa-labs/exa-mcp-server#authentication) | `https://mcp.exa.ai/mcp` | OAuth: connect and sign in to Exa | `web_search_exa`, `web_fetch_exa` |
| [Kagi Search](https://github.com/kagisearch/kagimcp#hosted-server) | `https://mcp.kagi.com/mcp` | API key (`KAGI_API_KEY`) | `kagi_search_fetch`, `kagi_extract` |
| [Linkup](https://docs.linkup.so/pages/integrations/mcp/mcp) | `https://mcp.linkup.so/mcp` | API key (`LINKUP_API_KEY`) | `linkup-search`, `linkup-fetch`, `linkup-research` |
| [Perplexity](https://docs.perplexity.ai/docs/getting-started/integrations/mcp-server) | `https://api.perplexity.ai/mcp` | API key (`PERPLEXITY_API_KEY`) | `perplexity_search`, `perplexity_context`, `perplexity_research` |
| [Valyu](https://docs.valyu.ai/integrations/mcp-server) | `https://mcp.valyu.ai/mcp` | OAuth: connect and sign in to Valyu | `valyu_search`, `valyu_contents`, `valyu_deepresearch` |

For the three API-key entries, paste your key into the connection's **API key / Bearer token** field. It is sent as `Authorization: Bearer <key>`. A profile without a key stays disconnected and does not attempt unauthenticated tool discovery. Use **Save API key** on an existing keyless profile to connect and sync. The variable names above are for local secret storage; the dashboard does not read your environment. Keep keys out of URLs. For Valyu, mcpfs discovers OAuth via protected-resource metadata; if prompted for an OAuth client, configure one before signing in.

## Exa and cloud-hosted connections

Exa is an **OAuth** connection in mcpfs, not an instant/keyless connection. The existing `/mcp` URL and saved profile matching are unchanged; mcpfs starts OAuth metadata discovery directly instead of probing anonymous MCP initialize first. Exa's [maintainer confirms](https://github.com/exa-labs/exa-mcp-server/issues/414#issuecomment-6048354224) that the keyless tier rejects shared Workers IPv6 egress and supports authenticated OAuth or `x-api-key` requests. This is a provider authentication requirement, not a request to change egress or work around the firewall.

The public [resource metadata](https://mcp.exa.ai/.well-known/oauth-protected-resource/mcp) advertises `https://auth.exa.ai` and `mcp:tools`; its [authorization metadata](https://auth.exa.ai/.well-known/oauth-authorization-server) advertises PKCE S256 and client ID metadata documents. Exa also documents `/mcp?login` and `/mcp/oauth` as ways to force login in clients that start anonymously; mcpfs does not need to rewrite the resource URL because it explicitly starts discovery. No tokens or client registration were needed to verify these public documents.

Re-adding the same MCP target without a `headers` field retains its saved static credentials. To explicitly switch a static-key profile to OAuth with `sync: true`, send an empty `headers: {}` map: mcpfs stages a header-free OAuth candidate and keeps the active key/profile until the OAuth callback commits the replacement. Discovery failure, missing client configuration, cancellation or an abandoned sign-in must not remove the working key. Manual OAuth client configuration and renewed sign-in links operate on the pending replacement, not the active same-name profile. The actual callback atomically installs the candidate's header state together with the grant; an explicit key-to-OAuth replacement drops the old key, while ordinary reauthorization retains configured auxiliary headers. Target/generation/candidate guards reject stale commits, and an explicit newer key retires older sign-in candidates. Keys are never carried to a changed target URL.

If OAuth metadata is itself inaccessible, mcpfs fails closed with an actionable error, without replacing an existing connection or showing a false ready state. Exa's verified API-key alternative is an explicit `x-api-key` header in the server configuration (`headers` on the server API), stored encrypted. Do not put an API key in a URL, public example, log or prompt; do not assume the generic Bearer input is equivalent to Exa's documented header. A persistent Cloudflare firewall block after authentication requires provider help. The concise firewall error is distinct from **Cloudflare Access**, which needs its own service-token/Access configuration.

Reviewed public references 2026-12-31. Offline tests prove control flow, metadata parsing and preservation, not live account entitlement, valid tokens, billing approval or Workers reachability. No automatic provider searches or paid tool calls are part of this change.

The catalog lists **servers**, not preinstalled tools. After connecting and syncing, use `search_tools` to find the tools returned by the provider's `tools/list`; `describe_tool` shows the discovered schema. Perplexity is separate from **Perplexity Docs**, which searches the provider's documentation rather than the web. Search and research calls may consume provider credits. Offline acceptance checks catalog and credential handling, not account entitlement or live results.
