import type {
  DiscoveredServer,
  MaterializedResource,
  McpResourceTemplate,
  McpTool,
  ProjectedFile,
  SyncSummary,
} from "./types";

const RESERVED_TOP_LEVEL = new Set([
  "tools",
  "resources",
  "skills",
  "search",
  "README.md",
  "mcpfs.json",
  ".mcpfs",
]);

const encoder = new TextEncoder();

export interface ProjectionResult {
  readonly files: readonly ProjectedFile[];
  readonly summary: SyncSummary;
}

interface IndexEntry {
  readonly kind: "tool" | "resource" | "skill";
  readonly path: string;
  readonly name: string;
  readonly description: string;
}

/**
 * Pure projection of discovered MCP catalogs into a Git-ready mcpfs tree.
 *
 * Security invariant: DiscoveredServer contains no upstream auth headers or
 * gateway tokens; zero secrets are ever emitted into ProjectedFile contents.
 */
export function projectBundle(params: {
  bundle: string;
  gatewayUrl: string;
  servers: readonly DiscoveredServer[];
}): ProjectionResult {
  const { bundle, gatewayUrl, servers } = params;
  const gatewayBase = gatewayUrl.replace(/\/+$/, "");
  const multiServer = servers.length > 1;

  const fileMap = new Map<string, ProjectedFile>();
  const indexEntries: IndexEntry[] = [];

  const RESERVED_SYSTEM_PATHS = new Set([".mcpfs/gateway", ".mcpfs/bundle", ".mcpfs/call", ".mcpfs/index.tsv", "search", "mcpfs.json", "README.md"]);

  const setFile = (
    path: string,
    content: string | Uint8Array,
    executable: boolean,
    allowSystem = false,
  ) => {
    const clean = path.replace(/^\/+/, "");
    assertSafeProjectedPath(clean);
    if (!allowSystem && (RESERVED_SYSTEM_PATHS.has(clean) || clean.startsWith(".mcpfs/"))) {
      throw new Error(`Refusing to overwrite reserved system path "${clean}"`);
    }
    const bytes = typeof content === "string" ? encoder.encode(content) : content;
    fileMap.set(clean, { path: clean, content: bytes, executable });
  };

  // Detect merged tool name collisions across servers using sanitized filenames
  const toolCounts = new Map<string, number>();
  for (const srv of servers) {
    for (const tool of srv.tools) {
      const safeName = sanitizeSegment(tool.name);
      toolCounts.set(safeName, (toolCounts.get(safeName) ?? 0) + 1);
    }
  }

  // Detect merged skill directory collisions across servers
  const skillDirOwners = new Map<string, Set<string>>();
  for (const srv of servers) {
    for (const res of srv.resources) {
      const skillRel = parseSkillRelativePath(res.resource.uri);
      if (!skillRel) continue;
      const skillName = skillRel.split("/")[0];
      if (!skillName) continue;
      const owners = skillDirOwners.get(skillName) ?? new Set<string>();
      owners.add(srv.name);
      skillDirOwners.set(skillName, owners);
    }
  }

  // Detect merged resource path collisions across servers
  const resourcePathCounts = new Map<string, number>();
  for (const srv of servers) {
    for (const res of srv.resources) {
      const rel = uriToRelativePath(res.resource.uri);
      resourcePathCounts.set(rel, (resourcePathCounts.get(rel) ?? 0) + 1);
    }
    for (const tpl of srv.resourceTemplates) {
      const rel = uriToRelativePath(tpl.uriTemplate);
      resourcePathCounts.set(rel, (resourcePathCounts.get(rel) ?? 0) + 1);
    }
  }

  let totalTools = 0;
  let totalStaticResources = 0;
  let totalDynamicResources = 0;
  let totalTemplates = 0;
  const skillNames = new Set<string>();

  const catalogJson: {
    bundle: string;
    gatewayUrl: string;
    servers: Array<{
      name: string;
      url: string;
      tools: readonly McpTool[];
      resources: Array<{
        uri: string;
        name: string;
        description?: string;
        mimeType?: string;
        mode: "static" | "dynamic";
        path: string;
      }>;
      resourceTemplates: Array<{
        uriTemplate: string;
        name: string;
        description?: string;
        mimeType?: string;
        path: string;
      }>;
    }>;
  } = {
    bundle,
    gatewayUrl: gatewayBase,
    servers: [],
  };

  // Collect resource paths to avoid file-vs-dir collisions (~value)
  const allMergedResourcePaths: string[] = [];
  for (const srv of servers) {
    for (const res of srv.resources) {
      const baseRel = uriToRelativePath(res.resource.uri);
      const mergedRel =
        (resourcePathCounts.get(baseRel) ?? 0) > 1 ? prefixFirstSegment(srv.name, baseRel) : baseRel;
      allMergedResourcePaths.push(mergedRel);
    }
    for (const tpl of srv.resourceTemplates) {
      const baseRel = uriToRelativePath(tpl.uriTemplate);
      const mergedRel =
        (resourcePathCounts.get(baseRel) ?? 0) > 1 ? prefixFirstSegment(srv.name, baseRel) : baseRel;
      allMergedResourcePaths.push(mergedRel);
    }
  }
  const mergedDirPrefixes = collectDirPrefixes(allMergedResourcePaths);

  for (const srv of servers) {
    const serverPrefix = RESERVED_TOP_LEVEL.has(srv.name) ? `~server-${srv.name}` : srv.name;
    const serverResourcesMeta: (typeof catalogJson.servers)[number]["resources"] = [];
    const serverTemplatesMeta: (typeof catalogJson.servers)[number]["resourceTemplates"] = [];

    // 1. Tools
    for (const tool of srv.tools) {
      totalTools++;
      const safeToolName = sanitizeSegment(tool.name);
      const mergedName =
        (toolCounts.get(safeToolName) ?? 0) > 1 ? `${srv.name}:${safeToolName}` : safeToolName;
      const script = renderToolScript(srv.name, tool);
      const mergedPath = `tools/${mergedName}`;

      setFile(mergedPath, script, true);
      if (multiServer) {
        setFile(`${serverPrefix}/tools/${safeToolName}`, script, true);
      }

      indexEntries.push({
        kind: "tool",
        path: mergedPath,
        name: tool.name,
        description: tool.description ?? "",
      });
    }

    // 2. Concrete Resources (static files or dynamic executable sentinels) + Skills
    const serverRelPaths = [
      ...srv.resources.map((r) => uriToRelativePath(r.resource.uri)),
      ...srv.resourceTemplates.map((t) => uriToRelativePath(t.uriTemplate)),
    ];
    const serverDirPrefixes = collectDirPrefixes(serverRelPaths);

    for (const item of srv.resources) {
      const baseRel = uriToRelativePath(item.resource.uri);
      const mergedBase =
        (resourcePathCounts.get(baseRel) ?? 0) > 1 ? prefixFirstSegment(srv.name, baseRel) : baseRel;
      const mergedFinal = mergedDirPrefixes.has(mergedBase) ? `${mergedBase}/~value` : mergedBase;
      const mergedPath = `resources/${mergedFinal}`;
      const perServerFinal = serverDirPrefixes.has(baseRel) ? `${baseRel}/~value` : baseRel;

      const isStatic = item.mode === "static" && item.content !== undefined;
      if (isStatic) {
        totalStaticResources++;
        setFile(mergedPath, item.content, false);
        if (multiServer) {
          setFile(`${serverPrefix}/resources/${perServerFinal}`, item.content, false);
        }
      } else {
        totalDynamicResources++;
        const sentinel = renderResourceSentinel(srv.name, item);
        setFile(mergedPath, sentinel, true);
        if (multiServer) {
          setFile(`${serverPrefix}/resources/${perServerFinal}`, sentinel, true);
        }
      }

      serverResourcesMeta.push({
        uri: item.resource.uri,
        name: item.resource.name,
        ...(item.resource.description ? { description: item.resource.description } : {}),
        ...(item.mimeType ?? item.resource.mimeType
          ? { mimeType: item.mimeType ?? item.resource.mimeType }
          : {}),
        mode: isStatic ? "static" : "dynamic",
        path: mergedPath,
      });

      const skillRel = parseSkillRelativePath(item.resource.uri);
      if (skillRel && isStatic) {
        const [skillName, ...rest] = skillRel.split("/");
        if (skillName) {
          const mergedSkillDir =
            (skillDirOwners.get(skillName)?.size ?? 0) > 1 ? `${srv.name}:${skillName}` : skillName;
          const skillPath = `skills/${mergedSkillDir}/${rest.join("/")}`;
          setFile(skillPath, item.content, false);
          if (multiServer) {
            setFile(`${serverPrefix}/skills/${skillRel}`, item.content, false);
          }
          skillNames.add(`${srv.name}:${skillName}`);
          if (rest.join("/") === "SKILL.md") {
            indexEntries.push({
              kind: "skill",
              path: skillPath,
              name: skillName,
              description: item.resource.description ?? "",
            });
          }
        }
      } else {
        indexEntries.push({
          kind: "resource",
          path: mergedPath,
          name: item.resource.name || item.resource.uri,
          description: item.resource.description ?? item.resource.uri,
        });
      }
    }

    // 3. Resource Templates (always executable sentinels)
    for (const tpl of srv.resourceTemplates) {
      totalTemplates++;
      const baseRel = uriToRelativePath(tpl.uriTemplate);
      const mergedBase =
        (resourcePathCounts.get(baseRel) ?? 0) > 1 ? prefixFirstSegment(srv.name, baseRel) : baseRel;
      const mergedFinal = mergedDirPrefixes.has(mergedBase) ? `${mergedBase}/~value` : mergedBase;
      const mergedPath = `resources/${mergedFinal}`;
      const perServerFinal = serverDirPrefixes.has(baseRel) ? `${baseRel}/~value` : baseRel;

      const sentinel = renderTemplateSentinel(srv.name, tpl);
      setFile(mergedPath, sentinel, true);
      if (multiServer) {
        setFile(`${serverPrefix}/resources/${perServerFinal}`, sentinel, true);
      }

      serverTemplatesMeta.push({
        uriTemplate: tpl.uriTemplate,
        name: tpl.name,
        ...(tpl.description ? { description: tpl.description } : {}),
        ...(tpl.mimeType ? { mimeType: tpl.mimeType } : {}),
        path: mergedPath,
      });

      indexEntries.push({
        kind: "resource",
        path: mergedPath,
        name: tpl.name || tpl.uriTemplate,
        description: `[template ${tpl.uriTemplate}] ${tpl.description ?? ""}`.trim(),
      });
    }

    catalogJson.servers.push({
      name: srv.name,
      url: srv.url,
      tools: srv.tools,
      resources: serverResourcesMeta,
      resourceTemplates: serverTemplatesMeta,
    });
  }

  // 4. Support files (.mcpfs/*, search, mcpfs.json, README.md)
  setFile(".mcpfs/gateway", `${gatewayBase}\n`, false, true);
  setFile(".mcpfs/bundle", `${bundle}\n`, false, true);
  setFile(".mcpfs/call", renderCallHelper(), true, true);

  const indexTsv =
    indexEntries
      .sort((a, b) => a.path.localeCompare(b.path))
      .map((e) => [e.kind, e.path, sanitizeTsv(e.name), sanitizeTsv(e.description)].join("\t"))
      .join("\n") + (indexEntries.length ? "\n" : "");
  setFile(".mcpfs/index.tsv", indexTsv, false, true);

  setFile("search", renderSearchScript(), true, true);
  setFile("mcpfs.json", JSON.stringify(catalogJson, null, 2) + "\n", false, true);
  setFile("README.md", renderReadme(bundle, gatewayBase, servers, indexEntries), false, true);

  const files = [...fileMap.values()].sort((a, b) => a.path.localeCompare(b.path));
  return {
    files,
    summary: {
      servers: servers.length,
      tools: totalTools,
      staticResources: totalStaticResources,
      dynamicResources: totalDynamicResources,
      resourceTemplates: totalTemplates,
      skills: skillNames.size,
      files: files.length,
    },
  };
}

