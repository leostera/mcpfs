import { z } from "zod";
import { defineConnectorTool } from "../types.js";
import { googlePreset, pageToken, resourceId } from "./preset.js";

const subject = z.string().min(1).max(900).regex(/^[^\u0000-\u001f\u007f]+$/, "Subject must be a single line");
const mailbox = z.email().max(254);

function base64Utf8(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

// Keep subject lines within 76 columns, including the 9-character "Subject: ".
// Encoded words need a 12-character wrapper and whole 4-character base64 groups:
// the first word can carry 52 base64 characters (39 bytes). Continuations allow 45 bytes.
function subjectHeader(value: string): string {
  if (/^[\x20-\x7e]{1,67}$/.test(value) && !value.includes("=?")) return value;
  const chunks: string[] = [];
  let chunk = "";
  let size = 0;
  const encoder = new TextEncoder();
  for (const char of value) {
    const bytes = encoder.encode(char).length;
    const byteBudget = chunks.length === 0 ? 39 : 45;
    if (size + bytes > byteBudget) {
      chunks.push(chunk);
      chunk = "";
      size = 0;
    }
    chunk += char;
    size += bytes;
  }
  chunks.push(chunk);
  return chunks.map((part) => `=?UTF-8?B?${base64Utf8(part)}?=`).join("\r\n ");
}

const service = {
  host: "gmail.googleapis.com",
  reference: "/workspace/gmail/api/reference/rest",
  badge: "GM",
  color: "#ea4335",
  logo: "gmail.svg",
  category: "comms",
} as const;

export const gmail = googlePreset(service, {
  id: "gmail",
  title: "Gmail",
  description: "Search and read Gmail messages and labels.",
  scope: "gmail.readonly",
  access: "read",
  tools: [
    defineConnectorTool({
      name: "get_profile",
      description: "Get the signed-in Gmail user profile (emailAddress, messagesTotal, threadsTotal).",
      schema: z.object({}).strict(),
      idempotent: true,
      run: (api) => api.request("GET", "/gmail/v1/users/me/profile"),
    }),
    defineConnectorTool({
      name: "list_messages",
      description: "Search or list Gmail messages using Gmail query syntax (e.g. 'is:unread newer_than:7d').",
      schema: z
        .object({
          query: z.string().max(1024).optional().describe("Gmail search query."),
          labelIds: z.array(z.string().min(1).max(128)).max(20).optional(),
          maxResults: z.number().int().min(1).max(50).optional().describe("Default 10."),
          pageToken,
        })
        .strict(),
      idempotent: true,
      run: (api, input) =>
        api.request("GET", "/gmail/v1/users/me/messages", {
          query: {
            q: input.query,
            labelIds: input.labelIds,
            maxResults: String(input.maxResults ?? 10),
            pageToken: input.pageToken,
          },
        }),
    }),
    defineConnectorTool({
      name: "get_message",
      description: "Fetch a single Gmail message by ID.",
      schema: z
        .object({
          id: resourceId.describe("Gmail message ID."),
          format: z.enum(["full", "metadata", "minimal", "raw"]).optional().describe("Default full."),
        })
        .strict(),
      idempotent: true,
      run: (api, input) =>
        api.request("GET", `/gmail/v1/users/me/messages/${encodeURIComponent(input.id)}`, {
          query: { format: input.format ?? "full" },
        }),
    }),
    defineConnectorTool({
      name: "list_labels",
      description: "List all Gmail labels for the account.",
      schema: z.object({}).strict(),
      idempotent: true,
      run: (api) => api.request("GET", "/gmail/v1/users/me/labels"),
    }),
  ],
});

export const gmailSend = googlePreset(service, {
  id: "gmail-send",
  title: "Gmail Send",
  description: "Send plain-text email. This separate preset cannot read your inbox.",
  scope: "gmail.send",
  access: "write",
  tools: [
    defineConnectorTool({
      name: "send_message",
      description: "Send a standalone plain-text email via Gmail (not a reply in an existing thread).",
      schema: z
        .object({
          to: mailbox.describe("Recipient email address."),
          subject,
          text: z.string().max(200_000).describe("Plain-text body."),
          cc: mailbox.optional(),
        })
        .strict(),
      idempotent: false,
      run(api, input) {
        const lines = [
          `To: ${input.to}`,
          ...(input.cc ? [`Cc: ${input.cc}`] : []),
          `Subject: ${subjectHeader(input.subject)}`,
          "MIME-Version: 1.0",
          'Content-Type: text/plain; charset="UTF-8"',
          "Content-Transfer-Encoding: base64",
          "",
          base64Utf8(input.text.replace(/\r\n|\r|\n/g, "\r\n")).match(/.{1,76}/g)?.join("\r\n") ?? "",
        ];
        const raw = base64Utf8(lines.join("\r\n")).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
        return api.request("POST", "/gmail/v1/users/me/messages/send", {
          body: { raw },
        });
      },
    }),
  ],
});
