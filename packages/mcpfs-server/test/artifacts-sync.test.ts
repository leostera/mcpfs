import git from "isomorphic-git";
import { describe, expect, it } from "vitest";
import { hasStagedTreeDiff } from "../src/artifacts-sync";
import { MemoryFS } from "../src/projection/memory-fs";

describe("MemoryFS & artifacts-sync git tree diffing", () => {
  it("detects mode-only transitions (0644 <-> 0755) when file bytes are unchanged", async () => {
    const fs = new MemoryFS();
    const dir = "/repo";
    await git.init({ fs, dir, defaultBranch: "main" });
    await fs.writeFile(`${dir}/resources/docs/item`, "same content\n", { mode: 0o100644 });
    await git.add({ fs, dir, filepath: "resources/docs/item" });
    await git.commit({
      fs,
      dir,
      message: "initial",
      author: { name: "test", email: "test@example.com" },
    });

    expect(await hasStagedTreeDiff(fs, dir)).toBe(false);

    await fs.writeFile(`${dir}/resources/docs/item`, "same content\n", { mode: 0o100755 });
    await git.add({ fs, dir, filepath: "resources/docs/item" });
    expect(await hasStagedTreeDiff(fs, dir)).toBe(true);

    await git.commit({
      fs,
      dir,
      message: "chmod +x",
      author: { name: "test", email: "test@example.com" },
    });
    expect(await hasStagedTreeDiff(fs, dir)).toBe(false);

    await fs.writeFile(`${dir}/resources/docs/item`, "same content\n", { mode: 0o100644 });
    await git.add({ fs, dir, filepath: "resources/docs/item" });
    expect(await hasStagedTreeDiff(fs, dir)).toBe(true);
  });

  it("handles frozen Date.now() with same-size content edits without racy-git misses", async () => {
    const origNow = Date.now;
    Date.now = () => 1_700_000_000_000;
    try {
      const fs = new MemoryFS();
      const dir = "/repo";
      await git.init({ fs, dir, defaultBranch: "main" });
      await fs.writeFile(`${dir}/file.txt`, "v1", { mode: 0o100644 });
      await git.add({ fs, dir, filepath: "file.txt" });
      await git.commit({
        fs,
        dir,
        message: "v1",
        author: { name: "test", email: "test@example.com" },
      });

      const stat1 = await fs.stat(`${dir}/file.txt`);
      await fs.writeFile(`${dir}/file.txt`, "v2", { mode: 0o100644 });
      const stat2 = await fs.stat(`${dir}/file.txt`);
      expect(stat2.mtimeMs !== stat1.mtimeMs || stat2.ino !== stat1.ino).toBe(true);

      const matrix = await git.statusMatrix({ fs, dir });
      expect(matrix).toEqual([["file.txt", 1, 2, 1]]);
    } finally {
      Date.now = origNow;
    }
  });

  it("prunes empty parent directories on unlink so directory-to-file transitions succeed cleanly", async () => {
    const fs = new MemoryFS();
    await fs.writeFile("/repo/resources/docs/a/b", "nested", { mode: 0o100644 });
    await fs.unlink("/repo/resources/docs/a/b");

    await fs.writeFile("/repo/resources/docs/a", "leaf", { mode: 0o100644 });
    const st = await fs.stat("/repo/resources/docs/a");
    expect(st.isFile()).toBe(true);
    expect(await fs.readFile("/repo/resources/docs/a", "utf8")).toBe("leaf");

    await fs.writeFile("/repo/dir/child", "x", { mode: 0o100644 });
    await expect(fs.writeFile("/repo/dir", "bad")).rejects.toThrow(/EISDIR/);
  });
});
