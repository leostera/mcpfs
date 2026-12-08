type FileEntry = {
  kind: "file";
  data: Uint8Array;
  mode: number;
  mtimeMs: number;
  ino: number;
};

type DirEntry = {
  kind: "dir";
  children: Set<string>;
  mtimeMs: number;
  ino: number;
};

type Entry = FileEntry | DirEntry;

class MemoryStats {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  mode: number;
  dev = 1;
  ino: number;
  uid = 1000;
  gid = 1000;
  private readonly kind: Entry["kind"];

  constructor(entry: Entry) {
    this.kind = entry.kind;
    this.size = entry.kind === "file" ? entry.data.byteLength : 0;
    this.mtimeMs = entry.mtimeMs;
    this.ctimeMs = entry.mtimeMs;
    this.mode = entry.kind === "file" ? entry.mode : 0o040755;
    this.ino = entry.ino;
  }

  isFile(): boolean {
    return this.kind === "file";
  }

  isDirectory(): boolean {
    return this.kind === "dir";
  }

  isSymbolicLink(): boolean {
    return false;
  }
}

class MemoryFsError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = "MemoryFsError";
  }
}

function makeFsError(code: string, message: string): MemoryFsError {
  return new MemoryFsError(code, message);
}

/**
 * In-memory filesystem for isomorphic-git inside Workers,
 * preserving POSIX executable mode bits (0o100755 vs 0o100644).
 */
export class MemoryFS {
  private readonly encoder = new TextEncoder();
  private readonly decoder = new TextDecoder();
  private nextIno = 2;
  private lastMtimeMs = Date.now();
  private readonly entries = new Map<string, Entry>([
    ["/", { kind: "dir", children: new Set(), mtimeMs: Date.now(), ino: 1 }],
  ]);

  private nextTimestamp(): number {
    const now = Date.now();
    this.lastMtimeMs = now > this.lastMtimeMs ? now : this.lastMtimeMs + 1;
    return this.lastMtimeMs;
  }

  readonly promises = {
    readFile: this.readFile.bind(this),
    writeFile: this.writeFile.bind(this),
    unlink: this.unlink.bind(this),
    readdir: this.readdir.bind(this),
    mkdir: this.mkdir.bind(this),
    rmdir: this.rmdir.bind(this),
    stat: this.stat.bind(this),
    lstat: this.lstat.bind(this),
    chmod: this.chmod.bind(this),
    readlink: this.readlink.bind(this),
    symlink: this.symlink.bind(this),
  };

  normalize(input: string): string {
    const segments: string[] = [];
    for (const part of input.split("/")) {
      if (!part || part === ".") continue;
      if (part === "..") {
        segments.pop();
        continue;
      }
      segments.push(part);
    }
    return `/${segments.join("/")}`;
  }

  private parent(path: string): string {
    const normalized = this.normalize(path);
    if (normalized === "/") return "/";
    const parts = normalized.split("/").filter(Boolean);
    parts.pop();
    return parts.length ? `/${parts.join("/")}` : "/";
  }

  private basename(path: string): string {
    return this.normalize(path).split("/").filter(Boolean).pop() ?? "";
  }

  private requireEntry(path: string): Entry {
    const entry = this.entries.get(this.normalize(path));
    if (!entry) throw makeFsError("ENOENT", path);
    return entry;
  }

  private requireDir(path: string): DirEntry {
    const entry = this.requireEntry(path);
    if (entry.kind !== "dir") throw makeFsError("ENOTDIR", path);
    return entry;
  }

  async mkdir(path: string, options?: { recursive?: boolean } | number): Promise<void> {
    const target = this.normalize(path);
    if (target === "/") return;

    const recursive = typeof options === "object" && options !== null && Boolean(options.recursive);
    const parentPath = this.parent(target);
    if (!this.entries.has(parentPath)) {
      if (!recursive) throw makeFsError("ENOENT", parentPath);
      await this.mkdir(parentPath, { recursive: true });
    }
    const existing = this.entries.get(target);
    if (existing) {
      if (existing.kind === "dir") return;
      throw makeFsError("EEXIST", target);
    }

    this.entries.set(target, {
      kind: "dir",
      children: new Set(),
      mtimeMs: this.nextTimestamp(),
      ino: this.nextIno++,
    });
    this.requireDir(parentPath).children.add(this.basename(target));
  }