function parseSkillRelativePath(uri: string): string | null {
  if (!uri.startsWith("skill://")) return null;
  const rest = uri.slice("skill://".length).replace(/^\/+/, "");
  const parts = rest.split("/").filter(Boolean);
  if (parts.length < 2) return null;
  return parts.map(sanitizeSegment).join("/");
}

export function uriToRelativePath(uri: string): string {
  const match = /^([A-Za-z][A-Za-z0-9+.-]*):(.*)$/.exec(uri);
  if (!match) {
    return `~opaque/${sanitizeSegment(uri)}`;
  }
  const rawScheme = match[1];
  const rest = match[2];
  if (!rawScheme || rest === undefined) {
    return `~opaque/${sanitizeSegment(uri)}`;
  }
  const scheme = sanitizeSegment(rawScheme.toLowerCase());
  if (!rest.startsWith("//")) {
    return `${scheme}/~opaque/${sanitizeSegment(rest)}`;
  }
  const withoutSlashes = rest.slice(2);
  const hashIdx = withoutSlashes.indexOf("#");
  const withoutFragment = hashIdx >= 0 ? withoutSlashes.slice(0, hashIdx) : withoutSlashes;
  const fragment = hashIdx >= 0 ? withoutSlashes.slice(hashIdx + 1) : "";

  const queryIdx = withoutFragment.indexOf("?");
  const authorityAndPath = queryIdx >= 0 ? withoutFragment.slice(0, queryIdx) : withoutFragment;
  const query = queryIdx >= 0 ? withoutFragment.slice(queryIdx + 1) : "";

  const rawParts = authorityAndPath.split("/");
  const segments = rawParts.map((seg) => (seg === "" ? "~empty" : sanitizeTemplateSegment(seg)));

  if (query || fragment) {
    const suffix = [query ? `?${query}` : "", fragment ? `#${fragment}` : ""].join("");
    const last = segments.pop() ?? "~empty";
    segments.push(`${last}~suffix-${sanitizeSegment(suffix)}`);
  }

  return [scheme, ...segments].join("/");
}

