import { describe, expect, it } from "vitest";
import {
  buildInternalSyncStreamRequest,
  computeToolDiff,
  createSyncNdjsonResponse,
  parseInternalSyncStreamRequest,
} from "../../src/account/mcp/sync-stream.js";
import { HttpError, type SyncRecord, type SyncStreamEvent } from "../../src/types.js";

describe("sync NDJSON streaming helpers", () => {
  it("computes exact tool additions and removals across sync runs", () => {
    const first = computeToolDiff(undefined, [
      { name: "list_issues" },
      { name: "create_issue" },
    ]);
    expect(first).toEqual({ tools: 2, added: 2, removed: 0 });

    const unchanged = computeToolDiff(new Set(["list_issues", "create_issue"]), [
      { name: "list_issues" },
      { name: "create_issue" },
    ]);
    expect(unchanged).toEqual({ tools: 2, added: 0, removed: 0 });

    const updated = computeToolDiff(new Set(["list_issues", "create_issue"]), [
      { name: "list_issues" },
      { name: "update_issue" },
      { name: "delete_issue" },
    ]);
    expect(updated).toEqual({ tools: 3, added: 2, removed: 1 });
  });

  it("roundtrips internal sync stream request without hardcoded URLs", async () => {
    const req = buildInternalSyncStreamRequest({
      userId: "leostera",
      selfOrigin: "https://leostera.mcpfs.xyz",
    });
    expect(new URL(req.url).pathname).toBe("/_internal/sync-stream");
    const parsed = await parseInternalSyncStreamRequest(req);
    expect(parsed).toEqual({
      userId: "leostera",
      selfOrigin: "https://leostera.mcpfs.xyz",
    });
  });

  it("streams NDJSON start, per-server outcomes, projecting, and done in order", async () => {
    const record: SyncRecord = {
      repo: "u-leostera-servers",
      remote: "https://example.invalid/repo.git",
      commit: "abc1234",
      configVersion: 3,
      changed: true,
      syncedAt: "2026-12-14T00:00:00.000Z",
      summary: { servers: 1, tools: 4, files: 6 },
      servers: [
        { server: "linear", url: "https://mcp.linear.app/mcp", status: "ok", tools: 4, added: 3, removed: 0 },
        {
          server: "cloudbuild",
          url: "https://cloudbuild.example/mcp",
          status: "error",
          error: "This MCP server is protected by Cloudflare Access",
          errorCode: "cloudflare_access_required",
        },
      ],
      failedServers: [
        {
          server: "cloudbuild",
          url: "https://cloudbuild.example/mcp",
          error: "This MCP server is protected by Cloudflare Access",
          errorCode: "cloudflare_access_required",
          status: "error",
        },
      ],
    };

    const res = createSyncNdjsonResponse(async (emit) => {
      emit({
        type: "start",
        servers: [
          { name: "cloudbuild", url: "https://cloudbuild.example/mcp", kind: "mcp" },
          { name: "linear", url: "https://mcp.linear.app/mcp", kind: "mcp" },
        ],
      });
      emit({
        type: "server",
        outcome: {
          server: "linear",
          url: "https://mcp.linear.app/mcp",
          status: "ok",
          tools: 4,
          added: 3,
          removed: 0,
        },
      });
      emit({
        type: "server",
        outcome: {
          server: "cloudbuild",
          url: "https://cloudbuild.example/mcp",
          status: "error",
          error: "This MCP server is protected by Cloudflare Access",
          errorCode: "cloudflare_access_required",
        },
      });
      emit({ type: "projecting" });
      return record;
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/x-ndjson");
    const lines = (await res.text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as SyncStreamEvent);

    expect(lines.map((e) => e.type)).toEqual(["start", "server", "server", "projecting", "done"]);
    const done = lines[4];
    expect(done?.type).toBe("done");
    if (done?.type === "done") {
      expect(done.result.servers).toHaveLength(2);
      expect(done.result.failedServers).toHaveLength(1);
    }
  });

  it("emits structured error event when sync throws HttpError", async () => {
    const res = createSyncNdjsonResponse(async () => {
      throw new HttpError(409, "Configuration changed", undefined, "sync_conflict");
    });
    const lines = (await res.text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as SyncStreamEvent);
    expect(lines).toEqual([
      { type: "error", error: "Configuration changed", errorCode: "sync_conflict" },
    ]);
  });
});
