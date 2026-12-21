const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { buildSync } = require("esbuild");
const {
  saveArchive,
  uuid,
  digest,
  ARCHIVE_BUDGET,
  MAX,
  archiveFileMax,
  vault,
} = require("./fake.cjs");

// Bundle exactly as a browser, including when no Node loader exists.
const code = buildSync({
  entryPoints: ["src/obsidian/desktop-archive.ts"],
  bundle: true,
  platform: "browser",
  format: "cjs",
  write: false,
}).outputFiles[0].text;
function load(window) {
  const mod = { exports: {} };
  new Function("module", "window", code)(mod, window);
  return mod.exports;
}
const bytes = archiveFileMax + 1,
  name = "图集/合成.bin",
  noop = () => {};
test("desktop stream: no mobile/browser import, no oversize fallback, no 8 GiB preview cap", () => {
  let loads = 0;
  const unavailable = load({
    require() {
      loads++;
      throw Error("unavailable");
    },
  });
  const v = vault();
  v.adapter.getBasePath = () => process.cwd();
  const f = { path: name, stat: { size: bytes, mtime: 1 } };
  v.entries.set(name, f);
  assert.throws(() => unavailable.archivePreview(v, false).source(), /100 MiB/);
  assert.throws(() => load().archivePreview(v, true).source(), /100 MiB/);
  assert.equal(loads, 0);
  assert.match(unavailable.archivePreview(v, true).blocked, /100 MiB/);
  assert.equal(loads, 1);
  for (let i = 0; i < 83; i++) {
    const p = "f" + i + ".bin";
    v.entries.set(p, { path: p, stat: { size: archiveFileMax, mtime: 1 } });
  }
  v.entries.delete(name);
  const plan = unavailable.archivePreview(v, true);
  assert.ok(plan.bytes > 8 * 1024 ** 3);
  assert.equal(plan.blocked, "");
  assert.equal("large" in plan, false);
  assert.ok(plan.source().every((f) => !f.chunks));
  assert.equal(loads, 1);
});

// Never recurse through links or remove an existing vault. Each test owns one
// fresh synthetic directory in the project, including its restoration targets.
function fixture(t) {
  const runtime = path.resolve(__dirname, "../.runtime");
  fs.mkdirSync(runtime, { recursive: true });
  assert.equal(fs.realpathSync.native(runtime), runtime);
  assert.ok(fs.lstatSync(runtime).isDirectory());
  const base = fs.mkdtempSync(path.join(runtime, "desktop-stream-"));
  const original = fs.lstatSync(base, { bigint: true });
  const resolve = (p) => {
    const full = path.resolve(base, p);
    assert.ok(full.startsWith(base + path.sep));
    return full;
  };
  t.after(() => {
    const now = fs.lstatSync(base, { bigint: true });
    assert.equal(fs.realpathSync.native(base), base);
    assert.equal(now.ino, original.ino);
    assert.equal(now.dev, original.dev);
    function clean(dir) {
      assert.equal(fs.realpathSync.native(dir), dir);
      for (const n of fs.readdirSync(dir)) {
        const file = resolve(path.relative(base, path.join(dir, n)));
        const info = fs.lstatSync(file);
        if (info.isDirectory() && !info.isSymbolicLink()) clean(file);
        else {
          assert.ok(info.isFile() || info.isSymbolicLink());
          fs.unlinkSync(file);
        }
      }
      fs.rmdirSync(dir);
    }
    clean(base);
  });
  const v = vault(),
    file = resolve(name);
  fs.mkdirSync(path.dirname(file));
  v.adapter = {
    getBasePath: () => base,
    list: async () => ({
      folders: fs
        .readdirSync(base)
        .filter((n) => fs.lstatSync(resolve(n)).isDirectory()),
      files: [],
    }),
    exists: async (p) => fs.existsSync(resolve(p)),
    mkdir: async (p) => fs.mkdirSync(resolve(p)),
    writeBinary: async (p, b) => {
      assert.ok(b.byteLength <= archiveFileMax);
      fs.writeFileSync(resolve(p), Buffer.from(b), { flag: "wx" });
    },
    readBinary: async (p) => {
      assert.ok(fs.statSync(resolve(p)).size <= archiveFileMax);
      return Uint8Array.from(fs.readFileSync(resolve(p))).buffer;
    },
  };
  v.readBinary = async (f) => {
    assert.notEqual(f.path, name);
    return v.adapter.readBinary(f.path);
  };
  const index = (p) => {
    const { size, mtimeMs } = fs.statSync(resolve(p));
    v.entries.set(p, { path: p, stat: { size, mtime: Math.floor(mtimeMs) } });
  };
  const io = {
    active: 0,
    shortReads: 0,
    shortWrites: 0,
    fault: "",
    created: [],
    readSizes: [],
  };
  const open = async (p, mode) => {
    const writing = mode === "wx+";
    if (writing) io.created.push(p);
    if (writing && io.fault === "occupied")
      fs.writeFileSync(p, "other", { flag: "wx" });
    const fd = await fs.promises.open(p, mode);
    io.active++;
    return {
      stat: (o) => fd.stat(o),
      sync: () => fd.sync(),
      close: async () => {
        await fd.close();
        io.active--;
      },
      read: async (b, offset, n, pos) => {
        assert.ok(b.byteLength <= MAX);
        if (writing) io.readSizes.push(b.buffer.byteLength);
        if (io.fault === "eof") return { bytesRead: 0 };
        const result = await fd.read(b, offset, Math.min(n, 700001), pos);
        if (result.bytesRead < n) io.shortReads++;
        if (writing && io.fault === "corrupt" && pos === 0) b[offset] ^= 1;
        return result;
      },
      write: async (b, offset, n, pos) => {
        assert.ok(b.byteLength <= MAX);
        if (io.fault === "stall") return { bytesWritten: 0 };
        if (io.fault === "full" && pos >= MAX) throw Error("disk full");
        const result = await fd.write(b, offset, Math.min(n, 500003), pos);
        if (io.fault === "replaced" && pos + result.bytesWritten === MAX) {
          fs.renameSync(p, p + ".partial");
          fs.writeFileSync(p, Buffer.alloc(MAX, 9), { flag: "wx" });
        }
        if (result.bytesWritten < n) io.shortWrites++;
        return result;
      },
    };
  };
  const api = load({
    require(module) {
      if (module === "path") return path;
      assert.equal(module, "fs");
      return { promises: { ...fs.promises, open } };
    },
  });
  return { api, v, io, resolve, index, file };
}

