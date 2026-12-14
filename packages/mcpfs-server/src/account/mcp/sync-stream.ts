import { HttpError, type SyncRecord, type SyncStreamEvent } from "../../types.js";

export const INTERNAL_SYNC_STREAM_PATH = "/_internal/sync-stream";
const NDJSON_CONTENT_TYPE = "application/x-ndjson; charset=utf-8";

export interface InternalSyncStreamParams {
  readonly userId: string;
  readonly selfOrigin: string;
}

export function buildInternalSyncStreamRequest(params: InternalSyncStreamParams): Request {
  return new Request(new URL(INTERNAL_SYNC_STREAM_PATH, params.selfOrigin).toString(), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      userId: params.userId,
      selfOrigin: params.selfOrigin,
    }),
  });
}

export async function parseInternalSyncStreamRequest(
  request: Request,
): Promise<InternalSyncStreamParams> {
  const raw: unknown = await request.json();
  if (typeof raw !== "object" || raw === null) {
    throw new HttpError(400, "Invalid internal sync stream payload");
  }
  const userId = "userId" in raw && typeof raw.userId === "string" ? raw.userId : "";
  const selfOrigin = "selfOrigin" in raw && typeof raw.selfOrigin === "string" ? raw.selfOrigin : "";
  if (!userId || !selfOrigin) {
    throw new HttpError(400, "Missing userId or selfOrigin");
  }
  return { userId, selfOrigin };
}

export interface ServerToolDiff {
  readonly tools: number;
  readonly added: number;
  readonly removed: number;
}

export function computeToolDiff(
  prevToolNames: ReadonlySet<string> | undefined,
  nextTools: readonly { readonly name: string }[],
): ServerToolDiff {
  const nextNames = new Set(nextTools.map((t) => t.name));
  if (!prevToolNames) {
    return {
      tools: nextNames.size,
      added: nextNames.size,
      removed: 0,
    };
  }
  let added = 0;
  for (const name of nextNames) {
    if (!prevToolNames.has(name)) added += 1;
  }
  let removed = 0;
  for (const name of prevToolNames) {
    if (!nextNames.has(name)) removed += 1;
  }
  return {
    tools: nextNames.size,
    added,
    removed,
  };
}

export function createSyncNdjsonResponse(
  run: (emit: (event: SyncStreamEvent) => void) => Promise<SyncRecord>,
  waitUntil?: (promise: Promise<unknown>) => void,
): Response {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const encoder = new TextEncoder();
  let closed = false;

  let writeChain: Promise<void> = Promise.resolve();
  const writeEvent = (event: SyncStreamEvent): void => {
    if (closed) return;
    const chunk = encoder.encode(`${JSON.stringify(event)}\n`);
    writeChain = writeChain.then(async () => {
      if (closed) return;
      try {
        await writer.write(chunk);
      } catch {
        closed = true;
      }
    });
  };

  const work = (async () => {
    try {
      const result = await run(writeEvent);
      writeEvent({ type: "done", result });
    } catch (err) {
      if (err instanceof HttpError) {
        const extra = err.extra;
        const signInUrl =
          extra && typeof extra.signInUrl === "string" ? extra.signInUrl : undefined;
        writeEvent({
          type: "error",
          error: err.message,
          ...(err.errorCode ? { errorCode: err.errorCode } : {}),
          ...(signInUrl ? { signInUrl } : {}),
        });
      } else {
        const message = err instanceof Error ? err.message : String(err);
        writeEvent({ type: "error", error: message });
      }
    } finally {
      await writeChain;
      if (!closed) {
        closed = true;
        try {
          await writer.close();
        } catch {
          // Client may have disconnected early.
        }
      }
    }
  })();
  waitUntil?.(work);

  return new Response(readable, {
    status: 200,
    headers: {
      "Content-Type": NDJSON_CONTENT_TYPE,
      "Cache-Control": "no-cache",
    },
  });
}
