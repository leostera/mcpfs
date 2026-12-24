import { Hono } from "hono";
import {
  filterVisibleSkills,
  isSessionScoped,
  isSkillPathAllowed,
  isWorkspaceAllowed,
} from "../auth.js";
import { isValidCommitOid, normalizeCommitHint } from "../projection/artifacts-cache.js";
import {
  HttpError,
  normalizeRepoRelativePath,
  parseRepoFileWriteInput,
  parseSkillImportInput,
  parseWorkspaceBranchName,
  parseWorkspaceExportInput,
  parseWorkspaceImportInput,
  parseWorkspaceName,
} from "../types.js";
import {
  buildGitHubOAuthStateCookie,
  buildGitHubRedirectLocation,
  clearGitHubOAuthStateCookie,
  resolveGitHubCallbackUrl,
  verifyGitHubOAuthCallbackState,
} from "../account/git/github-http.js";
import {
  buildGitLabOAuthStateCookie,
  buildGitLabRedirectLocation,
  clearGitLabOAuthStateCookie,
  resolveGitLabCallbackUrl,
  verifyGitLabOAuthCallbackState,
} from "../account/git/gitlab-http.js";
import { trackEvent } from "../account/identity/analytics.js";
import {
  assertUnscopedDeviceSession,
  authenticateContextDeviceOrWebCookie,
  decodePathParam,
  isBrowserWebAuthMode,
  readJsonBody,
  unwrapDoResult,
  type McpfsAppEnv,
} from "./context.js";

function requireQueryPath(url: URL): string {
  const path = url.searchParams.get("path");
  if (!path || !path.trim()) {
    throw new HttpError(400, "Missing required query param 'path'", undefined, "invalid_path");
  }
  return path;
}

function parseOptionalWorkspaceBranch(url: URL): string | undefined {
  const raw = url.searchParams.get("branch");
  if (raw === null || !raw.trim()) return undefined;
  return parseWorkspaceBranchName(raw);
}

function parseOptionalAtCommit(url: URL): string | undefined {
  const raw = url.searchParams.get("at");
  if (raw === null) return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (!isValidCommitOid(trimmed)) {
    throw new HttpError(400, "Invalid commit SHA for 'at'", undefined, "invalid_commit");
  }
  return trimmed;
}

