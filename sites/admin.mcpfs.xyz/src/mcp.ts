import { z } from "zod";
import { ANALYTICS_DATASET_FQN, BUILTIN_PRESET_QUERIES, parseTimeWindow } from "./analytics.ts";
import type { AdminMcpResourceInfo, AdminMcpToolInfo, AdminStub, WaitlistStub } from "./types.ts";

export const ADMIN_MCP_PROTOCOL_VERSION = "2025-03-26";
export const ADMIN_MCP_SERVER_INFO = {
  name: "mcpfs-admin",
  version: "0.11.0",
} as const;

interface JsonRpcRequest {
  readonly jsonrpc?: string;
  readonly id?: string | number | null;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
}

interface McpToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

const OverviewArgsSchema = z.object({
  window: z.enum(["1h", "24h", "7d", "30d", "90d"]).optional(),
  forceRefresh: z.boolean().optional(),
});

const ListLeadsArgsSchema = z.object({
  status: z.enum(["admitted", "waitlisted"]).optional(),
  limit: z.number().int().min(1).max(500).optional(),
  query: z.string().trim().max(120).optional(),
});

const AdmitArgsSchema = z.object({
  emails: z.array(z.string().trim().email()).min(1).max(100),
});

const DeleteLeadArgsSchema = z.object({
  email: z.string().trim().email(),
});

const SqlArgsSchema = z.object({
  sql: z.string().trim().min(1).max(4000),
});

const SaveQueryArgsSchema = z.object({
  name: z.string().trim().min(1).max(80),
  sql: z.string().trim().min(1).max(4000),
});

const DeleteQueryArgsSchema = z.object({
  id: z.string().trim().min(1).max(120),
});

export const ADMIN_MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: "admin_overview",
    description:
      "Return the live analytics dashboard (events, funnel, timeseries, top tools, pages, features, guards) plus KeystoneDB waitlist counts and shard telemetry.",
    inputSchema: {
      type: "object",
      properties: {
        window: {
          type: "string",
          enum: ["1h", "24h", "7d", "30d", "90d"],
          description: "Lookback window (default: 24h)",
        },
        forceRefresh: {
          type: "boolean",
          description: "Bypass the 60s dashboard cache",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "waitlist_stats",
    description:
      "Return KeystoneDB waitlist counts (totalAdmitted, totalWaitlisted, currentHourAdmitted, currentHourBucket) and live shard metrics.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "waitlist_list",
    description:
      "List admitted users and waitlisted leads from KeystoneDB, optionally filtered by status or substring search on email/username.",
    inputSchema: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: ["admitted", "waitlisted"],
          description: "Filter by lead status",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 500,
          description: "Max rows to return (default: 100)",
        },
        query: {
          type: "string",
          description: "Case-insensitive substring filter over email or desiredUsername",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "waitlist_admit",
    description: "Admit one or more email addresses from the waitlist (up to 100 at once).",
    inputSchema: {
      type: "object",
      properties: {
        emails: {
          type: "array",
          items: { type: "string", format: "email" },
          minItems: 1,
          maxItems: 100,
          description: "Email addresses to admit",
        },
      },
      required: ["emails"],
      additionalProperties: false,
    },
  },
  {
    name: "waitlist_delete",
    description: "Delete a waitlist or admitted lead record by email (GDPR erasure).",
    inputSchema: {
      type: "object",
      properties: {
        email: {
          type: "string",
          format: "email",
          description: "Email address to remove",
        },
      },
      required: ["email"],
      additionalProperties: false,
    },
  },
  {
    name: "analytics_query",
    description: `Run a validated read-only SQL SELECT against ${ANALYTICS_DATASET_FQN}. Never stores or exposes PII; use raw blob/double columns in GROUP BY / ORDER BY.`,
    inputSchema: {
      type: "object",
      properties: {
        sql: {
          type: "string",
          description: `Read-only SELECT query targeting ${ANALYTICS_DATASET_FQN} or mcpfs_events`,
        },
      },
      required: ["sql"],
      additionalProperties: false,
    },
  },
  {
    name: "saved_queries_list",
    description: "List built-in preset and custom saved Analytics SQL queries.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "saved_queries_save",
    description: "Save a validated read-only Analytics SQL query for reuse.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Short display name (max 80 chars)" },
        sql: { type: "string", description: "Read-only SELECT query" },
      },
      required: ["name", "sql"],
      additionalProperties: false,
    },
  },
  {
    name: "saved_queries_delete",
    description: "Delete a custom saved Analytics SQL query by id.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Saved query id (cannot delete built-in presets)" },
      },
      required: ["id"],
      additionalProperties: false,
    },
  },
];

