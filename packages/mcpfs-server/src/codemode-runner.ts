import { RpcTarget } from "cloudflare:workers";
import { toCamelCaseIdentifier } from "./projection/projector.js";
import { redactString, redactUnknown } from "./secrets.js";
import {
  HttpError,
  isRecord,
  parseValidName,
  type McpToolCallResult,
  type RpcCallInput,
  type SessionRequestMeta,
  type ToolCatalogQuery,
  type ToolCatalogResult,
  type ToolSearchHit,
} from "./types.js";

export const CODEMODE_DEFAULTS = {
  timeoutMs: 30_000,
  maxToolCalls: 32,
  maxConcurrentCalls: 4,
  maxOutputBytes: 262_144, // 256 KiB
} as const;

export const CODEMODE_CEILINGS = {
  scriptBytes: 65_536, // 64 KiB
  timeoutMs: 60_000,
  maxToolCalls: 100,
  maxConcurrentCalls: 4,
  maxOutputBytes: 262_144, // 256 KiB
  maxLogLines: 2_000,
  maxSingleLogBytes: 16_384,
  maxErrorBytes: 16_384,
  cleanupGraceMs: 5_000,
  drainGraceMs: 250,
} as const;

export const CODEMODE_COMPATIBILITY_DATE = "2026-12-08";

export interface CodemodeWorkerStub {
  getEntrypoint(): unknown;
}

export interface CodemodeLoader {
  get(
    name: string | null,
    getCode: () => WorkerLoaderWorkerCode | Promise<WorkerLoaderWorkerCode>,
  ): CodemodeWorkerStub;
}

export type CodemodeDoResult<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly status: number;
      readonly error: string;
      readonly details?: unknown;
      readonly code?: number;
      readonly errorCode?: string;
      readonly extra?: Record<string, unknown>;
    };

export interface CodemodeAccountStub {
  queryToolCatalog(
    userId: string,
    query: ToolCatalogQuery,
    selfOrigin: string,
    allowedServers?: readonly string[],
  ): Promise<CodemodeDoResult<ToolCatalogResult>>;
  invokeTool(
    userId: string,
    input: RpcCallInput,
    selfOrigin: string,
    caller?: {
      readonly deviceId?: string;
      readonly allowedServers?: readonly string[];
      readonly requestMeta?: SessionRequestMeta;
    },
  ): Promise<CodemodeDoResult<McpToolCallResult>>;
}

export interface CodemodeAccountAuth {
  readonly userId: string;
  readonly deviceId?: string;
  readonly allowedServers?: readonly string[];
  readonly stub: CodemodeAccountStub;
}

export interface CodeRunLimits {
  readonly timeoutMs: number;
  readonly maxToolCalls: number;
  readonly maxConcurrentCalls: number;
  readonly maxOutputBytes: number;
}

export interface ParsedCodeRunInput {
  readonly code: string;
  readonly limits: CodeRunLimits;
}

export type CodeRunErrorCode =
  | "loader_unavailable"
  | "script_too_large"
  | "timeout_exceeded"
  | "max_tool_calls_exceeded"
  | "server_not_allowed"
  | "unawaited_tool_calls"
  | "syntax_error"
  | "runtime_error"
  | "worker_error";

export interface CodeRunSuccess {
  readonly ok: true;
  readonly result: unknown;
  readonly logs: readonly string[];
  readonly toolCalls: number;
  readonly durationMs: number;
  readonly truncated?: true;
}

export interface CodeRunFailure {
  readonly ok: false;
  readonly error: string;
  readonly code: CodeRunErrorCode;
  readonly logs: readonly string[];
  readonly toolCalls: number;
  readonly durationMs: number;
  readonly truncated?: true;
}

export type CodeRunOutcome = CodeRunSuccess | CodeRunFailure;

export type CodemodeResultMode = "value" | "raw";

export type CodemodeToolCaller = (
  server: string,
  tool: string,
  input: Record<string, unknown>,
  run: CodeRunScope,
  resultMode?: CodemodeResultMode,
) => Promise<unknown>;

const utf8Encoder = new TextEncoder();

export function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

export class CodeRunLimitError extends Error {
  constructor(
    readonly code: "timeout_exceeded" | "max_tool_calls_exceeded",
    message: string,
  ) {
    super(message);
    this.name = "CodeRunLimitError";
  }
}

/**
 * Per-run fixed deadline, abort signal, and terminal limit latch.
 * Once a budget limit trips, it remains terminal even if untrusted script code
 * catches the thrown error inside a try/catch block.
 */
export class CodeRunScope {
  readonly limits: Readonly<CodeRunLimits>;
  readonly deadline: number;
  readonly startedAt: number;
  private readonly controller = new AbortController();
  private readonly cancelers = new Set<() => Promise<unknown>>();
  private ended = false;
  limitBroken: CodeRunLimitError | null = null;

