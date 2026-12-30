import { z } from "zod";
import { defineConnectorTool } from "../types.js";
import { googlePreset, resourceId } from "./preset.js";

const service = {
  host: "docs.googleapis.com",
  reference: "/workspace/docs/api/reference/rest/v1/documents",
  badge: "DO",
  color: "#4285f4",
} as const;

export const docs = googlePreset(service, {
  id: "google-docs",
  title: "Google Docs",
  description: "Read a Google document by ID.",
  scope: "documents.readonly",
  access: "read",
  tools: [
    defineConnectorTool({
      name: "get_document",
      description: "Read the document, including content from all tabs.",
      schema: z.object({ documentId: resourceId }).strict(),
      idempotent: true,
      run: (api, { documentId }) => api.request("GET", `/v1/documents/${encodeURIComponent(documentId)}`, {
        query: { includeTabsContent: "true" },
      }),
    }),
  ],
});

export const docsWrite = googlePreset(service, {
  id: "google-docs-write",
  title: "Google Docs Write",
  description: "Create blank Google documents with per-file access.",
  scope: "drive.file",
  access: "write",
  tools: [
    defineConnectorTool({
      name: "create_document",
      description: "Create a blank document with a title.",
      schema: z.object({ title: z.string().min(1).max(256) }).strict(),
      idempotent: false,
      run: (api, { title }) => api.request("POST", "/v1/documents", { body: { title } }),
    }),
  ],
});