function sanitizeTemplateSegment(seg: string): string {
  const tplMatch = /^\{([A-Za-z0-9_.-]+)\}$/.exec(seg);
  if (tplMatch) return `:${tplMatch[1]}`;
  return sanitizeSegment(seg);
}

function sanitizeSegment(seg: string): string {
  if (seg === "") return "~empty";
  if (seg === ".") return "%2E";
  if (seg === "..") return "%2E%2E";
  let out = "";
  for (const ch of seg) {
    if (/^[A-Za-z0-9._:@-]$/.test(ch)) {
      out += ch;
    } else {
      for (const byte of encoder.encode(ch)) {
        out += "%" + byte.toString(16).toUpperCase().padStart(2, "0");
      }
    }
  }
  return out;
}

function assertSafeProjectedPath(relPath: string): void {
  if (!relPath || relPath.includes("\0")) {
    throw new Error(`Invalid projected path "${relPath}"`);
  }
  for (const seg of relPath.split("/")) {
    if (seg === "" || seg === "." || seg === "..") {
      throw new Error(`Unsafe projected path segment in "${relPath}"`);
    }
  }
}

function prefixFirstSegment(server: string, relPath: string): string {
  const [first, ...rest] = relPath.split("/");
  return [`${server}:${first}`, ...rest].join("/");
}

