import { readFileSync } from "node:fs";
import { URL as NodeURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createConnectorApi } from "../../src/connectors/http.js";
import { CONNECTOR_TEMPLATES, findConnectorTemplate } from "../../src/connectors/templates.js";
import { connectorToolToMcpTool } from "../../src/connectors/types.js";

// Offline snapshot of the official method contracts, including source URLs and
// upstream revisions. Refresh deliberately; tests must not need credentials/network.
const discovery = z.record(z.string(), z.object({
  source: z.url(),
  revision: z.string(),
  tools: z.record(z.string(), z.object({
    method: z.enum(["GET", "POST", "PUT"]),
    path: z.string(),
    scopes: z.array(z.string()),
  })),
})).parse(JSON.parse(readFileSync(new NodeURL("../fixtures/google-discovery-methods.json", import.meta.url), "utf8")));
const methodContracts = Object.fromEntries(Object.values(discovery).flatMap(api => Object.entries(api.tools)));

const presets = [
  ["gmail", "gmail.googleapis.com", "gmail.readonly", "get_profile list_messages get_message list_labels"],
  ["google-calendar", "www.googleapis.com", "calendar.readonly", "list_calendars list_events"],
  ["google-drive", "www.googleapis.com", "drive.metadata.readonly", "list_files get_file_metadata"],
  ["google-docs", "docs.googleapis.com", "documents.readonly", "get_document"],
  ["google-sheets", "sheets.googleapis.com", "spreadsheets.readonly", "get_spreadsheet get_values"],
  ["google-people", "people.googleapis.com", "contacts.readonly", "list_contacts get_contact"],
  ["google-tasks", "tasks.googleapis.com", "tasks.readonly", "list_task_lists list_tasks"],
  ["youtube", "youtube.googleapis.com", "youtube.readonly", "list_playlists list_playlist_items search_videos"],
  ["gmail-send", "gmail.googleapis.com", "gmail.send", "send_message"],
  ["google-calendar-write", "www.googleapis.com", "calendar.events", "create_event"],
  ["google-drive-write", "www.googleapis.com", "drive.file", "create_folder"],
  ["google-docs-write", "docs.googleapis.com", "drive.file", "create_document"],
  ["google-sheets-write", "sheets.googleapis.com", "drive.file", "create_spreadsheet append_values update_values"],
  ["google-people-write", "people.googleapis.com", "contacts", "create_contact"],
  ["google-tasks-write", "tasks.googleapis.com", "tasks", "create_task"],
] as const;

function template(id: string) {
  const result = findConnectorTemplate(id);
  if (!result) throw new Error(`No ${id} preset`);
  return result;
}

// Exercise the real URL builder and serializer, with a local fetch implementation only.
async function request(preset: string, name: string, args: Record<string, unknown>) {
  const { apiOrigin, hosts, tools } = template(preset);
  const tool = tools.find(tool => tool.name === name);
  if (!tool) throw new Error(`No ${preset}.${name} tool`);
  const fetchImpl = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => Response.json({ result: "ok" }));
  const api = createConnectorApi({ config: { kind: "oauth_api", apiOrigin, hosts }, authHeaders: {}, fetchImpl });
  expect(await tool.run(api, args)).toEqual({ result: "ok" });
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  const [input, init] = fetchImpl.mock.calls[0]!;
  const url = new URL(String(input));
  const contract = methodContracts[`${preset}.${name}`];
  if (!contract) throw new Error(`Missing Discovery contract for ${preset}.${name}`);
  expect(contract.scopes).toContain(template(preset).oauth?.scopes[0]);
  expect(init?.method).toBe(contract.method);
  const pathPattern = contract.path.replace(/\{(\+?)[^}]+\}/g, (_match: string, reserved: string) => reserved ? ".+" : "[^/]+");
  expect(url.pathname).toMatch(new RegExp(`^${pathPattern}$`));
  expect(url.origin).toBe(apiOrigin);
  return { path: url.pathname, query: url.searchParams, method: init?.method, body: init?.body ? JSON.parse(String(init.body)) : undefined };
}

