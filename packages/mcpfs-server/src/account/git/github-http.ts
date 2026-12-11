/**
 * HTTP helpers for GitHub OAuth cookie CSRF binding and apex/tenant redirect handling.
 */

import { constantTimeEqualStrings } from "../mcp-oauth-as.js";
import { isPublicDomainHost, parseUsername, resolvePublicDomain } from "../../email-auth.js";
import { readCookieValue } from "../../mcp-oauth.js";
import { HttpError } from "../../types.js";

export const GITHUB_OAUTH_STATE_COOKIE = "mcpfs_gh_oauth_state";
const GITHUB_OAUTH_COOKIE_MAX_AGE_SECONDS = 600;

export function resolveGitHubCallbackUrl(reqUrl: URL, configuredPublicDomain?: string): string {
  const publicDomain = resolvePublicDomain(configuredPublicDomain);
  if (isPublicDomainHost(reqUrl.hostname, publicDomain)) {
    return `https://${publicDomain}/api/github/callback`;
  }
  return `${reqUrl.origin}/api/github/callback`;
}

function buildCookieDomainAttr(reqUrl: URL, configuredPublicDomain?: string): string {
  const publicDomain = resolvePublicDomain(configuredPublicDomain);
  if (isPublicDomainHost(reqUrl.hostname, publicDomain)) {
    return `; Domain=.${publicDomain}`;
  }
  return "";
}

export function buildGitHubOAuthStateCookie(
  state: string,
  reqUrl: URL,
  configuredPublicDomain?: string,
): string {
  const secure = reqUrl.protocol === "https:" ? "; Secure" : "";
  const domain = buildCookieDomainAttr(reqUrl, configuredPublicDomain);
  return `${GITHUB_OAUTH_STATE_COOKIE}=${encodeURIComponent(state)}; Path=/api/github/callback; HttpOnly; SameSite=Lax; Max-Age=${GITHUB_OAUTH_COOKIE_MAX_AGE_SECONDS}${domain}${secure}`;
}

export function clearGitHubOAuthStateCookie(
  reqUrl: URL,
  configuredPublicDomain?: string,
): string {
  const secure = reqUrl.protocol === "https:" ? "; Secure" : "";
  const domain = buildCookieDomainAttr(reqUrl, configuredPublicDomain);
  return `${GITHUB_OAUTH_STATE_COOKIE}=; Path=/api/github/callback; HttpOnly; SameSite=Lax; Max-Age=0${domain}${secure}`;
}

export function verifyGitHubOAuthCallbackState(request: Request, stateParam: string): {
  readonly userId: string;
} {
  const cookieRaw = readCookieValue(request.headers.get("Cookie"), GITHUB_OAUTH_STATE_COOKIE);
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
      "GitHub OAuth state verification failed; please retry connecting GitHub",
      undefined,
      "invalid_oauth_state",
    );
  }
  const dotIdx = stateParam.indexOf(".");
  if (dotIdx <= 0) {
    throw new HttpError(400, "Malformed GitHub OAuth state", undefined, "invalid_oauth_state");
  }
  const userId = parseUsername(stateParam.slice(0, dotIdx));
  return { userId };
}

export function buildGitHubRedirectLocation(params: {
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
    target.searchParams.set("github", "connected");
  } else {
    target.searchParams.set("github_error", params.detail ?? "GitHub connection failed");
  }
  return target.toString();
}
