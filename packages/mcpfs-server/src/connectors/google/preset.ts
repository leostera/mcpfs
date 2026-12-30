import { z } from "zod";
import type { ConnectorCategoryId, ConnectorTemplate, ConnectorTool } from "../types.js";

interface GoogleService {
  readonly host: string;
  readonly reference: string;
  readonly badge: string;
  readonly color: string;
  readonly logo?: string;
  readonly category?: ConnectorCategoryId;
}

interface GooglePreset {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly scope: string;
  readonly access: "read" | "write";
  readonly tools: readonly ConnectorTool[];
}

// No generic Google host wildcard, alternative grants, or implicit write scope.
export function googlePreset(service: GoogleService, preset: GooglePreset): ConnectorTemplate {
  return {
    id: preset.id,
    access: preset.access,
    name: preset.id,
    title: preset.title,
    description: preset.description,
    tools: preset.tools,
    category: service.category ?? "productivity",
    kind: "oauth_api",
    apiOrigin: `https://${service.host}`,
    hosts: [service.host],
    reference: `https://developers.google.com${service.reference}`,
    badge: service.badge,
    color: service.color,
    // Despite its filename, this existing catalog asset is the shared Google Cloud mark.
    logoUrl: `https://cdn.mcpfs.xyz/logos/${service.logo ?? "google-bigquery.png"}`,
    oauth: {
      authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenUrl: "https://oauth2.googleapis.com/token",
      consoleUrl: "https://console.cloud.google.com/apis/credentials",
      scopes: [`https://www.googleapis.com/auth/${preset.scope}`],
      scopeSeparator: " ",
      authorizeParams: { access_type: "offline", prompt: "consent select_account" },
      tokenAuth: "body",
      pkce: true,
      envClientIdKey: "OAUTH_GOOGLE_CLIENT_ID",
      envClientSecretKey: "OAUTH_GOOGLE_CLIENT_SECRET",
    },
  };
}

// Google IDs are opaque (Tasks IDs can include base64 padding). Encode them at
// every path boundary; reject URL-normalized dot segments and control characters.
export const resourceId = z.string().min(1).max(512).regex(/^(?!\.{1,2}$)[^\u0000-\u001f\u007f]+$/, "Expected a resource identifier");
export const pageToken = z.string().min(1).max(2048).optional();