function collectDirPrefixes(paths: readonly string[]): Set<string> {
  const dirs = new Set<string>();
  for (const p of paths) {
    const parts = p.split("/");
    for (let i = 1; i < parts.length; i++) {
      dirs.add(parts.slice(0, i).join("/"));
    }
  }
  return dirs;
}

function stripNul(value: string): string {
  return value.replace(/\0/g, "");
}

function commentLines(text: string): string {
  return stripNul(text)
    .split(/\r?\n/)
    .map((line) => (line ? `# ${line}` : "#"))
    .join("\n");
}

function shellQuote(value: string): string {
  const clean = stripNul(value);
  if (/[\r\n\t\x01-\x1f\x7f]/.test(clean)) {
    const escaped = clean
      .replace(/\\/g, "\\\\")
      .replace(/'/g, "\\'")
      .replace(/\n/g, "\\n")
      .replace(/\r/g, "\\r")
      .replace(/\t/g, "\\t")
      .replace(/[\x01-\x1f\x7f]/g, (ch) => `\\x${ch.charCodeAt(0).toString(16).padStart(2, "0")}`);
    return `$'${escaped}'`;
  }
  return `'${clean.replace(/'/g, `'\\''`)}'`;
}

function renderToolScript(serverName: string, tool: McpTool): string {
  const schemaPretty = JSON.stringify(tool.inputSchema ?? { type: "object", properties: {} }, null, 2);
  const lines = [
    "#!/usr/bin/env bash",
    "# mcpfs-kind: tool",
    commentLines(`server: ${serverName}`),
    commentLines(`tool: ${tool.name}`),
    ...(tool.description ? [commentLines(`description: ${tool.description}`)] : []),
    "#",
    "# inputSchema:",
    commentLines(schemaPretty),
    ...(tool.outputSchema
      ? ["#", "# outputSchema:", commentLines(JSON.stringify(tool.outputSchema, null, 2))]
      : []),
    "set -euo pipefail",
    'SCRIPT_PATH="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/$(basename -- "${BASH_SOURCE[0]}")"',
    'ROOT="$(dirname -- "$SCRIPT_PATH")"',
    'while [[ "$ROOT" != "/" && ! -x "$ROOT/.mcpfs/call" ]]; do ROOT="$(dirname -- "$ROOT")"; done',
    'if [[ ! -x "$ROOT/.mcpfs/call" ]]; then echo "mcpfs: could not locate .mcpfs/call" >&2; exit 1; fi',
    `exec "$ROOT/.mcpfs/call" tool "$SCRIPT_PATH" ${shellQuote(serverName)} ${shellQuote(tool.name)} "$@"`,
    "",
  ];
  return lines.join("\n");
}

function renderResourceSentinel(serverName: string, item: MaterializedResource): string {
  const mime = item.mimeType ?? item.resource.mimeType ?? "application/octet-stream";
  const lines = [
    "#!/usr/bin/env bash",
    "# mcpfs-sentinel: resource",
    commentLines(`server: ${serverName}`),
    commentLines(`uri: ${item.resource.uri}`),
    commentLines(`name: ${item.resource.name}`),
    commentLines(`mimeType: ${mime}`),
    ...(item.resource.description ? [commentLines(`description: ${item.resource.description}`)] : []),
    "#",
    "# Dynamic MCP resource sentinel. Reading this file is offline; execute it to fetch live content via Cloudflare.",
    "set -euo pipefail",
    'SCRIPT_PATH="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/$(basename -- "${BASH_SOURCE[0]}")"',
    'ROOT="$(dirname -- "$SCRIPT_PATH")"',
    'while [[ "$ROOT" != "/" && ! -x "$ROOT/.mcpfs/call" ]]; do ROOT="$(dirname -- "$ROOT")"; done',
    'if [[ ! -x "$ROOT/.mcpfs/call" ]]; then echo "mcpfs: could not locate .mcpfs/call" >&2; exit 1; fi',
    `exec "$ROOT/.mcpfs/call" resource "$SCRIPT_PATH" ${shellQuote(serverName)} ${shellQuote(item.resource.uri)} "$@"`,
    "",
  ];
  return lines.join("\n");
}

function renderTemplateSentinel(serverName: string, tpl: McpResourceTemplate): string {
  const params: string[] = [];
  for (const m of tpl.uriTemplate.matchAll(/\{([A-Za-z0-9_.-]+)\}/g)) {
    if (m[1]) params.push(m[1]);
  }
  const usageFlags = params.map((p) => `--${p} <value>`).join(" ");
  const lines = [
    "#!/usr/bin/env bash",
    "# mcpfs-sentinel: resource-template",
    commentLines(`server: ${serverName}`),
    commentLines(`uriTemplate: ${tpl.uriTemplate}`),
    commentLines(`name: ${tpl.name}`),
    ...(tpl.mimeType ? [commentLines(`mimeType: ${tpl.mimeType}`)] : []),
    ...(tpl.description ? [commentLines(`description: ${tpl.description}`)] : []),
    ...(params.length ? [commentLines(`params: ${params.join(", ")}`), commentLines(`usage: <script> ${usageFlags}`)] : []),
    "#",
    "# Dynamic MCP resource template sentinel. Reading this file is offline; execute it with flags or JSON to fetch live content via Cloudflare.",
    "set -euo pipefail",
    'SCRIPT_PATH="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/$(basename -- "${BASH_SOURCE[0]}")"',
    'ROOT="$(dirname -- "$SCRIPT_PATH")"',
    'while [[ "$ROOT" != "/" && ! -x "$ROOT/.mcpfs/call" ]]; do ROOT="$(dirname -- "$ROOT")"; done',
    'if [[ ! -x "$ROOT/.mcpfs/call" ]]; then echo "mcpfs: could not locate .mcpfs/call" >&2; exit 1; fi',
    `exec "$ROOT/.mcpfs/call" resource-template "$SCRIPT_PATH" ${shellQuote(serverName)} ${shellQuote(tpl.uriTemplate)} "$@"`,
    "",
  ];
  return lines.join("\n");
}

function renderSearchScript(): string {
  return `#!/usr/bin/env bash
# Search the local mcpfs catalog offline (zero network calls).
# Usage: ./search [--tools] [--resources] [--skills] <query>
set -euo pipefail
ROOT="$(cd -- "$(dirname -- "\${BASH_SOURCE[0]}")" && pwd)"
INDEX="$ROOT/.mcpfs/index.tsv"

want_tools=0
want_resources=0
want_skills=0
query=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --tools) want_tools=1; shift ;;
    --resources) want_resources=1; shift ;;
    --skills) want_skills=1; shift ;;
    -h|--help)
      echo "Usage: ./search [--tools] [--resources] [--skills] <substring>"
      exit 0
      ;;
    --) shift; query="$*"; break ;;
    *) query="\${query:+$query }$1"; shift ;;
  esac