  async writeFile(
    path: string,
    data: string | Uint8Array | ArrayBufferView,
    options?: { mode?: number } | string,
  ): Promise<void> {
    const target = this.normalize(path);
    await this.mkdir(this.parent(target), { recursive: true });

    const existing = this.entries.get(target);
    if (existing?.kind === "dir") {
      throw makeFsError("EISDIR", path);
    }

    const bytes =
      typeof data === "string"
        ? this.encoder.encode(data)
        : data instanceof Uint8Array
          ? new Uint8Array(data)
          : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);

    const defaultMode = existing?.kind === "file" ? existing.mode : 0o100644;
    const requestedMode =
      typeof options === "object" && options !== null && typeof options.mode === "number"
        ? normalizeFileMode(options.mode)
        : defaultMode;

    this.entries.set(target, {
      kind: "file",
      data: bytes,
      mode: requestedMode,
      mtimeMs: this.nextTimestamp(),
      ino: this.nextIno++,
    });
    this.requireDir(this.parent(target)).children.add(this.basename(target));
  }

  async chmod(path: string, mode: number): Promise<void> {
    const entry = this.requireEntry(path);
    if (entry.kind === "file") {
      entry.mode = normalizeFileMode(mode);
      entry.mtimeMs = this.nextTimestamp();
    }
  }

  async readFile(
    path: string,
    options?: string | { encoding?: string },
  ): Promise<string | Uint8Array> {
    const entry = this.requireEntry(path);
    if (entry.kind !== "file") throw makeFsError("EISDIR", path);
    const encoding = typeof options === "string" ? options : options?.encoding;
    return encoding ? this.decoder.decode(entry.data) : entry.data;
  }

  async readdir(path: string): Promise<string[]> {
    return [...this.requireDir(path).children].sort((a, b) => a.localeCompare(b));
  }

  async unlink(path: string): Promise<void> {
    const target = this.normalize(path);
    const entry = this.requireEntry(target);
    if (entry.kind !== "file") throw makeFsError("EISDIR", path);
    this.entries.delete(target);
    const parentPath = this.parent(target);
    this.requireDir(parentPath).children.delete(this.basename(target));

    // Prune now-empty working-tree parent directories (never touch /.git internals or root/top-level repo dir)
    if (!target.split("/").includes(".git")) {
      let cur = parentPath;
      while (cur !== "/" && cur.split("/").filter(Boolean).length > 1) {
        const dirEntry = this.entries.get(cur);
        if (!dirEntry || dirEntry.kind !== "dir" || dirEntry.children.size > 0) break;
        this.entries.delete(cur);
        const up = this.parent(cur);
        const upEntry = this.entries.get(up);
        if (upEntry?.kind === "dir") upEntry.children.delete(this.basename(cur));
        cur = up;
      }
    }
  }

  async rmdir(path: string): Promise<void> {
    const target = this.normalize(path);
    if (target === "/") throw makeFsError("EBUSY", "/");
    const entry = this.requireDir(target);
    if (entry.children.size > 0) throw makeFsError("ENOTEMPTY", path);
    this.entries.delete(target);
    this.requireDir(this.parent(target)).children.delete(this.basename(target));
  }

  async stat(path: string): Promise<MemoryStats> {
    return new MemoryStats(this.requireEntry(path));
  }

  async lstat(path: string): Promise<MemoryStats> {
    return this.stat(path);
  }

  async readlink(path: string): Promise<string> {
    throw makeFsError("EINVAL", path);
  }

  async symlink(_target: string, path: string): Promise<void> {
    throw makeFsError("ENOSYS", path);
  }

  listWorkingFiles(rootDir: string): string[] {
    const base = this.normalize(rootDir);
    const results: string[] = [];
    const walk = (dir: string, relPrefix: string) => {
      const entry = this.entries.get(dir);
      if (!entry || entry.kind !== "dir") return;
      for (const name of [...entry.children].sort((a, b) => a.localeCompare(b))) {
        if (relPrefix === "" && name === ".git") continue;
        const full = dir === "/" ? `/${name}` : `${dir}/${name}`;
        const rel = relPrefix ? `${relPrefix}/${name}` : name;
        const child = this.entries.get(full);
        if (!child) continue;
        if (child.kind === "dir") walk(full, rel);
        else results.push(rel);
      }
    };
    walk(base, "");
    return results;
  }
}

function normalizeFileMode(mode: number): number {
  const exec = (mode & 0o111) !== 0;
  return exec ? 0o100755 : 0o100644;
}
