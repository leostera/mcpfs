import { useEffect, useMemo, useState, type FormEvent } from "react";
import { FolderGit2Icon, LockIcon, TerminalIcon } from "lucide-react";
import {
  ApiError,
  apiRequest,
  sanitizeNextPath,
  type AuthCompleteResponse,
  type AuthStartResponse,
} from "../api";
import { McpfsLogo } from "../components/Logo";

const DOCS_DOMAIN = "mcpfs.leostera.dev";
const DOCS_ORIGIN = `https://${DOCS_DOMAIN}`;

interface LoginPageProps {
  readonly search: string;
}

interface UsernameCheckResponse {
  readonly available: boolean;
  readonly normalized?: string;
  readonly reason?: string;
}

type LoginStep = "claim_start" | "email" | "code" | "claim" | "waitlisted";

const USERNAME_RE = /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/;

export function LoginPage({ search }: LoginPageProps) {
  const initialParams = useMemo(() => new URLSearchParams(search), [search]);
  const returnTo = useMemo(
    () => sanitizeNextPath(initialParams.get("next")),
    [initialParams],
  );
  const initialClaim = initialParams.get("claim")?.trim() ?? "";
  const initialSuggested = initialParams.get("suggested")?.trim().toLowerCase() ?? "";
  const initialDesired = initialParams.get("username")?.trim().toLowerCase() ?? "";

  const publicDomain = useMemo(() => {
    const meta = document
      .querySelector('meta[name="mcpfs-public-domain"]')
      ?.getAttribute("content")
      ?.trim()
      .replace(/\.+$/, "")
      .toLowerCase();
    const host = window.location.hostname.toLowerCase();
    if (meta && (host === meta || host.endsWith(`.${meta}`))) {
      return meta;
    }
    if (host === "mcpfs.xyz" || host.endsWith(".mcpfs.xyz")) {
      return "mcpfs.xyz";
    }
    return null;
  }, []);
  const formatHandle = (handle: string): string =>
    publicDomain ? `${handle}.${publicDomain}` : `@${handle}`;

  const tenantSubdomain = useMemo(() => {
    if (!publicDomain) return null;
    const host = window.location.hostname.toLowerCase();
    const suffix = `.${publicDomain}`;
    if (host.endsWith(suffix)) {
      const sub = host.slice(0, -suffix.length);
      if (sub && sub !== "api" && sub !== "www" && !sub.includes(".")) {
        return sub;
      }
    }
    return null;
  }, [publicDomain]);

  const initialStep: LoginStep = initialClaim
    ? "claim"
    : initialDesired || tenantSubdomain
      ? "email"
      : "claim_start";

  const [step, setStep] = useState<LoginStep>(initialStep);
  const [desiredUsername, setDesiredUsername] = useState(initialDesired);
  const [availability, setAvailability] = useState<{
    readonly state: "idle" | "checking" | "available" | "unavailable";
    readonly message?: string;
  }>({ state: "idle" });
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [claimToken, setClaimToken] = useState(initialClaim);
  const [username, setUsername] = useState(initialSuggested || initialDesired);
  const [devCode, setDevCode] = useState<string | null>(null);
  const [waitlistMessage, setWaitlistMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!initialClaim) return;
    try {
      const clean = new URL(window.location.href);
      clean.searchParams.delete("claim");
      clean.searchParams.delete("suggested");
      window.history.replaceState(null, "", clean.pathname + clean.search);
    } catch {
      // ignore
    }
  }, [initialClaim]);

  useEffect(() => {
    if (!initialDesired || initialClaim || tenantSubdomain) return;
    let cancelled = false;
    async function verifyIncomingUsername() {
      if (!USERNAME_RE.test(initialDesired)) {
        setStep("claim_start");
        setAvailability({
          state: "unavailable",
          message: "3-32 lowercase letters, digits, or hyphens",
        });
        return;
      }
      try {
        const res = await apiRequest<UsernameCheckResponse>(
          "GET",
          `/api/usernames/check?username=${encodeURIComponent(initialDesired)}`,
        );
        if (cancelled) return;
        if (!res.available) {
          setStep("claim_start");
          setAvailability({
            state: "unavailable",
            message: res.reason ?? `${formatHandle(initialDesired)} is already taken`,
          });
        }
      } catch {
        // Leave user on email step if availability probe fails transiently.
      }
    }
    void verifyIncomingUsername();
    return () => {
      cancelled = true;
    };
  }, [initialClaim, initialDesired, tenantSubdomain]);

  useEffect(() => {
    if (step !== "claim_start") return;
    const candidate = desiredUsername.trim().toLowerCase();
    if (candidate.length === 0) {
      setAvailability({ state: "idle" });
      return;
    }
    if (!USERNAME_RE.test(candidate)) {
      setAvailability({
        state: "unavailable",
        message: "3-32 lowercase letters, digits, or hyphens",
      });
      return;
    }
    let cancelled = false;
    setAvailability({ state: "checking" });
    async function runCheck() {
      try {
        const res = await apiRequest<UsernameCheckResponse>(
          "GET",
          `/api/usernames/check?username=${encodeURIComponent(candidate)}`,
        );
        if (cancelled) return;
        if (res.available) {
          setAvailability({ state: "available", message: `${formatHandle(candidate)} is available` });
        } else {
          setAvailability({
            state: "unavailable",
            message: res.reason ?? `${formatHandle(candidate)} is taken`,
          });
        }
      } catch {
        if (!cancelled) setAvailability({ state: "idle" });
      }
    }
    const timer = window.setTimeout(() => {
      void runCheck();
    }, 220);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [desiredUsername, step]);

  async function handleClaimStartSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    const candidate = desiredUsername.trim().toLowerCase();
    if (!USERNAME_RE.test(candidate)) {
      setError("Username must be 3-32 lowercase letters, digits, or hyphens.");
      return;
    }
    setBusy(true);
    try {
      const check = await apiRequest<UsernameCheckResponse>(
        "GET",
        `/api/usernames/check?username=${encodeURIComponent(candidate)}`,
      );
      if (!check.available) {
        setError(check.reason ?? `Username "${candidate}" is already taken`);
        setBusy(false);
        return;
      }
      setDesiredUsername(candidate);
      setUsername(candidate);
      setStep("email");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not check username availability");
    } finally {
      setBusy(false);
    }
  }

  async function handleEmailSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    const candidate = desiredUsername.trim().toLowerCase();
    try {
      const res = await apiRequest<AuthStartResponse>("POST", "/api/auth/start", {
        email: email.trim(),
        ...(candidate ? { username: candidate } : {}),
        web: true,
        returnTo,
      });
      setDevCode(res.devCode ?? null);
      setStep("code");
    } catch (err) {
      if (err instanceof ApiError && err.code === "signup_waitlisted") {
        setWaitlistMessage(err.message);
        setStep("waitlisted");
      } else {
        setError(err instanceof Error ? err.message : "Failed to send sign-in email");
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleCodeSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const res = await apiRequest<AuthCompleteResponse>("POST", "/api/auth/complete", {
        email: email.trim(),
        code: code.trim(),
        web: true,
        returnTo,
      });
      if (res.status === "needs_username") {
        const token = res.claimToken ?? "";
        const preselected = desiredUsername.trim().toLowerCase();
        if (token && USERNAME_RE.test(preselected)) {
          try {
            const claimed = await apiRequest<AuthCompleteResponse>("POST", "/api/auth/complete", {
              claimToken: token,
              username: preselected,
              web: true,
              returnTo,
            });
            window.location.assign(claimed.redirectUrl || returnTo);
            return;
          } catch (claimErr) {
            setError(
              claimErr instanceof Error ? claimErr.message : "That username is no longer available",
            );
          }
        }
        setClaimToken(token);
        setUsername(preselected || res.suggestedUsername || "");
        setStep("claim");
        setBusy(false);
        return;
      }
      window.location.assign(res.redirectUrl || returnTo);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Invalid or expired code");
      setBusy(false);
    }
  }

  async function handleClaimSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const res = await apiRequest<AuthCompleteResponse>("POST", "/api/auth/complete", {
        claimToken,
        username: username.trim().toLowerCase(),
        web: true,
        returnTo,
      });
      window.location.assign(res.redirectUrl || returnTo);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not claim username");
      setBusy(false);
    }
  }

  const showModeTabs = step === "claim_start" || step === "email";
  const activeMode: "signin" | "claim" =
    step === "claim_start" || (step === "email" && desiredUsername.length > 0) ? "claim" : "signin";

  const showLandingPitch = tenantSubdomain === null;

  return (
    <main className={showLandingPitch ? "login-wrap login-wrap-landing" : "login-wrap"}>
      <div className={showLandingPitch ? "login-landing-grid" : "login-single-col"}>
        {showLandingPitch ? (
          <section className="login-pitch" aria-label="About mcpfs">
            <div className="login-pitch-brand">
              <McpfsLogo size={32} />
              <span className="login-pitch-wordmark">mcpfs</span>
            </div>
            <p className="login-pitch-tagline mono">self-hostable mcpfs for all your agents</p>
            <p className="login-pitch-desc">
              Use mcpfs to give your agents mcpfs tools, skills, and workspaces versioned and synced
              across machines, and all your secrets safe on the cloud.
            </p>
            <ul className="login-pitch-pillars">
              <li className="login-pitch-pillar">
                <TerminalIcon size={16} aria-hidden="true" className="login-pitch-icon" />
                <div>
                  <strong>Tools as TypeScript modules</strong>
                  <p>
                    Connect 409+ MCP servers and REST APIs once. Call them from{" "}
                    <code className="mono">/Users/Shared/mcpfs/servers/</code> or one personal{" "}
                    <code className="mono">/mcp</code> URL.
                  </p>
                </div>
              </li>
              <li className="login-pitch-pillar">
                <FolderGit2Icon size={16} aria-hidden="true" className="login-pitch-icon" />
                <div>
                  <strong>Versioned skills &amp; workspaces</strong>
                  <p>
                    Git-backed <code className="mono">skills/</code> and{" "}
                    <code className="mono">workspaces/</code> synced across machines with full
                    history and browser editing.
                  </p>
                </div>
              </li>
              <li className="login-pitch-pillar">
                <LockIcon size={16} aria-hidden="true" className="login-pitch-icon" />
                <div>
                  <strong>Secrets stay in the cloud</strong>
                  <p>
                    All upstream API keys and OAuth tokens are post-quantum-safe AES-256-GCM
                    encrypted in your isolated cloud account, never on disk or in Git, and
                    auto-redacted from tool output.
                  </p>
                </div>
              </li>
            </ul>
            <div className="login-pitch-links">
              <a className="login-pitch-link" href={DOCS_ORIGIN} target="_blank" rel="noopener noreferrer">
                Documentation
              </a>
              <a className="login-pitch-link" href="/setup.md">
                setup.md
              </a>
              <code className="login-pitch-cmd mono">npm install -g mcpfs-cli &amp;&amp; mcpfs setup</code>
            </div>
          </section>
        ) : null}
      <section className="login-card">
        <div className="login-brand">
          <McpfsLogo size={26} />
          <span className="brand-name">mcpfs</span>
        </div>

        {showModeTabs ? (
          <div className="login-mode-tabs" role="tablist" aria-label="Authentication mode">
            <button
              type="button"
              role="tab"
              aria-selected={activeMode === "signin"}
              className={`login-mode-tab ${activeMode === "signin" ? "is-active" : ""}`}
              onClick={() => {
                setDesiredUsername("");
                setAvailability({ state: "idle" });
                setError(null);
                setStep("email");
              }}
            >
              Sign in
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeMode === "claim"}
              className={`login-mode-tab ${activeMode === "claim" ? "is-active" : ""}`}
              onClick={() => {
                setError(null);
                setStep("claim_start");
              }}
            >
              Claim your username
            </button>
          </div>
        ) : null}

        {error ? (
          <div className="alert-banner alert-error" role="alert">
            {error}
          </div>
        ) : null}

        {step === "claim_start" ? (
          <>
            <h1 className="login-title">Claim your username</h1>
            <form className="form-stack" onSubmit={handleClaimStartSubmit}>
              <div className="claim-inline-row">
                <div className="domain-input-wrap">
                  {publicDomain ? null : <span className="domain-prefix mono">@</span>}
                  <input
                    className={
                      publicDomain ? "domain-input mono" : "domain-input domain-input-plain mono"
                    }
                    type="text"
                    aria-label="Choose a username"
                    required
                    minLength={3}
                    maxLength={32}
                    pattern="[a-z0-9][a-z0-9-]{1,30}[a-z0-9]"
                    autoComplete="username"
                    autoFocus
                    placeholder="your-name"
                    value={desiredUsername}
                    onChange={(e) => setDesiredUsername(e.target.value.toLowerCase())}
                  />
                  {publicDomain ? <span className="domain-suffix mono">.{publicDomain}</span> : null}
                </div>
                <button
                  type="submit"
                  className="btn-primary claim-inline-btn"
                  disabled={busy || availability.state === "unavailable"}
                >
                  {busy ? "Checking…" : "Claim"}
                </button>
              </div>
              {availability.state === "available" ? (
                <span className="field-hint field-hint-ok">{availability.message}</span>
              ) : availability.state === "unavailable" ? (
                <span className="field-hint field-hint-err">{availability.message}</span>
              ) : null}
            </form>
          </>
        ) : step === "email" ? (
          <>
            <h1 className="login-title">
              {desiredUsername
                ? `Claim @${desiredUsername}`
                : `Sign in${tenantSubdomain ? ` to @${tenantSubdomain}` : ""}`}
            </h1>
            {desiredUsername ? (
              <div className="claimed-handle-row">
                <code className="mono">{formatHandle(desiredUsername)}</code>
                <button
                  type="button"
                  className="btn-link"
                  onClick={() => {
                    setError(null);
                    setStep("claim_start");
                  }}
                >
                  Change
                </button>
              </div>
            ) : null}
            <form className="form-stack" onSubmit={handleEmailSubmit}>
              <label className="field-group">
                <span className="field-label">Email address</span>
                <input
                  className="field-input"
                  type="email"
                  required
                  autoComplete="email"
                  autoFocus
                  placeholder="you@example.com"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                />
              </label>
              <button type="submit" className="btn-primary btn-full" disabled={busy}>
                {busy
                  ? "Sending…"
                  : desiredUsername
                    ? "Continue with email"
                    : "Sign in with email"}
              </button>
            </form>
          </>
        ) : step === "waitlisted" ? (
          <>
            <h1 className="login-title">You're on the waitlist</h1>
            <p className="login-desc">
              {waitlistMessage ??
                "Signups are currently closed. We saved your spot and will email you when new spots open up."}
            </p>
            {desiredUsername ? (
              <div className="claimed-handle-row">
                <code className="mono">{formatHandle(desiredUsername)}</code>
                <span className="field-hint">Saved</span>
              </div>
            ) : null}
            <div className="login-actions">
              <button
                type="button"
                className="btn-secondary btn-full"
                onClick={() => {
                  setStep(tenantSubdomain ? "email" : "claim_start");
                  setWaitlistMessage(null);
                  setError(null);
                }}
              >
                Back
              </button>
            </div>
          </>
        ) : step === "code" ? (
          <>
            <h1 className="login-title">Check your email</h1>
            <p className="login-desc">
              Sent to <strong>{email}</strong>
            </p>
            {devCode ? (
              <div className="alert-banner alert-ok">
                <span>
                  Local dev code: <code className="mono">{devCode}</code>
                </span>
              </div>
            ) : null}
            <form className="form-stack" onSubmit={handleCodeSubmit}>
              <label className="field-group">
                <span className="field-label">6-digit code</span>
                <input
                  className="field-input mono code-input"
                  type="text"
                  inputMode="numeric"
                  pattern="[0-9]{6}"
                  maxLength={6}
                  required
                  autoFocus
                  autoComplete="one-time-code"
                  placeholder="123456"
                  value={code}
                  onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
                />
              </label>
              <div className="login-actions">
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => {
                    setStep("email");
                    setError(null);
                  }}
                >
                  Back
                </button>
                <button type="submit" className="btn-primary" disabled={busy}>
                  {busy ? "Verifying…" : "Verify & continue"}
                </button>
              </div>
            </form>
          </>
        ) : (
          <>
            <h1 className="login-title">Choose username</h1>
            <form className="form-stack" onSubmit={handleClaimSubmit}>
              <label className="field-group">
                <span className="field-label">Username</span>
                <div className="domain-input-wrap">
                  {publicDomain ? null : <span className="domain-prefix mono">@</span>}
                  <input
                    className={
                      publicDomain ? "domain-input mono" : "domain-input domain-input-plain mono"
                    }
                    type="text"
                    required
                    minLength={3}
                    maxLength={32}
                    pattern="[a-z0-9][a-z0-9-]{1,30}[a-z0-9]"
                    autoComplete="username"
                    autoFocus
                    placeholder="alice"
                    value={username}
                    onChange={(e) => setUsername(e.target.value.toLowerCase())}
                  />
                  {publicDomain ? <span className="domain-suffix mono">.{publicDomain}</span> : null}
                </div>
              </label>
              <button type="submit" className="btn-primary btn-full" disabled={busy}>
                {busy ? "Creating account…" : "Claim username"}
              </button>
            </form>
          </>
        )}
        <footer className="login-footer-privacy">
          <a href="/privacy">Privacy</a>
        </footer>
      </section>
      </div>
    </main>
  );
}
