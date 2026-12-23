# Independent skills/workspaces `/mcp` protocol review

**Verdict:** approve implementation `642ca3c19ef731befbff187dc21ff0121b329141`
plus correction `7c117de05ad6ec120b8800a9e1a03cf380a63453` for integration.
Accepted NEXT base: `1b14092f47579d8cf9622e47406ca3de9ed3700e`.
This is local implementation/handler evidence, not deployment or live-provider approval.

## Inventory and independent coverage

New independent file: `packages/mcpfs-server/test/mcp/mcp-builtins-protocol.qa.test.ts`.
Its expected names/required/optional fields are pinned independently, not imported
from the implementation's tool-definition array.

- Skills (6): list, read, history, write, delete, import.
- Workspaces (10): list, create, delete, tree, read, history, write, delete_file,
  import, export.
- All 11 legacy self-MCP tools remain advertised. Families contain exactly these
  16 names, with unique names, object schemas and no additional properties.
- Requests enter the real `handleWorkerRequest` -> authenticated `/mcp` ->
  `tools/list` / `tools/call` path; only account storage is replaced.
- Auth/tenant denial, malformed arguments, unknown tools, typed errors and matching
  text/structured results; skill/workspace read/list allowlists; empty unrelated
  scope lists prohibit mutations before storage access.
- Disposable in-memory CRUD, idempotent create, Unicode/newline preservation,
  missing files, traversal rejection, historical revision vs cache hint, branch
  and write-precondition forwarding.
- Directory deletion preserves its trailing-slash marker; a file addressed as a
  directory is not accidentally deleted.
- Ordinary workspace list/create responses omit Git tokens and expiration data.
  Explicit unscoped export intentionally returns a fabricated fixture credential;
  import/export are dispatch-only stubs, never repository/provider operations.

## Findings resolved with the implementer

1. Scoped skill listing trusted mutable frontmatter names, allowing hidden-directory
   metadata to appear under an allowed display name. Selection now uses repository
   paths and filters nested file metadata.
2. Global skill-repository commit messages could reveal disallowed skill names.
   Scoped skill lists now omit those global messages.
3. Workspace-name schema advertised 64 characters while the parser accepts 32.
   The schema now matches the existing workspace-name domain.
4. Native delete rejected directory paths ending `/`. The correction validates and
   preserves the explicit marker consumed by existing repository deletion logic.

No outstanding findings in the reviewed new facade. Existing REST/resource skill
selection code still uses `skill.name`; that pre-existing surface was not changed
or independently accepted by this increment.

## Reproduction and results (2026-12-23, mac_studio)

```sh
pnpm --dir packages/mcpfs-server exec vitest run \
  test/mcp/mcp-self.test.ts test/mcp/native-file-tools.test.ts \
  test/mcp/mcp-builtins-protocol.qa.test.ts \
  test/mcp/mcp-resources-skills.test.ts test/mcp/mcp-resource-ops.test.ts \
  test/mcp/lossless-tool-results.test.ts test/access-scoping.test.ts
```

**7 files / 94 tests passed**, including all 13 independent protocol QA tests.
`git diff --check 1b14092..HEAD` passed.
The reviewer's symlink-based local setup reported
`src/index.ts(826,3): TS2589` on both the accepted-base checkout and candidate;
this is **not an established product-baseline failure**. Provenance: Node
`v26.13.0`, pnpm `10.34.9`, TypeScript `5.9.3`, Hono `5.0.0`; root and server
`node_modules`, plus server `.cloudflare`, were symlinked to the accepted NEXT
worktree `feat-next-offline-acceptance`. Its generated
`.cloudflare/types/index.d.ts` imports `../../cloudflare.config`, so resolving
through that symlink can introduce cross-checkout type identities. No new QA
or native-module diagnostics appeared in that setup. The integrator subsequently
reports full Worker and web typechecks **passing** with locally copied dependency
and generated-type trees; those current integrated gates supersede this local
symlink artifact. No dependency installation was performed.
Raw local logs: `/tmp/mcpfs-builtins-final-focused.log` and
`/tmp/mcpfs-builtins-final-typecheck.log`.

No production implementation or pre-existing test/QA files were edited by this
reviewer. No deployment, installation, provider probes, external repository fetches,
real credentials or live-account mutations were performed. Original validated
worktrees/artifacts remain untouched. Integration/main/push ownership remains with
the assigned integrator; no PR or force-push is required.