  constructor(
    limits: Readonly<CodeRunLimits>,
    private readonly now: () => number = Date.now,
  ) {
    this.limits = Object.freeze({ ...limits });
    this.startedAt = this.now();
    this.deadline = this.startedAt + limits.timeoutMs;
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  get closed(): boolean {
    return this.ended || this.signal.aborted;
  }

  elapsedMs(): number {
    return Math.max(0, this.now() - this.startedAt);
  }

  remainingMs(): number {
    if (this.closed) {
      throw this.limitBroken ?? new Error("Code execution has ended");
    }
    const remaining = Math.floor(this.deadline - this.now());
    if (remaining < 1) {
      throw this.fail(
        "timeout_exceeded",
        `Execution timeout exceeded (${this.limits.timeoutMs} ms)`,
      );
    }
    return remaining;
  }

  check(): void {
    this.remainingMs();
  }

  fail(
    code: "timeout_exceeded" | "max_tool_calls_exceeded",
    message: string,
  ): CodeRunLimitError {
    this.limitBroken ??= new CodeRunLimitError(code, message);
    this.abort(this.limitBroken);
    return this.limitBroken;
  }

  abort(reason: Error): void {
    if (!this.controller.signal.aborted) {
      this.controller.abort(reason);
    }
  }

  onCancel(cancel: () => Promise<unknown>): () => void {
    this.check();
    this.cancelers.add(cancel);
    return () => {
      this.cancelers.delete(cancel);
    };
  }

  async close(): Promise<void> {
    if (this.ended) return;
    this.ended = true;
    const cancelers = [...this.cancelers];
    this.cancelers.clear();
    this.abort(new Error("Code execution has ended"));
    if (cancelers.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled(cancelers.map((fn) => Promise.resolve().then(fn))),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, CODEMODE_CEILINGS.cleanupGraceMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
}

export function parseCodeRunInput(raw: unknown): ParsedCodeRunInput {
  if (!isRecord(raw)) {
    throw new HttpError(400, "Request body must be a JSON object");
  }
  const code = raw.code;
  if (typeof code !== "string" || code.trim().length === 0) {
    throw new HttpError(400, "Field 'code' must be a non-empty JavaScript string");
  }
  const codeBytes = utf8ByteLength(code);
  if (codeBytes > CODEMODE_CEILINGS.scriptBytes) {
    throw new HttpError(
      400,
      `Field 'code' exceeds maximum size of ${CODEMODE_CEILINGS.scriptBytes} bytes (got ${codeBytes} bytes)`,
      undefined,
      "script_too_large",
    );
  }

  const timeoutMs = parseBoundedOptionalInt(
    raw.timeoutMs,
    "timeoutMs",
    CODEMODE_DEFAULTS.timeoutMs,
    1,
    CODEMODE_CEILINGS.timeoutMs,
  );
  const maxToolCalls = parseBoundedOptionalInt(
    raw.maxToolCalls,
    "maxToolCalls",
    CODEMODE_DEFAULTS.maxToolCalls,
    1,
    CODEMODE_CEILINGS.maxToolCalls,
  );
  const maxOutputBytes = parseBoundedOptionalInt(
    raw.maxOutputBytes,
    "maxOutputBytes",
    CODEMODE_DEFAULTS.maxOutputBytes,
    1024,
    CODEMODE_CEILINGS.maxOutputBytes,
  );

  return {
    code,
    limits: {
      timeoutMs,
      maxToolCalls,
      maxConcurrentCalls: CODEMODE_DEFAULTS.maxConcurrentCalls,
      maxOutputBytes,
    },
  };
}

function parseBoundedOptionalInt(
  raw: unknown,
  field: string,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < min || raw > max) {
    throw new HttpError(400, `Field '${field}' must be an integer between ${min} and ${max}`);
  }
  return raw;
}

export function assertServerAllowedForCodemode(
  server: string,
  allowedServers: readonly string[] | undefined,
): void {
  if (allowedServers !== undefined && !allowedServers.includes(server)) {
    throw new HttpError(
      403,
      `Device session is not allowed to access server "${server}"`,
      undefined,
      "server_not_allowed",
      { server },
    );
  }
}

/**
 * Ephemeral per-request RPC bridge passed into the network-isolated Dynamic Worker.
 * Enforces `allowedServers` scoping, `maxToolCalls`, concurrency caps, and trusted
 * `console.log` accounting at the host boundary.
 */
export class McpfsToolBridge extends RpcTarget {
  private calls = 0;
  private running = 0;
  private readonly waiting: Array<() => void> = [];
  private readonly inFlight = new Set<Promise<unknown>>();
  private closed = false;
  private dispatchedCount = 0;
  private readonly logLines: string[] = [];
  private logBytes = 2; // "[]"
  private logTruncated = false;
  private deniedServerError: string | null = null;

  constructor(
    private readonly caller: CodemodeToolCaller,
    private readonly run: CodeRunScope,
    private readonly allowedServers?: readonly string[],
    private readonly toolAliasMap?: ReadonlyMap<string, ReadonlyMap<string, string>>,
  ) {
    super();
  }

  get toolCalls(): number {
    return this.dispatchedCount;
  }

  get admittedCalls(): number {
    return this.calls;
  }

  get pending(): number {
    return this.running + this.waiting.length;
  }

  get logs(): readonly string[] {
    return this.logLines;
  }

  get truncated(): boolean {
    return this.logTruncated;
  }

  get lastDeniedError(): string | null {
    return this.deniedServerError;
  }

  log(line: unknown): void {
    this.run.check();
    if (this.closed) return;
    if (typeof line !== "string") {
      throw new Error("Console output must be text");
    }
    if (this.logTruncated || this.logLines.length >= CODEMODE_CEILINGS.maxLogLines) {
      this.logTruncated = true;
      return;
    }

    const bounded =
      utf8ByteLength(line) > CODEMODE_CEILINGS.maxSingleLogBytes
        ? `${sliceUtf8(line, CODEMODE_CEILINGS.maxSingleLogBytes)}... [truncated]`
        : line;
    const entryBytes =
      utf8ByteLength(JSON.stringify(bounded)) + (this.logLines.length > 0 ? 1 : 0);

    if (this.logBytes + entryBytes > this.run.limits.maxOutputBytes) {
      const suffix = "... [truncated]";
      const overhead = utf8ByteLength(JSON.stringify(suffix)) + (this.logLines.length > 0 ? 1 : 0);
      const remainingJsonBytes = this.run.limits.maxOutputBytes - this.logBytes - overhead;
      if (remainingJsonBytes > 16) {
        const partial = `${sliceForJsonStringBytes(bounded, remainingJsonBytes)}${suffix}`;
        const partialBytes =
          utf8ByteLength(JSON.stringify(partial)) + (this.logLines.length > 0 ? 1 : 0);
        if (this.logBytes + partialBytes <= this.run.limits.maxOutputBytes) {
          this.logLines.push(partial);
          this.logBytes += partialBytes;
        }
      }
      this.logTruncated = true;
      return;
    }

    if (bounded !== line) {
      this.logTruncated = true;
    }
    this.logBytes += entryBytes;
    this.logLines.push(bounded);
  }

  async callTool(
    server: string,
    tool: string,
    inputJson: string,
    resultMode: CodemodeResultMode = "value",
  ): Promise<string> {
    this.run.check();
    if (resultMode !== "value" && resultMode !== "raw") {
      throw new HttpError(400, 'resultMode must be "value" or "raw"');
    }
    if (this.closed) {
      throw new Error("Code execution has ended");
    }
    if (typeof server !== "string" || !server.trim()) {
      throw new HttpError(400, "Server name must be a non-empty string");
    }
    const validServer = parseValidName(server.trim(), "server name");
    try {
      assertServerAllowedForCodemode(validServer, this.allowedServers);
    } catch (err) {
      if (err instanceof HttpError && err.errorCode === "server_not_allowed") {
        this.deniedServerError = err.message;
      }
      throw err;
    }

    if (typeof tool !== "string" || !tool.trim()) {
      throw new HttpError(400, "Tool name must be a non-empty string");
    }
    const rawToolName = tool.trim();
    const resolvedTool =
      this.toolAliasMap?.get(validServer)?.get(rawToolName) ?? rawToolName;

    let parsedInput: unknown = {};
    if (typeof inputJson === "string" && inputJson.trim().length > 0) {
      try {
        parsedInput = JSON.parse(inputJson);
      } catch {
        throw new HttpError(400, "Tool arguments must be valid JSON");
      }
    }
    if (!isRecord(parsedInput)) {
      throw new HttpError(400, "Tool arguments must be a JSON object");
    }

    // Charge maxToolCalls admission BEFORE waiting on concurrency semaphore.
    if (this.calls >= this.run.limits.maxToolCalls) {
      throw this.run.fail(
        "max_tool_calls_exceeded",
        `maxToolCalls budget exceeded (limit: ${this.run.limits.maxToolCalls})`,
      );
    }
    this.calls++;

    const concurrency = Math.min(
      this.run.limits.maxConcurrentCalls,
      this.run.limits.maxToolCalls,
    );
    await this.acquireConcurrencySlot(concurrency);

    this.run.check();
    if (this.closed) {
      throw new Error("Code execution has ended");
    }

    this.running++;
    this.dispatchedCount++;
    let callPromise: Promise<unknown>;
    let tracked: Promise<void> | undefined;
    try {
      callPromise = this.caller(validServer, resolvedTool, parsedInput, this.run, resultMode);
      tracked = callPromise.then(
        () => undefined,
        () => undefined,
      );
      this.inFlight.add(tracked);
      const value = await callPromise;
      return JSON.stringify(value ?? null);
    } catch (err) {
      if (err instanceof CodeRunLimitError) {
        this.run.limitBroken ??= err;
        this.run.abort(err);
      }
      if (err instanceof HttpError && err.errorCode === "server_not_allowed") {
        this.deniedServerError = err.message;
      }
      throw new Error(err instanceof Error ? err.message : String(err));
    } finally {
      if (tracked) {
        this.inFlight.delete(tracked);
      }
      this.running--;
      this.waiting.shift()?.();
    }
  }

  private acquireConcurrencySlot(concurrency: number): Promise<void> {
    if (this.closed || this.running < concurrency) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.waiting.push(resolve);
    }).then(() => this.acquireConcurrencySlot(concurrency));
  }

