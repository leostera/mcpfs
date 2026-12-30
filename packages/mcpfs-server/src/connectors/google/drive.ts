import { z } from "zod";
import { defineConnectorTool } from "../types.js";
import { googlePreset, pageToken, resourceId } from "./preset.js";

const service = {
  host: "www.googleapis.com",
  reference: "/workspace/drive/api/reference/rest/v3",
  badge: "GD",
  color: "#0f9d58",
  logo: "google-drive.svg",
} as const;

export const drive = googlePreset(service, {
  id: "google-drive",
  title: "Google Drive",
  description: "Search and inspect Google Drive file and folder metadata.",
  scope: "drive.metadata.readonly",
  access: "read",
  tools: [
    defineConnectorTool({
      name: "list_files",
      description: "List or search files in Google Drive.",
      schema: z
        .object({
          query: z.string().max(1024).optional().describe("Drive q syntax (e.g. \"name contains 'Q4'\")."),
          pageSize: z.number().int().min(1).max(100).optional().describe("Default 20."),
          pageToken,
        })
        .strict(),
      idempotent: true,
      run: (api, input) =>
        api.request("GET", "/drive/v3/files", {
          query: {
            q: input.query,
            pageSize: String(input.pageSize ?? 20),
            pageToken: input.pageToken,
            fields: "nextPageToken,files(id,name,mimeType,modifiedTime,size,webViewLink)",
          },
        }),
    }),
    defineConnectorTool({
      name: "get_file_metadata",
      description: "Get metadata for a single Google Drive file.",
      schema: z.object({ fileId: resourceId }).strict(),
      idempotent: true,
      run: (api, input) =>
        api.request("GET", `/drive/v3/files/${encodeURIComponent(input.fileId)}`, {
          query: { fields: "id,name,mimeType,modifiedTime,size,parents,webViewLink,owners" },
        }),
    }),
  ],
});

export const driveWrite = googlePreset(service, {
  id: "google-drive-write",
  title: "Google Drive Write",
  description: "Create folders with per-file access; does not grant full Drive access.",
  scope: "drive.file",
  access: "write",
  tools: [
    defineConnectorTool({
      name: "create_folder",
      description: "Create a Drive folder in My Drive or a parent folder accessible to this app.",
      schema: z.object({ name: z.string().min(1).max(256), parentId: resourceId.optional() }).strict(),
      idempotent: false,
      run: (api, { name, parentId }) => api.request("POST", "/drive/v3/files", {
        body: { name, mimeType: "application/vnd.google-apps.folder", ...(parentId ? { parents: [parentId] } : {}) },
        query: { fields: "id,name,parents,webViewLink" },
      }),
    }),
  ],
});
