import { ConfigSchema, type GroceryConfig } from "./provider.ts";

export const LOCAL_HOST = "127.0.0.1";
export const LOCAL_PORT = 8796;
export const LOCAL_ENDPOINT = `http://${LOCAL_HOST}:${LOCAL_PORT}/mcp`;

const CONFIG_HELP = {
  appName: "GROCERY_APP_NAME: set 1–64 characters, starting with a letter; use letters, digits, dots, underscores or hyphens.",
  contact: "GROCERY_CONTACT: set a public email or credential-free HTTPS support URL (no query, fragment, whitespace or parentheses; at most 200 characters).",
} as const;

type LocalConfigResult =
  | { ok: true; config: GroceryConfig }
  | { ok: false; diagnostics: string[] };

/** Reuse the provider's exact parser, but never echo supplied values or raw parser errors. */
export function readLocalConfig(env: Readonly<Record<string, string | undefined>>): LocalConfigResult {
  const parsed = ConfigSchema.safeParse({
    appName: env.GROCERY_APP_NAME ?? "",
    contact: env.GROCERY_CONTACT ?? "",
  });
  if (parsed.success) return { ok: true, config: parsed.data };
  const fields = new Set(parsed.error.issues.map((issue) => issue.path[0]));
  const diagnostics = (Object.keys(CONFIG_HELP) as (keyof typeof CONFIG_HELP)[])
    .filter((field) => fields.has(field)).map((field) => CONFIG_HELP[field]);
  return { ok: false, diagnostics };
}

export function localServerError(error: unknown): string {
  if (error && typeof error === "object" && "code" in error && error.code === "EADDRINUSE") {
    return `Cannot start: ${LOCAL_HOST}:${LOCAL_PORT} is already in use. Check the existing listener; no process was stopped and no alternate port was opened. Run npm run selftest to check this adapter without a listener.`;
  }
  return "Cannot start the local groceries server. Check local socket permissions and run npm run doctor, then npm run selftest. Startup itself does not contact providers.";
}