test("desktop stream: private source paths, short reads, interrupted iteration, linked or changed source", async (t) => {
  const { api, v, io, resolve, index, file } = fixture(t);
  const fd = fs.openSync(file, "wx");
  try {
    fs.ftruncateSync(fd, bytes);
  } finally {
    fs.closeSync(fd);
  }
  fs.utimesSync(file, 1700000000, 1700000000);
  index(name);
  const source = api.archivePreview(v, true).source;
  const stream = () => source()[0].chunks();
  await assert.rejects(() => source()[0].read());
  const previous = v.adapter.getBasePath;
  v.adapter.getBasePath = () => path.dirname(file);
  await assert.rejects(() => stream().next(), /路径/);
  v.adapter.getBasePath = previous;
  io.fault = "eof";
  await assert.rejects(() => stream().next());
  io.fault = "";
  for await (const chunk of stream()) {
    assert.equal(chunk.byteLength, MAX);
    break;
  }
  assert.equal(io.active, 0);
  const reading = stream();
  await reading.next();
  const edit = fs.openSync(file, "r+");
  try {
    fs.writeSync(edit, Buffer.of(3), 0, 1, 17);
  } finally {
    fs.closeSync(edit);
  }
  fs.utimesSync(file, 1700000000, 1700000000);
  await assert.rejects(async () => {
    while (!(await reading.next()).done) {}
  });
  assert.equal(io.active, 0);
  fs.linkSync(file, resolve("alias.bin"));
  await assert.rejects(() =>
    api.archivePreview(v, true).source()[0].chunks().next(),
  );
  fs.unlinkSync(resolve("alias.bin"));
  fs.symlinkSync(path.dirname(file), resolve("link"), "junction");
  v.entries.clear();
  index("link/合成.bin");
  await assert.rejects(() =>
    api.archivePreview(v, true).source()[0].chunks().next(),
  );
  assert.equal(io.active, 0);
});

