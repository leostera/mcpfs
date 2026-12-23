import { z } from "zod";

export class GroceryError extends Error {
  readonly code: string;
  readonly retryAfterSeconds?: number;

  constructor(code: string, message: string, retryAfterSeconds?: number) {
    super(message);
    this.name = "GroceryError";
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export const ConfigSchema = z.object({
  appName: z.string().regex(/^[A-Za-z][A-Za-z0-9._-]{0,63}$/),
  contact: z.string().min(3).max(200).refine((value) => {
    if (z.email().safeParse(value).success) return true;
    try {
      const url = new URL(value);
      return url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash && !/[\s()<>]/.test(value);
    } catch { return false; }
  }, "Set a public contact email or HTTPS support URL"),
}).strict();

export type GroceryConfig = z.infer<typeof ConfigSchema>;
export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;
export type Provider = "facts" | "prices";
export const MAX_UPSTREAM_BYTES = 262_144;
export const UPSTREAM_TIMEOUT_MS = 8_000;
const ORIGINS = {
  facts: "https://world.openfoodfacts.org",
  prices: "https://prices.openfoodfacts.org",
} as const;

// A single instance lives with the app, NOT with an individual MCP HTTP request.
// These conservative budgets cannot coordinate other processes sharing the same IP.
class ProviderBudget {
  readonly limit: number;
  readonly gapMs: number;
  readonly now: () => number;
  private calls: number[] = [];
  private blockedUntil = 0;
  private nextAt = 0;
  private active = false;

  constructor(limit: number, gapMs: number, now: () => number) {
    this.limit = limit;
    this.gapMs = gapMs;
    this.now = now;
  }

  acquire(): void {
    const now = this.now();
    this.calls = this.calls.filter((at) => at > now - 60_000);
    const oldest = this.calls[0] ?? now;
    const readyAt = Math.max(this.blockedUntil, this.nextAt,
      this.calls.length >= this.limit ? oldest + 60_000 : 0);
    if (this.active || now < readyAt) {
      throw new GroceryError("rate_limited", "Provider budget exhausted; wait before retrying.",
        Math.max(1, Math.ceil((readyAt - now) / 1000)));
    }
    this.calls.push(now);
    this.nextAt = now + this.gapMs;
    this.active = true;
  }

  release(): void { this.active = false; }

  defer(retryAfter: string | null): number {
    const now = this.now();
    const delay = retryAfterDelayMs(retryAfter, now);
    this.blockedUntil = Math.max(this.blockedUntil, now + delay);
    return Math.ceil((this.blockedUntil - now) / 1000);
  }
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const LONG_WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function parseHttpDate(value: string, now: number): number | null {
  // Accept the three HTTP-date productions, NOT Date.parse's permissive numeric/ISO syntax.
  const imf = /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}:\d{2}:\d{2}) GMT$/.exec(value);
  const obsolete = /^(Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday), (\d{2})-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-(\d{2}) (\d{2}:\d{2}:\d{2}) GMT$/.exec(value);
  const asctime = /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ( [1-9]|[12]\d|3[01]) (\d{2}:\d{2}:\d{2}) (\d{4})$/.exec(value);
  if (!imf && !obsolete && !asctime) return null;
  let weekday: string, day: string, month: string, year: number, time: string;
  if (imf) {
    [, weekday = "", day = "", month = "", , time = ""] = imf;
    year = Number(imf[4]);
  } else if (obsolete) {
    weekday = WEEKDAYS[LONG_WEEKDAYS.indexOf(obsolete[1] ?? "")] ?? "";
    day = obsolete[2] ?? ""; month = obsolete[3] ?? ""; time = obsolete[5] ?? "";
    const currentYear = new Date(now).getUTCFullYear();
    year = Math.floor(currentYear / 100) * 100 + Number(obsolete[4]);
    if (year > currentYear + 50) year -= 100;
  } else {
    weekday = asctime?.[1] ?? ""; month = asctime?.[2] ?? "";
    day = (asctime?.[3] ?? "").trim().padStart(2, "0");
    time = asctime?.[4] ?? ""; year = Number(asctime?.[5]);
  }
  const canonical = `${weekday}, ${day} ${month} ${String(year).padStart(4, "0")} ${time} GMT`;
  const parsed = Date.parse(canonical);
  // Round-trip rejects impossible dates, weekday mismatches and rolled-over times.
  return Number.isFinite(parsed) && new Date(parsed).toUTCString() === canonical ? parsed : null;
}

function retryAfterDelayMs(raw: string | null, now: number): number {
  const value = raw?.trim() ?? "";
  if (/^\d+$/.test(value)) {
    const seconds = Number(value);
    const delay = seconds * 1000;
    return Number.isSafeInteger(seconds) && Number.isSafeInteger(now + delay)
      ? Math.max(1000, delay) : 60_000;
  }
  const date = parseHttpDate(value, now);
  // Missing/malformed Retry-After must reserve the same conservative shared cooldown.
  return date === null ? 60_000 : Math.max(1000, date - now);
}

/** Anonymous, fixed-route GET client. Never forwards caller headers, URLs or credentials. */
export class GroceryProviderClient {
  readonly userAgent: string;
  private readonly fetchImpl: FetchLike;
  private readonly budgets: Record<Provider, ProviderBudget>;