done

if [[ $want_tools -eq 0 && $want_resources -eq 0 && $want_skills -eq 0 ]]; then
  want_tools=1
  want_resources=1
  want_skills=1
fi

MCPFS_QUERY="$query" awk -F'\t' -v wt="$want_tools" -v wr="$want_resources" -v ws="$want_skills" '
BEGIN { lq = tolower(ENVIRON["MCPFS_QUERY"]) }
{
  kind = $1; path = $2; name = $3; desc = $4;
  if (kind == "tool" && !wt) next;
  if (kind == "resource" && !wr) next;
  if (kind == "skill" && !ws) next;
  hay = tolower(path " " name " " desc);
  if (lq == "" || index(hay, lq) > 0) print path;
}
' "$INDEX"
`;
}

function renderCallHelper(): string {
  return `#!/usr/bin/env bash
# Shared execution shim for mcpfs-artifacts.
# Zero secrets are stored in this repository; provide MCPFS_TOKEN or ~/.config/mcpfs/token.
set -euo pipefail

if ! command -v jq >/dev/null 2>&1; then
  echo "mcpfs: 'jq' is required to invoke remote tools/resources" >&2
  exit 127
fi
if ! command -v curl >/dev/null 2>&1; then
  echo "mcpfs: 'curl' is required to invoke remote tools/resources" >&2
  exit 127
