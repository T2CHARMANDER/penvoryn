import type { Vault } from "obsidian";
import { sha256 } from "@noble/hashes/sha2.js";
import { archivePath } from "../archive";
import { ensure, hex, MAX, type Report } from "../core";

// Only the desktop platform adapter may request these host services. Keep
// both the browser bundle and its module initialization independent of Node.
type Stat = {
  dev: bigint;
  ino: bigint;
  birthtimeNs: bigint;
  ctimeNs: bigint;
  mtimeNs: bigint;
  size: bigint;
  nlink: bigint;
  isDirectory(): boolean;
  isFile(): boolean;
  isSymbolicLink(): boolean;
};
const precise = { bigint: true } as const;
type IO = [
  buffer: Uint8Array,
  offset: number,
  length: number,
  position: number,
];
type Handle = {
  stat(options: typeof precise): Promise<Stat>;
  read(...args: IO): Promise<{ bytesRead: number }>;
  write(...args: IO): Promise<{ bytesWritten: number }>;
  sync(): Promise<void>;
  close(): Promise<void>;
};
type Files = {
  copyFile(from: string, to: string, mode: number): Promise<void>;
  unlink(path: string): Promise<void>;
  lstat(path: string, options: typeof precise): Promise<Stat>;
  realpath(path: string): Promise<string>;
  mkdir(path: string): Promise<void>;
  open(path: string, flags: "r" | "wx+" | "r+"): Promise<Handle>;
};
type Paths = {
  sep: string;
  isAbsolute(path: string): boolean;
  resolve(...parts: string[]): string;
  relative(from: string, to: string): string;
  dirname(path: string): string;
};
const unsafe = "文件路径不安全、存在链接或已变化，操作已停止。";
const changed = "大文件已变化或读取不完整，请停止编辑并重新预检。";
const incomplete = "文件还原不完整，请保留已写入的文件并核对。";
const same = (a: Stat, b: Stat) =>
  a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;
const unchanged = (a: Stat, b: Stat) =>
  same(a, b) &&
  a.size === b.size &&
  a.ctimeNs === b.ctimeNs &&
  a.mtimeNs === b.mtimeNs;

async function transfer(
  handle: Handle,
  buffer: Uint8Array,
  pos: number,
  write = false,
) {
  for (let offset = 0; offset < buffer.length;) {
    const rest = buffer.length - offset;
    const args: IO = [buffer, offset, rest, pos + offset];
    const n = write
      ? (await handle.write(...args)).bytesWritten
      : (await handle.read(...args)).bytesRead;
    ensure(
      Number.isInteger(n) && n > 0 && n <= rest,
      write ? incomplete : changed,
    );
    offset += n;
  }
}