export function createFilesRoutes(): Hono<McpfsAppEnv> {
  const app = new Hono<McpfsAppEnv>();

  app.get("/api/skills", async (c) => {
    const url = c.get("reqUrl");
    const auth = await authenticateContextDeviceOrWebCookie(c);
    const data = unwrapDoResult(
      await auth.stub.repoFiles(auth.userId, { scope: "skills", op: "list" }, url.origin),
    );
    if (auth.allowedSkills !== undefined && "skills" in data && "files" in data) {
      return Response.json({
        ...data,
        skills: filterVisibleSkills(data.skills, auth.allowedSkills),
        files: data.files.filter((file) => isSkillPathAllowed(auth.allowedSkills, file.path)),
        // Commit messages are repository-wide author text, not path-scoped metadata.
        commits: [],
      });
    }
    return Response.json(data);
  });

  app.get("/api/skills/history", async (c) => {
    const url = c.get("reqUrl");
    const auth = await authenticateContextDeviceOrWebCookie(c);
    const relPath = normalizeRepoRelativePath(requireQueryPath(url));
    const commitHint = normalizeCommitHint(url.searchParams.get("commit"));
    if (!isSkillPathAllowed(auth.allowedSkills, relPath)) {
      throw new HttpError(
        403,
        `Session is not allowed to read skill path "${relPath}"`,
        undefined,
        "scoped_skill_forbidden",
      );
    }
    return Response.json(
      unwrapDoResult(
        await auth.stub.repoFiles(
          auth.userId,
          {
            scope: "skills",
            op: "history",
            path: relPath,
            ...(commitHint ? { commitHint } : {}),
          },
          url.origin,
        ),
      ),
    );
  });

  app.get("/api/skills/file", async (c) => {
    const url = c.get("reqUrl");
    const auth = await authenticateContextDeviceOrWebCookie(c);
    const relPath = normalizeRepoRelativePath(requireQueryPath(url));
    const at = parseOptionalAtCommit(url);
    const commitHint = at ? undefined : normalizeCommitHint(url.searchParams.get("commit"));
    if (!isSkillPathAllowed(auth.allowedSkills, relPath)) {
      throw new HttpError(
        403,
        `Session is not allowed to read skill path "${relPath}"`,
        undefined,
        "scoped_skill_forbidden",
      );
    }
    return Response.json(
      unwrapDoResult(
        await auth.stub.repoFiles(
          auth.userId,
          {
            scope: "skills",
            op: "read",
            path: relPath,
            ...(at ? { at } : {}),
            ...(commitHint ? { commitHint } : {}),
          },
          url.origin,
        ),
      ),
    );
  });

  app.put("/api/skills/file", async (c) => {
    const url = c.get("reqUrl");
    const auth = await authenticateContextDeviceOrWebCookie(c);
    assertUnscopedDeviceSession(auth);
    const input = parseRepoFileWriteInput(await readJsonBody(c.req.raw));
    const res = unwrapDoResult(
      await auth.stub.repoFiles(auth.userId, { scope: "skills", op: "write", input }, url.origin),
    );
    trackEvent(c.get("runtimeOptions")?.analytics, {
      event: "feature_use",
      feature: "skill_save",
      kind: "skills",
      status: "ok",
    });
    return Response.json(res);
  });

  app.delete("/api/skills/file", async (c) => {
    const url = c.get("reqUrl");
    const auth = await authenticateContextDeviceOrWebCookie(c);
    assertUnscopedDeviceSession(auth);
    const relPath = requireQueryPath(url);
    const message = url.searchParams.get("message") ?? undefined;
    return Response.json(
      unwrapDoResult(
        await auth.stub.repoFiles(
          auth.userId,
          { scope: "skills", op: "delete", path: relPath, ...(message ? { message } : {}) },
          url.origin,
        ),
      ),
    );
  });

  app.post("/api/skills/import", async (c) => {
    const url = c.get("reqUrl");
    const auth = await authenticateContextDeviceOrWebCookie(c);
    assertUnscopedDeviceSession(auth);
    const input = parseSkillImportInput(await readJsonBody(c.req.raw));
    const res = unwrapDoResult(
      await auth.stub.repoFiles(auth.userId, { scope: "skills", op: "import", input }, url.origin),
    );
    trackEvent(c.get("runtimeOptions")?.analytics, {
      event: "feature_use",
      feature: "skill_import",
      kind: "skills",
      status: "ok",
    });
    return Response.json(res, { status: 201 });
  });

  app.get("/api/workspaces", async (c) => {
    const url = c.get("reqUrl");
    const auth = await authenticateContextDeviceOrWebCookie(c);
    const redactTokens = isBrowserWebAuthMode(auth.authMode) || isSessionScoped(auth);
    const allWorkspaces = unwrapDoResult(
      await auth.stub.listWorkspaces(auth.userId, {
        includeTokens: !redactTokens,
        includeSummaries: true,
      }),
    );
    const workspaces =
      auth.allowedWorkspaces !== undefined
        ? allWorkspaces.filter((ws) => isWorkspaceAllowed(auth.allowedWorkspaces, ws.name))
        : allWorkspaces;
    if (redactTokens) {
      return Response.json({
        workspaces: workspaces.map((ws) => ({
          name: ws.name,
          repo: ws.repo,
          remote: ws.remote,
          createdAt: ws.createdAt,
          lastCommit: ws.lastCommit ?? null,
          fileCount: ws.fileCount ?? 0,
        })),
      });
    }
    return Response.json({ workspaces });
  });

  app.post("/api/workspaces/import", async (c) => {
    const url = c.get("reqUrl");
    const auth = await authenticateContextDeviceOrWebCookie(c);
    assertUnscopedDeviceSession(auth);
    const input = parseWorkspaceImportInput(await readJsonBody(c.req.raw));
    const wsKey = input.name?.trim() || "import";
    const res = unwrapDoResult(
      await auth.stub.repoFiles(
        auth.userId,
        { scope: "workspace", workspace: wsKey, op: "import", input },
        url.origin,
      ),
    );
    trackEvent(c.get("runtimeOptions")?.analytics, {
      event: "feature_use",
      feature: "workspace_import",
      kind: "workspace",
      status: "ok",
    });
    return Response.json(res, { status: 201 });
  });

  app.post("/api/workspaces/:name/export", async (c) => {
    const url = c.get("reqUrl");
    const wsName = parseWorkspaceName(decodePathParam(c.req.param("name"), "workspace name"));
    const auth = await authenticateContextDeviceOrWebCookie(c);
    assertUnscopedDeviceSession(auth);
    const bodyText = await c.req.raw.text();
    let rawBody: unknown = {};
    if (bodyText.trim().length > 0) {
      try {
        rawBody = JSON.parse(bodyText);
      } catch {
        throw new HttpError(400, "Invalid JSON body", undefined, "invalid_json");
      }
    }
    const input = parseWorkspaceExportInput(rawBody);
    const res = unwrapDoResult(
      await auth.stub.repoFiles(
        auth.userId,
        { scope: "workspace", workspace: wsName, op: "export", input },
        url.origin,
      ),
    );
    trackEvent(c.get("runtimeOptions")?.analytics, {
      event: "feature_use",
      feature: "workspace_export",
      kind: "workspace",
      status: "ok",
    });
    return Response.json(res);
  });

  app.post("/api/workspaces/:name", async (c) => {
    const url = c.get("reqUrl");
    const resolveAccountStub = c.get("resolveAccountStub");
    const wsName = parseWorkspaceName(decodePathParam(c.req.param("name"), "workspace name"));
    const auth = await authenticateContextDeviceOrWebCookie(c);
    assertUnscopedDeviceSession(auth);
    // Older pre-0.10.0 daemons accidentally called POST /api/workspaces/:name from
    // their background token refresher whenever a workspace was deleted remotely.
    // Reject recreating a tombstoned workspace unless the request came from the Web UI
    // or an upgraded client sending `X-Mcpfs-Workspace-Create: explicit`.
    const explicitCreate =
      isBrowserWebAuthMode(auth.authMode) ||
      c.req.raw.headers.get("X-Mcpfs-Workspace-Create")?.trim().toLowerCase() === "explicit";
    const created = unwrapDoResult(
      await auth.stub.ensureWorkspace(auth.userId, wsName, {
        allowRecreateDeleted: explicitCreate,
      }),
    );
    if (created.created) {
      trackEvent(c.get("runtimeOptions")?.analytics, {
        event: "feature_use",
        feature: "workspace_create",
        kind: "workspace",
        status: "ok",
      });
    }
    if (isBrowserWebAuthMode(auth.authMode)) {
      return Response.json({
        name: created.name,
        repo: created.repo,
        remote: created.remote,
        createdAt: created.createdAt,
        created: created.created,
      });
    }
    return Response.json(created);
  });

  app.delete("/api/workspaces/:name", async (c) => {
    const url = c.get("reqUrl");
    const resolveAccountStub = c.get("resolveAccountStub");
    const wsName = parseWorkspaceName(decodePathParam(c.req.param("name"), "workspace name"));
    const auth = await authenticateContextDeviceOrWebCookie(c);
    assertUnscopedDeviceSession(auth);
    return Response.json(unwrapDoResult(await auth.stub.deleteWorkspace(wsName)));
  });

  app.get("/api/workspaces/:name/tree", async (c) => {
    const url = c.get("reqUrl");
    const resolveAccountStub = c.get("resolveAccountStub");
    const wsName = parseWorkspaceName(decodePathParam(c.req.param("name"), "workspace name"));
    const auth = await authenticateContextDeviceOrWebCookie(c);
    if (!isWorkspaceAllowed(auth.allowedWorkspaces, wsName)) {
      throw new HttpError(
        403,
        `Session is not allowed to access workspace "${wsName}"`,
        undefined,
        "scoped_workspace_forbidden",
      );
    }
    const branch = parseOptionalWorkspaceBranch(url);
    return Response.json(
      unwrapDoResult(
        await auth.stub.repoFiles(
          auth.userId,
          {
            scope: "workspace",
            workspace: wsName,
            op: "tree",
            ...(branch ? { branch } : {}),
          },
          url.origin,
        ),
      ),
    );
  });

  app.get("/api/workspaces/:name/history", async (c) => {
    const url = c.get("reqUrl");
    const resolveAccountStub = c.get("resolveAccountStub");
    const wsName = parseWorkspaceName(decodePathParam(c.req.param("name"), "workspace name"));
    const auth = await authenticateContextDeviceOrWebCookie(c);
    if (!isWorkspaceAllowed(auth.allowedWorkspaces, wsName)) {
      throw new HttpError(
        403,
        `Session is not allowed to read workspace "${wsName}"`,
        undefined,
        "scoped_workspace_forbidden",
      );
    }
    const relPath = requireQueryPath(url);
    const branch = parseOptionalWorkspaceBranch(url);
    const commitHint = normalizeCommitHint(url.searchParams.get("commit"));
    return Response.json(
      unwrapDoResult(
        await auth.stub.repoFiles(
          auth.userId,
          {
            scope: "workspace",
            workspace: wsName,
            op: "history",
            path: relPath,
            ...(branch ? { branch } : {}),
            ...(commitHint ? { commitHint } : {}),
          },
          url.origin,
        ),
      ),
    );
  });

  app.get("/api/workspaces/:name/file", async (c) => {
    const url = c.get("reqUrl");
    const resolveAccountStub = c.get("resolveAccountStub");
    const wsName = parseWorkspaceName(decodePathParam(c.req.param("name"), "workspace name"));
    const auth = await authenticateContextDeviceOrWebCookie(c);
    if (!isWorkspaceAllowed(auth.allowedWorkspaces, wsName)) {
      throw new HttpError(
        403,
        `Session is not allowed to read workspace "${wsName}"`,
        undefined,
        "scoped_workspace_forbidden",
      );
    }
    const relPath = requireQueryPath(url);
    const branch = parseOptionalWorkspaceBranch(url);
    const at = parseOptionalAtCommit(url);
    const commitHint = at ? undefined : normalizeCommitHint(url.searchParams.get("commit"));
    return Response.json(
      unwrapDoResult(
        await auth.stub.repoFiles(
          auth.userId,
          {
            scope: "workspace",
            workspace: wsName,
            op: "read",
            path: relPath,
            ...(branch ? { branch } : {}),
            ...(at ? { at } : {}),
            ...(commitHint ? { commitHint } : {}),
          },
          url.origin,
        ),
      ),
    );
  });

  app.put("/api/workspaces/:name/file", async (c) => {
    const url = c.get("reqUrl");
    const resolveAccountStub = c.get("resolveAccountStub");
    const wsName = parseWorkspaceName(decodePathParam(c.req.param("name"), "workspace name"));
    const auth = await authenticateContextDeviceOrWebCookie(c);
    assertUnscopedDeviceSession(auth);
    const branch = parseOptionalWorkspaceBranch(url);
    const input = parseRepoFileWriteInput(await readJsonBody(c.req.raw));
    return Response.json(
      unwrapDoResult(
        await auth.stub.repoFiles(
          auth.userId,
          {
            scope: "workspace",
            workspace: wsName,
            op: "write",
            input,
            ...(branch ? { branch } : {}),
          },
          url.origin,
        ),
      ),
    );
  });

  app.delete("/api/workspaces/:name/file", async (c) => {
    const url = c.get("reqUrl");
    const resolveAccountStub = c.get("resolveAccountStub");
    const wsName = parseWorkspaceName(decodePathParam(c.req.param("name"), "workspace name"));
    const auth = await authenticateContextDeviceOrWebCookie(c);
    assertUnscopedDeviceSession(auth);
    const relPath = requireQueryPath(url);
    const branch = parseOptionalWorkspaceBranch(url);
    const message = url.searchParams.get("message") ?? undefined;
    return Response.json(
      unwrapDoResult(
        await auth.stub.repoFiles(
          auth.userId,
          {
            scope: "workspace",
            workspace: wsName,
            op: "delete",
            path: relPath,
            ...(branch ? { branch } : {}),
            ...(message ? { message } : {}),
          },
          url.origin,
        ),
      ),
    );
  });

  app.get("/api/github/status", async (c) => {
    const url = c.get("reqUrl");
    const auth = await authenticateContextDeviceOrWebCookie(c);
    assertUnscopedDeviceSession(auth);
    return Response.json(
      unwrapDoResult(await auth.stub.repoFiles(auth.userId, { scope: "github", op: "status" }, url.origin)),
    );
  });

  app.post("/api/github/oauth/start", async (c) => {
    const url = c.get("reqUrl");
    const auth = await authenticateContextDeviceOrWebCookie(c);
    assertUnscopedDeviceSession(auth);
    let returnTo = "/workspaces";
    try {
      const raw = await readJsonBody(c.req.raw);
      if (raw && typeof raw === "object" && "returnTo" in raw && typeof raw.returnTo === "string") {
        returnTo = raw.returnTo;
      }
    } catch {
      // Optional JSON body
    }
    const publicDomain = c.get("authEnv").MCPFS_PUBLIC_DOMAIN;
    const callbackUrl = resolveGitHubCallbackUrl(url, publicDomain);
    const started = unwrapDoResult(
      await auth.stub.repoFiles(
        auth.userId,
        {
          scope: "github",
          op: "oauthStart",
          returnTo,
          origin: url.origin,
          callbackUrl,
        },
        url.origin,
      ),
    );
    if (!("authorizeUrl" in started) || !("state" in started)) {
      throw new HttpError(500, "Unexpected GitHub OAuth start response");
    }
    return new Response(JSON.stringify({ authorizeUrl: started.authorizeUrl }), {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "Set-Cookie": buildGitHubOAuthStateCookie(started.state, url, publicDomain),
      },
    });
  });

  app.get("/api/github/callback", async (c) => {
    const url = c.get("reqUrl");
    const publicDomain = c.get("authEnv").MCPFS_PUBLIC_DOMAIN;
    const clearCookie = clearGitHubOAuthStateCookie(url, publicDomain);
    const ghError = url.searchParams.get("error");
    const state = url.searchParams.get("state")?.trim() ?? "";
    const code = url.searchParams.get("code")?.trim() ?? "";

    if (ghError) {
      const desc = url.searchParams.get("error_description") ?? ghError;
      return new Response(null, {
        status: 302,
        headers: {
          Location: buildGitHubRedirectLocation({
            returnOrigin: url.origin,
            returnTo: "/workspaces",
            status: "error",
            detail: desc,
          }),
          "Cache-Control": "no-store",
          "Set-Cookie": clearCookie,
        },
      });
    }

    const { userId } = verifyGitHubOAuthCallbackState(c.req.raw, state);
    if (!code) {
      throw new HttpError(400, "Missing GitHub OAuth code", undefined, "missing_code");
    }
    const stub = c.get("resolveAccountStub")(userId);
    const callbackUrl = resolveGitHubCallbackUrl(url, publicDomain);
    const completed = unwrapDoResult(
      await stub.repoFiles(
        userId,
        { scope: "github", op: "oauthComplete", state, code, callbackUrl },
        url.origin,
      ),
    );
    if (!("returnOrigin" in completed) || !("returnTo" in completed)) {
      throw new HttpError(500, "Unexpected GitHub OAuth complete response");
    }
    return new Response(null, {
      status: 302,
      headers: {
        Location: buildGitHubRedirectLocation({
          returnOrigin: completed.returnOrigin,
          returnTo: completed.returnTo,
          status: "connected",
        }),
        "Cache-Control": "no-store",
        "Set-Cookie": clearCookie,
      },
    });
  });

  app.delete("/api/github/connection", async (c) => {
    const url = c.get("reqUrl");
    const auth = await authenticateContextDeviceOrWebCookie(c);
    assertUnscopedDeviceSession(auth);
    return Response.json(
      unwrapDoResult(await auth.stub.repoFiles(auth.userId, { scope: "github", op: "disconnect" }, url.origin)),
    );
  });

  app.get("/api/github/repos", async (c) => {
    const url = c.get("reqUrl");
    const auth = await authenticateContextDeviceOrWebCookie(c);
    assertUnscopedDeviceSession(auth);
    const query = url.searchParams.get("q")?.trim() || undefined;
    const rawPage = url.searchParams.get("page");
    const page = rawPage ? Number.parseInt(rawPage, 10) : undefined;
    return Response.json(
      unwrapDoResult(
        await auth.stub.repoFiles(
          auth.userId,
          {
            scope: "github",
            op: "listRepos",
            ...(query ? { query } : {}),
            ...(page && Number.isFinite(page) ? { page } : {}),
          },
          url.origin,
        ),
      ),
    );
  });

  app.get("/api/github/inspect", async (c) => {
    const url = c.get("reqUrl");
    const auth = await authenticateContextDeviceOrWebCookie(c);
    assertUnscopedDeviceSession(auth);
    const repo = url.searchParams.get("repo")?.trim() ?? "";
    if (!repo) {
      throw new HttpError(400, "Missing required query param 'repo'", undefined, "invalid_repo");
    }
    const branch = url.searchParams.get("branch")?.trim() || undefined;
    return Response.json(
      unwrapDoResult(
        await auth.stub.repoFiles(
          auth.userId,
          {
            scope: "github",
            op: "inspectRepo",
            repo,
            ...(branch ? { branch } : {}),
          },
          url.origin,
        ),
      ),
    );
  });

  app.get("/api/gitlab/status", async (c) => {
    const url = c.get("reqUrl");
    const auth = await authenticateContextDeviceOrWebCookie(c);
    assertUnscopedDeviceSession(auth);
    return Response.json(
      unwrapDoResult(await auth.stub.repoFiles(auth.userId, { scope: "gitlab", op: "status" }, url.origin)),
    );
  });

  app.post("/api/gitlab/oauth/start", async (c) => {
    const url = c.get("reqUrl");
    const auth = await authenticateContextDeviceOrWebCookie(c);
    assertUnscopedDeviceSession(auth);
    let returnTo = "/workspaces";
    try {
      const raw = await readJsonBody(c.req.raw);
      if (raw && typeof raw === "object" && "returnTo" in raw && typeof raw.returnTo === "string") {
        returnTo = raw.returnTo;
      }
    } catch {
      // Optional JSON body
    }
    const publicDomain = c.get("authEnv").MCPFS_PUBLIC_DOMAIN;
    const callbackUrl = resolveGitLabCallbackUrl(url, publicDomain);
    const started = unwrapDoResult(
      await auth.stub.repoFiles(
        auth.userId,
        {
          scope: "gitlab",
          op: "oauthStart",
          returnTo,
          origin: url.origin,
          callbackUrl,
        },
        url.origin,
      ),
    );
    if (!("authorizeUrl" in started) || !("state" in started)) {
      throw new HttpError(500, "Unexpected GitLab OAuth start response");
    }
    return new Response(JSON.stringify({ authorizeUrl: started.authorizeUrl }), {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "Set-Cookie": buildGitLabOAuthStateCookie(started.state, url, publicDomain),
      },
    });
  });

  app.get("/api/gitlab/callback", async (c) => {
    const url = c.get("reqUrl");
    const publicDomain = c.get("authEnv").MCPFS_PUBLIC_DOMAIN;
    const clearCookie = clearGitLabOAuthStateCookie(url, publicDomain);
    const glError = url.searchParams.get("error");
    const state = url.searchParams.get("state")?.trim() ?? "";
    const code = url.searchParams.get("code")?.trim() ?? "";

    if (glError) {
      const desc = url.searchParams.get("error_description") ?? glError;
      return new Response(null, {
        status: 302,
        headers: {
          Location: buildGitLabRedirectLocation({
            returnOrigin: url.origin,
            returnTo: "/workspaces",
            status: "error",
            detail: desc,
          }),
          "Cache-Control": "no-store",
          "Set-Cookie": clearCookie,
        },
      });
    }

    const { userId } = verifyGitLabOAuthCallbackState(c.req.raw, state);
    if (!code) {
      throw new HttpError(400, "Missing GitLab OAuth code", undefined, "missing_code");
    }
    const stub = c.get("resolveAccountStub")(userId);
    const callbackUrl = resolveGitLabCallbackUrl(url, publicDomain);
    const completed = unwrapDoResult(
      await stub.repoFiles(
        userId,
        { scope: "gitlab", op: "oauthComplete", state, code, callbackUrl },
        url.origin,
      ),
    );
    if (!("returnOrigin" in completed) || !("returnTo" in completed)) {
      throw new HttpError(500, "Unexpected GitLab OAuth complete response");
    }
    return new Response(null, {
      status: 302,
      headers: {
        Location: buildGitLabRedirectLocation({
          returnOrigin: completed.returnOrigin,
          returnTo: completed.returnTo,
          status: "connected",
        }),
        "Cache-Control": "no-store",
        "Set-Cookie": clearCookie,
      },
    });
  });

  app.delete("/api/gitlab/connection", async (c) => {
    const url = c.get("reqUrl");
    const auth = await authenticateContextDeviceOrWebCookie(c);
    assertUnscopedDeviceSession(auth);
    return Response.json(
      unwrapDoResult(await auth.stub.repoFiles(auth.userId, { scope: "gitlab", op: "disconnect" }, url.origin)),
    );
  });

  app.get("/api/gitlab/repos", async (c) => {
    const url = c.get("reqUrl");
    const auth = await authenticateContextDeviceOrWebCookie(c);
    assertUnscopedDeviceSession(auth);
    const query = url.searchParams.get("q")?.trim() || undefined;
    const rawPage = url.searchParams.get("page");
    const page = rawPage ? Number.parseInt(rawPage, 10) : undefined;
    return Response.json(
      unwrapDoResult(
        await auth.stub.repoFiles(
          auth.userId,
          {
            scope: "gitlab",
            op: "listRepos",
            ...(query ? { query } : {}),
            ...(page && Number.isFinite(page) ? { page } : {}),
          },
          url.origin,
        ),
      ),
    );
  });

  app.get("/api/gitlab/inspect", async (c) => {
    const url = c.get("reqUrl");
    const auth = await authenticateContextDeviceOrWebCookie(c);
    assertUnscopedDeviceSession(auth);
    const repo = url.searchParams.get("repo")?.trim() ?? "";
    if (!repo) {
      throw new HttpError(400, "Missing required query param 'repo'", undefined, "invalid_repo");
    }
    const branch = url.searchParams.get("branch")?.trim() || undefined;
    return Response.json(
      unwrapDoResult(
        await auth.stub.repoFiles(
          auth.userId,
          {
            scope: "gitlab",
            op: "inspectRepo",
            repo,
            ...(branch ? { branch } : {}),
          },
          url.origin,
        ),
      ),
    );
  });

  return app;
}