  close(): void {
    this.closed = true;
    for (const wake of this.waiting.splice(0)) {
      wake();
    }
  }

  async drain(graceMs: number): Promise<void> {
    if (this.inFlight.size === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled([...this.inFlight]),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, graceMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
}

const RUNNER_MODULE_SOURCE = `import { WorkerEntrypoint } from "cloudflare:workers";

// Capture built-in primitives before untrusted user code can monkey-patch globals.
const safeJsonStringify = JSON.stringify;
const safeJsonParse = JSON.parse;
const safeStructuredClone = structuredClone;
const safePromiseAll = Promise.all.bind(Promise);
const safePromiseResolve = Promise.resolve.bind(Promise);

const BLOCKED_PROXY_PROPS = new Set([
  "then",
  "toJSON",
  "constructor",
  "__proto__",
  "prototype",
  "valueOf",
  "toString",
  "inspect",
]);

function formatValue(value) {
  if (typeof value === "string") return value;
  try {
    const encoded = safeJsonStringify(value);
    return encoded === undefined ? String(value) : encoded;
  } catch {
    return String(value);
  }
}

function adjustUserStack(raw) {
  return String(raw).replace(/user\\.js:(\\d+):(\\d+)/g, (_, lineStr, colStr) => {
    const line = Number(lineStr);
    return "code:" + (line > 1 ? line - 1 : line) + ":" + colStr;
  });
}

function formatCaughtError(err) {
  return err instanceof Error
    ? adjustUserStack(err.stack || (err.name + ": " + err.message))
    : formatValue(err);
}

export default class extends WorkerEntrypoint {
  async evaluate(bridge, toolsJson, maxSingleLogBytes) {
    const tools = safeJsonParse(toolsJson);
    const pendingLogs = [];
    let loggingError = null;
    const trackLog = (p) => {
      pendingLogs.push(safePromiseResolve(p).catch((err) => {
        loggingError = err;
      }));
    };
    const flushLogs = async () => {
      if (pendingLogs.length === 0) return;
      await safePromiseAll(pendingLogs.splice(0));
      if (loggingError) {
        const err = loggingError;
        loggingError = null;
        throw err;
      }
    };

    const emitLog = (...values) => {
      let line = values.map(formatValue).join(" ");
      if (line.length > maxSingleLogBytes) {
        line = line.slice(0, maxSingleLogBytes) + "... [truncated]";
      }
      trackLog(bridge.log(line));
    };

    const sandboxConsole = {
      log: emitLog,
      info: emitLog,
      warn: emitLog,
      error: emitLog,
      debug: emitLog,
    };

    const inflightCalls = [];
    const makeServerProxy = (serverName) =>
      new Proxy(
        {},
        {
          get(_, toolName) {
            if (typeof toolName !== "string" || BLOCKED_PROXY_PROPS.has(toolName)) {
              return undefined;
            }
            return (input = {}, options = {}) => {
              const callPromise = (async () => {
                await flushLogs();
                const encoded = safeJsonStringify(input ?? {});
                const resultMode = options?.resultMode === undefined ? "value" : options.resultMode;
                const raw = await bridge.callTool(serverName, toolName, encoded ?? "{}", resultMode);
                return safeJsonParse(raw);
              })();
              inflightCalls.push(callPromise);
              return callPromise;
            };
          },
        },
      );

    const rootProxy = new Proxy(
      {},
      {
        get(_, prop) {
          if (prop === "tools") {
            return () => safeStructuredClone(tools);
          }
          if (typeof prop !== "string" || BLOCKED_PROXY_PROPS.has(prop)) {
            return undefined;
          }
          return makeServerProxy(prop);
        },
      },
    );

    // Phase 1: Compile/load user.js. Only module parse errors here are syntax_error.
    let userFn;
    try {
      const mod = await import("./user.js");
      userFn = mod.default;
      if (typeof userFn !== "function") {
        throw new TypeError("Code module did not export an executable function");
      }
    } catch (err) {
      return {
        ok: false,
        error: formatCaughtError(err),
        errorKind: err instanceof SyntaxError ? "syntax_error" : "runtime_error",
      };
    }

    // Phase 2: Execute user code. Any thrown error (including runtime JSON.parse SyntaxError)
    // is a runtime_error, never misclassified as a syntax_error.
    try {
      const result = await userFn(rootProxy, rootProxy, sandboxConsole);
      await flushLogs();
      let serialized = null;
      if (result !== undefined) {
        const jsonText = safeJsonStringify(result);
        serialized = jsonText === undefined ? null : safeJsonParse(jsonText);
      }
      return { ok: true, result: serialized };
    } catch (err) {
      await flushLogs().catch(() => {});
      return {
        ok: false,
        error: formatCaughtError(err),
        errorKind: "runtime_error",
      };
    } finally {
      for (const p of inflightCalls) {
        p.catch(() => {});
      }
    }
  }
}
`;

export function buildUserModuleSource(code: string): string {
  if (isSingleArrowFunctionExpression(code)) {
    const trimmed = stripTrailingCommentsAndSemicolon(code);
    return `export default async function __mcpfsUserMain(mcpfs, servers, console) {\nreturn await (\n${trimmed}\n)();\n}\n`;
  }
  return `export default async function __mcpfsUserMain(mcpfs, servers, console) {\n${code}\n}\n`;
}

function stripTrailingCommentsAndSemicolon(code: string): string {
  let text = code.trim();
  let changed = true;
  while (changed) {
    changed = false;
    const withoutSemi = text.replace(/;\s*$/, "").trimEnd();
    if (withoutSemi !== text) {
      text = withoutSemi;
      changed = true;
    }
    const withoutBlock = text.replace(/\/\*[\s\S]*?\*\/\s*$/, "").trimEnd();
    if (withoutBlock !== text) {
      text = withoutBlock;
      changed = true;
    }
    const withoutLine = text.replace(/(?:^|\n)[ \t]*\/\/[^\n]*$/, "").trimEnd();
    if (withoutLine !== text) {
      text = withoutLine;
      changed = true;
    }
  }
  return text;
}

/**
 * Detect when a caller passes a single bare arrow function expression
 * (e.g. `async () => { ... }` or `async () => 42`) rather than a raw function body,
 * so both Pi-style function bodies and Axo-style arrow functions work seamlessly.
 */
function isSingleArrowFunctionExpression(code: string): boolean {
  const trimmed = stripTrailingCommentsAndSemicolon(code);
  const headerMatch = /^(?:async\s+)?\(\s*\)\s*=>\s*/.exec(trimmed);
  if (!headerMatch) return false;
  const bodyStart = headerMatch[0].length;
  if (bodyStart >= trimmed.length) return false;

  if (trimmed.charAt(bodyStart) !== "{") {
    return !trimmed.slice(bodyStart).includes("\n") && !trimmed.slice(bodyStart).includes(";");
  }

  let depth = 0;
  let quote: "'" | '"' | "`" | null = null;
  let escaped = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = bodyStart; i < trimmed.length; i++) {
    const ch = trimmed.charAt(i);
    const next = trimmed.charAt(i + 1);

    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (quote !== null) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }

    if (ch === "/" && next === "/") {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) {
        const rest = trimmed.slice(i + 1).trim();
        return rest.length === 0 || /^\/\/[^\n]*$/.test(rest);
      }
    }
  }
  return false;
}

