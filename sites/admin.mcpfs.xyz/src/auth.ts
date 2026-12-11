export const SESSION_COOKIE_NAME = "mcpfs_admin_session";
export const OTP_TTL_MS = 10 * 60 * 1000;
export const OTP_RESEND_COOLDOWN_MS = 30 * 1000;
export const OTP_MAX_ATTEMPTS = 5;
export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function normalizeEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

export function parseAdminAllowlist(raw: string | undefined): ReadonlySet<string> {
  if (!raw) return new Set();
  const entries = raw
    .split(/[,\s;]+/)
    .map((item) => normalizeEmail(item))
    .filter((item) => item.includes("@") && item.length <= 254);
  return new Set(entries);
}

export function randomDigits(length = 6): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < length; i += 1) {
    out += String((bytes[i] ?? 0) % 10);
  }
  return out;
}

export function randomTokenHex(byteLen = 32): string {
  const bytes = new Uint8Array(byteLen);
  crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += (bytes[i] ?? 0).toString(16).padStart(2, "0");
  }
  return out;
}

export async function sha256Hex(input: string): Promise<string> {
  const encoded = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", encoded);
  const bytes = new Uint8Array(digest);
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += (bytes[i] ?? 0).toString(16).padStart(2, "0");
  }
  return out;
}

export function constantTimeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.byteLength !== bb.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < ab.byteLength; i += 1) {
    diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

export function readCookie(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  const parts = cookieHeader.split(";");
  for (const rawPart of parts) {
    const eq = rawPart.indexOf("=");
    if (eq <= 0) continue;
    const key = rawPart.slice(0, eq).trim();
    if (key === name) {
      const value = rawPart.slice(eq + 1).trim();
      return value.length > 0 ? value : null;
    }
  }
  return null;
}

export function buildSessionCookie(
  token: string,
  opts: { readonly secure: boolean; readonly maxAgeSec: number },
): string {
  const attrs = [
    `${SESSION_COOKIE_NAME}=${token}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${Math.max(0, Math.floor(opts.maxAgeSec))}`,
  ];
  if (opts.secure) {
    attrs.push("Secure");
  }
  return attrs.join("; ");
}

export function clearSessionCookie(secure: boolean): string {
  return buildSessionCookie("", { secure, maxAgeSec: 0 });
}

export function isValidCsrfMutation(req: Request): boolean {
  if (req.headers.get("x-requested-with") !== "fetch") {
    return false;
  }
  const origin = req.headers.get("origin");
  if (!origin) return true;
  try {
    return new URL(origin).origin === new URL(req.url).origin;
  } catch {
    return false;
  }
}

export function buildAdminOtpEmail(params: {
  readonly from: string;
  readonly to: string;
  readonly code: string;
  readonly expiresMinutes: number;
}): {
  readonly from: { readonly email: string; readonly name: string };
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  readonly html: string;
} {
  const safeCode = params.code.replace(/[^0-9]/g, "");
  return {
    from: { email: params.from, name: "mcpfs admin" },
    to: params.to,
    subject: `${safeCode} is your mcpfs admin code`,
    text: `Your mcpfs admin verification code is: ${safeCode}\n\nExpires in ${params.expiresMinutes} minutes.`,
    html: `<!doctype html><html lang="en"><body style="margin:0;padding:28px 16px;background:#fafafa;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#09090b;"><div style="max-width:420px;margin:0 auto;background:#fff;border:1px solid #e4e4e7;border-radius:12px;padding:24px;"><p style="margin:0 0 12px;font-size:13px;font-weight:600;color:#52525b;">mcpfs admin</p><p style="margin:0 0 12px;font-size:14px;">Your one-time verification code:</p><p style="margin:0 0 14px;font-size:28px;font-weight:700;letter-spacing:0.18em;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;">${safeCode}</p><p style="margin:0;font-size:12px;color:#71717a;">Expires in ${params.expiresMinutes} minutes.</p></div></body></html>`,
  };
}
