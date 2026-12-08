import { isRecord, type McpResource, type McpResourceTemplate, type McpTool } from "./types";

let clockCounter = 0;

const EXPECTED_SECRET = "fixture-upstream-secret-do-not-leak";

const TEAMS: Record<string, { id: string; name: string; oncall: string; tier: string }> = {
  "42": { id: "42", name: "Artifacts Core", oncall: "leo@example.com", tier: "p0" },
  "7": { id: "7", name: "Workers Runtime", oncall: "ada@example.com", tier: "p0" },
};

const SKILL_MD = `---
name: incident-triage
description: Triage an incident using team lookup and status tools.
---

# Incident Triage Skill

1. Check live cluster status via \`./resources/records/status\`.
2. Look up the owning team via \`./resources/records/team/:id --id 42\`.
3. Use \`./tools/add_numbers\` or \`./tools/echo\` to verify gateway execution.
`;

const SKILL_CHECKLIST = `# Triage Checklist

- [ ] Confirm blast radius
- [ ] Page on-call from team record
- [ ] Capture commit SHA of active mcpfs bundle
`;

const STATIC_WELCOME = `# Demo MCP Server

This resource is snapshotted statically into Git (mode 0644).
Reading it with \`cat\` is completely offline.
`;

function getTools(version: string): McpTool[] {
  return [
    {
      name: "echo",
      description:
        version === "2"
          ? "Echo a message back with optional uppercase formatting (v2)."
          : "Echo a message back from the upstream MCP server.",
      inputSchema: {
        type: "object",
        properties: {
          message: { type: "string", description: "Message to echo back" },
          ...(version === "2"
            ? { uppercase: { type: "boolean", description: "Return message in UPPERCASE" } }
            : {}),
        },
        required: ["message"],
      },
    },
    {
      name: "add_numbers",
      description: "Add two numbers and return structured JSON output.",
      inputSchema: {
        type: "object",
        properties: {
          a: { type: "number", description: "First addend" },
          b: { type: "number", description: "Second addend" },
        },
        required: ["a", "b"],
      },
    },
  ];
}

const RESOURCES: McpResource[] = [
  {
    uri: "docs://welcome",
    name: "welcome",
    description: "Static welcome guide (intended to be snapshotted into Git).",
    mimeType: "text/markdown",
  },
  {
    uri: "records://status",
    name: "live_status",
    description: "Live cluster status counter (dynamic sentinel; every call returns fresh state).",
    mimeType: "application/json",
  },
  {
    uri: "skill://incident-triage/SKILL.md",
    name: "incident-triage",
    description: "Triage an incident using team lookup and status tools.",
    mimeType: "text/markdown",
  },
  {
    uri: "skill://incident-triage/references/checklist.md",
    name: "checklist",
    description: "Incident triage checklist reference.",
    mimeType: "text/markdown",
  },
];

const TEMPLATES: McpResourceTemplate[] = [
  {
    uriTemplate: "records://team/{id}",
    name: "team_record",
    description: "Fetch a live team record by team ID (try --id 42 or --id 7).",
    mimeType: "application/json",
  },
];

/**
 * Built-in Streamable HTTP MCP server for local testing of tools, static
 * resources, dynamic resource sentinels, URI templates, skills, upstream
 * auth isolation, and schema-diff commits (?v=2).
 */