function memory() {
  const table = new Map(),
    roots = [];
  return {
    roots: async () => roots.slice(),
    async put(kind, key, b) {
      assert.ok(b.byteLength <= MAX);
      assert.equal(await digest(b), key);
      if (table.has(key)) return false;
      table.set(key, b.slice(0));
      if (kind === "root") roots.push(key);
      return true;
    },
    async get(kind, key) {
      return table.get(key).slice(0);
    },
  };
}
async function smallArchive(t, files = { "笔记/页.md": Buffer.from("saved") }) {
  const target = fixture(t);
  const { api, v } = target;
  const id = uuid(),
    store = memory();
  const root = await saveArchive(
    () =>
      Object.entries(files).map(([path, bytes]) => ({
        path,
        size: bytes.length,
        read: async () => Uint8Array.from(bytes).buffer,
      })),
    store,
    id,
    noop,
    ARCHIVE_BUDGET,
  );
  const dir = await api.recoveryDirectory(root.id);
  const restoreAs = (host, desktop) =>
    host.restoreDesktop(
      v,
      store,
      id,
      root.id,
      noop,
      ARCHIVE_BUDGET,
      undefined,
      undefined,
      desktop,
    );
  return {
    ...target,
    dir,
    restore: () => restoreAs(api, true),
    restoreAs,
    store,
  };
}
test("desktop small: changing the config folder invalidates reads and exclusive recovery", async (t) => {
  const { v, api, resolve, index, dir, restore } = await smallArchive(t);
  const source = "图集/页.md";
  fs.writeFileSync(resolve(source), "test", { flag: "wx" });
  index(source);
  const [item] = api.archivePreview(v, true).source();
  let reads = 0;
  const read = v.readBinary;
  v.readBinary = async (f) => {
    reads++;
    const data = await read(f);
    v.configDir = "图集";
    return data;
  };
  await assert.rejects(item.read(), /预检/);
  await assert.rejects(item.read(), /预检/);
  assert.equal(reads, 1);
  const exists = v.adapter.exists;
  v.adapter.exists = async (p) => {
    const present = await exists(p);
    if (p === dir) v.configDir = dir;
    return present;
  };
  await assert.rejects(restore(), /配置目录|路径不安全/);
  assert.equal(fs.existsSync(resolve(dir)), false);
  assert.equal(fs.readFileSync(resolve(source), "utf8"), "test");
});

