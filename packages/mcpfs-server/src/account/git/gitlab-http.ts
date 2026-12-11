/**
 * HTTP helpers for GitLab OAuth cookie CSRF binding and apex/tenant redirect handling.
 */

import { constantTimeEqualStrings } from "../mcp-oauth-as.js";
import { isPublicDomainHost, parseUsername, resolvePublicDomain } from "../../email-auth.js";
import { readCookieValue } from "../../mcp-oauth.js";
import { HttpError } from "../../types.js";

export const GITLAB_OAUTH_STATE_COOKIE = "mcpfs_gl_oauth_state";
const GITLAB_OAUTH_COOKIE_MAX_AGE_SECONDS = 600;

export function resolveGitLabCallbackUrl(
  reqUrl: URL,
  configuredPublicDomain?: string,
  configuredRedirectUri?: string,
): string {
  const explicit = configuredRedirectUri?.trim();
  if (explicit) {
    return explicit;
  }
  const publicDomain = resolvePublicDomain(configuredPublicDomain);
  if (isPublicDomainHost(reqUrl.hostname, publicDomain)) {
    return `https://${publicDomain}/api/gitlab/callback`;
  }
  return `${reqUrl.origin}/api/gitlab/callback`;
}

function buildCookieDomainAttr(reqUrl: URL, configuredPublicDomain?: string): string {
  const publicDomain = resolvePublicDomain(configuredPublicDomain);
  if (isPublicDomainHost(reqUrl.hostname, publicDomain)) {
    return `; Domain=.${publicDomain}`;
  }
  return "";
}

export function buildGitLabOAuthStateCookie(
  state: string,
  reqUrl: URL,
  configuredPublicDomain?: string,
): string {
  const secure = reqUrl.protocol === "https:" ? "; Secure" : "";
  const domain = buildCookieDomainAttr(reqUrl, configuredPublicDomain);
  return `${GITLAB_OAUTH_STATE_COOKIE}=${encodeURIComponent(state)}; Path=/api/gitlab/callback; HttpOnly; SameSite=Lax; Max-Age=${GITLAB_OAUTH_COOKIE_MAX_AGE_SECONDS}${domain}${secure}`;
}

export function clearGitLabOAuthStateCookie(
  reqUrl: URL,
  configuredPublicDomain?: string,
): string {
  const secure = reqUrl.protocol === "https:" ? "; Secure" : "";
  const domain = buildCookieDomainAttr(reqUrl, configuredPublicDomain);
  return `${GITLAB_OAUTH_STATE_COOKIE}=; Path=/api/gitlab/callback; HttpOnly; SameSite=Lax; Max-Age=0${domain}${secure}`;
}

export function verifyGitLabOAuthCallbackState(request: Request, stateParam: string): {
  readonly userId: string;
} {
  const cookieRaw = readCookieValue(request.headers.get("Cookie"), GITLAB_OAUTH_STATE_COOKIE);
  let cookieState = "";
  if (cookieRaw) {
    try {
      cookieState = decodeURIComponent(cookieRaw);
    } catch {
      cookieState = cookieRaw;
    }
  }
  if (!cookieState || !stateParam || !constantTimeEqualStrings(cookieState, stateParam)) {
    throw new HttpError(
      400,
      "GitLab OAuth state verification failed; please retry connecting GitLab",
      undefined,
      "invalid_oauth_state",
    );
  }
  const dotIdx = stateParam.indexOf(".");
  if (dotIdx <= 0) {
    throw new HttpError(400, "Malformed GitLab OAuth state", undefined, "invalid_oauth_state");
  }
  const userId = parseUsername(stateParam.slice(0, dotIdx));
  return { userId };
}

export function buildGitLabRedirectLocation(params: {
  readonly returnOrigin: string;
  readonly returnTo: string;
  readonly status: "connected" | "error";
  readonly detail?: string;
}): string {
  const safePath =
    params.returnTo.startsWith("/") && !params.returnTo.startsWith("//")
      ? params.returnTo
      : "/workspaces";
  const target = new URL(safePath, params.returnOrigin);
  if (params.status === "connected") {
    target.searchParams.set("gitlab", "connected");
  } else {
    target.searchParams.set("gitlab_error", params.detail ?? "GitLab connection failed");
  }
  return target.toString();
}
