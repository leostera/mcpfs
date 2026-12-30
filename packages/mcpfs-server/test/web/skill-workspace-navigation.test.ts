import { describe, expect, it } from "vitest";
import { parseSkillLocation, parseWorkspaceSearch, skillHref, workspaceHref } from "../../web/skill-workspace-navigation";

describe("skill and workspace deep links", () => {
  it.each(["SKILL.md", "review/SKILL.md", "nested/日本語/SKILL.md", "literal%2Fname/SKILL.md"])(
    "round trips skill entry path %s without splitting encoded slashes",
    (entryPath) => {
      const filePath = `${entryPath}/notes & examples.md`;
      const url = new URL(skillHref(entryPath, filePath, "abc123"), "https://example.test");
      expect(parseSkillLocation(url.pathname, url.search)).toEqual({ entryPath, filePath, commitOid: "abc123" });
    },
  );

  it("supports root skills and loose files without inventing a skill directory", () => {
    expect(parseSkillLocation("/skills/SKILL.md", "")).toEqual({ entryPath: "SKILL.md", filePath: "SKILL.md", commitOid: null });
    expect(parseSkillLocation("/skills/notes%2Ftodo.txt", "")).toEqual({ entryPath: "notes/todo.txt", filePath: "notes/todo.txt", commitOid: null });
  });

  it.each(["/skills", "/skills/import", "/skills/%E0%A4%A", "/skills/foo/bar", "/other/foo"])(
    "does not interpret %s as a detail link", (path) => expect(parseSkillLocation(path, "")).toBeNull(),
  );

  it("does not confuse a loose import file with the import page", () => {
    const url = new URL(skillHref("import"), "https://example.test");
    expect(url.pathname).not.toBe("/skills/import");
    expect(parseSkillLocation(url.pathname, url.search)?.entryPath).toBe("import");
  });

  it("round trips workspace file paths and slash-containing branch names", () => {
    const url = new URL(workspaceHref("demo 日本語", "src/a & b.ts", "feature/test"), "https://example.test");
    expect(url.pathname).toBe("/w/demo%20%E6%97%A5%E6%9C%AC%E8%AA%9E");
    expect(parseWorkspaceSearch(url.search)).toEqual({ filePath: "src/a & b.ts", branch: "feature/test" });
    expect(workspaceHref("demo")).toBe("/w/demo");
    expect(parseWorkspaceSearch("?branch=%20")).toEqual({ filePath: null, branch: undefined });
  });
});
