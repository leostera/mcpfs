import { useState, type FormEvent } from "react";
import { requestOtp, verifyOtp } from "../api.ts";

interface LoginViewProps {
  readonly configured: boolean;
  readonly onAuthenticated: () => void;
}

export function LoginView({ configured, onAuthenticated }: LoginViewProps) {
  const [step, setStep] = useState<"email" | "code">("email");
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [banner, setBanner] = useState<{
    readonly kind: "ok" | "err";
    readonly text: string;
  } | null>(null);

  async function handleSendCode(e: FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    setBanner(null);
    try {
      await requestOtp(email.trim());
      setBanner({ kind: "ok", text: "If this email is allowlisted, a 6-digit code was sent." });
      setStep("code");
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof Error ? err.message : "Failed to send code" });
    } finally {
      setSubmitting(false);
    }
  }

  async function handleVerify(e: FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    setBanner(null);
    try {
      await verifyOtp(email.trim(), code.trim());
      onAuthenticated();
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof Error ? err.message : "Invalid code" });
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main className="login-shell">
      <section className="login-card">
        <div className="sidebar-brand" style={{ marginBottom: 18 }}>
          <span className="brand-mark" aria-hidden="true">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
              <rect
                x="3"
                y="4"
                width="18"
                height="16"
                rx="3"
                stroke="currentColor"
                strokeWidth="1.9"
              />
              <path d="M3 9.5H21" stroke="currentColor" strokeWidth="1.9" />
              <path d="M9.5 9.5V20" stroke="currentColor" strokeWidth="1.9" />
            </svg>
          </span>
          <span className="brand-wordmark">mcpfs</span>
          <span className="brand-badge">admin</span>
        </div>
        <h1>Sign in</h1>
        {!configured && (
          <div className="banner-err">ADMIN_EMAILS is not configured on this worker.</div>
        )}
        {banner && (
          <div className={banner.kind === "ok" ? "banner-ok" : "banner-err"}>{banner.text}</div>
        )}

        {step === "email" ? (
          <form onSubmit={handleSendCode}>
            <label className="field-label" htmlFor="admin-email">
              Admin email
            </label>
            <input
              id="admin-email"
              className="text-input"
              type="email"
              autoComplete="email"
              placeholder="you@domain.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
              autoFocus
            />
            <div className="btn-row">
              <button className="btn btn-primary" type="submit" disabled={submitting}>
                {submitting ? "Sending..." : "Send code"}
              </button>
            </div>
          </form>
        ) : (
          <form onSubmit={handleVerify}>
            <label className="field-label" htmlFor="admin-code">
              6-digit code
            </label>
            <input
              id="admin-code"
              className="text-input mono"
              inputMode="numeric"
              autoComplete="one-time-code"
              placeholder="000000"
              maxLength={8}
              value={code}
              onChange={(e) => setCode(e.target.value)}
              required
              autoFocus
            />
            <div className="btn-row">
              <button
                className="btn"
                type="button"
                disabled={submitting}
                onClick={() => {
                  setStep("email");
                  setBanner(null);
                }}
              >
                Back
              </button>
              <button className="btn btn-primary" type="submit" disabled={submitting}>
                {submitting ? "Verifying..." : "Verify"}
              </button>
            </div>
          </form>
        )}
      </section>
    </main>
  );
}
