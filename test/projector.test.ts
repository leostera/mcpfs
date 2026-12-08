import { describe, expect, it } from "vitest";
import { projectBundle, uriToRelativePath } from "../src/projector";
import type { DiscoveredServer } from "../src/types";

const decoder = new TextDecoder();
const encoder = new TextEncoder();

describe("uriToRelativePath", () => {
  it("maps hierarchical URIs and shell-friendly template segments", () => {
    expect(uriToRelativePath("docs://welcome")).toBe("docs/welcome");
    expect(uriToRelativePath("records://team/{id}")).toBe("records/team/:id");
    expect(uriToRelativePath("skill://triage/SKILL.md")).toBe("skill/triage/SKILL.md");
    expect(uriToRelativePath("https://example.com/a/b?q=1#top")).toBe(
      "https/example.com/a/b~suffix-%3Fq%3D1%23top",
    );
  });
});

describe("projectBundle", () => {
  it("projects tools, static/dynamic resources, templates, skills, and resolves multi-server collisions", () => {
    const servers: DiscoveredServer[] = [
      {
        name: "alpha",
        url: "https://alpha.example/mcp",
        tools: [
          {
            name: "search",
            description: "Alpha search",
            inputSchema: { type: "object", properties: { q: { type: "string" } } },
          },
          {
            name: "alpha_only",
            description: "Only on alpha",
            inputSchema: { type: "object", properties: {} },
          },
        ],
        resources: [
          {
            resource: { uri: "docs://guide", name: "guide", mimeType: "text/markdown" },
            mode: "static",
            content: encoder.encode("# Guide\n"),
          },
          {
            resource: { uri: "records://live", name: "live", mimeType: "application/json" },
            mode: "dynamic",
          },
          {
            resource: {
              uri: "skill://triage/SKILL.md",
              name: "triage",
              description: "Triage runbook",
              mimeType: "text/markdown",
            },
            mode: "static",
            content: encoder.encode("# Triage\n"),
          },
        ],
        resourceTemplates: [
          {
            uriTemplate: "records://team/{id}",
            name: "team",
            description: "Team by ID",
            mimeType: "application/json",
          },
        ],
      },
      {
        name: "beta",
        url: "https://beta.example/mcp",
        tools: [
          {
            name: "search",
            description: "Beta search",
            inputSchema: { type: "object", properties: { q: { type: "string" } } },
          },
        ],
        resources: [],
        resourceTemplates: [],
      },
    ];

    const result = projectBundle({
      bundle: "team-a",
      gatewayUrl: "https://mcpfs.example.com/",
      servers,
    });

    const byPath = new Map(result.files.map((f) => [f.path, f]));

    // Colliding tool is prefixed in merged view; unique tool keeps plain name
    expect(byPath.get("tools/alpha:search")?.executable).toBe(true);
    expect(byPath.get("tools/beta:search")?.executable).toBe(true);
    expect(byPath.get("tools/alpha_only")?.executable).toBe(true);

    // Per-server namespaces exist for multi-server bundles
    expect(byPath.get("alpha/tools/search")?.executable).toBe(true);
    expect(byPath.get("beta/tools/search")?.executable).toBe(true);

    // Static resource is 0644 plain bytes; dynamic resource & template are 0755 sentinels
    const staticGuide = byPath.get("resources/docs/guide");
    expect(staticGuide).toBeDefined();
    expect(staticGuide?.executable).toBe(false);
    expect(decoder.decode(staticGuide?.content)).toBe("# Guide\n");

    const dynamicLive = byPath.get("resources/records/live");
    expect(dynamicLive).toBeDefined();
    expect(dynamicLive?.executable).toBe(true);
    expect(decoder.decode(dynamicLive?.content)).toContain("# mcpfs-sentinel: resource");

    const tplSentinel = byPath.get("resources/records/team/:id");
    expect(tplSentinel).toBeDefined();
    expect(tplSentinel?.executable).toBe(true);
    expect(decoder.decode(tplSentinel?.content)).toContain("# uriTemplate: records://team/{id}");

    // Skill materialized as non-executable file under skills/
    const skill = byPath.get("skills/triage/SKILL.md");
    expect(skill).toBeDefined();
    expect(skill?.executable).toBe(false);
    expect(decoder.decode(skill?.content)).toBe("# Triage\n");

    // Offline search & helper are executable
    expect(byPath.get("search")?.executable).toBe(true);
    expect(byPath.get(".mcpfs/call")?.executable).toBe(true);
    expect(decoder.decode(byPath.get(".mcpfs/gateway")?.content)).toBe("https://mcpfs.example.com\n");
  });
});
