// @vitest-environment happy-dom
import * as React from "react";
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiRequest, type SkillsListResponse } from "../../web/api";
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
  // The server test config uses the classic JSX transform; Vite's web build uses automatic JSX.
  vi.stubGlobal("React", React);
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
