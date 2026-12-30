// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, apiRequest, type SkillsListResponse } from "../../web/api";
import { workspacesSwrCache } from "../../web/cache-slots";
import { SkillsPage } from "../../web/pages/SkillsPage";
import { WorkspaceIdePage } from "../../web/pages/WorkspaceIdePage";
import { WorkspacesPage } from "../../web/pages/WorkspacesPage";
import { useRoute } from "../../web/router";
import { skillHref, workspaceHref } from "../../web/skill-workspace-navigation";

vi.mock("../../web/api", async (original) => ({ ...await original<typeof import("../../web/api")>(), apiRequest: vi.fn() }));
vi.mock("../../web/events-client", () => ({ subscribeAccountEvents: () => () => {} }));
vi.mock("../../web/components/MonacoCodeEditor", () => ({
  MonacoCodeEditor: ({ value, onChange }: { value: string; onChange: (value: string) => void }) =>
    h("textarea", { "aria-label": "Code editor", value, onInput: (event: { target: { value: string } }) => onChange(event.target.value), readOnly: false }),
}));

const commits = [
  { oid: "a".repeat(40), shortOid: "aaaaaaa", message: "Latest changes", timestamp: 1700000000000, author: "Test" },
  { oid: "b".repeat(40), shortOid: "bbbbbbb", message: "Original version", timestamp: 1690000000000, author: "Test" },
];
const files = ["review/SKILL.md", "review/notes.txt"].map((path) => ({ path, size: 20, isBinary: false }));
const skills: SkillsListResponse = {
  repo: "skills", commit: commits[0]!.oid, commits, files,
  skills: [{ id: "review", name: "Review", description: "Review changes safely", dir: "review", entryPath: "review/SKILL.md", tags: [], files }],
};
const onSignedOut = vi.fn();
const onNotify = vi.fn();
let root: Root;
let container: HTMLDivElement;

function Harness() {
  const route = useRoute();
  const props = { onNavigate: route.navigate, onSignedOut, onNotify };
  if (route.pathname.startsWith("/skills")) return h(SkillsPage, { ...props, pathname: route.pathname, search: route.search });
  if (route.pathname.startsWith("/w/")) return h(WorkspaceIdePage, {
    ...props, workspaceName: decodeURIComponent(route.pathname.slice(3)), search: route.search,
  });
  return h(WorkspacesPage, props);
}