fi

ROOT="$(cd -- "$(dirname -- "\${BASH_SOURCE[0]}")/.." && pwd)"
KIND="$1"; shift
SCRIPT_PATH="$1"; shift
SERVER="$1"; shift
TARGET="$1"; shift

TMP_BODY=""
cleanup() {
  if [[ -n "$TMP_BODY" ]]; then
    rm -f "$TMP_BODY"
  fi
}
trap cleanup EXIT INT TERM

print_help() {
  awk 'NR == 1 && /^#!/ { next } /^#/ { sub(/^# ?/, ""); print; next } { exit }' "$SCRIPT_PATH"
}

decode_base64() {
  if printf '' | base64 -d >/dev/null 2>&1; then
    base64 -d
  else
    base64 -D
  fi
}

resolve_token() {
  if [[ -n "\${MCPFS_TOKEN:-}" ]]; then
    printf '%s' "$MCPFS_TOKEN"
    return 0
  fi
  local bundle
  bundle="$(tr -d '\\r\\n' < "$ROOT/.mcpfs/bundle")"
  local per_bundle="\${XDG_CONFIG_HOME:-$HOME/.config}/mcpfs/tokens/$bundle"
  local fallback="\${XDG_CONFIG_HOME:-$HOME/.config}/mcpfs/token"
  if [[ -f "$per_bundle" ]]; then
    tr -d '\\r\\n' < "$per_bundle"
    return 0
  fi
  if [[ -f "$fallback" ]]; then
    tr -d '\\r\\n' < "$fallback"
    return 0
  fi
  echo "mcpfs: missing auth token. Set MCPFS_TOKEN or write $per_bundle" >&2
  exit 1
}

pretty=0
literal_flags=0
positional=()
flag_names=()
flag_values=()

