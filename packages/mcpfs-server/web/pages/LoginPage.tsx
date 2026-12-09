import { useEffect, useMemo, useState, type FormEvent } from "react";
import {
  apiRequest,
  sanitizeNextPath,
  type AuthCompleteResponse,
  type AuthStartResponse,
} from "../api";
import { McpfsLogo } from "../components/Logo";

interface LoginPageProps {
  readonly search: string;
}

type LoginStep = "email" | "code" | "claim";

export function LoginPage({ search }: LoginPageProps) {
  const initialParams = useMemo(() => new URLSearchParams(search), [search]);
  const returnTo = useMemo(
    () => sanitizeNextPath(initialParams.get("next")),
    [initialParams],
  );
  const initialClaim = initialParams.get("claim")?.trim() ?? "";
  const initialSuggested = initialParams.get("suggested")?.trim() ?? "";

  const [step, setStep] = useState<LoginStep>(initialClaim ? "claim" : "email");
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [claimToken, setClaimToken] = useState(initialClaim);
  const [username, setUsername] = useState(initialSuggested);
  const [devCode, setDevCode] = useState<string | null>(null);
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

  const tenantSubdomain = useMemo(() => {
    const host = window.location.hostname.toLowerCase();
    if (host.endsWith(".mcpfs.xyz")) {
      const sub = host.slice(0, -".mcpfs.xyz".length);
      if (sub && sub !== "api" && sub !== "www" && !sub.includes(".")) {
        return sub;
      }
    }
    return null;
  }, []);

  async function handleEmailSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const res = await apiRequest<AuthStartResponse>("POST", "/api/auth/start", {
        email: email.trim(),
        web: true,
        returnTo,
      });
      setDevCode(res.devCode ?? null);
      setStep("code");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to send sign-in email");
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
        setClaimToken(res.claimToken ?? "");
        setUsername(res.suggestedUsername ?? "");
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

  const previewName = (username.trim() || "you").toLowerCase();

  return (
    <main className="login-wrap">
      <section className="login-card">
        <div className="login-brand">
          <McpfsLogo size={26} />
          <span className="brand-name">mcpfs</span>
        </div>

        {error ? (
          <div className="alert-banner alert-error" role="alert">
            {error}
          </div>
        ) : null}

        {step === "email" ? (
          <>
            <h1 className="login-title">Sign in / Get started</h1>
            <p className="login-desc">
              Enter your email{tenantSubdomain ? ` for @${tenantSubdomain}` : ""} to sign in or
              create your account. We’ll send a one-click link and 6-digit code.
            </p>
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
                {busy ? "Sending code…" : "Continue with email"}
              </button>
            </form>
          </>
        ) : step === "code" ? (
          <>
            <h1 className="login-title">Enter your 6-digit code</h1>
            <p className="login-desc">
              We sent a sign-in link and code to <strong>{email}</strong>.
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
            <h1 className="login-title">Choose your username</h1>
            <p className="login-desc">
              Your personal mcpfs space will live at{" "}
              <strong className="mono">{previewName}.mcpfs.xyz</strong>.
            </p>
            <form className="form-stack" onSubmit={handleClaimSubmit}>
              <label className="field-group">
                <span className="field-label">Username</span>
                <div className="domain-input-wrap">
                  <input
                    className="domain-input mono"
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
                  <span className="domain-suffix mono">.mcpfs.xyz</span>
                </div>
              </label>
              <button type="submit" className="btn-primary btn-full" disabled={busy}>
                {busy ? "Creating account…" : "Create account & continue"}
              </button>
            </form>
          </>
        )}
      </section>
    </main>
  );
}
