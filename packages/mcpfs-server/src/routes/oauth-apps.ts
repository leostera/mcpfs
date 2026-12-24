import { Hono } from "hono";
import { parseOAuthAppConnectInput } from "../account/oauth-app-connect.js";
import {
  parseOAuthAppCreateInput,
  parseOAuthAppId,
  parseOAuthAppPatchInput,
  serializeOAuthAppProviders,
} from "../account/oauth-apps.js";
import { HttpError } from "../types.js";
import {
  assertUnscopedDeviceSession,
  authenticateContextDeviceOrControlPlane,
  decodePathParam,
  readJsonBody,
  readOptionalJsonBody,
  unwrapDoResult,
  type McpfsAppEnv,
} from "./context.js";

export function createOAuthAppsRoutes(): Hono<McpfsAppEnv> {
  const app = new Hono<McpfsAppEnv>();

  app.get("/api/oauth-apps/providers", async (c) => {
    const url = c.get("reqUrl");
    await authenticateContextDeviceOrControlPlane(c);
    const runtimeOptions = c.get("runtimeOptions");
    return Response.json(
      serializeOAuthAppProviders(runtimeOptions?.connectorEnv, url.origin),
    );
  });

  app.get("/api/oauth-apps", async (c) => {
    const url = c.get("reqUrl");
    const auth = await authenticateContextDeviceOrControlPlane(c);
    assertUnscopedDeviceSession(auth);
    if (!auth.stub.oauthApps) {
      throw new HttpError(501, "OAuth apps registry is unavailable");
    }
    return Response.json(
      unwrapDoResult(await auth.stub.oauthApps(auth.userId, { op: "list" }, url.origin)),
    );
  });

  app.post("/api/oauth-apps", async (c) => {
    const url = c.get("reqUrl");
    const auth = await authenticateContextDeviceOrControlPlane(c);
    assertUnscopedDeviceSession(auth);
    if (!auth.stub.oauthApps) {
      throw new HttpError(501, "OAuth apps registry is unavailable");
    }
    const input = parseOAuthAppCreateInput(await readJsonBody(c.req.raw));
    const result = unwrapDoResult(
      await auth.stub.oauthApps(auth.userId, { op: "create", input }, url.origin),
    );
    return Response.json(result, { status: 201 });
  });

  app.get("/api/oauth-apps/:id/connections", async (c) => {
    const url = c.get("reqUrl");
    const auth = await authenticateContextDeviceOrControlPlane(c);
    assertUnscopedDeviceSession(auth);
    const id = parseOAuthAppId(decodePathParam(c.req.param("id"), "oauth app id"));
    if (!auth.stub.oauthApps) {
      throw new HttpError(501, "OAuth apps registry is unavailable");
    }
    return Response.json(
      unwrapDoResult(
        await auth.stub.oauthApps(auth.userId, { op: "connections", id }, url.origin),
      ),
    );
  });

  app.post("/api/oauth-apps/:id/connect", async (c) => {
    const url = c.get("reqUrl");
    const auth = await authenticateContextDeviceOrControlPlane(c);
    assertUnscopedDeviceSession(auth);
    const id = parseOAuthAppId(decodePathParam(c.req.param("id"), "oauth app id"));
    if (!auth.stub.oauthApps) {
      throw new HttpError(501, "OAuth apps registry is unavailable");
    }
    const input = parseOAuthAppConnectInput(await readOptionalJsonBody(c.req.raw));
    return Response.json(
      unwrapDoResult(
        await auth.stub.oauthApps(
          auth.userId,
          {
            op: "start_connect",
            id,
            ...(input.targets ? { targets: input.targets } : {}),
            returnTo: input.returnTo,
          },
          url.origin,
        ),
      ),
    );
  });

  app.patch("/api/oauth-apps/:id", async (c) => {
    const url = c.get("reqUrl");
    const auth = await authenticateContextDeviceOrControlPlane(c);
    assertUnscopedDeviceSession(auth);
    const id = parseOAuthAppId(decodePathParam(c.req.param("id"), "oauth app id"));
    if (!auth.stub.oauthApps) {
      throw new HttpError(501, "OAuth apps registry is unavailable");
    }
    const input = parseOAuthAppPatchInput(await readJsonBody(c.req.raw));
    return Response.json(
      unwrapDoResult(
        await auth.stub.oauthApps(auth.userId, { op: "update", id, input }, url.origin),
      ),
    );
  });

  app.delete("/api/oauth-apps/:id", async (c) => {
    const url = c.get("reqUrl");
    const auth = await authenticateContextDeviceOrControlPlane(c);
    assertUnscopedDeviceSession(auth);
    const id = parseOAuthAppId(decodePathParam(c.req.param("id"), "oauth app id"));
    if (!auth.stub.oauthApps) {
      throw new HttpError(501, "OAuth apps registry is unavailable");
    }
    return Response.json(
      unwrapDoResult(await auth.stub.oauthApps(auth.userId, { op: "delete", id }, url.origin)),
    );
  });

  return app;
}