while [[ $# -gt 0 ]]; do
  arg="$1"
  if [[ $literal_flags -eq 0 ]]; then
    case "$arg" in
      -h|--help)
        print_help
        exit 0
        ;;
      --pretty)
        pretty=1
        shift
        continue
        ;;
      --pretty=true)
        pretty=1
        shift
        continue
        ;;
      --pretty=false)
        pretty=0
        shift
        continue
        ;;
      --)
        literal_flags=1
        shift
        continue
        ;;
    esac
  fi

  if [[ "$arg" == --*=* ]]; then
    key="\${arg#--}"
    name="\${key%%=*}"
    val="\${key#*=}"
    if [[ -z "$name" ]]; then
      echo "mcpfs: empty flag name in '$arg'" >&2
      exit 2
    fi
    flag_names+=("$name")
    flag_values+=("$val")
    shift
  elif [[ "$arg" == --* && "$arg" != "--" ]]; then
    name="\${arg#--}"
    if [[ -z "$name" ]]; then
      echo "mcpfs: empty flag name in '$arg'" >&2
      exit 2
    fi
    if [[ $# -lt 2 ]]; then
      echo "mcpfs: missing value for --$name" >&2
      exit 2
    fi
    flag_names+=("$name")
    flag_values+=("$2")
    shift 2
  else
    positional+=("$arg")
    shift
  fi
done

build_args_json() {
  local schema_json="$1"
  local force_string="\${2:-0}"
  if [[ \${#flag_names[@]} -gt 0 ]]; then
    if [[ \${#positional[@]} -gt 0 ]]; then
      echo "mcpfs: cannot mix positional JSON and named --flags" >&2
      exit 2
    fi
    local obj='{}'
    local i name raw ftype
    for ((i = 0; i < \${#flag_names[@]}; i++)); do
      name="\${flag_names[$i]}"
      raw="\${flag_values[$i]}"
      if [[ "$force_string" == "1" ]]; then
        ftype="string"
      else
        ftype="$(jq -r --arg k "$name" '
          (.properties[$k].type // "") |
          if type == "array" then
            (if index("string") != null then "string" else (.[0] // "") end)
          else . end
        ' <<<"$schema_json")"
      fi
      if [[ "$ftype" == "string" ]]; then
        obj="$(jq -c --arg k "$name" --arg v "$raw" '. + {($k): $v}' <<<"$obj")"
      elif [[ "$ftype" == "number" || "$ftype" == "integer" || "$ftype" == "boolean" || "$ftype" == "array" || "$ftype" == "object" || "$ftype" == "null" ]]; then
        if ! obj="$(jq -c --arg k "$name" --argjson v "$raw" '. + {($k): $v}' <<<"$obj" 2>/dev/null)"; then
          echo "mcpfs: --$name expects JSON $ftype, got: $raw" >&2
          exit 2
        fi
      else
        if [[ -n "$raw" ]] && jq -e . >/dev/null 2>&1 <<<"$raw"; then
          obj="$(jq -c --arg k "$name" --argjson v "$raw" '. + {($k): $v}' <<<"$obj")"
        else
          obj="$(jq -c --arg k "$name" --arg v "$raw" '. + {($k): $v}' <<<"$obj")"
        fi
      fi
    done
    printf '%s' "$obj"
    return 0
  fi

  if [[ \${#positional[@]} -eq 1 ]]; then
    if [[ "\${positional[0]}" == "-" ]]; then
      jq -c .
      return 0
    fi
    jq -c . <<<"\${positional[0]}"
    return 0
  elif [[ \${#positional[@]} -gt 1 ]]; then
    echo "mcpfs: expected at most one JSON argument or --name value flags" >&2
    exit 2
  fi

  if [[ ! -t 0 ]]; then
    local stdin_data
    stdin_data="$(cat)"
    if [[ -n "$stdin_data" ]]; then
      jq -c . <<<"$stdin_data"
      return 0
    fi
  fi

  printf '{}'
}

GATEWAY_URL="\${MCPFS_GATEWAY_URL:-$(tr -d '\\r\\n' < "$ROOT/.mcpfs/gateway")}"
GATEWAY_URL="\${GATEWAY_URL%/}"
BUNDLE="$(tr -d '\\r\\n' < "$ROOT/.mcpfs/bundle")"
BUNDLE_ENC="$(jq -rn --arg b "$BUNDLE" '$b | @uri')"
TOKEN="$(resolve_token)"

emit_json_file() {
  local expr="$1"
  local file="$2"
  if [[ $pretty -eq 1 ]]; then
    jq "$expr" "$file"
  else
    jq -c "$expr" "$file"
  fi
}

case "$KIND" in
  tool)
    SCHEMA_JSON="$(jq -c --arg s "$SERVER" --arg t "$TARGET" '
      (.servers[] | select(.name == $s) | .tools[] | select(.name == $t) | .inputSchema) // {}
    ' "$ROOT/mcpfs.json")"
    ARGS_JSON="$(build_args_json "$SCHEMA_JSON" 0)"
    PAYLOAD="$(jq -nc --arg s "$SERVER" --arg t "$TARGET" --argjson a "$ARGS_JSON" '{server:$s, tool:$t, arguments:$a}')"
    TMP_BODY="$(mktemp)"
    HTTP_CODE="$(curl -sS -o "$TMP_BODY" -w '%{http_code}' \\
      -X POST "$GATEWAY_URL/gw/$BUNDLE_ENC/tools/call" \\
      -H "Authorization: Bearer $TOKEN" \\
      -H "Content-Type: application/json" \\
      --data "$PAYLOAD")"
    if [[ "$HTTP_CODE" -lt 200 || "$HTTP_CODE" -ge 300 ]]; then
      cat "$TMP_BODY" >&2
      exit 1
    fi
    IS_ERR="$(jq -r '.isError // false' "$TMP_BODY")"
    if [[ "$IS_ERR" == "true" ]]; then
      cat "$TMP_BODY" >&2
      exit 1
    fi
    HAS_STRUCTURED="$(jq -r 'if .structuredContent != null then "true" else "false" end' "$TMP_BODY")"
    if [[ "$HAS_STRUCTURED" == "true" ]]; then
      emit_json_file '.structuredContent' "$TMP_BODY"
      exit 0
    fi
    SINGLE_TEXT="$(jq -r 'if (.content | type == "array" and length == 1 and .[0].type == "text" and (.[0] | has("annotations") | not)) then "yes" else "no" end' "$TMP_BODY")"
    if [[ "$SINGLE_TEXT" == "yes" ]]; then
      jq -r '.content[0].text' "$TMP_BODY"
    else
      emit_json_file '.content' "$TMP_BODY"
    fi
    ;;

  resource|resource-template)
    URI="$TARGET"
    if [[ "$KIND" == "resource-template" ]]; then
      ARGS_JSON="$(build_args_json '{"type":"object","properties":{}}' 1)"
      URI="$(jq -rn --arg tpl "$TARGET" --argjson args "$ARGS_JSON" '
        $tpl | gsub("\\\\{(?<k>[A-Za-z0-9_.-]+)\\\\}";
          .k as $k |
          if ($args | has($k)) then ($args[$k] | tostring | @uri)
          else error("missing required template parameter: " + $k)
          end
        )
      ')"
    fi
    PAYLOAD="$(jq -nc --arg s "$SERVER" --arg u "$URI" '{server:$s, uri:$u}')"
    TMP_BODY="$(mktemp)"
    HTTP_CODE="$(curl -sS -o "$TMP_BODY" -w '%{http_code}' \\
      -X POST "$GATEWAY_URL/gw/$BUNDLE_ENC/resources/read" \\
      -H "Authorization: Bearer $TOKEN" \\
      -H "Content-Type: application/json" \\
      --data "$PAYLOAD")"
    if [[ "$HTTP_CODE" -lt 200 || "$HTTP_CODE" -ge 300 ]]; then
      cat "$TMP_BODY" >&2
      exit 1
    fi
    COUNT="$(jq -r '.contents | length' "$TMP_BODY")"
    if [[ "$COUNT" == "1" ]]; then
      HAS_TEXT="$(jq -r '.contents[0].text | type == "string"' "$TMP_BODY")"
      HAS_BLOB="$(jq -r '.contents[0].blob | type == "string"' "$TMP_BODY")"
      if [[ "$HAS_TEXT" == "true" ]]; then
        jq -r '.contents[0].text' "$TMP_BODY"
      elif [[ "$HAS_BLOB" == "true" ]]; then
        jq -r '.contents[0].blob' "$TMP_BODY" | decode_base64
      else
        emit_json_file '.contents[0]' "$TMP_BODY"
      fi
    else
      emit_json_file '.contents' "$TMP_BODY"
    fi
    ;;

  *)
    echo "mcpfs: unknown invocation kind: $KIND" >&2
    exit 2
    ;;
esac
`;
}

function renderReadme(
  bundle: string,
  gatewayBase: string,
  servers: readonly DiscoveredServer[],
  entries: readonly IndexEntry[],
): string {
  const serverList = servers.map((s) => `- **${s.name}** (\`${s.url}\`)`).join("\n");
  const sampleTool = entries.find((e) => e.kind === "tool")?.path ?? "tools/<name>";
  return `# mcpfs bundle: ${bundle}

Materialized from remote MCP servers into Cloudflare Artifacts.

- **Gateway:** \`${gatewayBase}\`
- **Auth:** Never stored in Git. Set \`export MCPFS_TOKEN=...\` (or save to \`~/.config/mcpfs/tokens/${bundle}\`).

## Upstream servers

${serverList}

## Quick usage

\`\`\`bash
# Search tools, resources, and skills offline
./search <query>

# Inspect a tool schema offline (zero network calls)
cat ${sampleTool}
./${sampleTool} --help

# Invoke a tool through the Cloudflare MCP gateway
export MCPFS_TOKEN="<your-gateway-token>"
./${sampleTool} --pretty ...
\`\`\`
`;
}

function sanitizeTsv(value: string): string {
  return stripNul(value).replace(/[\t\r\n]+/g, " ").trim();
}
