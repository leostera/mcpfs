import { Hono } from "hono";
import {
  parseAccountProviderId,
  parseProviderPairCompleteInput,
  parseProviderPairPollInput,
  parseProviderUpsertInput,
} from "../types.js";
import {
  assertUnscopedDeviceSession,
  authenticateDeviceOrWebCookie,
  decodePathParam,
  readJsonBody,
  unwrapDoResult,
  type McpfsAppEnv,
} from "./context.js";

export function createProvidersRoutes(): Hono<McpfsAppEnv> {
  const app = new Hono<McpfsAppEnv>();

  app.get("/api/providers", async (c) => {
    const url = c.get("reqUrl");
    const resolveAccountStub = c.get("resolveAccountStub");
    const auth = await authenticateDeviceOrWebCookie(c.req.raw, url, resolveAccountStub);
    assertUnscopedDeviceSession(auth);
    return Response.json(
      unwrapDoResult(await auth.stub.providers(auth.userId, { op: "list" }, url.origin)),
    );
  });

  app.post("/api/providers/openai/pair/start", async (c) => {
    const url = c.get("reqUrl");
    const resolveAccountStub = c.get("resolveAccountStub");
    const auth = await authenticateDeviceOrWebCookie(c.req.raw, url, resolveAccountStub);
    assertUnscopedDeviceSession(auth);
    return Response.json(
      unwrapDoResult(
        await auth.stub.providers(auth.userId, { op: "pair_start", id: "openai" }, url.origin),
      ),
    );
  });

  app.post("/api/providers/openai/pair/poll", async (c) => {
    const url = c.get("reqUrl");
    const resolveAccountStub = c.get("resolveAccountStub");
    const auth = await authenticateDeviceOrWebCookie(c.req.raw, url, resolveAccountStub);
    assertUnscopedDeviceSession(auth);
    const { flowId } = parseProviderPairPollInput(await readJsonBody(c.req.raw));
    return Response.json(
      unwrapDoResult(
        await auth.stub.providers(
          auth.userId,
          { op: "pair_poll", id: "openai", flowId },
          url.origin,
        ),
      ),
    );
  });

  app.post("/api/providers/claude/pair/start", async (c) => {
    const url = c.get("reqUrl");
    const resolveAccountStub = c.get("resolveAccountStub");
    const auth = await authenticateDeviceOrWebCookie(c.req.raw, url, resolveAccountStub);
    assertUnscopedDeviceSession(auth);
    return Response.json(
      unwrapDoResult(
        await auth.stub.providers(auth.userId, { op: "pair_start", id: "claude" }, url.origin),
      ),
    );
  });

  app.post("/api/providers/claude/pair/complete", async (c) => {
    const url = c.get("reqUrl");
    const resolveAccountStub = c.get("resolveAccountStub");
    const auth = await authenticateDeviceOrWebCookie(c.req.raw, url, resolveAccountStub);
    assertUnscopedDeviceSession(auth);
    const { flowId, code } = parseProviderPairCompleteInput(await readJsonBody(c.req.raw));
    return Response.json(
      unwrapDoResult(
        await auth.stub.providers(
          auth.userId,
          { op: "pair_complete", id: "claude", flowId, code },
          url.origin,
        ),
      ),
    );
  });

  app.put("/api/providers/:id", async (c) => {
    const url = c.get("reqUrl");
    const resolveAccountStub = c.get("resolveAccountStub");
    const id = parseAccountProviderId(decodePathParam(c.req.param("id"), "provider id"));
    const auth = await authenticateDeviceOrWebCookie(c.req.raw, url, resolveAccountStub);
    assertUnscopedDeviceSession(auth);
    const input = parseProviderUpsertInput(id, await readJsonBody(c.req.raw));
    return Response.json(
      unwrapDoResult(await auth.stub.providers(auth.userId, { op: "upsert", id, input }, url.origin)),
    );
  });

  app.delete("/api/providers/:id", async (c) => {
    const url = c.get("reqUrl");
    const resolveAccountStub = c.get("resolveAccountStub");
    const id = parseAccountProviderId(decodePathParam(c.req.param("id"), "provider id"));
    const auth = await authenticateDeviceOrWebCookie(c.req.raw, url, resolveAccountStub);
    assertUnscopedDeviceSession(auth);
    return Response.json(
      unwrapDoResult(await auth.stub.providers(auth.userId, { op: "delete", id }, url.origin)),
    );
  });

  return app;
}
