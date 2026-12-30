import { z } from "zod";
import { defineConnectorTool } from "../types.js";
import { googlePreset, resourceId } from "./preset.js";

// A range is one path component even when the sheet name contains slashes or spaces.
const range = z.string().min(1).max(512).regex(/^(?!\.{1,2}$)[^\u0000-\u001f]+$/);

const cell = z.union([z.string().max(50_000), z.number(), z.boolean(), z.null()]);
const MAX_VALUE_RANGE_BYTES = 128 * 1024;

interface ValueRangeInput {
  majorDimension?: "ROWS" | "COLUMNS";
  values: z.infer<typeof cell>[][];
}

function valueRangeBody({ majorDimension = "ROWS", values }: ValueRangeInput) {
  return { majorDimension, values };
}

function fitsValueRangeBudget(input: ValueRangeInput): boolean {
  // Reject obviously oversized input before allocating a potentially huge JSON string.
  let stringUnits = 0;
  for (const row of input.values) {
    for (const value of row) {
      if (typeof value === "string") stringUnits += value.length;
      if (stringUnits > MAX_VALUE_RANGE_BYTES) return false;
    }
  }
  return new TextEncoder().encode(JSON.stringify(valueRangeBody(input))).byteLength <= MAX_VALUE_RANGE_BYTES;
}

const writeValues = z.object({
  spreadsheetId: resourceId,
  range: range.describe("A1 notation; for append, the range in which to find the existing table."),
  majorDimension: z.enum(["ROWS", "COLUMNS"]).optional().describe("Default ROWS."),
  values: z.array(z.array(cell).min(1).max(100)).min(1).max(100)
    .describe("One array per row or column; null skips a cell, an empty string clears it. Maximum serialized ValueRange body: 128 KiB."),
  valueInputOption: z.enum(["RAW", "USER_ENTERED"])
    .describe("RAW stores strings literally. USER_ENTERED lets Sheets parse formulas, numbers and dates."),
}).strict().refine(fitsValueRangeBudget, "Serialized ValueRange body exceeds 128 KiB; split the write");

function valuesPath(spreadsheetId: string, range: string) {
  return `/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}`;
}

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
        api.request("GET", valuesPath(spreadsheetId, range), {
          query: { majorDimension: "ROWS" },
        }),
    }),
  ],
});

export const sheetsWrite = googlePreset(service, {
  id: "google-sheets-write",
  title: "Google Sheets Write",
  description: "Create spreadsheets and write values to spreadsheets accessible to this app.",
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
    defineConnectorTool({
      name: "append_values",
      description: "Append values after the last row of the table found in the supplied range.",
      schema: writeValues,
      idempotent: false,
      run: (api, input) =>
        api.request("POST", `${valuesPath(input.spreadsheetId, input.range)}:append`, {
          query: { valueInputOption: input.valueInputOption },
          body: valueRangeBody(input),
        }),
    }),
    defineConnectorTool({
      name: "update_values",
      description: "Set values in a range of an app-accessible spreadsheet, replacing existing cell contents.",
      schema: writeValues,
      idempotent: true,
      run: (api, input) =>
        api.request("PUT", valuesPath(input.spreadsheetId, input.range), {
          query: { valueInputOption: input.valueInputOption },
          body: valueRangeBody(input),
        }),
    }),
  ],
});