export const ADMIN_MCP_RESOURCES: readonly AdminMcpResourceInfo[] = [
  {
    uri: "mcpfs-admin://overview/24h",
    name: "24h Overview",
    description: "Live 24-hour analytics dashboard and KeystoneDB waitlist summary.",
    mimeType: "application/json",
  },
  {
    uri: "mcpfs-admin://waitlist/stats",
    name: "Waitlist Stats",
    description: "Current waitlist counts and KeystoneDB shard metrics.",
    mimeType: "application/json",
  },
  {
    uri: "mcpfs-admin://analytics/schema",
    name: "Analytics SQL Schema",
    description: "Column mapping and example queries for events.analyticsEngine.mcpfs_events.",
    mimeType: "application/json",
  },
];

export function listAdminMcpToolSummaries(): readonly AdminMcpToolInfo[] {
  return ADMIN_MCP_TOOLS.map((tool) => ({
    name: tool.name,
    description: tool.description,
  }));
}

function rpcResult(id: string | number | null, result: unknown): Response {
  return Response.json({ jsonrpc: "2.0", id, result });
}

function rpcError(
  id: string | number | null,
  code: number,
  message: string,
  status = 200,
): Response {
  return Response.json({ jsonrpc: "2.0", id, error: { code, message } }, { status });
}

function toolSuccess(payload: unknown): {
  readonly content: ReadonlyArray<{ readonly type: "text"; readonly text: string }>;
  readonly structuredContent: unknown;
} {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
  };
}

function toolFailure(message: string): {
  readonly isError: true;
  readonly content: ReadonlyArray<{ readonly type: "text"; readonly text: string }>;
} {
  return {
    isError: true,
    content: [{ type: "text", text: message }],
  };
}

function buildAnalyticsSchemaDoc(): Record<string, unknown> {
  return {
    dataset: ANALYTICS_DATASET_FQN,
    shortAlias: "mcpfs_events",
    columns: {
      timestamp: "DateTime event timestamp (use NOW() - INTERVAL '24' HOUR)",
      blob1: "event name (site_view, app_page_view, tool_call, run_code, signup_attempt, ...)",
      blob2: "surface / page path / MCP server name",
      blob3: "tool name / feature / sub-action",
      blob4: "source / transport (web, cli, mcp, http)",
      blob5: "status / outcome (ok, error, admitted, waitlisted, ...)",
      blob6: "error code or guard reason",
      double1: "event count (SUM(double1))",
      double2: "duration in milliseconds (AVG(double2))",
    },
    notes: [
      "Always use raw column names (blob1..blob6) in GROUP BY and ORDER BY; aliases in GROUP BY/ORDER BY return 422.",
      "Dataset contains zero PII, zero prompts, zero tool payloads, and zero file contents.",
    ],
    presets: BUILTIN_PRESET_QUERIES,
  };
}