describe("first-party Google presets", () => {
  it("registers the complete Google catalogue once", () => {
    const google = CONNECTOR_TEMPLATES.filter(t => t.oauth?.envClientIdKey === "OAUTH_GOOGLE_CLIENT_ID");
    // Cloud contracts are covered independently in google-cloud-presets.test.ts.
    expect(google.map(t => t.id).sort()).toEqual([
      ...presets.map(([id]) => id), "google-cloud-projects", "google-cloud-services", "google-cloud-services-write",
    ].sort());
  });

  it.each(presets)("%s has one scope, one exact API host, and only its named tools", (id, host, scope, names) => {
    const t = template(id);
    expect(t.access).toBe(scope.endsWith(".readonly") ? "read" : "write");
    expect(t.hosts).toEqual([host]);
    expect(t.apiOrigin).toBe(`https://${host}`);
    expect(t.oauth?.scopes).toEqual([`https://www.googleapis.com/auth/${scope}`]);
    expect(t.tools.map(tool => tool.name).sort()).toEqual(names.split(" ").sort());
    for (const tool of t.tools) {
      expect(methodContracts[`${id}.${tool.name}`]?.scopes).toContain(t.oauth?.scopes[0]);
      expect(tool.idempotent).toBe(methodContracts[`${id}.${tool.name}`]?.method !== "POST");
      expect(connectorToolToMcpTool(tool).inputSchema).toMatchObject({ type: "object", additionalProperties: false });
    }
  });

  it("keeps Gmail repeated labels separate and its query opaque", async () => {
    const r = await request("gmail", "list_messages", { labelIds: ["INBOX", "STARRED"], query: "to:a+b@example.test", pageToken: "a+/=" });
    expect(r).toMatchObject({ method: "GET", path: "/gmail/v1/users/me/messages", body: undefined });
    expect(r.query.getAll("labelIds")).toEqual(["INBOX", "STARRED"]);
    expect(Object.fromEntries(r.query)).toMatchObject({ maxResults: "10", q: "to:a+b@example.test", pageToken: "a+/=" });
  });

  it("encodes a Calendar ID as one path segment and preserves event pagination", async () => {
    const r = await request("google-calendar", "list_events", { calendarId: "me@example.test", pageToken: "more" });
    expect(r.path).toBe("/calendar/v3/calendars/me%40example.test/events");
    expect(Object.fromEntries(r.query)).toEqual({ singleEvents: "true", orderBy: "startTime", pageToken: "more", maxResults: "20" });
  });

  type Read = [preset: string, tool: string, input: Record<string, unknown>, path: string, query?: Record<string, string>];
  const reads: Read[] = [
    ["gmail", "get_profile", {}, "/gmail/v1/users/me/profile"],
    ["gmail", "get_message", { id: "abc-1" }, "/gmail/v1/users/me/messages/abc-1", { format: "full" }],
    ["gmail", "list_labels", {}, "/gmail/v1/users/me/labels"],
    ["google-calendar", "list_calendars", { pageToken: "next" }, "/calendar/v3/users/me/calendarList", { pageToken: "next" }],
    ["google-drive", "list_files", { query: "trashed = false" }, "/drive/v3/files", { q: "trashed = false", pageSize: "20", fields: "nextPageToken,files(id,name,mimeType,modifiedTime,size,webViewLink)" }],
    ["google-drive", "get_file_metadata", { fileId: "id" }, "/drive/v3/files/id", { fields: "id,name,mimeType,modifiedTime,size,parents,webViewLink,owners" }],
    ["google-docs", "get_document", { documentId: "id" }, "/v1/documents/id", { includeTabsContent: "true" }],
    ["google-sheets", "get_spreadsheet", { spreadsheetId: "id" }, "/v4/spreadsheets/id", { fields: "spreadsheetId,spreadsheetUrl,properties(title,locale,timeZone),sheets(properties)" }],
    ["google-sheets", "get_values", { spreadsheetId: "id", range: "'Q4/Q1 Plan'!A1:B2" }, "/v4/spreadsheets/id/values/'Q4%2FQ1%20Plan'!A1%3AB2", { majorDimension: "ROWS" }],
    ["google-people", "list_contacts", { pageToken: "p" }, "/v1/people/me/connections", { personFields: "names,emailAddresses", pageSize: "20", pageToken: "p" }],
    ["google-people", "get_contact", { personId: "c123" }, "/v1/people/c123", { personFields: "names,emailAddresses" }],
    ["google-tasks", "list_task_lists", {}, "/tasks/v1/users/@me/lists", { maxResults: "20" }],
    ["google-tasks", "list_tasks", { tasklistId: "@default", maxResults: 5 }, "/tasks/v1/lists/%40default/tasks", { maxResults: "5" }],
    ["youtube", "list_playlists", {}, "/youtube/v3/playlists", { mine: "true", part: "snippet,contentDetails", maxResults: "10" }],
    ["youtube", "list_playlist_items", { playlistId: "PL123" }, "/youtube/v3/playlistItems", { playlistId: "PL123", part: "snippet,contentDetails", maxResults: "10" }],
    ["youtube", "search_videos", { query: "pi", pageToken: "p" }, "/youtube/v3/search", { part: "snippet", type: "video", q: "pi", maxResults: "10", pageToken: "p" }],
  ];
  it.each(reads)("%s.%s constructs a bounded GET", async (preset, tool, args, path, query) => {
    const r = await request(preset, tool, args);
    expect(r).toMatchObject({ method: "GET", path, body: undefined });
    expect(Object.fromEntries(r.query)).toEqual(query ?? {});
  });

  const startIso = "2026-01-01T09:00:00+01:00";
  const endIso = "2026-01-01T10:00:00+01:00";
  type Write = [preset: string, tool: string, args: Record<string, unknown>, path: string, body: unknown, query?: Record<string, string>];
  const writes: Write[] = [
    ["google-calendar-write", "create_event", { summary: "Meeting", startIso, endIso, attendees: ["me@example.test"] }, "/calendar/v3/calendars/primary/events", { summary: "Meeting", start: { dateTime: startIso }, end: { dateTime: endIso }, attendees: [{ email: "me@example.test" }] }],
    ["google-drive-write", "create_folder", { name: "Project", parentId: "id" }, "/drive/v3/files", { name: "Project", mimeType: "application/vnd.google-apps.folder", parents: ["id"] }, { fields: "id,name,parents,webViewLink" }],
    ["google-docs-write", "create_document", { title: "Draft" }, "/v1/documents", { title: "Draft" }],
    ["google-sheets-write", "create_spreadsheet", { title: "Budget" }, "/v4/spreadsheets", { properties: { title: "Budget" } }],
    ["google-people-write", "create_contact", { givenName: "Jo", email: "jo@example.test" }, "/v1/people:createContact", { names: [{ givenName: "Jo" }], emailAddresses: [{ value: "jo@example.test" }] }, { personFields: "names,emailAddresses" }],
    ["google-tasks-write", "create_task", { tasklistId: "list1", title: "Test" }, "/tasks/v1/lists/list1/tasks", { title: "Test" }],
  ];
  it.each(writes)("%s.%s sends the documented POST body", async (preset, tool, args, path, body, query) => {
    const r = await request(preset, tool, args);
    expect(r).toMatchObject({ method: "POST", path, body });
    expect(Object.fromEntries(r.query)).toEqual(query ?? {});
  });

  it.each([
    ["google-docs", "get_document", { documentId: "id/with+padding=" }, "/v1/documents/id%2Fwith%2Bpadding%3D"],
    ["google-people", "get_contact", { personId: "c/opaque?" }, "/v1/people/c%2Fopaque%3F"],
    ["google-tasks", "list_tasks", { tasklistId: "base64+id/==" }, "/tasks/v1/lists/base64%2Bid%2F%3D%3D/tasks"],
  ] as const)("encodes opaque %s resource IDs once", async (preset, name, args, path) => {
    expect((await request(preset, name, args)).path).toBe(path);
  });

  it.each([
    ["append_values", "POST", ":append", { majorDimension: "COLUMNS", valueInputOption: "USER_ENTERED" }],
    ["update_values", "PUT", "", { valueInputOption: "RAW" }],
  ] as const)("writes a typed cell matrix via %s", async (tool, method, suffix, options) => {
    const values = [[0, false, "", null], ["=1+1"]];
    const r = await request("google-sheets-write", tool, {
      spreadsheetId: "id", range: "'Q1/2'!A1:D6", values, ...options,
    });
    expect(r.method).toBe(method);
    expect(r.path).toBe("/v4/spreadsheets/id/values/'Q1%2F2'!A1%3AD6" + suffix);
    expect(Object.fromEntries(r.query)).toEqual({ valueInputOption: options.valueInputOption });
    expect(r.body).toEqual({ majorDimension: "majorDimension" in options ? options.majorDimension : "ROWS", values });
  });

  it.each(["update_values", "append_values"])("%s enforces a 128 KiB serialized body budget", async name => {
    const byteLimit = 128 * 1024;
    const mixedText = '漢"'.repeat(10_000);
    const values = [[mixedText, mixedText, ""]];
    const majorDimension = "ROWS";
    const padding = byteLimit - Buffer.byteLength(JSON.stringify({ majorDimension, values }));
    values[0]![2] = "x".repeat(padding);
    const args = { spreadsheetId: "id", range: "A1:C1", values, valueInputOption: "RAW" };
    const r = await request("google-sheets-write", name, args);
    expect(Buffer.byteLength(JSON.stringify(r.body))).toBe(byteLimit);

    values[0]![2] += "x";
    const tool = template("google-sheets-write").tools.find(tool => tool.name === name)!;
    const api = { request: vi.fn(), requestRaw: vi.fn() };
    expect(() => tool.run(api, args)).toThrow(/128 KiB/);
    expect(api.request).not.toHaveBeenCalled();
  });

  it.each([
    { valueInputOption: undefined },
    { valueInputOption: "INPUT_VALUE_OPTION_UNSPECIFIED" },
    { majorDimension: "ROW" },
    { values: [1, 2] },
    { values: [[{ formula: "=1" }]] },
    { values: [[Infinity]] },
    { values: [] },
  ])("rejects invalid Sheets write arguments before making a request", (invalid) => {
    const args = { spreadsheetId: "id", range: "A1", valueInputOption: "RAW", values: [[1]], ...invalid };
    const t = template("google-sheets-write");
    for (const tool of t.tools.filter(tool => tool.name.endsWith("_values"))) {
      const api = { request: vi.fn(), requestRaw: vi.fn() };
      expect(() => tool.run(api, args)).toThrow();
      expect(api.request).not.toHaveBeenCalled();
    }
  });

  it("accepts event list bounds on opposite sides of a second boundary", async () => {
    const timeMin = "2026-01-01T09:00:00.999Z";
    const timeMax = "2026-01-01T10:00:01.001+01:00";
    const r = await request("google-calendar", "list_events", { timeMin, timeMax });
    expect(Object.fromEntries(r.query)).toMatchObject({ timeMin, timeMax });
  });

  it("creates all-day events with an exclusive end date and no timezone conversion", async () => {
    const r = await request("google-calendar-write", "create_event", {
      summary: "Leap day", startIso: "2028-02-29", endIso: "2028-03-01",
    });
    expect(r.body).toEqual({ summary: "Leap day", start: { date: "2028-02-29" }, end: { date: "2028-03-01" } });
  });

  it("sends Gmail UTF-8 text as base64url-encoded MIME", async () => {
    const r = await request("gmail-send", "send_message", { to: "reader@example.test", subject: "Résumé", text: "一\n二" });
    expect(r).toMatchObject({ method: "POST", path: "/gmail/v1/users/me/messages/send" });
    expect(Object.keys(r.body)).toEqual(["raw"]);
    expect(r.body.raw).toMatch(/^[a-zA-Z0-9_-]+$/);
    const [headers, body] = Buffer.from(r.body.raw, "base64url").toString("ascii").split("\r\n\r\n");
    expect(headers).toContain(`Subject: =?UTF-8?B?${Buffer.from("Résumé").toString("base64")}?=`);
    expect(Buffer.from(body!, "base64").toString("utf8")).toBe("一\r\n二");
  });

  it.each([1, 67, 68, 69, 70, 900])("keeps a %d-character ASCII subject within 76 columns", async length => {
    const subject = "a".repeat(length);
    const r = await request("gmail-send", "send_message", { to: "reader@example.test", subject, text: "" });
    const mime = Buffer.from(r.body.raw, "base64url").toString("ascii");
    const header = mime.match(/Subject: ([^\r\n]*(?:\r\n [^\r\n]*)*)/)![1]!;
    for (const line of `Subject: ${header}`.split("\r\n")) expect(line.length).toBeLessThanOrEqual(76);
    if (length <= 67) expect(header).toBe(subject);
    else {
      const words = Array.from(header.matchAll(/=\?UTF-8\?B\?([^?]+)\?=/g));
      expect(words.map(([, word]) => Buffer.from(word!, "base64").toString("utf8")).join("")).toBe(subject);
    }
  });

  it("includes the full prefix when budgeting a maximally filled first encoded word", async () => {
    const subject = "a".repeat(42) + "é";
    const r = await request("gmail-send", "send_message", { to: "reader@example.test", subject, text: "" });
    const mime = Buffer.from(r.body.raw, "base64url").toString("ascii");
    for (const line of mime.split("\r\n").filter(line => line.includes("=?UTF-8?B?"))) {
      expect(line.length).toBeLessThanOrEqual(76);
    }
    const words = Array.from(mime.matchAll(/=\?UTF-8\?B\?([^?]+)\?=/g));
    expect(words.map(([, word]) => Buffer.from(word!, "base64").toString("utf8")).join("")).toBe(subject);
  });

  it("folds a long UTF-8 subject into valid encoded words without losing characters", async () => {
    const subject = "資料🦆 ".repeat(60);
    const r = await request("gmail-send", "send_message", { to: "reader@example.test", subject, text: "" });
    const mime = Buffer.from(r.body.raw, "base64url").toString("ascii");
    const encodedLines = mime.split("\r\n").filter(line => line.includes("=?UTF-8?B?"));
    for (const line of encodedLines) expect(line.length).toBeLessThanOrEqual(76);
    const words = Array.from(mime.matchAll(/=\?UTF-8\?B\?([^?]+)\?=/g));
    expect(words.length).toBeGreaterThan(1);
    for (const [word] of words) expect(word.length).toBeLessThanOrEqual(75);
    expect(words.map(([, word]) => Buffer.from(word!, "base64").toString("utf8")).join("")).toBe(subject);
  });

  it.each([
    ["gmail-send", "send_message", { to: "a@example.test", subject: "x\r\nBcc: b@example.test", text: "" }],
    ["gmail-send", "send_message", { to: "a@example.test", subject: "Reply", text: "x", threadId: "123" }],
    ["google-calendar", "list_events", { timeMin: "2026-01-01T09:00:00.001Z", timeMax: "2026-01-01T10:00:00.999+01:00" }],
    ["google-calendar-write", "create_event", { summary: "Meeting", startIso, endIso: startIso }],
    ["google-calendar-write", "create_event", { summary: "Mixed", startIso: "2026-01-01", endIso }],
    ["google-calendar-write", "create_event", { summary: "Invalid date", startIso: "2026-02-29", endIso: "2026-03-01" }],
    ["google-calendar-write", "create_event", { summary: "Empty day", startIso: "2026-02-01", endIso: "2026-02-01" }],
    ["google-calendar", "list_events", { timeMin: "2026-01-01T09:00Z" }],
    ["google-drive", "get_file_metadata", { fileId: ".." }],
    ["google-docs", "get_document", { documentId: ".." }],
    ["google-sheets", "get_values", { spreadsheetId: "1", range: ".." }],
    ["google-tasks", "list_tasks", { tasklistId: "@default", maxResults: 101 }],
    ["youtube", "list_playlists", { part: "id", mine: false }],
  ] as const)("%s.%s rejects invalid arguments without requesting", (preset, name, args) => {
    const tool = template(preset).tools.find(tool => tool.name === name)!;
    const api = { request: vi.fn(), requestRaw: vi.fn() };
    expect(() => tool.run(api, args)).toThrow();
    expect(api.request).not.toHaveBeenCalled();
  });
});
