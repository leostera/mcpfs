# Retain companion content in MCP tool results

MCP results can contain both `structuredContent` (data) and `content` (text,
links, images, resources, or attribution). Convenience extraction can return
only the structured payload. When companion content matters, explicitly request
the normalized MCP envelope instead.

## Generated remote tool modules

After regenerating/syncing the mounted modules with this version:

```ts
import catalog from "/Users/Shared/mcpfs/servers/catalog/index.ts";

// Replace catalog/search with your connected server/tool and its arguments.
const result = await catalog.search({ query: "example" }, { resultMode: "raw" });
if (result.isError) throw new Error("Search returned a tool error");

// Carry the companion content together with the data to the next consumer.
return { data: result.structuredContent, content: result.content };
```

`{ resultMode: "raw" }` returns `McpToolCallResult`, just like the existing
`callMCPToolRaw(server, tool, input, options)` in mounted `client.ts`. It reuses
that helper; there is no second raw transport. The same option works on
`callMCPTool(...)`. For a tool with optional arguments, pass `undefined` or `{}`
as the first argument when supplying options. `timeoutMs` remains supported.
The result mode is not sent to the provider or mixed into tool arguments.

Existing calls and `{ resultMode: "value" }` retain their previous extraction
and error behavior. Default typed calls retain their schema-derived payload
type. Existing `CallMCPToolOptions` timeout-only variables retain that type too;
for a mode selected at runtime, use
`CallMCPToolOptions<"value" | "raw">`, whose result type is the payload/envelope
union. Literal `{ resultMode: "raw" }` calls infer the envelope type.

Local-only stdio/socket/loopback projections are unchanged. Their existing
`callLocalMCPToolRaw(server, transport, tool, input)` in
`servers/_localClient.ts` provides the normalized envelope; the new per-call
option described here applies to remote generated modules and cloud codemode.

## Cloud codemode (`run_code`)

```js
const result = await mcpfs.catalog.search(
  { query: "example" },
  { resultMode: "raw" },
);
if (result.isError) throw new Error("Search returned a tool error");
return result;
```

The `servers` alias supports the same second argument. Raw mode goes through the
same account invocation, tool-name aliases, server scoping, call/concurrency
budgets, cancellation, and output controls as ordinary calls. It does not widen
permissions. No option means the existing codemode extraction, including its
existing text/JSON handling. Unknown result modes are rejected, not silently
interpreted as value mode.

## Error semantics and limits

- Raw mode returns tool-error envelopes with `isError: true`, matching the
  existing raw helpers. **Inspect `isError` before treating the payload as a
  success.** Default convenience calls still throw on tool errors.
- Transport, authentication, account, and execution-budget failures still fail;
  raw mode does not convert them into successful tool envelopes.
- This path retains `content` blocks alongside `structuredContent` and the
  normalized `isError` flag. It does not promise a byte-for-byte wire response,
  arbitrary top-level extensions, or preservation of malformed content discarded
  by existing normalization.
- Codemode's existing redaction and output-size limits still apply. A bounded
  output marked `truncated: true` must not be treated as a complete result. Return
  less data or split the work if companion content cannot fit; do not assume
  truncation preserved every attribution block.
- Keeping content available does not ensure a downstream model or UI displays
  it, or establish storage/retention policy, billing authorization, provider
  compliance, or launch approval. Consumers must deliberately carry and render
  relevant companion content rather than extracting only `structuredContent`.

Offline coverage: `packages/mcpfs-server/test/mcp/lossless-tool-results.test.ts`
and `packages/mcpfs-server/test/projector.test.ts` exercise normalized native
results, generated helpers over Unix-socket and HTTP transports, type inference,
and the actual emitted codemode proxy source against a stub account. They make
no live-provider or production WorkerLoader-isolation claim.
