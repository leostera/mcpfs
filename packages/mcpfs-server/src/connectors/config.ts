import { isRecord } from "../types.js";
import { findConnectorTemplate } from "./templates.js";
import { ConnectorCustomToolSchema, type ConnectorTemplate, type StoredConnectorConfig, type ConnectorCustomToolDef } from "./types.js";

/** Never use a historic endpoint, broader scope or extra host to run today's fixed preset. */
export function fixedPresetConfig(template: ConnectorTemplate, title?: string): StoredConnectorConfig {
  const oauth = template.oauth;
  if (!template.access || !oauth || template.kind !== "oauth_api") {
    throw new Error("Expected a fixed OAuth connector preset");
  }
  return {
    kind: "oauth_api", templateId: template.id, title: title || template.title,
    apiOrigin: template.apiOrigin, hosts: template.hosts,
    authorizeUrl: oauth.authorizeUrl, tokenUrl: oauth.tokenUrl, scopes: oauth.scopes,
    scopeSeparator: oauth.scopeSeparator, pkce: oauth.pkce, tokenAuth: oauth.tokenAuth,
    ...(oauth.authorizeParams ? { authorizeParams: oauth.authorizeParams } : {}),
  };
}

export function parseConnectorConfigJson(rawJson: string | null): StoredConnectorConfig | null {
  if (!rawJson) return null;
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!isRecord(parsed)) return null;
    const kind = parsed.kind;
    if (kind !== "oauth_api" && kind !== "apikey_api") return null;
    if (typeof parsed.apiOrigin !== "string" || !Array.isArray(parsed.hosts)) return null;
    const hosts = parsed.hosts.filter((h): h is string => typeof h === "string" && h.length > 0);
    if (hosts.length === 0) return null;

    const templateId = typeof parsed.templateId === "string" ? parsed.templateId : null;
    const template = findConnectorTemplate(templateId);
    if (template?.access) {
      if (template.kind !== kind) return null;
      return fixedPresetConfig(template, typeof parsed.title === "string" ? parsed.title : undefined);
    }

    const customTools: ConnectorCustomToolDef[] = [];
    if (Array.isArray(parsed.customTools)) {
      for (const item of parsed.customTools) {
        const checked = ConnectorCustomToolSchema.safeParse(item);
        if (checked.success) customTools.push(checked.data);
      }
    }

    return {
      kind,
      templateId,
      ...(typeof parsed.title === "string" ? { title: parsed.title } : {}),
      apiOrigin: parsed.apiOrigin,
      hosts,
      ...(isStringMap(parsed.defaultHeaders) ? { defaultHeaders: parsed.defaultHeaders } : {}),
      ...(typeof parsed.authorizeUrl === "string" ? { authorizeUrl: parsed.authorizeUrl } : {}),
      ...(typeof parsed.tokenUrl === "string" ? { tokenUrl: parsed.tokenUrl } : {}),
      ...(Array.isArray(parsed.scopes)
        ? { scopes: parsed.scopes.filter((s): s is string => typeof s === "string") }
        : {}),
      ...(parsed.scopeSeparator === " " || parsed.scopeSeparator === ","
        ? { scopeSeparator: parsed.scopeSeparator }
        : {}),
      ...(isStringMap(parsed.authorizeParams) ? { authorizeParams: parsed.authorizeParams } : {}),
      ...(parsed.tokenAuth === "basic" || parsed.tokenAuth === "body"
        ? { tokenAuth: parsed.tokenAuth }
        : {}),
      ...(typeof parsed.pkce === "boolean" ? { pkce: parsed.pkce } : {}),
      ...(typeof parsed.authHeaderName === "string" ? { authHeaderName: parsed.authHeaderName } : {}),
      ...(typeof parsed.authHeaderPrefix === "string" ? { authHeaderPrefix: parsed.authHeaderPrefix } : {}),
      ...(customTools.length > 0 ? { customTools } : {}),
    };
  } catch {
    return null;
  }
}

function isStringMap(value: unknown): value is Record<string, string> {
  if (!isRecord(value)) return false;
  for (const v of Object.values(value)) {
    if (typeof v !== "string") return false;
  }
  return true;
}