export async function handleFixtureMcp(request: Request): Promise<Response> {
  if (request.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405 });
  }

  const url = new URL(request.url);
  const version = url.searchParams.get("v") ?? "1";
  const requireAuth = url.searchParams.get("auth") === "required";

  if (requireAuth) {
    const auth = request.headers.get("Authorization");
    if (auth !== `Bearer ${EXPECTED_SECRET}`) {
      return Response.json(
        { jsonrpc: "2.0", id: null, error: { code: -32001, message: "Unauthorized upstream call" } },
        { status: 401 },
      );
    }
  }

  const rawBody: unknown = await request.json();
  const body = isRecord(rawBody) ? rawBody : {};
  const id = typeof body.id === "string" || typeof body.id === "number" ? body.id : null;
  const method = typeof body.method === "string" ? body.method : "";
  const params = isRecord(body.params) ? body.params : {};

  if (method === "notifications/initialized") {
    return new Response(null, { status: 202 });
  }

  const ok = (result: unknown) =>
    Response.json(
      { jsonrpc: "2.0", id, result },
      { headers: { "Mcp-Session-Id": "fixture-session-1" } },
    );

  const err = (code: number, message: string) =>
    Response.json({ jsonrpc: "2.0", id, error: { code, message } });

  switch (method) {
    case "initialize":
      return ok({
        protocolVersion: "2025-03-26",
        capabilities: {
          tools: { listChanged: false },
          resources: { subscribe: false, listChanged: false },
        },
        serverInfo: { name: "mcpfs-fixture", version },
      });

    case "tools/list":
      return ok({ tools: getTools(version) });

    case "resources/list":
      return ok({ resources: RESOURCES });

    case "resources/templates/list":
      return ok({ resourceTemplates: TEMPLATES });

    case "resources/read": {
      const uri = typeof params.uri === "string" ? params.uri : "";
      if (uri === "docs://welcome") {
        return ok({ contents: [{ uri, mimeType: "text/markdown", text: STATIC_WELCOME }] });
      }
      if (uri === "records://status") {
        clockCounter++;
        const payload = JSON.stringify(
          { status: "ok", ticks: clockCounter, now: new Date().toISOString(), version },
          null,
          2,
        );
        return ok({ contents: [{ uri, mimeType: "application/json", text: payload }] });
      }
      if (uri === "skill://incident-triage/SKILL.md") {
        return ok({ contents: [{ uri, mimeType: "text/markdown", text: SKILL_MD }] });
      }
      if (uri === "skill://incident-triage/references/checklist.md") {
        return ok({ contents: [{ uri, mimeType: "text/markdown", text: SKILL_CHECKLIST }] });
      }
      const teamMatch = /^records:\/\/team\/([^/]+)$/.exec(uri);
      const rawTeamId = teamMatch?.[1];
      if (rawTeamId) {
        let teamId: string;
        try {
          teamId = decodeURIComponent(rawTeamId);
        } catch {
          return err(-32602, `Invalid percent-encoding in team URI: ${uri}`);
        }
        const record = TEAMS[teamId];
        if (!record) {
          return err(-32002, `Team not found: ${teamId}`);
        }
        return ok({
          contents: [
            {
              uri,
              mimeType: "application/json",
              text: JSON.stringify({ ...record, fetchedAt: new Date().toISOString() }, null, 2),
            },
          ],
        });
      }
      return err(-32002, `Resource not found: ${uri}`);
    }

    case "tools/call": {
      const toolName = typeof params.name === "string" ? params.name : "";
      const args = isRecord(params.arguments) ? params.arguments : {};
      if (toolName === "echo") {
        const msg = typeof args.message === "string" ? args.message : String(args.message ?? "");
        const formatted = args.uppercase === true ? msg.toUpperCase() : msg;
        return ok({
          content: [{ type: "text", text: `fixture(v${version}): ${formatted}` }],
        });
      }
      if (toolName === "add_numbers") {
        const a = Number(args.a);
        const b = Number(args.b);
        if (Number.isNaN(a) || Number.isNaN(b)) {
          return ok({
            isError: true,
            content: [{ type: "text", text: "a and b must be numbers" }],
          });
        }
        return ok({
          content: [{ type: "text", text: String(a + b) }],
          structuredContent: { a, b, sum: a + b },
        });
      }
      return err(-32602, `Unknown tool: ${toolName}`);
    }

    default:
      return err(-32601, `Method not found: ${method}`);
  }
}

export const FIXTURE_UPSTREAM_SECRET = EXPECTED_SECRET;
