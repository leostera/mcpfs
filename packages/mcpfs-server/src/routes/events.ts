import { Hono } from "hono";
import {
  buildInternalEventsRequest,
  parseEventTopicsParam,
} from "../account/mcp/ws-events-hub.js";
import { HttpError } from "../types.js";
import {
  authenticateDeviceOrWebCookie,
  type McpfsAppEnv,
} from "./context.js";

export function createEventsRoutes(): Hono<McpfsAppEnv> {
  const app = new Hono<McpfsAppEnv>();

  app.get("/api/events", async (c) => {
    const upgrade = c.req.raw.headers.get("Upgrade")?.trim().toLowerCase();
    if (upgrade !== "websocket") {
      return Response.json(
        { error: "Expected Upgrade: websocket" },
        { status: 426, headers: { Upgrade: "websocket" } },
      );
    }

    const url = c.get("reqUrl");
    const auth = await authenticateDeviceOrWebCookie(
      c.req.raw,
      url,
      c.get("resolveAccountStub"),
    );

    // Protect cookie-authenticated WebSocket handshakes against Cross-Site
    // WebSocket Hijacking (CSWSH): browsers always send Origin on WS upgrades.
    if (auth.authMode === "web-cookie") {
      const origin = c.req.raw.headers.get("Origin")?.trim();
      if (!origin || origin !== url.origin) {
        throw new HttpError(403, "Cross-origin WebSocket upgrade blocked");
      }
    }

    const topics = parseEventTopicsParam(url.searchParams.get("topics"));
    if (typeof auth.stub.fetch !== "function") {
      throw new HttpError(501, "WebSocket events are not available on this AccountStub");
    }

    const deviceId = auth.deviceId ?? `${auth.authMode}:${auth.userId}`;
    const internalReq = buildInternalEventsRequest({
      origin: url.origin,
      deviceId,
      authMode: auth.authMode,
      ...(auth.allowedServers !== undefined ? { allowedServers: auth.allowedServers } : {}),
      ...(auth.allowedSkills !== undefined ? { allowedSkills: auth.allowedSkills } : {}),
      ...(auth.allowedWorkspaces !== undefined
        ? { allowedWorkspaces: auth.allowedWorkspaces }
        : {}),
      topics,
    });
    return auth.stub.fetch(internalReq);
  });

  return app;
}