test("desktop small: a file claimed after exists() stays intact", async (t) => {
  const { v, io, dir, resolve, restore } = await smallArchive(t);
  const p = dir + "/笔记/页.md",
    target = resolve(p);
  const exists = v.adapter.exists;
  v.adapter.exists = async (name) => {
    const found = await exists(name);
    if (name === p && !found) fs.writeFileSync(target, "other", { flag: "wx" });
    return found;
  };
  // The ordinary DataAdapter write is not an exclusive create.
  v.adapter.writeBinary = async (p, data) =>
    fs.writeFileSync(resolve(p), Buffer.from(data));
  await assert.rejects(restore());
  assert.equal(fs.readFileSync(target, "utf8"), "other");
  assert.equal(io.active, 0);
  await assert.rejects(restore(), /已存在/);
});
test("desktop small: a parent replaced by a junction cannot redirect a note", async (t) => {
  const { v, io, dir, resolve, restore, file } = await smallArchive(t);
  const parent = resolve(dir + "/笔记"),
    target = path.dirname(file);
  const exists = v.adapter.exists;
  v.adapter.exists = async (name) => {
    const found = await exists(name);
    if (name === dir + "/笔记/页.md" && !found) {
      fs.renameSync(parent, resolve(dir + "/staged"));
      fs.symlinkSync(target, parent, "junction");
    }
    return found;
  };
  await assert.rejects(restore(), /路径/);
  assert.deepEqual(fs.readdirSync(target), []);
  assert.equal(io.active, 0);
});
test("desktop small: empty and tiny files use exclusive creation, bounded readback and no adapter write", async (t) => {
  const files = { "a.md": Buffer.alloc(0), "b.md": Buffer.from("hello") };
  const { v, io, dir, resolve, restore } = await smallArchive(t, files);
  v.adapter.writeBinary = async () => assert.fail("adapter is not exclusive");
  assert.equal(await restore(), dir);
  for (const [name, bytes] of Object.entries(files))
    assert.deepEqual(fs.readFileSync(resolve(dir + "/" + name)), bytes);
  assert.deepEqual(io.created, [
    resolve(dir + "/a.md"),
    resolve(dir + "/b.md"),
  ]);
  assert.deepEqual(io.readSizes, [5]);
  assert.equal(io.active, 0);
});
test("desktop small: stop before any read or write without explicit desktop access and exclusive host services", async (t) => {
  const { api, dir, resolve, restoreAs, store, io } = await smallArchive(t);
  let reads = 0;
  const get = store.get;
  store.get = async (...args) => {
    reads++;
    return get(...args);
  };
  for (const [host, desktop] of [
    [api, false],
    [api, undefined],
    [api, 1],
    [load(), true],
    [load(), false],
  ]) {
    await assert.rejects(restoreAs(host, desktop), /无法安全创建/);
    assert.equal(reads, 0);
    assert(!fs.existsSync(resolve(dir)));
    assert.deepEqual(io.created, []);
  }
});
test("desktop small: two blocks, short writes and failed readback", async (t) => {
  const bytes = Buffer.alloc(MAX + 1, 17);
  const { io, dir, resolve, restore } = await smallArchive(t, {
    "extra.bin": bytes,
  });
  assert.equal(await restore(), dir);
  assert.deepEqual(fs.readFileSync(resolve(dir + "/extra.bin")), bytes);
  assert(io.shortWrites && io.shortReads);
  const broken = await smallArchive(t);
  broken.io.fault = "corrupt";
  await assert.rejects(broken.restore(), /不完整/);
  assert.equal(broken.io.active, 0);
});
test("desktop stream: physical 100 MiB + 1 round trip, short writes, readback and exclusive recovery", async (t) => {
  const { api, v, io, resolve, index, file } = fixture(t);
  const block = Buffer.alloc(MAX),
    fd = fs.openSync(file, "wx");
  try {
    for (let i = 0; i < 25; i++) {
      block.fill(42 + (i % 2));
      assert.equal(fs.writeSync(fd, block), MAX);
    }
    assert.equal(fs.writeSync(fd, Buffer.of(17)), 1);
  } finally {
    fs.closeSync(fd);
  }
  fs.writeFileSync(resolve("a.md"), "hello", { flag: "wx" });
  index("a.md");
  index(name);
  const plan = api.archivePreview(v, true);
  assert.equal(plan.blocked, "");
  const id = uuid(),
    store = memory();
  const root = await saveArchive(plan.source, store, id, noop, ARCHIVE_BUDGET);
  assert.equal(root.bytes, bytes + 5);
  const restore = (selected, desktop = true, first) =>
    api.restoreDesktop(
      v,
      store,
      id,
      root.id,
      noop,
      ARCHIVE_BUDGET,
      selected,
      first,
      desktop,
    );
  const dest = await api.recoveryDirectory(root.id);
  await assert.rejects(() => restore(undefined, false), /无法安全创建/);
  assert.ok(!fs.existsSync(resolve(dest)));
  await assert.rejects(() => restore(new Set(["a.md"]), false), /无法安全创建/);
  const noteOnly = await restore(new Set(["a.md"]));
  assert.equal(fs.readFileSync(resolve(noteOnly + "/a.md"), "utf8"), "hello");
  const target = await restore();
  const output = resolve(target + "/" + name);
  assert.equal(fs.statSync(output).size, bytes);
  const check = fs.openSync(output, "r");
  try {
    for (let i = 0; i < 25; i++) {
      assert.equal(fs.readSync(check, block), MAX);
      assert.ok(block.equals(Buffer.alloc(MAX, 42 + (i % 2))));
    }
    assert.equal(fs.readSync(check, block), 1);
    assert.equal(block[0], 17);
  } finally {
    fs.closeSync(check);
  }
  await assert.rejects(() => restore(), /已存在/);
  assert.ok(io.shortReads && io.shortWrites);
  for (const fault of [
    "occupied",
    "stall",
    "full",
    "replaced",
    "corrupt",
    "junction",
  ]) {
    const target = fixture(t);
    target.io.fault = fault;
    const part = new Set([name]);
    const dir = await api.recoveryDirectory(root.id, part, 2);
    const attempt = () =>
      target.api.restoreDesktop(
        target.v,
        store,
        id,
        root.id,
        noop,
        ARCHIVE_BUDGET,
        part,
        () => {
          if (fault === "junction")
            fs.symlinkSync(
              path.dirname(target.file),
              target.resolve(dir),
              "junction",
            );
        },
        true,
      );
    await assert.rejects(attempt);
    assert.equal(target.io.active, 0);
    const partial = target.resolve(dir + "/" + name);
    if (fault === "occupied")
      assert.equal(fs.readFileSync(partial, "utf8"), "other");
    if (fault === "full") assert.equal(fs.statSync(partial).size, MAX);
    if (fault === "replaced") {
      assert.ok(fs.readFileSync(partial).equals(Buffer.alloc(MAX, 9)));
      assert.equal(fs.statSync(partial + ".partial").size, MAX);
    }
    if (fault === "junction")
      assert.deepEqual(fs.readdirSync(path.dirname(target.file)), []);
    await assert.rejects(attempt, /已存在/);
  }
  assert.equal(io.active, 0);
});
