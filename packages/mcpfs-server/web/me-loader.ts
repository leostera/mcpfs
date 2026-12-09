export interface MeIdentityLike {
  readonly authenticated: true;
  readonly handoffUrl?: string;
}

export type MeResponseLike<T extends MeIdentityLike> =
  | T
  | { readonly authenticated: false };

export type MeLoadOutcome<T extends MeIdentityLike> =
  | { readonly kind: "authenticated"; readonly me: T }
  | { readonly kind: "unauthenticated" }
  | { readonly kind: "unreachable"; readonly message: string };

export type MeNavigationDecision<T extends MeIdentityLike> =
  | { readonly action: "handoff"; readonly url: string }
  | { readonly action: "enter-app"; readonly me: T; readonly redirectTo: string | null }
  | { readonly action: "redirect-login"; readonly to: string }
  | { readonly action: "stay-login" }
  | { readonly action: "keep-session" }
  | { readonly action: "show-retry"; readonly message: string };

export interface LoadMeOptions<T extends MeIdentityLike> {
  readonly fetchMe: (path: string) => Promise<MeResponseLike<T>>;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly maxRetries?: number;
  readonly baseDelayMs?: number;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function isExplicitUnauthenticatedError(err: unknown): boolean {
  if (typeof err !== "object" || err === null || !("status" in err)) {
    return false;
  }
  return err.status === 401 || err.status === 403;
}

async function attemptLoadMe<T extends MeIdentityLike>(
  url: string,
  attempt: number,
  maxRetries: number,
  baseDelayMs: number,
  fetchMe: (path: string) => Promise<MeResponseLike<T>>,
  sleep: (ms: number) => Promise<void>,
): Promise<MeLoadOutcome<T>> {
  try {
    const res = await fetchMe(url);
    if (!res || typeof res !== "object" || !("authenticated" in res)) {
      throw new Error("Unexpected response from mcpfs");
    }
    if (!res.authenticated) {
      return { kind: "unauthenticated" };
    }
    return { kind: "authenticated", me: res };
  } catch (err) {
    if (isExplicitUnauthenticatedError(err)) {
      return { kind: "unauthenticated" };
    }
    if (attempt < maxRetries) {
      await sleep(baseDelayMs * 3 ** attempt);
      return attemptLoadMe(url, attempt + 1, maxRetries, baseDelayMs, fetchMe, sleep);
    }
    const message =
      err instanceof Error && err.message ? err.message : "Unable to reach mcpfs";
    return { kind: "unreachable", message };
  }
}

export async function loadMeWithRetry<T extends MeIdentityLike>(
  nextPath: string,
  options: LoadMeOptions<T>,
): Promise<MeLoadOutcome<T>> {
  const sleep = options.sleep ?? defaultSleep;
  const maxRetries = options.maxRetries ?? 2;
  const baseDelayMs = options.baseDelayMs ?? 300;
  const url = `/api/me?next=${encodeURIComponent(nextPath)}`;
  return attemptLoadMe(url, 0, maxRetries, baseDelayMs, options.fetchMe, sleep);
}

export function decideMeNavigation<T extends MeIdentityLike>(
  outcome: MeLoadOutcome<T>,
  context: {
    readonly isLoginRoute: boolean;
    readonly nextPath: string;
    readonly alreadyAuthenticated: boolean;
  },
): MeNavigationDecision<T> {
  if (outcome.kind === "authenticated") {
    if (outcome.me.handoffUrl) {
      return { action: "handoff", url: outcome.me.handoffUrl };
    }
    return {
      action: "enter-app",
      me: outcome.me,
      redirectTo: context.isLoginRoute ? context.nextPath : null,
    };
  }
  if (outcome.kind === "unauthenticated") {
    if (context.isLoginRoute) {
      return { action: "stay-login" };
    }
    return {
      action: "redirect-login",
      to: `/auth/login?next=${encodeURIComponent(context.nextPath)}`,
    };
  }
  if (context.alreadyAuthenticated) {
    return { action: "keep-session" };
  }
  if (context.isLoginRoute) {
    return { action: "stay-login" };
  }
  return { action: "show-retry", message: outcome.message };
}
