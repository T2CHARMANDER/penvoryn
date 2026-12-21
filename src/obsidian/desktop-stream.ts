import type { Vault } from "obsidian";
import { sha256 } from "@noble/hashes/sha2.js";
import { archiveFileMax, archivePath } from "../archive";
import { ensure, hex, MAX, type Report } from "../core";

// Only the desktop archive entry point may request these host services. Keep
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
  lstat(path: string, options: typeof precise): Promise<Stat>;
  realpath(path: string): Promise<string>;
  mkdir(path: string): Promise<void>;
  open(path: string, flags: "r" | "wx+"): Promise<Handle>;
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
    if (recovery) {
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
  ) {
    valid();
    const full = await locate(name, false);
    const initial = await inspect(full, false);
    ensure(
      size > archiveFileMax &&
        initial.size === BigInt(size) &&
        Math.abs(Number(initial.mtimeNs) / 1e6 - time) < 1,
      changed,
    );
    pins.set(full, initial);
    valid();
    const handle = await fs.open(full, "r");
    try {
      for (let pos = 0; pos < size; pos += MAX) {
        await check(handle, name, false, size);
        valid();
        const data = new Uint8Array(Math.min(MAX, size - pos));
        await transfer(handle, data, pos);
        ensure(unchanged(initial, await handle.stat(precise)), changed);
        valid();
        yield data.buffer;
      }
      await check(handle, name, false, size);
      valid();
    } finally {
      await handle.close();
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
  ) {
    ensure(size >= 0 && Number.isSafeInteger(size), incomplete);
    const full = await locate(name, true);
    report("");
    bound();
    const handle = await fs.open(full, "wx+");
    try {
      await check(handle, name, true, 0);
      let pos = 0;
      for await (const chunk of chunks) {
        ensure(
          pos < size && chunk.byteLength === Math.min(MAX, size - pos),
          incomplete,
        );
        await check(handle, name, true, pos);
        report("");
        await transfer(handle, new Uint8Array(chunk), pos, true);
        pos += chunk.byteLength;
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
  return {
    read,
    mkdir,
    write,
    checkParent: (name: string) => locate(name, true),
  };
}
