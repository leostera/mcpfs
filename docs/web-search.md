# Web search

In **MCP servers → AI, Search & Data**, search for `web search` or a provider name. These four remote MCP servers use Streamable HTTP; you don't need to install a local server.

| Provider and setup docs | Endpoint | How to connect in mcpfs | Example tools |
| --- | --- | --- | --- |
| [Kagi Search](https://github.com/kagisearch/kagimcp#hosted-server) | `https://mcp.kagi.com/mcp` | API key (`KAGI_API_KEY`) | `kagi_search_fetch`, `kagi_extract` |
| [Linkup](https://docs.linkup.so/pages/integrations/mcp/mcp) | `https://mcp.linkup.so/mcp` | API key (`LINKUP_API_KEY`) | `linkup-search`, `linkup-fetch`, `linkup-research` |
| [Perplexity](https://docs.perplexity.ai/docs/getting-started/integrations/mcp-server) | `https://api.perplexity.ai/mcp` | API key (`PERPLEXITY_API_KEY`) | `perplexity_search`, `perplexity_context`, `perplexity_research` |
| [Valyu](https://docs.valyu.ai/integrations/mcp-server) | `https://mcp.valyu.ai/mcp` | OAuth: connect and sign in to Valyu | `valyu_search`, `valyu_contents`, `valyu_deepresearch` |

For the three API-key entries, paste your key into the connection's **API key / Bearer token** field. It is sent as `Authorization: Bearer <key>`. A profile without a key stays disconnected and does not attempt unauthenticated tool discovery. Use **Save API key** on an existing keyless profile to connect and sync. The variable names above are for local secret storage; the dashboard does not read your environment. Keep keys out of URLs. For Valyu, mcpfs discovers OAuth via protected-resource metadata; if prompted for an OAuth client, configure one before signing in.

The catalog lists **servers**, not preinstalled tools. After connecting and syncing, use `search_tools` to find the tools returned by the provider's `tools/list`; `describe_tool` shows the discovered schema. Perplexity is separate from **Perplexity Docs**, which searches the provider's documentation rather than the web. Search and research calls may consume provider credits. Offline acceptance checks catalog and credential handling, not account entitlement or live results.
