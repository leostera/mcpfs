import type { MouseEvent } from "react";

export function isPlainLeftClick(event: MouseEvent): boolean {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

export interface SkillLocation {
  readonly entryPath: string;
  readonly filePath: string;
  readonly commitOid: string | null;
}

/** The entry path identifies a skill, including a repository-root SKILL.md or a loose file. */
export function parseSkillLocation(pathname: string, search: string): SkillLocation | null {
  const match = /^\/skills\/([^/]+)\/?$/.exec(pathname);
  if (!match?.[1] || match[1] === "import") return null;
  try {
    const entryPath = decodeURIComponent(match[1]);
    const params = new URLSearchParams(search);
    return {
      entryPath,
      filePath: params.get("file") || entryPath,
      commitOid: params.get("at") || null,
    };
  } catch {
    return null;
  }
}

export function skillHref(entryPath: string, filePath = entryPath, commitOid?: string | null): string {
  const params = new URLSearchParams();
  if (filePath !== entryPath) params.set("file", filePath);
  if (commitOid) params.set("at", commitOid);
  const search = params.toString();
  // Keep a loose file named "import" distinct from the import screen.
  const segment = entryPath === "import" ? "%69mport" : encodeURIComponent(entryPath);
  return `/skills/${segment}${search ? `?${search}` : ""}`;
}

export function workspaceHref(name: string, filePath?: string | null, branch?: string): string {
  const params = new URLSearchParams();
  if (filePath) params.set("file", filePath);
  if (branch) params.set("branch", branch);
  const search = params.toString();
  return `/w/${encodeURIComponent(name)}${search ? `?${search}` : ""}`;
}

export function parseWorkspaceSearch(search: string): { filePath: string | null; branch: string | undefined } {
  const params = new URLSearchParams(search);
  return { filePath: params.get("file") || null, branch: params.get("branch")?.trim() || undefined };
}