async function callAdminTool(params: {
  readonly name: string;
  readonly args: unknown;
  readonly admin: AdminStub;
  readonly waitlist: WaitlistStub | null;
}): Promise<unknown> {
  const { name, args, admin, waitlist } = params;
  const rawArgs = typeof args === "object" && args !== null ? args : {};

  switch (name) {
    case "admin_overview": {
      const parsed = OverviewArgsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return toolFailure(`Invalid arguments: ${parsed.error.message}`);
      }
      const window = parseTimeWindow(parsed.data.window);
      const [analytics, waitlistRes] = await Promise.all([
        admin.getDashboard(window, { forceRefresh: parsed.data.forceRefresh === true }),
        waitlist
          ? waitlist.getStats()
          : Promise.resolve({
              ok: false as const,
              status: 503,
              error: "KeystoneDB Waitlist is not bound",
            }),
      ]);
      return toolSuccess({
        analytics,
        waitlist: waitlistRes.ok ? waitlistRes.value : null,
        waitlistError: waitlistRes.ok ? null : waitlistRes.error,
      });
    }

    case "waitlist_stats": {
      if (!waitlist) return toolFailure("KeystoneDB Waitlist is not bound");
      const res = await waitlist.getStats();
      return res.ok ? toolSuccess(res.value) : toolFailure(res.error);
    }

    case "waitlist_list": {
      if (!waitlist) return toolFailure("KeystoneDB Waitlist is not bound");
      const parsed = ListLeadsArgsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return toolFailure(`Invalid arguments: ${parsed.error.message}`);
      }
      const res = await waitlist.listLeads({
        ...(parsed.data.status ? { status: parsed.data.status } : {}),
        limit: parsed.data.limit ?? 100,
      });
      if (!res.ok) return toolFailure(res.error);
      const needle = parsed.data.query?.toLowerCase() ?? "";
      const filtered = needle
        ? res.value.filter(
            (lead) =>
              lead.email.toLowerCase().includes(needle) ||
              (lead.desiredUsername ?? "").toLowerCase().includes(needle),
          )
        : res.value;
      return toolSuccess({ count: filtered.length, leads: filtered });
    }

    case "waitlist_admit": {
      if (!waitlist) return toolFailure("KeystoneDB Waitlist is not bound");
      const parsed = AdmitArgsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return toolFailure(`Invalid arguments: ${parsed.error.message}`);
      }
      const res = await waitlist.admitEmails(parsed.data.emails);
      return res.ok ? toolSuccess(res.value) : toolFailure(res.error);
    }

    case "waitlist_delete": {
      if (!waitlist) return toolFailure("KeystoneDB Waitlist is not bound");
      const parsed = DeleteLeadArgsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return toolFailure(`Invalid arguments: ${parsed.error.message}`);
      }
      const res = await waitlist.deleteLead(parsed.data.email);
      return res.ok ? toolSuccess(res.value) : toolFailure(res.error);
    }

    case "analytics_query": {
      const parsed = SqlArgsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return toolFailure(`Invalid arguments: ${parsed.error.message}`);
      }
      const res = await admin.runSql(parsed.data.sql);
      return res.ok ? toolSuccess(res.value) : toolFailure(res.error);
    }

    case "saved_queries_list": {
      const queries = await admin.listSavedQueries();
      return toolSuccess({ queries });
    }

    case "saved_queries_save": {
      const parsed = SaveQueryArgsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return toolFailure(`Invalid arguments: ${parsed.error.message}`);
      }
      const res = await admin.saveQuery(parsed.data.name, parsed.data.sql);
      return res.ok ? toolSuccess({ query: res.value }) : toolFailure(res.error);
    }

    case "saved_queries_delete": {
      const parsed = DeleteQueryArgsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return toolFailure(`Invalid arguments: ${parsed.error.message}`);
      }
      const res = await admin.deleteSavedQuery(parsed.data.id);
      return res.ok ? toolSuccess(res.value) : toolFailure(res.error);
    }

    default:
      return toolFailure(`Unknown tool: ${name}`);
  }
}

async function readAdminResource(params: {
  readonly uri: string;
  readonly admin: AdminStub;
  readonly waitlist: WaitlistStub | null;
}): Promise<
  | { readonly ok: true; readonly text: string; readonly mimeType: string }
  | { readonly ok: false; readonly error: string }
