import { findConnectorTemplate } from "./templates.js";
import type { StoredConnectorConfig } from "./types.js";

/** Consent belongs to the registered preset, not its alias or user-editable scopes. */
export function requiredGoogleScope(config: Pick<StoredConnectorConfig, "templateId"> | null): string | null {
  const template = findConnectorTemplate(config?.templateId);
  if (!template || !("access" in template) || !template.access) return null;
  const oauth = template.oauth;
  if (oauth?.envClientIdKey !== "OAUTH_GOOGLE_CLIENT_ID") return null;
  const [scope] = oauth.scopes;
  if (!scope || /\s/.test(scope) || oauth.scopes.length !== 1) {
    throw new Error(`Google preset "${template.id}" must define exactly one OAuth scope`);
  }
  return scope;
}

export function missingGoogleScopeMessage(scope: string): string {
  return `Missing required OAuth scope: ${scope}. Sign in again and approve this permission.`;
}