  constructor(config: GroceryConfig, options: { fetchImpl?: FetchLike; now?: () => number } = {}) {
    const parsed = ConfigSchema.parse(config); // Fail before any network request.
    this.userAgent = `${parsed.appName}/0.1.0 (${parsed.contact})`;
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
    const now = options.now ?? Date.now;
    this.budgets = {
      facts: new ProviderBudget(15, 4100, now),
      prices: new ProviderBudget(60, 1000, now),
    };
  }

  product(barcode: string): Promise<unknown | null> {
    if (!/^\d{8,14}$/.test(barcode)) throw new GroceryError("invalid_input", "Invalid barcode");
    return this.get("facts", `/api/v3/product/${barcode}`, {
      fields: "code,product_name,brands,quantity,ingredients_text,allergens_tags,traces_tags,nutriments,nutrition_data_per,serving_size,countries_tags,last_modified_t",
    });
  }

  prices(query: Readonly<Record<string, string>>): Promise<unknown | null> {
    return this.get("prices", "/api/v1/prices", query);
  }

  price(id: number): Promise<unknown | null> {
    this.assertId(id);
    return this.get("prices", `/api/v1/prices/${id}`);
  }

  proof(id: number): Promise<unknown | null> {
    this.assertId(id);
    return this.get("prices", `/api/v1/proofs/${id}`);
  }

  private assertId(id: number): void {
    if (!Number.isSafeInteger(id) || id < 1) throw new GroceryError("invalid_input", "Invalid ID");
  }

  private async get(provider: Provider, path: string, query: Readonly<Record<string, string>> = {}): Promise<unknown | null> {
    const url = new URL(path, ORIGINS[provider]);
    if (url.origin !== ORIGINS[provider] || url.username || url.password || url.hash) {
      throw new GroceryError("blocked_url", "Only fixed provider HTTPS origins are allowed");
    }
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    const budget = this.budgets[provider];
    budget.acquire();
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new GroceryError("timeout", "Provider request timed out"));
      }, UPSTREAM_TIMEOUT_MS);
    });
    try {
      return await Promise.race([this.read(url, budget, controller.signal), deadline]);
    } catch (error) {
      if (error instanceof GroceryError) throw error;
      throw new GroceryError("upstream_unavailable", "Provider request failed; no automatic retry was made");
    } finally {
      clearTimeout(timer);
      controller.abort();
      budget.release();
    }
  }

  private async read(url: URL, budget: ProviderBudget, signal: AbortSignal): Promise<unknown | null> {
    const response = await this.fetchImpl(url.toString(), {
      method: "GET", redirect: "error", signal,
      headers: { "User-Agent": this.userAgent, Accept: "application/json" },
    });
    if (signal.aborted) {
      await response.body?.cancel();
      throw new GroceryError("timeout", "Provider request timed out");
    }
    if (response.status === 429 || (response.status === 503 && response.headers.has("Retry-After"))) {
      const seconds = budget.defer(response.headers.get("Retry-After"));
      await response.body?.cancel();
      throw new GroceryError("rate_limited", "Provider requested a pause; no automatic retry was made", seconds);
    }
    if (response.status === 404) {
      await response.body?.cancel();
      return null;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new GroceryError("upstream_error", `Provider returned HTTP ${response.status}`);
    }
    if (!/\bapplication\/(?:[\w.-]+\+)?json\b/i.test(response.headers.get("Content-Type") ?? "")) {
      await response.body?.cancel();
      throw new GroceryError("invalid_upstream", "Provider did not return JSON");
    }
    const text = await readBoundedBody(response, signal);
    try { return JSON.parse(text) as unknown; }
    catch { throw new GroceryError("invalid_upstream", "Provider returned malformed JSON"); }
  }
}

async function readBoundedBody(response: Response, signal: AbortSignal): Promise<string> {
  if (Number(response.headers.get("Content-Length")) > MAX_UPSTREAM_BYTES) {
    await response.body?.cancel();
    throw new GroceryError("response_too_large", "Provider response exceeded the byte limit");
  }
  const reader = response.body?.getReader();
  if (!reader) throw new GroceryError("invalid_upstream", "Provider returned an empty response");
  const abort = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", abort, { once: true });
  let size = 0;
  const chunks: Uint8Array[] = [];
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (signal.aborted) throw new GroceryError("timeout", "Provider request timed out");
      if (done) break;
      size += value.byteLength;
      if (size > MAX_UPSTREAM_BYTES) throw new GroceryError("response_too_large", "Provider response exceeded the byte limit");
      chunks.push(value);
    }
  } finally {
    signal.removeEventListener("abort", abort);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const all = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { all.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder().decode(all);
}
