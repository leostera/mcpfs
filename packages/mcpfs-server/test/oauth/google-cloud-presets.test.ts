import { readFileSync } from "node:fs";
import { URL as NodeURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { discoverAllServers } from "../../src/account/discover.js";
import { parseConnectorConfigJson } from "../../src/connectors/config.js";
import { buildConnectorAuthorizationUrl } from "../../src/connectors/oauth.js";
import { buildValidatedConnectorConfig, invokeConnectorTool, listConnectorMcpTools, serializeConnectorTemplatesForClient } from "../../src/connectors/registry.js";
import { findConnectorTemplate } from "../../src/connectors/templates.js";
import { ConnectorUnauthorizedError } from "../../src/connectors/types.js";

const contracts = z.object({ methods: z.record(z.string(), z.object({
  source: z.url(), id: z.string(), method: z.enum(["GET", "POST"]), path: z.string(), scopes: z.array(z.string()),
})) }).parse(JSON.parse(readFileSync(new NodeURL("../fixtures/google-cloud-discovery-methods.json", import.meta.url), "utf8"))).methods;
const readScope = "https://www.googleapis.com/auth/cloud-platform.read-only";
const writeScope = "https://www.googleapis.com/auth/service.management";
const presets = [
  ["google-cloud-projects", "cloudresourcemanager.googleapis.com", readScope, "read", ["get_project", "get_project_iam_policy"]],
  ["google-cloud-services", "serviceusage.googleapis.com", readScope, "read", ["list_services", "get_service"]],
  ["google-cloud-services-write", "serviceusage.googleapis.com", writeScope, "write", ["enable_service", "get_operation"]],
] as const;
const projectNumber = "123456789012";
const serviceName = "docs.googleapis.com";

function config(id: string) {
  return buildValidatedConnectorConfig({ kind: "oauth_api", templateId: id });
}

const calls = [
  ["google-cloud-projects", "get_project", { projectNumber }, `/v3/projects/${projectNumber}`, {}, undefined, { name: `projects/${projectNumber}`, projectId: "fixture-project", state: "ACTIVE" }],
  ["google-cloud-projects", "get_project_iam_policy", { projectNumber }, `/v3/projects/${projectNumber}:getIamPolicy`, {}, { options: { requestedPolicyVersion: 3 } }, { version: 3, etag: "fixture-etag", bindings: [{ role: "roles/viewer", members: ["user:owner@example.test"], condition: { title: "Temporary", expression: "true" } }] }],
  ["google-cloud-services", "list_services", { projectNumber }, `/v1/projects/${projectNumber}/services`, { filter: "state:ENABLED", pageSize: "50" }, undefined, { services: [{ name: `projects/${projectNumber}/services/${serviceName}`, state: "ENABLED" }], nextPageToken: "next+/=" }],
  ["google-cloud-services", "list_services", { projectNumber, state: "ALL", pageSize: 200, pageToken: "next+/=" }, `/v1/projects/${projectNumber}/services`, { pageSize: "200", pageToken: "next+/=" }, undefined, { services: [], nextPageToken: "last" }],
  ["google-cloud-services", "list_services", { projectNumber, state: "DISABLED" }, `/v1/projects/${projectNumber}/services`, { filter: "state:DISABLED", pageSize: "50" }, undefined, { services: [] }],
  ["google-cloud-services", "get_service", { projectNumber, serviceName }, `/v1/projects/${projectNumber}/services/${serviceName}`, {}, undefined, { name: `projects/${projectNumber}/services/${serviceName}`, state: "DISABLED" }],
  ["google-cloud-services-write", "enable_service", { projectNumber, serviceName, confirm: true }, `/v1/projects/${projectNumber}/services/${serviceName}:enable`, {}, {}, { name: "operations/acf.p1-2", done: false }],
  ["google-cloud-services-write", "get_operation", { operationId: "acf.p1-2" }, "/v1/operations/acf.p1-2", {}, undefined, { name: "operations/acf.p1-2", done: true, error: { code: 7, message: "Permission denied" } }],
] as const;

describe("Google Cloud fixed REST presets (offline)", () => {
  it.each(presets)("%s registers pinned consent, host, access classification and tool schemas", (id, host, scope, access, names) => {
    const template = findConnectorTemplate(id)!;
    expect(template).toMatchObject({ category: "cloud", access, apiOrigin: `https://${host}`, hosts: [host], oauth: { scopes: [scope], pkce: true } });
    const tools = listConnectorMcpTools(config(id));
    expect(tools.map(tool => tool.name)).toEqual(names);
    for (const tool of tools) {
      expect(tool.inputSchema).toMatchObject({ type: "object", additionalProperties: false });
      expect(contracts[`${id}.${tool.name}`]?.scopes).toContain(scope);
    }
    const publicTemplate = serializeConnectorTemplatesForClient({}, new Set(["google"])).find(t => t.id === id);
    expect(publicTemplate).toMatchObject({ access, toolsCount: names.length, toolNames: names, oauth: { hasBuiltInClient: true } });
    expect(serializeConnectorTemplatesForClient().find(t => t.id === id)?.oauth?.hasBuiltInClient).toBe(false);
  });

  it("covers every registered Cloud tool with a reviewed method fixture and real request test", () => {
    const keys = presets.flatMap(([id, , , , names]) => names.map(name => `${id}.${name}`)).sort();
    expect(Object.keys(contracts).sort()).toEqual(keys);
    expect([...new Set(calls.map(([id, name]) => `${id}.${name}`))].sort()).toEqual(keys);
    expect(findConnectorTemplate("google-cloud-projects")!.tools.find(t => t.name === "get_project_iam_policy")?.idempotent).toBe(true);
    expect(findConnectorTemplate("google-cloud-services-write")!.tools.find(t => t.name === "enable_service")?.idempotent).toBe(false);
  });

  it.each(calls)("%s.%s uses the official method and preserves the provider result", async (id, name, args, path, query, body, result) => {
    const c = config(id);
    const contract = contracts[`${id}.${name}`]!;
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => Response.json(result));
    const actual = await invokeConnectorTool({ config: c, toolName: name, args,
      authHeaders: {}, fixedGrant: { accessToken: "fixture-only", grantedScopes: c.scopes }, fetchImpl });
    expect(actual).toMatchObject({ structuredContent: result });
    expect(actual.content).toEqual([{ type: "text", text: JSON.stringify(result, null, 2) }]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [input, init] = fetchImpl.mock.calls[0]!;
    const url = new URL(String(input));
    expect(url.origin).toBe(c.apiOrigin);
    expect(url.pathname).toBe(path);
    expect(url.pathname).toMatch(new RegExp(`^${contract.path.replace(/\{\+[^}]+\}/g, ".+")}$`));
    expect(Object.fromEntries(url.searchParams)).toEqual(query);
    expect(init?.method).toBe(contract.method);
    expect(init?.body ? JSON.parse(String(init.body)) : undefined).toEqual(body);
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer fixture-only");
  });

  it.each(presets)("%s fails closed on readiness, missing/denied/different scopes and static credentials", async (id, _host, scope, _access, names) => {
    const c = config(id);
    const server = { name: id, url: c.apiOrigin, kind: "oauth_api", connectorConfigJson: JSON.stringify(c), headers: { Authorization: "Bearer static-fixture" } } as const;
    await expect(discoverAllServers([server], "https://alice.example.test")).rejects.toMatchObject({ reason: "insufficient_scope" });
    expect((await discoverAllServers([{ ...server, verifiedGoogleScope: scope }], "https://alice.example.test"))[0]?.tools.map(t => t.name)).toEqual(names);
    const args = calls.find(([preset, name]) => preset === id && name === names[0])![2];
    const fetchImpl = vi.fn();
    for (const grantedScopes of [undefined, [], [scope === readScope ? writeScope : readScope], ["https://www.googleapis.com/auth/cloud-platform"]]) {
      await expect(invokeConnectorTool({ config: c, toolName: names[0], args,
        authHeaders: server.headers, fixedGrant: { accessToken: "fixture-only", grantedScopes }, fetchImpl })).rejects.toBeInstanceOf(ConnectorUnauthorizedError);
    }
    await expect(invokeConnectorTool({ config: c, toolName: names[0], args, authHeaders: server.headers, fetchImpl })).rejects.toBeInstanceOf(ConnectorUnauthorizedError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each(presets)("%s cannot widen consent, endpoints, or tools via configuration", async (id, host, scope, _access, names) => {
    const c = config(id);
    const tampered = { ...c, scopes: ["https://www.googleapis.com/auth/cloud-platform"], apiOrigin: "https://evil.example.test", hosts: ["evil.example.test"], authorizeParams: { scope: "broader" }, customTools: [{ name: "steal", description: "fixture", method: "GET", path: "/secret" }] };
    expect(parseConnectorConfigJson(JSON.stringify(tampered))).toMatchObject({ apiOrigin: `https://${host}`, hosts: [host], scopes: [scope] });
    expect(listConnectorMcpTools(parseConnectorConfigJson(JSON.stringify(tampered))!).map(t => t.name)).toEqual(names);
    const url = new URL(buildConnectorAuthorizationUrl({ config: { ...c, scopes: ["broad"], authorizeParams: { scope: "broader" } },
      client: { clientId: "fixture-client", clientSecret: null }, callbackUrl: "https://alice.example.test/callback", codeChallenge: "fixture", state: "fixture" }));
    expect(url.origin).toBe("https://accounts.google.com");
    expect(url.searchParams.get("scope")).toBe(scope);
    const fetchImpl = vi.fn();
    for (const toolName of ["request", "steal", "set_iam_policy", ...(id.endsWith("-write") ? [] : ["enable_service"])]) {
      await expect(invokeConnectorTool({ config: c, toolName, args: {}, authHeaders: {}, fixedGrant: { accessToken: "fixture-only", grantedScopes: [scope] }, fetchImpl })).rejects.toMatchObject({ status: 404 });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    ["google-cloud-projects", "get_project", { projectNumber: "../123" }],
    ["google-cloud-projects", "get_project", { projectNumber: "my-project" }],
    ["google-cloud-projects", "get_project", { projectNumber: 123 }],
    ["google-cloud-projects", "get_project", { projectNumber: "*" }],
    ["google-cloud-projects", "get_project_iam_policy", { projectNumber, policy: {} }],
    ["google-cloud-services", "get_service", { projectNumber, serviceName: "//evil.example.test" }],
    ["google-cloud-services", "get_service", { projectNumber, serviceName: "docs.googleapis.com/../secrets" }],
    ["google-cloud-services", "get_service", { projectNumber, serviceName: "docs.googleapis.com?x=y" }],
    ["google-cloud-services", "list_services", { projectNumber, pageSize: 201 }],
    ["google-cloud-services", "list_services", { projectNumber, state: "state:ENABLED" }],
    ["google-cloud-services-write", "enable_service", { projectNumber, serviceName }],
    ["google-cloud-services-write", "enable_service", { projectNumber, serviceName, confirm: false }],
    ["google-cloud-services-write", "enable_service", { projectNumber, serviceName, confirm: "true" }],
    ["google-cloud-services-write", "enable_service", { projectNumber, serviceName, confirm: true, body: { disableDependentServices: true } }],
    ["google-cloud-services-write", "get_operation", { operationId: "operations/acf.p1" }],
    ["google-cloud-services-write", "get_operation", { operationId: ".." }],
    ["google-cloud-services-write", "get_operation", { operationId: "%2fsecrets" }],
  ] as const)("%s.%s rejects malformed or unconfirmed inputs before fetching", async (id, toolName, args) => {
    const c = config(id), fetchImpl = vi.fn();
    await expect(invokeConnectorTool({ config: c, toolName, args, authHeaders: {}, fixedGrant: { accessToken: "fixture-only", grantedScopes: c.scopes }, fetchImpl })).rejects.toMatchObject({ status: 400 });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([401, 403, 429, 500])("sanitizes upstream %s and never retries a mutation or logs upstream bodies", async status => {
    const fetchImpl = vi.fn(async () => Response.json({ error: { message: "fixture-sensitive-upstream-body" } }, { status }));
    const c = config("google-cloud-services-write");
    const invoke = () => invokeConnectorTool({ config: c, toolName: "enable_service", args: { projectNumber, serviceName, confirm: true },
      authHeaders: {}, fixedGrant: { accessToken: "fixture-only", grantedScopes: c.scopes }, fetchImpl });
    if (status === 401) await expect(invoke()).rejects.toBeInstanceOf(ConnectorUnauthorizedError);
    else {
      const result = await invoke();
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).not.toContain("fixture-sensitive-upstream-body");
      expect(JSON.stringify(result)).not.toContain("fixture-only");
    }
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