async function flush() {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}
async function mount(path: string) {
  window.history.replaceState(null, "", path);
  await act(async () => { root.render(h(Harness)); });
  await flush();
}
function button(label: string): HTMLButtonElement {
  const match = Array.from(container.querySelectorAll("button")).find((el) => el.getAttribute("aria-label") === label || el.textContent?.trim() === label);
  if (!match) throw new Error(`Button not found: ${label}`);
  return match;
}
async function click(element: Element) {
  await act(async () => { element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })); });
  await flush();
}
async function popTo(path: string) {
  // useRoute receives the same location + popstate pair a browser back/forward traversal emits.
  window.history.replaceState(null, "", path);
  await act(async () => { window.dispatchEvent(new PopStateEvent("popstate")); });
  await flush();
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  workspacesSwrCache.set([{ name: "demo", repo: "demo", remote: "", createdAt: "2026-01-01", fileCount: 2 }]);
  vi.mocked(apiRequest).mockImplementation(async (_method, rawPath) => {
    const url = new URL(rawPath, "https://example.test");
    if (url.pathname === "/api/skills") return skills;
    if (url.pathname === "/api/skills/history") return { commits };
    if (url.pathname.endsWith("/tree")) return {
      workspace: "demo", repo: "demo", branch: url.searchParams.get("branch") ?? "main", branches: ["main", "feature/test"],
      commit: commits[0]!.oid, files: [{ path: "one.txt", size: 10 }, { path: "two.txt", size: 10 }], commits,
    };
    if (url.pathname.endsWith("/file")) {
      const path = url.searchParams.get("path")!;
      return { path, content: url.searchParams.has("at") ? "Historical content" : `Content of ${path}`,
        size: 20, isBinary: false, sha256: "test-sha", commit: commits[0]!.oid };
    }
    if (url.pathname === "/api/workspaces") return { workspaces: workspacesSwrCache.get() };
    throw new Error(`Unexpected API request: ${rawPath}`);
  });
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe("linked skill and workspace pages", () => {
  it("keeps the skill index compact and loads a detail only after following the real row link", async () => {
    await mount("/skills");
    const row = container.querySelector<HTMLAnchorElement>("a.entity-row")!;
    expect(row.getAttribute("href")).toBe(skillHref("review/SKILL.md"));
    expect(row.textContent).toContain("Review changes safely");
    expect(container.querySelector(".repo-main")).toBeNull();
    expect(vi.mocked(apiRequest).mock.calls.some(([, path]) => path.startsWith("/api/skills/file"))).toBe(false);
    const modified = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, metaKey: true });
    row.dispatchEvent(modified);
    expect(modified.defaultPrevented).toBe(false);
    await click(row.querySelector(".entity-row-description")!);
    expect(window.location.pathname).toBe("/skills/review%2FSKILL.md");
    expect(container.textContent).toContain("Content of review/SKILL.md");
    await click(button("Files"));
    await click(container.querySelector<HTMLAnchorElement>('a[href*="file=review%2Fnotes.txt"]')!);
    expect(window.location.search).toContain("file=review%2Fnotes.txt");
    expect(container.textContent).toContain("Content of review/notes.txt");
    await popTo(skillHref("review/SKILL.md"));
    expect(container.textContent).toContain("Content of review/SKILL.md");
    await click(button("History"));
    await click(Array.from(container.querySelectorAll(".repo-history-item")).find((el) => el.textContent?.includes("Original version"))!);
    expect(window.location.search).toContain(`at=${commits[1]!.oid}`);
    expect(container.textContent).toContain("Historical content");
    await popTo("/skills");
    expect(container.querySelector(".repo-main")).toBeNull();
    expect(container.querySelectorAll("a.entity-row")).toHaveLength(1);
  });

  it("does not silently open another skill for an invalid detail or foreign file", async () => {
    await mount("/skills/does-not-exist");
    expect(container.textContent).toContain("Skill or file not found");
    expect(vi.mocked(apiRequest).mock.calls.some(([, path]) => path.startsWith("/api/skills/file"))).toBe(false);
    await popTo(`${skillHref("review/SKILL.md")}?file=another%2Fsecret.txt`);
    expect(container.textContent).toContain("Skill or file not found");
    expect(container.querySelector(".repo-main")).toBeNull();
  });

  it("uses full workspace anchors with separate export/delete controls and opens the requested file/branch", async () => {
    await mount("/workspaces");
    const row = container.querySelector<HTMLAnchorElement>("a.entity-row")!;
    expect(row.getAttribute("href")).toBe("/w/demo");
    expect(row.textContent).toContain("2 files");
    expect(row.querySelector("button")).toBeNull();
    expect(container.querySelector("table")).toBeNull();
    await click(row);
    expect(container.querySelector('[aria-label="Workspace demo"]')).not.toBeNull();
    await popTo(workspaceHref("demo", "two.txt", "feature/test"));
    expect(container.querySelector<HTMLTextAreaElement>('[aria-label="Code editor"]')?.value).toBe("Content of two.txt");
    expect(vi.mocked(apiRequest).mock.calls.some(([, path]) => path.includes("/file?path=two.txt&branch=feature%2Ftest"))).toBe(true);
    await click(button("Commit history"));
    expect(container.querySelector(".ide-history-panel")?.textContent).toContain("Original version");
    await click(button("Export to Git"));
    expect(document.querySelector('[role="dialog"] .dialog-title')?.textContent).toContain("Export demo");
    expect(document.querySelectorAll('[role="dialog"] [role="checkbox"]')).toHaveLength(2);
  });

  it("updates file links from the tree and tabs and responds to back/forward without refetching the tree", async () => {
    await mount(workspaceHref("demo", "one.txt"));
    const treeGets = () => vi.mocked(apiRequest).mock.calls.filter(([, path]) => path.includes("/tree")).length;
    const before = treeGets();
    const treeFile = Array.from(container.querySelectorAll("button")).find((el) => el.textContent?.trim() === "two.txt");
    expect(treeFile).toBeDefined();
    await click(treeFile!);
    expect(window.location.search).toBe("?file=two.txt");
    expect(container.querySelector<HTMLTextAreaElement>('[aria-label="Code editor"]')?.value).toBe("Content of two.txt");
    await popTo(workspaceHref("demo", "one.txt"));
    expect(container.querySelector<HTMLTextAreaElement>('[aria-label="Code editor"]')?.value).toBe("Content of one.txt");
    await click(Array.from(container.querySelectorAll(".ide-tab-select")).find((el) => el.textContent === "two.txt")!);
    expect(window.location.search).toBe("?file=two.txt");
    expect(treeGets()).toBe(before);
  });

  it("retains unsaved buffers when selecting files and traversing history", async () => {
    await mount(workspaceHref("demo", "one.txt"));
    const editor = container.querySelector<HTMLTextAreaElement>('[aria-label="Code editor"]')!;
    await act(async () => {
      editor.value = "Unsaved draft";
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(container.querySelector('[aria-label="Unsaved changes"]')).not.toBeNull();
    await popTo(workspaceHref("demo", "two.txt"));
    await popTo(workspaceHref("demo", "one.txt"));
    expect(container.querySelector<HTMLTextAreaElement>('[aria-label="Code editor"]')?.value).toBe("Unsaved draft");
    expect(button("Save").disabled).toBe(false);
  });

  it("ignores a file response from an abandoned branch", async () => {
    const normal = vi.mocked(apiRequest).getMockImplementation()!;
    let completeOld!: (value: unknown) => void;
    vi.mocked(apiRequest).mockImplementation(async (...args) => {
      if (args[1].includes("/file?path=one.txt") && !args[1].includes("branch=")) {
        return await new Promise((resolve) => { completeOld = resolve; });
      }
      return normal(...args);
    });
    await mount(workspaceHref("demo", "one.txt"));
    expect(completeOld).toBeDefined();
    await popTo(workspaceHref("demo", "one.txt", "feature/test"));
    expect(container.querySelector<HTMLTextAreaElement>('[aria-label="Code editor"]')?.value).toBe("Content of one.txt");
    await act(async () => completeOld({ path: "one.txt", content: "Stale branch content", isBinary: false, size: 20 }));
    await flush();
    expect(container.querySelector<HTMLTextAreaElement>('[aria-label="Code editor"]')?.value).toBe("Content of one.txt");
  });

  it("restores a directly linked historical skill version using HEAD's conflict guard", async () => {
    const normal = vi.mocked(apiRequest).getMockImplementation()!;
    vi.mocked(apiRequest).mockImplementation(async (...args) => {
      if (args[0] === "PUT") return { changed: true };
      return normal(...args);
    });
    await mount(skillHref("review/SKILL.md", "review/SKILL.md", commits[1]!.oid));
    expect(container.textContent).toContain("Historical content");
    await click(button("Restore this version"));
    const write = vi.mocked(apiRequest).mock.calls.find(([method]) => method === "PUT");
    expect(write?.[2]).toMatchObject({ path: "review/SKILL.md", content: "Historical content", ifMatch: "sha256:test-sha" });
    expect(window.location.search).toBe("");
  });

  it("keeps export/delete buttons outside the workspace link and requires explicit delete confirmation", async () => {
    await mount("/workspaces");
    await click(button("Delete demo"));
    expect(window.location.pathname).toBe("/workspaces");
    expect(container.querySelector('[aria-label="Delete demo and all its files?"]')).not.toBeNull();
    expect(vi.mocked(apiRequest).mock.calls.some(([method]) => method === "DELETE")).toBe(false);
    await click(button("Cancel"));
    expect(container.querySelector('[aria-label="Delete demo and all its files?"]')).toBeNull();
  });
});

async function changeText(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
  await act(async () => {
    const prototype = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
}
function pendingRequest() {
  let resolve!: (value: unknown) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
async function beginWorkspaceMutation(operation: "create" | "delete") {
  if (operation === "delete") {
    await click(button("Delete one.txt"));
    await click(button("Del"));
    return;
  }
  await click(button("New file"));
  await changeText(document.querySelector<HTMLInputElement>('[role="dialog"] input')!, "new.txt");
  await act(async () => {
    document.querySelector('[role="dialog"] form')!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
}

describe("route-scoped mutation and draft regressions", () => {
  it("preserves skill drafts through list/back, file switches, and history inspection", async () => {
    const notes = skillHref("review/SKILL.md", "review/notes.txt");
    await mount(notes);
    await changeText(container.querySelector<HTMLTextAreaElement>('[aria-label="Edit review/notes.txt"]')!, "Unsaved skill draft");
    expect(button("Save").disabled).toBe(false);
    for (const route of ["/skills", skillHref("review/SKILL.md"), skillHref("review/SKILL.md", "review/notes.txt", commits[1]!.oid)]) {
      await popTo(route);
      await popTo(notes);
      expect(container.querySelector<HTMLTextAreaElement>('[aria-label="Edit review/notes.txt"]')?.value).toBe("Unsaved skill draft");
      expect(button("Save").disabled).toBe(false);
    }
  });

  const workspaceDestinations = [
    workspaceHref("demo", "one.txt", "feature/test"),
    workspaceHref("other", "one.txt"),
    workspaceHref("demo", "two.txt"),
  ];
  for (const operation of ["create", "delete"] as const) {
    for (const outcome of ["resolve", "reject"] as const) {
      it.each(workspaceDestinations)(`ignores stale workspace ${operation} ${outcome} after selecting %s`, async (destination) => {
        const normal = vi.mocked(apiRequest).getMockImplementation()!;
        const old = pendingRequest();
        vi.mocked(apiRequest).mockImplementation(async (...args) => {
          if (args[0] === (operation === "create" ? "PUT" : "DELETE")) return old.promise;
          return normal(...args);
        });
        await mount(workspaceHref("demo", "one.txt"));
        await beginWorkspaceMutation(operation);
        await popTo(destination);
        await changeText(container.querySelector<HTMLTextAreaElement>('[aria-label="Code editor"]')!, "Current dirty editor");
        await act(async () => {
          if (outcome === "resolve") old.resolve({ changed: true, deletedFiles: ["one.txt"] });
          else old.reject(new ApiError(401, "Abandoned workspace mutation"));
        });
        await flush();
        expect(window.location.pathname + window.location.search).toBe(destination);
        expect(container.querySelector<HTMLTextAreaElement>('[aria-label="Code editor"]')?.value).toBe("Current dirty editor");
        expect(container.textContent).not.toContain("Abandoned workspace mutation");
        expect(button("Save").disabled).toBe(false);
        expect(onSignedOut).not.toHaveBeenCalled();
      });
    }
  }

  for (const operation of ["save", "restore"] as const) {
    for (const outcome of ["resolve", "reject"] as const) {
      it(`ignores stale skill ${operation} ${outcome} after selecting another dirty file`, async () => {
        const normal = vi.mocked(apiRequest).getMockImplementation()!;
        const old = pendingRequest();
        vi.mocked(apiRequest).mockImplementation(async (...args) => args[0] === "PUT" ? old.promise : normal(...args));
        if (operation === "restore") {
          await mount(skillHref("review/SKILL.md", "review/SKILL.md", commits[1]!.oid));
          await click(button("Restore this version"));
        } else {
          await mount(skillHref("review/SKILL.md"));
          await click(button("Edit"));
          await changeText(container.querySelector<HTMLTextAreaElement>('[aria-label="Edit review/SKILL.md"]')!, "Saving original draft");
          await click(button("Save"));
        }
        const destination = skillHref("review/SKILL.md", "review/notes.txt");
        await popTo(destination);
        await changeText(container.querySelector<HTMLTextAreaElement>('[aria-label="Edit review/notes.txt"]')!, "Keep this new draft");
        await act(async () => {
          if (outcome === "resolve") old.resolve({ changed: true });
          else old.reject(new ApiError(401, "Abandoned skill mutation"));
        });
        await flush();
        expect(window.location.pathname + window.location.search).toBe(destination);
        expect(container.querySelector(".repo-file-path")?.textContent).toBe("review/notes.txt");
        expect(container.querySelector<HTMLTextAreaElement>('[aria-label="Edit review/notes.txt"]')?.value).toBe("Keep this new draft");
        expect(container.textContent).not.toContain("Abandoned skill mutation");
        expect(button("Save").disabled).toBe(false);
        expect(onSignedOut).not.toHaveBeenCalled();
      });
    }
  }

  it("does not clear a new skill save spinner when an older file save settles", async () => {
    const normal = vi.mocked(apiRequest).getMockImplementation()!;
    const first = pendingRequest(), second = pendingRequest();
    let writes = 0;
    vi.mocked(apiRequest).mockImplementation(async (...args) => {
      if (args[0] === "PUT") return ++writes === 1 ? first.promise : second.promise;
      return normal(...args);
    });
    await mount(skillHref("review/SKILL.md", "review/notes.txt"));
    await changeText(container.querySelector<HTMLTextAreaElement>('[aria-label="Edit review/notes.txt"]')!, "First save");
    await click(button("Save"));
    await popTo(skillHref("review/SKILL.md"));
    await click(button("Edit"));
    await changeText(container.querySelector<HTMLTextAreaElement>('[aria-label="Edit review/SKILL.md"]')!, "Second save");
    await click(button("Save"));
    await act(async () => first.resolve({ changed: true }));
    await flush();
    expect(button("Saving…").disabled).toBe(true);
    await act(async () => second.reject(new Error("Current save failed")));
    await flush();
    expect(container.textContent).toContain("Current save failed");
    expect(button("Save").disabled).toBe(false);
  });

  it("does not clear the new workspace create state when an older create settles", async () => {
    const normal = vi.mocked(apiRequest).getMockImplementation()!;
    const first = pendingRequest(), second = pendingRequest();
    let writes = 0;
    vi.mocked(apiRequest).mockImplementation(async (...args) => {
      if (args[0] === "PUT") return ++writes === 1 ? first.promise : second.promise;
      return normal(...args);
    });
    await mount(workspaceHref("demo", "one.txt"));
    await beginWorkspaceMutation("create");
    await popTo(workspaceHref("demo", "two.txt"));
    await beginWorkspaceMutation("create");
    await act(async () => first.resolve({ changed: true }));
    await flush();
    const submit = document.querySelector<HTMLButtonElement>('[role="dialog"] button[type="submit"]');
    expect(submit?.textContent).toBe("Creating…");
    expect(submit?.disabled).toBe(true);
    await act(async () => second.reject(new Error("Current create failed")));
    await flush();
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Current create failed");
  });
});

describe("skill write baselines and in-flight editor state", () => {
  it("keeps a dirty draft's original conflict baseline when HEAD changes during navigation", async () => {
    const normal = vi.mocked(apiRequest).getMockImplementation()!;
    const notes = skillHref("review/SKILL.md", "review/notes.txt");
    await mount(notes);
    await changeText(container.querySelector<HTMLTextAreaElement>('[aria-label="Edit review/notes.txt"]')!, "Local draft");
    await popTo("/skills");
    vi.mocked(apiRequest).mockImplementation(async (...args) => {
      if (args[0] === "PUT") return { changed: true };
      const result = await normal(...args);
      return args[1].startsWith("/api/skills/file") && typeof result === "object" && result !== null
        ? { ...result, sha256: "new-server-sha", content: "Someone else's changes" } : result;
    });
    await popTo(notes);
    expect(container.querySelector<HTMLTextAreaElement>('[aria-label="Edit review/notes.txt"]')?.value).toBe("Local draft");
    await click(button("Save"));
    expect(vi.mocked(apiRequest).mock.calls.find(([method]) => method === "PUT")?.[2])
      .toMatchObject({ content: "Local draft", ifMatch: "sha256:test-sha" });
  });

  it("does not reload the old file or clear the new change note after delayed save completion", async () => {
    const normal = vi.mocked(apiRequest).getMockImplementation()!;
    const old = pendingRequest();
    vi.mocked(apiRequest).mockImplementation(async (...args) => args[0] === "PUT" ? old.promise : normal(...args));
    await mount(skillHref("review/SKILL.md"));
    await click(button("Edit"));
    await changeText(container.querySelector<HTMLTextAreaElement>('[aria-label="Edit review/SKILL.md"]')!, "First file draft");
    await click(button("Save"));
    await popTo(skillHref("review/SKILL.md", "review/notes.txt"));
    await changeText(container.querySelector<HTMLTextAreaElement>('[aria-label="Edit review/notes.txt"]')!, "New editor draft");
    await changeText(container.querySelector<HTMLInputElement>('[aria-label="Change note"]')!, "Keep this note");
    const before = vi.mocked(apiRequest).mock.calls.length;
    await act(async () => old.resolve({ changed: true }));
    await flush();
    expect(container.querySelector<HTMLInputElement>('[aria-label="Change note"]')?.value).toBe("Keep this note");
    expect(vi.mocked(apiRequest).mock.calls.slice(before).some(([, path]) => path.startsWith("/api/skills/file"))).toBe(false);
  });

  it("ignores an abandoned save's metadata refresh error after the user chooses a different file", async () => {
    const normal = vi.mocked(apiRequest).getMockImplementation()!;
    const refresh = pendingRequest();
    let written = false;
    vi.mocked(apiRequest).mockImplementation(async (...args) => {
      if (args[0] === "PUT") { written = true; return { changed: true }; }
      if (written && args[1] === "/api/skills") return refresh.promise;
      return normal(...args);
    });
    await mount(skillHref("review/SKILL.md", "review/notes.txt"));
    await changeText(container.querySelector<HTMLTextAreaElement>('[aria-label="Edit review/notes.txt"]')!, "Save me");
    await click(button("Save"));
    await popTo(skillHref("review/SKILL.md"));
    await act(async () => refresh.reject(new ApiError(401, "Old metadata request")));
    await flush();
    expect(window.location.pathname + window.location.search).toBe(skillHref("review/SKILL.md"));
    expect(container.textContent).toContain("Content of review/SKILL.md");
    expect(onSignedOut).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain("Old metadata request");
  });
});

describe("branch-scoped workspace draft preservation", () => {
  function branchAwareApi(defaultBranch = "main") {
    const normal = vi.mocked(apiRequest).getMockImplementation()!;
    vi.mocked(apiRequest).mockImplementation(async (...args) => {
      const url = new URL(args[1], "https://example.test");
      const workspace = url.pathname.split("/")[3] ?? "demo";
      const branch = url.searchParams.get("branch") ?? defaultBranch;
      if (args[0] === "PUT") return { changed: true, sha256: "saved-sha" };
      if (url.pathname.endsWith("/tree")) {
        return { workspace, repo: workspace, branch, branches: [defaultBranch, "feature/test"], commit: commits[0]!.oid,
          files: [{ path: "one.txt", size: 20 }, { path: "two.txt", size: 20 }], commits };
      }
      if (url.pathname.includes("/api/workspaces/") && url.pathname.endsWith("/file")) {
        const path = url.searchParams.get("path")!;
        return { path, content: `${workspace}:${branch}:${path}`, isBinary: false, size: 20,
          commit: commits[0]!.oid, sha256: `${workspace}:${branch}:sha` };
      }
      return normal(...args);
    });
  }
  function editor() {
    return container.querySelector<HTMLTextAreaElement>('[aria-label="Code editor"]')!;
  }

  it("keeps a feature draft and SHA across branch Back/Forward, then saves only to that branch", async () => {
    branchAwareApi();
    const main = workspaceHref("demo", "one.txt");
    const feature = workspaceHref("demo", "one.txt", "feature/test");
    await mount(main);
    await popTo(feature);
    await changeText(editor(), "Unsaved feature draft");
    await popTo(main);
    expect(editor().value).toBe("demo:main:one.txt");
    expect(button("Save").disabled).toBe(true);
    await popTo(feature);
    expect(editor().value).toBe("Unsaved feature draft");
    expect(button("Save").disabled).toBe(false);
    await click(button("Save"));
    const writes = vi.mocked(apiRequest).mock.calls.filter(([method]) => method === "PUT");
    expect(writes).toHaveLength(1);
    expect(writes[0]?.[1]).toBe("/api/workspaces/demo/file?branch=feature%2Ftest");
    expect(writes[0]?.[2]).toMatchObject({ path: "one.txt", content: "Unsaved feature draft", ifMatch: "sha256:demo:feature/test:sha" });
  });

  it("isolates drafts for the same path across both workspaces and branches", async () => {
    branchAwareApi();
    const destinations = [
      { route: workspaceHref("demo", "one.txt"), draft: "Demo main draft" },
      { route: workspaceHref("demo", "one.txt", "feature/test"), draft: "Demo feature draft" },
      { route: workspaceHref("other", "one.txt", "feature/test"), draft: "Other workspace draft" },
    ];
    await mount(destinations[0]!.route);
    for (const destination of destinations) {
      await popTo(destination.route);
      await changeText(editor(), destination.draft);
    }
    for (const destination of [...destinations].reverse()) {
      await popTo(destination.route);
      expect(editor().value).toBe(destination.draft);
      expect(button("Save").disabled).toBe(false);
    }
  });

  it("recognizes the default branch and its explicit URL as the same draft scope", async () => {
    branchAwareApi("trunk");
    await mount(workspaceHref("demo", "one.txt"));
    await changeText(editor(), "Default trunk draft");
    await popTo(workspaceHref("demo", "one.txt", "feature/test"));
    expect(editor().value).toBe("demo:feature/test:one.txt");
    await popTo(workspaceHref("demo", "one.txt", "trunk"));
    expect(editor().value).toBe("Default trunk draft");
    await popTo(workspaceHref("demo", "one.txt"));
    expect(editor().value).toBe("Default trunk draft");
  });

  it("does not apply the old default branch draft after the workspace default changes", async () => {
    branchAwareApi("main");
    await mount(workspaceHref("demo", "one.txt"));
    await changeText(editor(), "Main branch only draft");
    await popTo(workspaceHref("demo", "one.txt", "feature/test"));
    branchAwareApi("trunk");
    await popTo(workspaceHref("demo", "one.txt"));
    expect(editor().value).toBe("demo:trunk:one.txt");
    expect(button("Save").disabled).toBe(true);
    await popTo(workspaceHref("demo", "one.txt", "main"));
    expect(editor().value).toBe("Main branch only draft");
    expect(button("Save").disabled).toBe(false);
  });

  it("does not restore an abandoned file read as permanently loading", async () => {
    branchAwareApi();
    const normal = vi.mocked(apiRequest).getMockImplementation()!;
    const abandoned = pendingRequest();
    let reads = 0;
    vi.mocked(apiRequest).mockImplementation(async (...args) => {
      if (args[1].includes("/file?path=two.txt&branch=feature%2Ftest") && ++reads === 1) return abandoned.promise;
      return normal(...args);
    });
    const feature = workspaceHref("demo", "one.txt", "feature/test");
    const secondFile = workspaceHref("demo", "two.txt", "feature/test");
    await mount(feature);
    await changeText(editor(), "Keep first file draft");
    await popTo(secondFile);
    await popTo(workspaceHref("demo", "one.txt"));
    await act(async () => abandoned.resolve({ path: "two.txt", content: "Abandoned read", isBinary: false, size: 10 }));
    await popTo(feature);
    expect(editor().value).toBe("Keep first file draft");
    await popTo(secondFile);
    expect(editor().value).toBe("demo:feature/test:two.txt");
    expect(reads).toBe(2);
  });

  it("does not revive an abandoned save when returning to a dirty branch", async () => {
    branchAwareApi();
    const normal = vi.mocked(apiRequest).getMockImplementation()!;
    const save = pendingRequest();
    vi.mocked(apiRequest).mockImplementation(async (...args) => args[0] === "PUT" ? save.promise : normal(...args));
    const feature = workspaceHref("demo", "one.txt", "feature/test");
    await mount(feature);
    await changeText(editor(), "First feature draft");
    await click(button("Save"));
    await changeText(editor(), "Newer edits while saving");
    await popTo(workspaceHref("demo", "one.txt"));
    await popTo(feature);
    await act(async () => save.resolve({ changed: true, sha256: "old-save-sha" }));
    await flush();
    expect(editor().value).toBe("Newer edits while saving");
    expect(button("Save").disabled).toBe(false);
    expect(window.location.pathname + window.location.search).toBe(feature);
  });
});

describe("workspace information", () => {
  it("makes full names and repository facts inspectable without minting export tokens", async () => {
    const name = "a-workspace-name-long-enough-to-be-truncated-in-a-mobile-toolbar";
    await mount(workspaceHref(name, "one.txt", "feature/test"));
    const requestsBeforeInfo = vi.mocked(apiRequest).mock.calls.length;
    await click(button("Workspace info"));
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog?.querySelector(".dialog-title")?.textContent).toBe("Workspace info");
    const fields = Array.from(dialog?.querySelectorAll("dl > div") ?? []).map((row) => [
      row.querySelector("dt")?.textContent, row.querySelector("dd")?.textContent,
    ]);
    expect(Object.fromEntries(fields)).toEqual({
      Name: name, Repository: "demo", Branch: "feature/test", Files: "2", "HEAD commit": commits[0]!.oid,
    });
    expect(vi.mocked(apiRequest).mock.calls).toHaveLength(requestsBeforeInfo);
    expect(document.querySelector('[aria-label="Close workspace info"]')).not.toBeNull();
    await click(document.querySelector('[aria-label="Close workspace info"]')!);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });
});
