import { z } from "zod";
import { defineConnectorTool } from "../types.js";
import { googlePreset, resourceId } from "./preset.js";

// A range is one path component even when the sheet name contains slashes or spaces.
const range = z.string().min(1).max(512).regex(/^(?!\.{1,2}$)[^\u0000-\u001f]+$/);

const service = {
  host: "sheets.googleapis.com",
  reference: "/workspace/sheets/api/reference/rest/v4/spreadsheets",
  badge: "SH",
  color: "#0f9d58",
} as const;

export const sheets = googlePreset(service, {
  id: "google-sheets",
  title: "Google Sheets",
  description: "Inspect spreadsheet metadata and read values by range.",
  scope: "spreadsheets.readonly",
  access: "read",
  tools: [
    defineConnectorTool({
      name: "get_spreadsheet",
      description: "Read spreadsheet properties and sheet titles without cell data.",
      schema: z.object({ spreadsheetId: resourceId }).strict(),
      idempotent: true,
      run: (api, { spreadsheetId }) => api.request("GET", `/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}`, {
        query: { fields: "spreadsheetId,spreadsheetUrl,properties(title,locale,timeZone),sheets(properties)" },
      }),
    }),
    defineConnectorTool({
      name: "get_values",
      description: "Read rows of cell values in an A1 or R1C1 range.",
      schema: z.object({ spreadsheetId: resourceId, range }).strict(),
      idempotent: true,
      run: (api, { spreadsheetId, range }) =>
        api.request("GET", `/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}`, {
          query: { majorDimension: "ROWS" },
        }),
    }),
  ],
});

export const sheetsWrite = googlePreset(service, {
  id: "google-sheets-write",
  title: "Google Sheets Write",
  description: "Create spreadsheets with per-file access.",
  scope: "drive.file",
  access: "write",
  tools: [
    defineConnectorTool({
      name: "create_spreadsheet",
      description: "Create a blank spreadsheet with a title.",
      schema: z.object({ title: z.string().min(1).max(256) }).strict(),
      idempotent: false,
      run: (api, { title }) => api.request("POST", "/v4/spreadsheets", { body: { properties: { title } } }),
    }),
  ],
});