interface IsolateEvaluateResult {
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: string;
  readonly errorKind?: "syntax_error" | "runtime_error";
}

type EvaluationPromise = Promise<unknown>;

interface SandboxEntrypoint {
  evaluate(
    bridge: McpfsToolBridge,
    toolsJson: string,
    maxSingleLogBytes: number,
  ): EvaluationPromise;
}

function isSandboxEntrypoint(value: unknown): value is SandboxEntrypoint {
  return (
    typeof value === "object" &&
    value !== null &&
    "evaluate" in value &&
    typeof Reflect.get(value, "evaluate") === "function"
  );
}

export interface ExecuteCodemodeOptions {
  readonly loader: CodemodeLoader | undefined;
  readonly input: ParsedCodeRunInput;
  readonly caller: CodemodeToolCaller;
  readonly allowedServers?: readonly string[];
  readonly scopedTools?: readonly ToolSearchHit[];
  readonly redactionPatterns?: readonly string[];
}

export async function executeCodemode(
  options: ExecuteCodemodeOptions,
): Promise<CodeRunOutcome> {
  const { loader, input, caller, allowedServers, scopedTools = [], redactionPatterns = [] } =
    options;

  if (!loader) {
    return {
      ok: false,
      code: "loader_unavailable",
      error:
        "Cloud Code Mode (run_code) requires the Cloudflare WorkerLoader binding (LOADER), which is not configured on this server. Use search_tools, describe_tool, and call_tool instead.",
      logs: [],
      toolCalls: 0,
      durationMs: 0,
    };
  }

  const run = new CodeRunScope(input.limits);
  const aliasMap = buildToolAliasMap(scopedTools);
  const bridge = new McpfsToolBridge(caller, run, allowedServers, aliasMap);
  const userModuleSource = buildUserModuleSource(input.code);
  // Fresh per-run isolate ID prevents any cross-tenant or cross-run globalThis reuse.
  const isolateId = `mcpfs-codemode:${crypto.randomUUID()}`;

  let timer: ReturnType<typeof setTimeout> | undefined;
  let evaluation: EvaluationPromise | undefined;
  let entrypoint: unknown;

  const aborted = new Promise<IsolateEvaluateResult>((resolve) => {
    run.signal.addEventListener(
      "abort",
      () => {
        bridge.close();
        resolve({
          ok: false,
          error: run.limitBroken?.message ?? "Code execution aborted",
          errorKind: "runtime_error",
        });
      },
      { once: true },
    );
  });

  try {
    timer = setTimeout(() => {
      run.fail(
        "timeout_exceeded",
        `Execution timeout exceeded (${input.limits.timeoutMs} ms)`,
      );
    }, run.remainingMs());

    // Strict isolate isolation: ZERO outbound internet (`globalOutbound: null`)
    // and ZERO env secrets/bindings (`env: {}`). Only the scoped RpcTarget bridge is passed.
    const worker = loader.get(isolateId, () => ({
      compatibilityDate: CODEMODE_COMPATIBILITY_DATE,
      mainModule: "runner.js",
      modules: {
        "runner.js": RUNNER_MODULE_SOURCE,
        "user.js": userModuleSource,
      },
      env: {},
      globalOutbound: null,
    }));

    entrypoint = worker.getEntrypoint();
    if (!isSandboxEntrypoint(entrypoint)) {
      throw new Error("Dynamic Worker entrypoint missing evaluate() method");
    }
    run.check();
    evaluation = entrypoint.evaluate(
      bridge,
      JSON.stringify(scopedTools),
      CODEMODE_CEILINGS.maxSingleLogBytes,
    );

    const rawOutcome = await Promise.race([
      evaluation.then(normalizeIsolateOutcome).catch((err: unknown): IsolateEvaluateResult => {
        const message = err instanceof Error ? err.message : String(err);
        const isSyntax =
          err instanceof SyntaxError || /syntaxerror/i.test(message);
        return {
          ok: false,
          error: message,
          errorKind: isSyntax ? "syntax_error" : "runtime_error",
        };
      }),
      aborted,
    ]);

    const durationMs = run.elapsedMs();
    const toolCalls = bridge.toolCalls;
    const rawLogs = [...bridge.logs];

    // Terminal budget errors always win even if the script caught them.
    if (run.limitBroken) {
      const budgeted = applyErrorBudget(
        redactString(run.limitBroken.message, redactionPatterns),
        scrubLogs(rawLogs, redactionPatterns),
        input.limits.maxOutputBytes,
        bridge.truncated,
      );
      return {
        ok: false,
        code: run.limitBroken.code,
        error: budgeted.error,
        logs: budgeted.logs,
        toolCalls,
        durationMs,
        ...(budgeted.truncated ? { truncated: true as const } : {}),
      };
    }

    if (rawOutcome.ok && bridge.pending > 0) {
      const budgeted = applyErrorBudget(
        "Code returned with unawaited tool calls",
        scrubLogs(rawLogs, redactionPatterns),
        input.limits.maxOutputBytes,
        bridge.truncated,
      );
      return {
        ok: false,
        code: "unawaited_tool_calls",
        error: budgeted.error,
        logs: budgeted.logs,
        toolCalls,
        durationMs,
        ...(budgeted.truncated ? { truncated: true as const } : {}),
      };
    }

    if (!rawOutcome.ok) {
      const rawError = rawOutcome.error ?? "Code execution failed";
      const isDenied =
        bridge.lastDeniedError !== null && rawError.includes(bridge.lastDeniedError);
      const code: CodeRunErrorCode = isDenied
        ? "server_not_allowed"
        : rawOutcome.errorKind === "syntax_error"
          ? "syntax_error"
          : "runtime_error";
      const budgeted = applyErrorBudget(
        redactString(rawError, redactionPatterns),
        scrubLogs(rawLogs, redactionPatterns),
        input.limits.maxOutputBytes,
        bridge.truncated,
      );
      return {
        ok: false,
        code,
        error: budgeted.error,
        logs: budgeted.logs,
        toolCalls,
        durationMs,
        ...(budgeted.truncated ? { truncated: true as const } : {}),
      };
    }

    const scrubbedResult = redactUnknown(rawOutcome.result ?? null, redactionPatterns);
    const scrubbedLogs = scrubLogs(rawLogs, redactionPatterns);
    const budgeted = applyOutputBudget(
      scrubbedResult,
      scrubbedLogs,
      input.limits.maxOutputBytes,
      bridge.truncated,
    );

    return {
      ok: true,
      result: budgeted.result,
      logs: budgeted.logs,
      toolCalls,
      durationMs,
      ...(budgeted.truncated ? { truncated: true as const } : {}),
    };
  } catch (err) {
    const durationMs = run.elapsedMs();
    const message = err instanceof Error ? err.message : String(err);
    const isSyntax = err instanceof SyntaxError || /syntaxerror/i.test(message);
    const budgeted = applyErrorBudget(
      redactString(run.limitBroken?.message ?? message, redactionPatterns),
      scrubLogs([...bridge.logs], redactionPatterns),
      input.limits.maxOutputBytes,
      bridge.truncated,
    );
    return {
      ok: false,
      code: run.limitBroken?.code ?? (isSyntax ? "syntax_error" : "worker_error"),
      error: budgeted.error,
      logs: budgeted.logs,
      toolCalls: bridge.toolCalls,
      durationMs,
      ...(budgeted.truncated ? { truncated: true as const } : {}),
    };
  } finally {
    clearTimeout(timer);
    bridge.close();
    try {
      await run.close();
      await bridge.drain(CODEMODE_CEILINGS.drainGraceMs);
    } finally {
      disposeRpc(evaluation);
      disposeRpc(entrypoint);
    }
  }
}