> {
  const { uri, admin, waitlist } = params;
  if (uri === "mcpfs-admin://overview/24h") {
    const [analytics, waitlistRes] = await Promise.all([
      admin.getDashboard("24h"),
      waitlist
        ? waitlist.getStats()
        : Promise.resolve({ ok: false as const, status: 503, error: "Waitlist unbound" }),
    ]);
    return {
      ok: true,
      mimeType: "application/json",
      text: JSON.stringify(
        {
          analytics,
          waitlist: waitlistRes.ok ? waitlistRes.value : null,
        },
        null,
        2,
      ),
    };
  }
  if (uri === "mcpfs-admin://waitlist/stats") {
    if (!waitlist) return { ok: false, error: "KeystoneDB Waitlist is not bound" };
    const res = await waitlist.getStats();
    if (!res.ok) return { ok: false, error: res.error };
    return { ok: true, mimeType: "application/json", text: JSON.stringify(res.value, null, 2) };
  }
  if (uri === "mcpfs-admin://analytics/schema") {
    return {
      ok: true,
      mimeType: "application/json",
      text: JSON.stringify(buildAnalyticsSchemaDoc(), null, 2),
    };
  }
  return { ok: false, error: `Unknown resource URI: ${uri}` };
}

export async function handleAdminMcpRequest(params: {
  readonly req: Request;
  readonly admin: AdminStub;
  readonly waitlist: WaitlistStub | null;
}): Promise<Response> {
  const { req, admin, waitlist } = params;

  if (req.method === "DELETE") {
    return new Response(null, { status: 204 });
  }
  if (req.method !== "POST") {
    return new Response("Method Not Allowed", {
      status: 405,
      headers: { Allow: "POST, DELETE" },
    });
  }

  let body: JsonRpcRequest;
  try {
    const raw: unknown = await req.json();
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return rpcError(null, -32600, "Invalid JSON-RPC request", 400);
    }
    body = Object.fromEntries(Object.entries(raw));
  } catch {
    return rpcError(null, -32700, "Parse error", 400);
  }

  const id =
    typeof body.id === "string" || typeof body.id === "number" || body.id === null
      ? body.id
      : undefined;
  const method = typeof body.method === "string" ? body.method : "";

  if (!method) {
    return rpcError(id ?? null, -32600, "Missing method", 400);
  }

  if (method === "notifications/initialized" || method.startsWith("notifications/")) {
    return new Response(null, { status: 202 });
  }

  const rpcId = id ?? null;
  const rpcParams =
    typeof body.params === "object" && body.params !== null && !Array.isArray(body.params)
      ? Object.fromEntries(Object.entries(body.params))
      : {};

  switch (method) {
    case "initialize":
      return rpcResult(rpcId, {
        protocolVersion: ADMIN_MCP_PROTOCOL_VERSION,
        capabilities: {
          tools: { listChanged: false },
          resources: { subscribe: false, listChanged: false },
        },
        serverInfo: ADMIN_MCP_SERVER_INFO,
      });

    case "ping":
      return rpcResult(rpcId, {});

    case "tools/list":
      return rpcResult(rpcId, { tools: ADMIN_MCP_TOOLS });

    case "tools/call": {
      const toolName = typeof rpcParams.name === "string" ? rpcParams.name : "";
      if (!toolName) {
        return rpcError(rpcId, -32602, "Missing tool name");
      }
      const result = await callAdminTool({
        name: toolName,
        args: rpcParams.arguments,
        admin,
        waitlist,
      });
      return rpcResult(rpcId, result);
    }

    case "resources/list":
      return rpcResult(rpcId, { resources: ADMIN_MCP_RESOURCES });

    case "resources/read": {
      const uri = typeof rpcParams.uri === "string" ? rpcParams.uri : "";
      if (!uri) {
        return rpcError(rpcId, -32602, "Missing resource uri");
      }
      const res = await readAdminResource({ uri, admin, waitlist });
      if (!res.ok) {
        return rpcError(rpcId, -32002, res.error);
      }
      return rpcResult(rpcId, {
        contents: [{ uri, mimeType: res.mimeType, text: res.text }],
      });
    }

    default:
      return rpcError(rpcId, -32601, `Method not found: ${method}`);
  }
}
