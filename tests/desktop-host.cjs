const assert = require("node:assert/strict");
const path = require("node:path").win32;

// The adapter and Node facade see the same fake vault. No host disk access.
module.exports = function desktopHost(v) {
  const base = "C:\\MemoryVault";
  v.adapter.getBasePath = () => base;
  const ids = new Map();
  function relative(full) {
    assert(path.isAbsolute(full));
    const name = path.relative(base, full);
    assert(!path.isAbsolute(name) && !name.split(path.sep).includes(".."));
    return name.split(path.sep).join("/");
  }
  function stats(key) {
    const directory = typeof key === "string";
    assert(directory ? !key || v.dirs.has(key) : key, "ENOENT");
    if (!ids.has(key)) ids.set(key, BigInt(ids.size + 1));
    const time = directory ? 0n : BigInt(key.stat.mtime) * 1000000n;
    return {
      dev: 1n,
      ino: ids.get(key),
      birthtimeNs: ids.get(key),
      ctimeNs: time,
      mtimeNs: time,
      nlink: 1n,
      size: directory ? 0n : BigInt(key.data.byteLength),
      isFile: () => !directory,
      isDirectory: () => directory,
      isSymbolicLink: () => false,
    };
  }
  function vacant(full) {
    const name = relative(full);
    const parent = path.posix.dirname(name);
    assert(parent === "." || v.dirs.has(parent), "ENOENT");
    if (!name || v.dirs.has(name) || v.entries.has(name))
      throw Object.assign(new Error("EEXIST"), { code: "EEXIST" });
    return name;
  }
  const promises = {
    async lstat(full) {
      const name = relative(full);
      return stats(v.entries.get(name) ?? name);
    },
    async realpath(full) {
      return path.resolve(base, relative(full));
    },
    async mkdir(full) {
      v.dirs.add(vacant(full));
    },
    async copyFile(from, to, flags) {
      assert.equal(flags, 1);
      const src = v.entries.get(relative(from));
      assert(src);
      await v.createBinary(vacant(to), src.data.slice(0));
    },
    async unlink(full) {
      const name = relative(full);
      assert.match(name, /^\.bvs-history-v1\/incoming-[a-f\d]{64}\.bin$/);
      assert(v.entries.delete(name));
    },
    async open(full, flags) {
      assert(["r", "r+", "wx+"].includes(flags));
      // createBinary inserts the file synchronously before the first await.
      // Retain this file object even if another caller replaces its path.
      const file =
        flags === "wx+"
          ? await v.createBinary(vacant(full), new ArrayBuffer(0))
          : v.entries.get(relative(full));
      assert(file, "ENOENT");
      let closed = false;
      const active = () => assert(!closed, "EBADF");
      return {
        async stat() {
          active();
          return stats(file);
        },
        async write(buffer, offset, length, position) {
          active();
          const bytes = new Uint8Array(
            Math.max(file.data.byteLength, position + length),
          );
          bytes.set(new Uint8Array(file.data));
          bytes.set(buffer.subarray(offset, offset + length), position);
          file.data = bytes.buffer;
          file.stat.size = bytes.byteLength;
          file.stat.mtime++;
          return { bytesWritten: length };
        },
        async read(buffer, offset, length, position) {
          active();
          const bytes = new Uint8Array(file.data).subarray(
            position,
            position + length,
          );
          buffer.set(bytes, offset);
          return { bytesRead: bytes.length };
        },
        async sync() {
          active();
        },
        async close() {
          active();
          closed = true;
        },
      };
    },
  };
  return function requireForHost(name) {
    if (name === "path") return path;
    assert.equal(name, "fs");
    return { promises };
  };
};