export function desktopStream(vault: Vault, desktop: boolean) {
  if (desktop !== true || typeof window === "undefined") return;
  const configDir = vault.configDir;
  const adapter = vault.adapter as Vault["adapter"] & {
    getBasePath?(): string;
  };
  let fs: Files, path: Paths, base: string;
  try {
    const host = window as Window & { require?(name: string): unknown };
    if (
      typeof adapter.getBasePath !== "function" ||
      typeof host.require !== "function"
    )
      return;
    fs = (host.require("fs") as { promises: Files }).promises;
    path = host.require("path") as Paths;
    const raw = adapter.getBasePath();
    if (
      !path.isAbsolute(raw) ||
      typeof fs?.open !== "function" ||
      typeof fs.lstat !== "function" ||
      typeof fs.realpath !== "function" ||
      typeof fs.mkdir !== "function" ||
      typeof path.relative !== "function"
    )
      return;
    base = path.resolve(raw);
    if (path.dirname(base) === base) return;
  } catch {
    return;
  }
  const pins = new Map<string, Stat>();
  function bound() {
    ensure(
      vault.adapter === adapter &&
        vault.configDir === configDir &&
        path.resolve(adapter.getBasePath!()) === base,
      unsafe,
    );
  }
  async function inspect(full: string, folder: boolean) {
    bound();
    const stat = await fs.lstat(full, precise);
    ensure(
      !stat.isSymbolicLink() &&
        stat.ino > 0n &&
        (folder ? stat.isDirectory() : stat.isFile() && stat.nlink === 1n) &&
        path.relative(full, await fs.realpath(full)) === "",
      unsafe,
    );
    const pin = pins.get(full);
    if (pin) ensure(folder ? same(pin, stat) : unchanged(pin, stat), unsafe);
    else if (folder) pins.set(full, stat);
    return stat;
  }
  // Never resolve an archive path until its original spelling is validated.
  // Recheck *each* parent, not just the leaf returned by realpath.
  async function locate(relative: string, recovery: boolean) {
    const parts = relative.split("/");
    if (
      recovery &&
      /^\.bvs-history-v1\/(?:large|incoming)-[a-f0-9]{64}\.bin$/.test(relative)
    ) {
      ensure(
        configDir.split("/")[0]!.toLowerCase() !== ".bvs-history-v1",
        unsafe,
      );
    } else if (recovery) {
      ensure(
        /^\.qingzhu-recovered-v1-(?:part-)?[0-9a-f]{24}$/.test(parts[0]!) &&
          (parts.length === 1 || archivePath(parts.slice(1).join("/"))),
        unsafe,
      );
    } else ensure(archivePath(relative), unsafe);
    const full = path.resolve(base, ...parts);
    ensure(path.relative(base, full) === parts.join(path.sep), unsafe);
    let dir = base;
    await inspect(dir, true);
    for (const part of parts.slice(0, -1)) {
      dir = path.resolve(dir, part);
      await inspect(dir, true);
    }
    bound();
    return full;
  }
  async function check(
    handle: Handle,
    name: string,
    recovery: boolean,
    size: number,
  ) {
    const full = await locate(name, recovery);
    const stat = await inspect(full, false);
    const current = await handle.stat(precise);
    ensure(
      unchanged(stat, current) &&
        current.nlink === 1n &&
        current.size === BigInt(size),
      recovery ? incomplete : changed,
    );
    bound();
    return current;
  }
  async function* read(
    name: string,
    size: number,
    time: number,
    valid: () => void,
    recovery = false,
  ) {
    valid();
    const full = await locate(name, recovery);
    const initial = await inspect(full, false);
    ensure(
      size >= 0 &&
        initial.size === BigInt(size) &&
        (recovery || Math.abs(Number(initial.mtimeNs) / 1e6 - time) < 1),
      changed,
    );
    pins.set(full, initial);
    valid();
    const handle = await fs.open(full, "r");
    try {
      for (let pos = 0; pos < size; pos += MAX) {
        await check(handle, name, recovery, size);
        valid();
        const data = new Uint8Array(Math.min(MAX, size - pos));
        await transfer(handle, data, pos);
        ensure(unchanged(initial, await handle.stat(precise)), changed);
        valid();
        yield data.buffer;
      }
      await check(handle, name, recovery, size);
      valid();
    } finally {
      await handle.close();
      pins.delete(full);
    }
  }
  async function mkdir(name: string, report: Report) {
    const full = await locate(name, true);
    report("");
    bound();
    await fs.mkdir(full);
    await inspect(full, true);
  }
  async function write(
    name: string,
    chunks: AsyncIterable<ArrayBuffer>,
    size: number,
    hash: string,
    report: Report,
    resume = false,
  ) {
    ensure(size >= 0 && Number.isSafeInteger(size), incomplete);
    const full = await locate(name, true);
    report("");
    bound();
    // An interrupted stage must match the verified source byte for byte.
    // Never truncate an existing file, not even on a failed retry.
    const original = resume ? await inspect(full, false) : undefined;
    const prefix = Number(original?.size ?? 0);
    ensure(prefix <= size && Number.isSafeInteger(prefix), incomplete);
    const handle = await fs.open(full, resume ? "r+" : "wx+");
    try {
      let last = await check(handle, name, true, prefix);
      if (original) ensure(unchanged(original, last), unsafe);
      let pos = 0;
      for await (const chunk of chunks) {
        ensure(
          pos < size && chunk.byteLength === Math.min(MAX, size - pos),
          incomplete,
        );
        ensure(
          unchanged(
            last,
            await check(handle, name, true, Math.max(pos, prefix)),
          ),
          unsafe,
        );
        report("");
        const data = new Uint8Array(chunk);
        const overlap = Math.max(0, Math.min(data.length, prefix - pos));
        if (overlap) {
          const old = new Uint8Array(overlap);
          await transfer(handle, old, pos);
          ensure(
            old.every((v, i) => v === data[i]),
            "未完成文件与原始内容不一致，请保留并核对。",
          );
          ensure(
            unchanged(last, await check(handle, name, true, prefix)),
            unsafe,
          );
        }
        if (overlap < data.length) {
          report("");
          await transfer(handle, data.subarray(overlap), pos + overlap, true);
          last = await check(handle, name, true, pos + data.length);
        }
        pos += data.length;
      }
      ensure(pos === size, incomplete);
      await handle.sync();
      const written = await check(handle, name, true, size);
      const readback = sha256.create();
      const data = new Uint8Array(Math.min(MAX, size));
      for (let offset = 0; offset < size; offset += MAX) {
        report("");
        const view = data.subarray(0, Math.min(MAX, size - offset));
        await transfer(handle, view, offset);
        readback.update(view);
      }
      ensure(
        hex(readback.digest()) === hash &&
          unchanged(written, await check(handle, name, true, size)),
        incomplete,
      );
    } finally {
      // An interrupted recovery is left in place, never deleted or overwritten.
      await handle.close();
    }
  }
  // A crash can leave a *copy* after exclusive install. Never infer this
  // from the name, file size, mtime or the remote listing alone.
  async function releaseDuplicate(
    target: string,
    size: number,
    hash: string,
    guard: () => void,
    recovery = false,
  ) {
    ensure(/^[a-f0-9]{64}$/.test(hash));
    const stage = ".bvs-history-v1/incoming-" + hash + ".bin";
    const source = await locate(stage, true),
      a = await inspect(source, false);
    if (a.size !== BigInt(size)) return false;
    const dest = await locate(target, recovery),
      b = await inspect(dest, false);
    if (b.size !== a.size || same(a, b)) return false;
    for (const [path, internal] of [
      [stage, true],
      [target, recovery],
    ] as const) {
      const result = sha256.create();
      for await (const data of read(
        path,
        size,
        internal ? 0 : Number(b.mtimeNs) / 1e6,
        guard,
        internal,
      )) {
        result.update(new Uint8Array(data));
      }
      if (hex(result.digest()) !== hash) return false;
    }
    if (
      !unchanged(b, await inspect(dest, false)) ||
      !unchanged(a, await inspect(source, false))
    )
      return false;
    guard();
    await fs.unlink(source);
    return true;
  }
  async function install(
    stage: string,
    target: string,
    size: number,
    hash: string,
    guard: () => void,
    recovery = false,
    finish = guard,
  ) {
    ensure(
      stage === ".bvs-history-v1/incoming-" + hash + ".bin" &&
        /^[a-f0-9]{64}$/.test(hash),
    );
    guard();
    const source = await locate(stage, true),
      before = await inspect(source, false);
    ensure(before.size === BigInt(size));
    const dest = await locate(target, recovery);
    guard();
    await fs.copyFile(source, dest, 1); // COPYFILE_EXCL; never replace the destination.
    const stat = await inspect(dest, false);
    const result = sha256.create();
    for await (const b of read(
      target,
      size,
      Number(stat.mtimeNs) / 1e6,
      finish,
      recovery,
    ))
      result.update(new Uint8Array(b));
    ensure(
      hex(result.digest()) === hash &&
        unchanged(before, await inspect(source, false)),
      incomplete,
    );
    finish();
    await fs.unlink(source);
  }
  async function inspectPending(name: string) {
    const full = await locate(name, true);
    return Number((await inspect(full, false)).size);
  }
  return {
    inspectPending,
    releaseDuplicate,
    install,
    read,
    mkdir,
    write,
    checkParent: (name: string) => locate(name, true),
    checkDirectory: async (name: string) => {
      await inspect(await locate(name, true), true);
    },
  };
}
