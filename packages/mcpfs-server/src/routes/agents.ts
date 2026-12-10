import { Hono } from "hono";
import {
  parseAgentCreateInput,
  parseAgentRunInput,
  parseAgentUpdateInput,
} from "../types.js";
import { trackEvent } from "../account/identity/analytics.js";
import {
  assertUnscopedDeviceSession,
  authenticateDeviceOrWebCookie,
  decodePathParam,
  readJsonBody,
  unwrapDoResult,
  type McpfsAppEnv,
} from "./context.js";

export function createAgentsRoutes(): Hono<McpfsAppEnv> {
  const app = new Hono<McpfsAppEnv>();

  app.get("/api/agents", async (c) => {
    const url = c.get("reqUrl");
    const resolveAccountStub = c.get("resolveAccountStub");
    const auth = await authenticateDeviceOrWebCookie(c.req.raw, url, resolveAccountStub);
    assertUnscopedDeviceSession(auth);
    return Response.json(
      unwrapDoResult(await auth.stub.agents(auth.userId, { op: "list" }, url.origin)),
    );
  });

  app.post("/api/agents", async (c) => {
    const url = c.get("reqUrl");
    const resolveAccountStub = c.get("resolveAccountStub");
    const auth = await authenticateDeviceOrWebCookie(c.req.raw, url, resolveAccountStub);
    assertUnscopedDeviceSession(auth);
    const input = parseAgentCreateInput(await readJsonBody(c.req.raw));
    const created = unwrapDoResult(
      await auth.stub.agents(auth.userId, { op: "create", input }, url.origin),
    );
    trackEvent(c.get("runtimeOptions")?.analytics, {
      event: "feature_use",
      feature: "agent_create",
      kind: input.provider,
      status: "ok",
    });
    return Response.json(created, { status: 201 });
  });

  app.patch("/api/agents/:id", async (c) => {
    const url = c.get("reqUrl");
    const resolveAccountStub = c.get("resolveAccountStub");
    const id = decodePathParam(c.req.param("id"), "agent id");
    const auth = await authenticateDeviceOrWebCookie(c.req.raw, url, resolveAccountStub);
    assertUnscopedDeviceSession(auth);
    const input = parseAgentUpdateInput(await readJsonBody(c.req.raw));
    return Response.json(
      unwrapDoResult(await auth.stub.agents(auth.userId, { op: "update", id, input }, url.origin)),
    );
  });

  app.post("/api/agents/:id/run", async (c) => {
    const url = c.get("reqUrl");
    const resolveAccountStub = c.get("resolveAccountStub");
    const id = decodePathParam(c.req.param("id"), "agent id");
    const auth = await authenticateDeviceOrWebCookie(c.req.raw, url, resolveAccountStub);
    assertUnscopedDeviceSession(auth);
    const input = parseAgentRunInput(await readJsonBody(c.req.raw));
    return Response.json(
      unwrapDoResult(await auth.stub.agents(auth.userId, { op: "run", id, input }, url.origin)),
    );
  });

  app.delete("/api/agents/:id", async (c) => {
    const url = c.get("reqUrl");
    const resolveAccountStub = c.get("resolveAccountStub");
    const id = decodePathParam(c.req.param("id"), "agent id");
    const auth = await authenticateDeviceOrWebCookie(c.req.raw, url, resolveAccountStub);
    assertUnscopedDeviceSession(auth);
    return Response.json(
      unwrapDoResult(await auth.stub.agents(auth.userId, { op: "delete", id }, url.origin)),
    );
  });

  return app;
}