export async function runAccountCodemode(params: {
  readonly loader: CodemodeLoader | undefined;
  readonly auth: CodemodeAccountAuth;
  readonly input: ParsedCodeRunInput;
  readonly selfOrigin: string;
  readonly requestMeta?: SessionRequestMeta;
  readonly redactionPatterns?: readonly string[];
}): Promise<CodeRunOutcome> {
  const { loader, auth, input, selfOrigin, requestMeta, redactionPatterns } = params;

  const scopedTools = await loadScopedToolsBestEffort(auth, selfOrigin);

  const hasRequestMeta =
    requestMeta !== undefined &&
    (requestMeta.ip !== undefined ||
      requestMeta.location !== undefined ||
      requestMeta.userAgent !== undefined);

  const caller: CodemodeToolCaller = async (server, tool, toolArgs, run, resultMode) => {
    const invokePromise = auth.stub.invokeTool(
      auth.userId,
      { server, tool, arguments: toolArgs },
      selfOrigin,
      {
        deviceId: auth.deviceId ?? "unknown",
        ...(auth.allowedServers !== undefined ? { allowedServers: auth.allowedServers } : {}),
        ...(hasRequestMeta ? { requestMeta } : {}),
      },
    );
    const res = await raceWithAbort(invokePromise, run.signal);
    if (!res.ok) {
      throw new HttpError(res.status, res.error, res.details, res.errorCode, res.extra);
    }
    // Raw mode mirrors the generated client's callMCPToolRaw, including isError.
    return resultMode === "raw" ? res.value : unwrapMcpToolCallResult(res.value);
  };

  return executeCodemode({
    loader,
    input,
    caller,
    ...(auth.allowedServers !== undefined ? { allowedServers: auth.allowedServers } : {}),
    scopedTools,
    ...(redactionPatterns ? { redactionPatterns } : {}),
  });
}

async function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error("Code execution aborted");
  }
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      reject(signal.reason instanceof Error ? signal.reason : new Error("Code execution aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, abortPromise]);
  } finally {
    if (onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

async function loadScopedToolsBestEffort(
  auth: CodemodeAccountAuth,
  selfOrigin: string,
): Promise<readonly ToolSearchHit[]> {
  try {
    const res = await auth.stub.queryToolCatalog(
      auth.userId,
      { mode: "search", query: "", limit: 50 },
      selfOrigin,
      auth.allowedServers,
    );
    if (res.ok && "tools" in res.value && Array.isArray(res.value.tools)) {
      return res.value.tools;
    }
  } catch {
    // Tool catalog preloading is best-effort; direct mcpfs.<server>.<tool>() still works.
  }
  return [];
}

function buildToolAliasMap(
  tools: readonly ToolSearchHit[],
): Map<string, Map<string, string>> {
  const byServer = new Map<string, Map<string, string>>();
  for (const hit of tools) {
    let map = byServer.get(hit.server);
    if (!map) {
      map = new Map<string, string>();
      byServer.set(hit.server, map);
    }
    map.set(hit.tool, hit.tool);
    const camel = toCamelCaseIdentifier(hit.tool);
    if (!map.has(camel)) {
      map.set(camel, hit.tool);
    }
  }
  return byServer;
}

export function unwrapMcpToolCallResult(result: McpToolCallResult): unknown {
  if (result.isError === true) {
    const msg = extractErrorTextFromResult(result);
    throw new Error(msg);
  }
  if ("structuredContent" in result && result.structuredContent !== undefined) {
    return result.structuredContent;
  }
  if (
    result.content.length === 1 &&
    result.content[0]?.type === "text" &&
    typeof result.content[0].text === "string"
  ) {
    const text = result.content[0].text;
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  return result.content;
}

function extractErrorTextFromResult(result: McpToolCallResult): string {
  for (const block of result.content) {
    if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
      return block.text.trim();
    }
  }
  if ("structuredContent" in result && result.structuredContent !== undefined) {
    try {
      return JSON.stringify(result.structuredContent);
    } catch {
      // Fall through to generic message.
    }
  }
  return "Tool returned an error response";
}

export function applyOutputBudget(
  result: unknown,
  logs: readonly string[],
  maxOutputBytes: number,
  alreadyTruncated: boolean,
): { readonly result: unknown; readonly logs: readonly string[]; readonly truncated: boolean } {
  const initialBytes = utf8ByteLength(JSON.stringify({ result, logs }));
  if (initialBytes <= maxOutputBytes) {
    return { result, logs, truncated: alreadyTruncated };
  }

  // Reserve up to 25% of the budget for logs and the rest for the result preview.
  const logBudget = Math.max(64, Math.floor(maxOutputBytes * 0.25));
  const boundedLogs = trimLogsToBudget(logs, logBudget);

  const serializedResult = JSON.stringify(result) ?? "null";
  const originalBytes = utf8ByteLength(serializedResult);
  const suffix = "... [truncated]";
  const skeletonBytes = utf8ByteLength(
    JSON.stringify({
      result: { truncated: true, originalBytes, preview: suffix },
      logs: boundedLogs,
    }),
  );
  const previewJsonBudget = Math.max(0, maxOutputBytes - skeletonBytes);
  const preview = `${sliceForJsonStringBytes(serializedResult, previewJsonBudget)}${suffix}`;

  return {
    result: {
      truncated: true,
      originalBytes,
      preview,
    },
    logs: boundedLogs,
    truncated: true,
  };
}

function applyErrorBudget(
  error: string,
  logs: readonly string[],
  maxOutputBytes: number,
  alreadyTruncated: boolean,
): { readonly error: string; readonly logs: readonly string[]; readonly truncated: boolean } {
  const cappedError =
    utf8ByteLength(error) > CODEMODE_CEILINGS.maxErrorBytes
      ? `${sliceUtf8(error, CODEMODE_CEILINGS.maxErrorBytes)}... [truncated]`
      : error;
  const initialBytes = utf8ByteLength(JSON.stringify({ error: cappedError, logs }));
  if (initialBytes <= maxOutputBytes) {
    return {
      error: cappedError,
      logs,
      truncated: alreadyTruncated || cappedError !== error,
    };
  }

  const logBudget = Math.max(64, Math.floor(maxOutputBytes * 0.25));
  const boundedLogs = trimLogsToBudget(logs, logBudget);
  const suffix = "... [truncated]";
  const skeletonBytes = utf8ByteLength(
    JSON.stringify({ error: suffix, logs: boundedLogs }),
  );
  const errorJsonBudget = Math.max(0, maxOutputBytes - skeletonBytes);
  const boundedError = `${sliceForJsonStringBytes(cappedError, errorJsonBudget)}${suffix}`;

  return {
    error: boundedError,
    logs: boundedLogs,
    truncated: true,
  };
}

function trimLogsToBudget(logs: readonly string[], maxLogBytes: number): readonly string[] {
  const boundedLogs: string[] = [];
  let usedLogBytes = 2; // "[]"
  for (const line of logs) {
    const lineBytes = utf8ByteLength(JSON.stringify(line)) + (boundedLogs.length > 0 ? 1 : 0);
    if (usedLogBytes + lineBytes > maxLogBytes) break;
    boundedLogs.push(line);
    usedLogBytes += lineBytes;
  }
  return boundedLogs;
}

function scrubLogs(
  logs: readonly string[],
  patterns: readonly string[],
): readonly string[] {
  if (patterns.length === 0) return logs;
  return logs.map((line) => redactString(line, patterns));
}

function sliceUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (utf8ByteLength(text) <= maxBytes) return text;
  let bytes = 0;
  let out = "";
  for (const ch of text) {
    const chBytes = utf8ByteLength(ch);
    if (bytes + chBytes > maxBytes) break;
    out += ch;
    bytes += chBytes;
  }
  return out;
}

/**
 * Slice `text` so that its JSON-escaped string content (excluding outer quotes)
 * is guaranteed to be at most `maxJsonBytes` UTF-8 bytes — accounting for `\"`,
 * `\\`, `\n`, `\uXXXX` escapes so envelopes never overflow `maxOutputBytes`.
 */
function sliceForJsonStringBytes(text: string, maxJsonBytes: number): string {
  if (maxJsonBytes <= 0) return "";
  const fullJsonContentBytes = utf8ByteLength(JSON.stringify(text)) - 2;
  if (fullJsonContentBytes <= maxJsonBytes) return text;

  let bytes = 0;
  let out = "";
  for (const ch of text) {
    const chJsonBytes = utf8ByteLength(JSON.stringify(ch)) - 2;
    if (bytes + chJsonBytes > maxJsonBytes) break;
    out += ch;
    bytes += chJsonBytes;
  }
  return out;
}

function normalizeIsolateOutcome(raw: unknown): IsolateEvaluateResult {
  try {
    if (!isRecord(raw) || typeof raw.ok !== "boolean") {
      throw new Error("Invalid Dynamic Worker evaluation outcome");
    }
    if (raw.ok === true) {
      const clonedResult = "result" in raw ? structuredClone(raw.result) : null;
      return { ok: true, result: clonedResult };
    }
    if (typeof raw.error === "string") {
      return {
        ok: false,
        error: raw.error,
        errorKind: raw.errorKind === "syntax_error" ? "syntax_error" : "runtime_error",
      };
    }
    throw new Error("Invalid Dynamic Worker error outcome");
  } finally {
    disposeRpc(raw);
  }
}

function disposeRpc(resource: unknown): void {
  try {
    if (typeof resource === "object" && resource !== null && Symbol.dispose in resource) {
      const disposeFn: unknown = Reflect.get(resource, Symbol.dispose);
      if (typeof disposeFn === "function") {
        Reflect.apply(disposeFn, resource, []);
      }
    }
  } catch {
    // Disposal must never mask execution cleanup.
  }
}
