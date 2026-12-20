const test = require("node:test"),
  a = require("node:assert/strict");
const { createHash } = require("node:crypto");
const {
  saveArchive,
  restoreArchive,
  archiveSummary,
  archiveReferences,
  archiveFileMax,
  archiveCountMax,
  ARCHIVE_BUDGET,
  archiveItems,
  vault: localVault,
  uuid,
  digest,
  MAX,
  utf8,
} = require("./fake.cjs");
const code = require("esbuild").buildSync({
  entryPoints: ["src/obsidian/desktop-archive.ts"],
  format: "cjs",
  bundle: true,
  platform: "browser",
  write: false,
}).outputFiles[0].text;
function desktop(v) {
  const bundle = { exports: {} };
  new Function("module", "window", code)(bundle, {
    require: require("./desktop-host.cjs")(v),
  });
  return bundle.exports;
}
const vault = uuid(),
  limit = 8 * 1024 ** 3,
  progress = () => {};
function memory() {
  const blocks = new Map(),
    roots = new Map();
  return {
    blocks,
    heads: roots,
    async roots() {
      return [...roots.keys()];
    },
    async get(k, h) {
      const b = (k === "root" ? roots : blocks).get(h);
      a.ok(b);
      return b.slice(0);
    },
    async put(k, h, b) {
      a.ok(b.byteLength > 0 && b.byteLength <= MAX);
      a.equal(await digest(b), h);
      const table = k === "root" ? roots : blocks;
      if (table.has(h)) {
        a.deepEqual(table.get(h), b);
        return false;
      }
      table.set(h, b.slice(0));
      return true;
    },
  };
}
function source(files) {
  return () =>
    Object.entries(files).map(([path, b]) => ({
      path,
      size: b.byteLength,
      read: async () => files[path],
    }));
}
const save = (f, s) => saveArchive(source(f), s, vault, progress, limit);
const restore = (s, id, sink) =>
  restoreArchive(s, vault, id, sink, progress, limit);

test("archive: format limits replace the prior million-file and 8 GiB budgets", async () => {
  a.equal(ARCHIVE_BUDGET, Number.MAX_SAFE_INTEGER);
  a.equal(archiveFileMax, 100 * 1024 ** 2);
  a.ok(archiveCountMax > 1000000);
  const s = memory();
  const summary = async (count, bytes, n = Math.ceil(count / 512)) => {
    const pages = Array.from({ length: n }, (_, i) =>
      i.toString(16).padStart(64, "0"),
    );
    const data = utf8(
      JSON.stringify({ v: 1, vault, count, bytes, pages }),
    ).buffer;
    const key = await digest(data);
    await s.put("root", key, data);
    return archiveSummary(s, vault, key);
  };
  a.equal((await summary(1000001, limit + 1)).bytes, limit + 1);
  await a.rejects(summary(1000001, 1, 1));
  await a.rejects(summary(1, Number.MAX_SAFE_INTEGER + 1));
  let opened = false;
  await a.rejects(
    saveArchive(
      () => [
        {
          path: "impossible.bin",
          size: MAX * Math.ceil(MAX / 67),
          read: async () => a.fail("not a buffered file"),
          async *chunks() {
            opened = true;
            yield new ArrayBuffer(MAX);
          },
        },
      ],
      s,
      vault,
      progress,
      ARCHIVE_BUDGET,
    ),
  );
  a.equal(opened, false);
  a.equal(s.blocks.size, 0);
  const oversizedIndex = Array.from(
    { length: Math.floor(MAX / 67) },
    (_, i) => ({
      path: i + ".bin",
      size: MAX,
      read: async () => {
        opened = true;
        throw Error("too late");
      },
    }),
  );
  await a.rejects(
    saveArchive(() => oversizedIndex, s, vault, progress, ARCHIVE_BUDGET),
    /清单过大/,
  );
  a.equal(opened, false);
});

test("archive references: validate the entire namespace and every page; no roots or body reads", async () => {
  const s = memory(),
    body = new ArrayBuffer(MAX);
  const { id } = await save(
    { "a.bin": body, "b.bin": body, "c.md": utf8("ok").buffer },
    s,
  );
  const root = await archiveSummary(s, vault, id);
  const reads = [],
    get = s.get;
  s.get = async (kind, key) => {
    reads.push(key);
    return get(kind, key);
  };
  const references = await archiveReferences(s, vault, id, progress);
  a.deepEqual(references, new Set(s.blocks.keys()));
  a.ok(!references.has(id));
  a.deepEqual(reads, [id, ...root.pages]);
  const receipt = s.heads.get(id);
  const fromReceipt = {
    get: (kind, key) =>
      kind === "root" ? Promise.resolve(receipt) : get(kind, key),
  };
  a.deepEqual(
    await archiveReferences(fromReceipt, vault, id, progress),
    references,
  );
  await a.rejects(
    archiveReferences(fromReceipt, vault, "0".repeat(64), progress),
  );
  await a.rejects(archiveReferences(s, uuid(), id, progress));
  const last = root.pages.at(-1);
  const invalid = utf8(JSON.stringify({ ...root, emptyDirs: ["c.md"] })).buffer;
  const invalidId = await digest(invalid);
  await s.put("root", invalidId, invalid);
  await a.rejects(archiveReferences(s, vault, invalidId, progress));
  s.blocks.set(last, utf8("bad").buffer);
  await a.rejects(archiveReferences(s, vault, id, progress));
});

// Keep only one repeating full block and a one-byte tail in the mock provider.
function largeSource() {
  const full = new Uint8Array(MAX).fill(3).buffer;
  const tail = Uint8Array.of(5).buffer;
  const entry = {
    path: "z.bin",
    size: archiveFileMax + 1,
    read: async () => a.fail("large source must never be buffered"),
    async *chunks() {
      for (let i = 0; i < archiveFileMax / MAX; i++) yield full;
      yield tail;
    },
  };
  return { entry, full, tail };
}

test("archive stream: missing, short, stalled, oversized or interrupted sources cannot publish a point", async () => {
  const { entry, full } = largeSource();
  for (const chunks of [
    undefined,
    async function* () {
      yield new ArrayBuffer(1);
    },
    async function* () {
      yield new ArrayBuffer(0);
    },
    async function* () {
      yield new ArrayBuffer(MAX + 1);
    },
    async function* () {
      yield new Uint16Array(MAX / 2);
    },
    async function* () {
      yield full;
    },
    async function* () {
      yield full;
      throw Error("disconnected");
    },
  ]) {
    const s = memory();
    let read = false;
    const file = {
      ...entry,
      chunks,
      read: async () => {
        read = true;
        return full;
      },
    };
    await a.rejects(
      saveArchive(() => [file], s, vault, progress, ARCHIVE_BUDGET),
    );
    a.equal(read, false);
    a.equal(s.heads.size, 0);
  }
});

test("archive stream: equally sized changes in the second pass prevent committing a root", async () => {
  const { entry, full } = largeSource();
  const s = memory();
  let pass = 0;
  entry.chunks = async function* () {
    pass++;
    for (let i = 0; i < archiveFileMax / MAX; i++) yield full;
    yield Uint8Array.of(pass).buffer;
  };
  await a.rejects(
    saveArchive(() => [entry], s, vault, progress, ARCHIVE_BUDGET),
    /变化/,
  );
  a.equal(pass, 2);
  a.equal(s.heads.size, 0);
});

test("archive stream: 100 MiB + 1 B uses bounded reads on all passes and requires full verified consumption", async () => {
  const { entry, full, tail } = largeSource();
  const s = memory(),
    tiny = source({ "a.md": utf8("a").buffer })()[0],
    original = entry.chunks;
  let passes = 0;
  entry.chunks = async function* () {
    passes++;
    yield* original();
  };
  const { id } = await saveArchive(
    () => [tiny, entry],
    s,
    vault,
    progress,
    ARCHIVE_BUDGET,
    async (verify) => verify(),
  );
  a.equal(passes, 3);
  const expected = createHash("sha256");
  for await (const block of original()) expected.update(new Uint8Array(block));
  const hash = expected.digest("hex");
  const small = [];
  const run = (streamSink, selected, point = id) =>
    restoreArchive(
      s,
      vault,
      point,
      async (path) => {
        small.push(path);
      },
      progress,
      ARCHIVE_BUDGET,
      selected,
      streamSink,
    );
  await a.rejects(run(undefined), /分块/);
  a.deepEqual(small, []);
  await run(undefined, new Set(["a.md"]));
  a.deepEqual(small, ["a.md"]);
  const onlyLarge = new Set([entry.path]);
  await a.rejects(run(async () => {}, onlyLarge));
  await a.rejects(
    run(async (_, chunks) => {
      for await (const block of chunks) {
        a.equal(block.byteLength, MAX);
        break;
      }
    }, onlyLarge),
  );
  const consume = async (path, chunks, size, expectedHash) => {
    a.equal(path, entry.path);
    a.equal(size, entry.size);
    a.equal(expectedHash, hash);
    let read = 0;
    for await (const block of chunks) {
      a.deepEqual(block, read < archiveFileMax ? full : tail);
      read += block.byteLength;
    }
    a.equal(read, size);
  };
  a.deepEqual(await run(consume, onlyLarge), { count: 1, bytes: entry.size });
  a.deepEqual(small, ["a.md"]);
  const root = await archiveSummary(s, vault, id);
  const pageKey = root.pages.at(-1);
  const page = JSON.parse(new TextDecoder().decode(s.blocks.get(pageKey)));
  const bodyKey = page.blocks.at(-1);
  s.blocks.set(bodyKey, Uint8Array.of(6).buffer);
  let received = 0;
  const drain = async (_, chunks) => {
    for await (const part of chunks) received += part.byteLength;
  };
  await a.rejects(run(drain, onlyLarge));
  a.equal(received, archiveFileMax);
  s.blocks.set(bodyKey, tail);
  // Correct per-block digests but forged whole-file digest.
  page.files[0][2] = "0".repeat(64);
  const raw = utf8(JSON.stringify(page)).buffer;
  const forgedPage = await digest(raw);
  await s.put("block", forgedPage, raw);
  const meta = utf8(
    JSON.stringify({ ...root, pages: [root.pages[0], forgedPage] }),
  ).buffer;
  const forged = await digest(meta);
  await s.put("root", forged, meta);
  await a.rejects(run(drain, onlyLarge, forged));
});
test("archive boundary: 2 MiB + 2 MiB + 1 B closes the full page before the tail; repeat adds nothing", async () => {
  const s = memory(),
    files = {
      "a.md": new Uint8Array(MAX / 2).fill(65).buffer,
      "b.md": new Uint8Array(MAX / 2).fill(66).buffer,
      "c.md": utf8("c").buffer,
    };
  const { id } = await save(files, s);
  const root = await archiveSummary(s, vault, id);
  a.equal(root.pages.length, 2);
  const pages = root.pages.map((key) =>
    JSON.parse(new TextDecoder().decode(s.blocks.get(key))),
  );
  a.deepEqual(
    pages.map((p) => p.files.map(([name]) => name)),
    [["a.md", "b.md"], ["c.md"]],
  );
  a.deepEqual(
    pages.map((p) => p.blocks.map((key) => s.blocks.get(key).byteLength)),
    [[MAX], [1]],
  );
  const written = [];
  a.deepEqual(
    await restore(s, id, async (path, data) => {
      a.deepEqual(data, files[path]);
      written.push(path);
    }),
    { count: 3, bytes: MAX + 1 },
  );
  a.deepEqual(written, Object.keys(files));
  const again = await save(files, s);
  a.equal(again.id, id);
  a.equal(again.written, 0);
  a.equal(s.heads.size, 1);
});

// Construct old v1 pages independently of today's writer. Even the invalid
// layout has valid object and file digests: the row crossing is the only fault.
async function legacyBoundary(sizes) {
  const s = memory(),
    files = [],
    blocks = [],
    bodies = {};
  const bytes = sizes.reduce((sum, n) => sum + n, 0);
  const stream = new Uint8Array(bytes);
  let offset = 0;
  for (const [i, n] of sizes.entries()) {
    const name = String.fromCharCode(97 + i) + ".md";
    const data = new Uint8Array(n).fill(i + 1);
    bodies[name] = data.buffer;
    files.push([name, n, await digest(data.buffer)]);
    stream.set(data, offset);
    offset += n;
  }
  const put = async (kind, data) => {
    const key = await digest(data);
    await s.put(kind, key, data);
    return key;
  };
  for (let i = 0; i < bytes; i += MAX)
    blocks.push(await put("block", stream.slice(i, i + MAX).buffer));
  const page = await put(
    "block",
    utf8(JSON.stringify({ files, blocks })).buffer,
  );
  const id = await put(
    "root",
    utf8(
      JSON.stringify({
        v: 1,
        vault,
        count: files.length,
        bytes,
        pages: [page],
      }),
    ).buffer,
  );
  const reads = [],
    get = s.get;
  s.get = async (kind, key) => {
    if (blocks.includes(key)) reads.push(key);
    return get(kind, key);
  };
  s.put = async () => a.fail("reading legacy v1 must not rewrite objects");
  return { s, id, reads, blocks, bodies };
}
for (const tail of [0, 1])
  test(
    "archive boundary: legacy consecutive full blocks, empty rows and optional tail=" +
      tail,
    async () => {
      const sizes = [MAX / 2, MAX / 2, 0, 1, MAX - 1, 0, tail, 0];
      const { s, id, reads, blocks, bodies } = await legacyBoundary(sizes);
      const names = Object.keys(bodies);
      a.deepEqual(
        await archiveItems(s, vault, id, progress),
        names.map((path, i) => ({ path, size: sizes[i] })),
      );
      a.deepEqual(reads, []);
      const check = async (selection, expectedBlocks) => {
        reads.length = 0;
        const written = [],
          expected = names.filter((name) => !selection || selection.has(name));
        const result = await restoreArchive(
          s,
          vault,
          id,
          async (path, data) => {
            a.deepEqual(data, bodies[path]);
            written.push(path);
          },
          progress,
          limit,
          selection,
        );
        a.deepEqual(written, expected);
        a.deepEqual(result, {
          count: expected.length,
          bytes: expected.reduce((n, path) => n + bodies[path].byteLength, 0),
        });
        a.deepEqual(reads, expectedBlocks);
      };
      await check(undefined, blocks);
      await check(new Set(names), blocks);
      await check(new Set(["d.md", "e.md"]), [blocks[1]]);
      await check(new Set(["g.md"]), tail ? [blocks[2]] : []);
      await check(new Set(["c.md", "f.md", "h.md"]), []);
      await check(
        new Set(["b.md", "g.md"]),
        tail ? [blocks[0], blocks[2]] : [blocks[0]],
      );
    },
  );
test("archive boundary: a damaged second legacy block cannot replace a selected full-size file", async () => {
  const { s, id, reads, blocks, bodies } = await legacyBoundary([
    MAX / 2,
    MAX / 2,
    MAX,
  ]);
  const got = [];
  const run = () =>
    restoreArchive(
      s,
      vault,
      id,
      async (name, data) => {
        got.push(name);
        a.deepEqual(data, bodies[name]);
      },
      progress,
      limit,
      new Set(["c.md"]),
    );
  await run();
  a.deepEqual(got, ["c.md"]);
  a.deepEqual(reads, [blocks[1]]);
  got.length = 0;
  s.blocks.set(blocks[1], s.blocks.get(blocks[0]));
  await a.rejects(run);
  a.deepEqual(got, []);
});
test("archive boundary: a multi-file legacy row crossing blocks is rejected even outside the selection", async () => {
  const { s, id, reads } = await legacyBoundary([MAX - 1, 2]);
  const writes = [];
  await a.rejects(archiveReferences(s, vault, id, progress));
  await a.rejects(() => archiveItems(s, vault, id, progress));
  for (const selection of [undefined, new Set(["a.md"]), new Set(["b.md"])])
    await a.rejects(() =>
      restoreArchive(
        s,
        vault,
        id,
        async (path) => {
          writes.push(path);
        },
        progress,
        limit,
        selection,
      ),
    );
  a.deepEqual(reads, []);
  a.deepEqual(writes, []);
});
test("archive: mixed files, empty file, >4MiB, repeat, immutable older state", async () => {
  const big = new Uint8Array(MAX * 2 + 31);
  big[0] = 72;
  big[MAX * 2] = 88;
  const f = {
      "A/B.md": utf8("你好").buffer,
      "empty.md": new ArrayBuffer(0),
      "doc.pdf": big.buffer,
    },
    s = memory();
  const original = await save(f, s),
    again = await save(f, s);
  a.equal(original.id, again.id);
  a.equal(again.written, 0);
  a.ok(again.reused > 0);
  a.equal(s.heads.size, 1);
  a.equal((await archiveSummary(s, vault, again.id)).count, 3);
  const names = [];
  await restore(s, again.id, async (p, b) => {
    names.push(p);
    a.deepEqual(b, f[p]);
  });
  a.equal(names.length, 3);
  delete f["doc.pdf"];
  await save(f, s);
  a.equal(s.heads.size, 2);
  await restore(s, again.id, async (p, b) => {
    if (p === "doc.pdf") a.deepEqual(b, big.buffer);
  });
  await a.rejects(() => archiveSummary(s, uuid(), again.id));
});
test("archive: corrupt block, response lost before root, retry no duplicate", async () => {
  const f = { "note.md": utf8("old").buffer },
    s = memory();
  const put = s.put;
  let first = true;
  s.put = async (...args) => {
    const r = await put(...args);
    if (first) {
      first = false;
      throw Error("network");
    }
    return r;
  };
  await a.rejects(() => save(f, s));
  a.equal(s.heads.size, 0);
  const result = await save(f, s);
  a.ok(result.reused);
  const [id, b] = s.blocks.entries().next().value;
  s.blocks.set(id, new Uint8Array(b.byteLength).buffer);
  let writes = 0;
  await a.rejects(() =>
    restore(s, result.id, async () => {
      writes++;
    }),
  );
  a.equal(writes, 0);
});
test("archive: equal-length edit while sending prevents final commit", async () => {
  const f = { "note.md": utf8("old").buffer },
    s = memory(),
    put = s.put;
  s.put = async (...args) => {
    f["note.md"] = utf8("new").buffer;
    return put(...args);
  };
  await a.rejects(() => save(f, s));
  a.equal(s.heads.size, 0);
});
test("archive: reject invalid names, alias, credentials and excess budget before upload", async () => {
  for (const name of [
    "../a.md",
    ".obsidian/a.md",
    "A.md",
    "folder/.env",
    "CON.md",
    "test.pem",
    "BVS-Restore-x/a.md",
  ]) {
    const s = memory();
    await a.rejects(() =>
      save({ "a.md": utf8("a").buffer, [name]: utf8("b").buffer }, s),
    );
    a.equal(s.blocks.size, 0);
  }
  const s = memory();
  await a.rejects(() =>
    saveArchive(source({ "a.md": utf8("33").buffer }), s, vault, progress, 1),
  );
  a.equal(s.blocks.size, 0);
});
test("archive: preserve decomposed filenames verbatim and reject normalized aliases before writing", async () => {
  const name = "cafe\u0301.md",
    data = utf8("hello").buffer,
    files = { [name]: data },
    s = memory();
  const root = await save(files, s);
  await restore(s, root.id, async (p) => a.equal(p, name));
  const conflict = memory();
  await a.rejects(() =>
    save({ ...files, [name.normalize("NFC")]: data }, conflict),
  );
  a.equal(conflict.blocks.size, 0);
});

test("archive: deep prefixes are distinct by parent, reject case/Unicode aliases and file-folder collisions", async () => {
  const prefix = "x/".repeat(470),
    body = utf8("ok").buffer;
  const s = memory();
  const { id } = await save(
    {
      [prefix + "A/same.md"]: body,
      [prefix + "B/same.md"]: body,
      [prefix + "B/next.md"]: body,
    },
    s,
  );
  a.equal((await archiveItems(s, vault, id, progress)).length, 3);
  for (const [left, right] of [
    ["Book/one.md", "book/two.md"],
    ["cafe\u0301/one.md", "café/two.md"],
    ["book", "book/two.md"],
    ["Book/one.md", "book"],
  ]) {
    const target = memory();
    await a.rejects(save({ [left]: body, [right]: body }, target), /冲突/);
    a.equal(target.blocks.size, 0);
  }
});

test("archive: disconnected after committing a root, retry uses one restorable revision", async () => {
  const f = { "retry.md": utf8("draft").buffer },
    s = memory(),
    put = s.put;
  s.put = async (k, h, b) => {
    const created = await put(k, h, b);
    if (k === "root" && created) throw Error("response lost");
    return created;
  };
  await a.rejects(() => save(f, s), /response lost/);
  const [old] = await s.roots();
  const result = await save(f, s);
  a.equal(result.id, old);
  a.equal(result.written, 0);
  a.equal(result.reused, 3);
  a.equal(s.heads.size, 1);
  const got = {};
  await restore(s, old, async (p, b) => {
    got[p] = b;
  });
  a.deepEqual(got, f);
});
test("archive: restore cannot trust a changed page, incorrect budget or escaped path even with valid object digests", async () => {
  const s = memory(),
    { id } = await save({ "x.md": utf8("bytes").buffer }, s);
  const root = await archiveSummary(s, vault, id);
  const page = JSON.parse(
    new TextDecoder().decode(s.blocks.get(root.pages[0])),
  );
  const writes = [];
  const sink = async (name) => {
    writes.push(name);
  };
  await a.rejects(() => restoreArchive(s, vault, id, sink, progress, 4));
  for (const patch of [
    { files: [["../escape.md", 5, page.files[0][2]]] },
    { files: [["x.md", 6, page.files[0][2]]] },
    { files: [["x.md", 5, "0".repeat(64)]] },
    { blocks: [] },
  ]) {
    const data = utf8(JSON.stringify({ ...page, ...patch })).buffer,
      key = await digest(data);
    await s.put("block", key, data);
    const raw = utf8(JSON.stringify({ ...root, pages: [key] })).buffer,
      newId = await digest(raw);
    await s.put("root", newId, raw);
    await a.rejects(() => restore(s, newId, sink));
  }
  a.equal(writes.length, 0);
  await restore(s, id, sink);
  a.deepEqual(writes, ["x.md"]);
});

test("partial: list verifies metadata only and restore fetches just the matching packs", async () => {
  const files = {
    "A/note.md": utf8("first").buffer,
    "A/other.md": utf8("second").buffer,
    "B/photo.bin": new Uint8Array(MAX + 1).fill(17).buffer,
    "Z/empty.md": new ArrayBuffer(0),
  };
  const s = memory(),
    { id } = await save(files, s);
  const root = await archiveSummary(s, vault, id);
  const reads = [],
    get = s.get;
  s.get = async (kind, key) => {
    reads.push(key);
    return get(kind, key);
  };
  a.deepEqual(
    await archiveItems(s, vault, id, progress),
    Object.entries(files).map(([path, data]) => ({
      path,
      size: data.byteLength,
    })),
  );
  a.deepEqual(reads, [id, ...root.pages]);
  reads.length = 0;
  const photoPage = root.pages
    .map((h) => JSON.parse(new TextDecoder().decode(s.blocks.get(h))))
    .find((p) => p.files[0][0] === "B/photo.bin");
  for (const key of photoPage.blocks) s.blocks.delete(key);
  const writes = {};
  const sink = async (path, data) => {
    writes[path] = data;
  };
  const chosen = new Set(["A/other.md", "Z/empty.md"]);
  const task = restoreArchive(s, vault, id, sink, progress, 6, chosen);
  chosen.clear();
  chosen.add("B/photo.bin");
  a.deepEqual(await task, { count: 2, bytes: 6 });
  a.deepEqual(writes, {
    "A/other.md": files["A/other.md"],
    "Z/empty.md": files["Z/empty.md"],
  });
  a.ok(photoPage.blocks.every((key) => !reads.includes(key)));
  await a.rejects(() =>
    restoreArchive(s, vault, id, sink, progress, limit, chosen),
  );
});

test("partial: reject empty, duplicate, unknown, invalid and over-budget choices before any writes", async () => {
  const s = memory();
  const { id } = await save(
    { "a.md": utf8("aa").buffer, "b.md": utf8("bb").buffer },
    s,
  );
  const writes = [];
  const sink = async (path) => {
    writes.push(path);
  };
  for (const selection of [
    new Set(),
    new Set(["a.md", "missing.md"]),
    new Set(["A.md"]),
    new Set(["../a.md"]),
    ["a.md", "a.md"],
  ])
    await a.rejects(() =>
      restoreArchive(s, vault, id, sink, progress, limit, selection),
    );
  await a.rejects(() =>
    restoreArchive(s, vault, id, sink, progress, 1, new Set(["a.md"])),
  );
  a.deepEqual(writes, []);
});

test("partial: bad later metadata, duplicate names or a damaged selected block stop restoration", async () => {
  const s = memory(),
    { id } = await save(
      {
        "a.md": utf8("a").buffer,
        "b.bin": new ArrayBuffer(MAX),
      },
      s,
    );
  const root = await archiveSummary(s, vault, id);
  a.equal(root.pages.length, 2);
  const old = s.blocks.get(root.pages[1]);
  s.blocks.set(root.pages[1], new ArrayBuffer(1));
  const writes = [];
  const check = async (rootId) => {
    await a.rejects(() => archiveItems(s, vault, rootId, progress));
    await a.rejects(() =>
      restoreArchive(
        s,
        vault,
        rootId,
        async (p) => {
          writes.push(p);
        },
        progress,
        limit,
        new Set(["a.md"]),
      ),
    );
    a.deepEqual(writes, []);
  };
  await check(id);
  s.blocks.set(root.pages[1], old);
  const page = JSON.parse(new TextDecoder().decode(old));
  page.files[0][0] = "a.md";
  const data = utf8(JSON.stringify(page)).buffer,
    key = await digest(data);
  await s.put("block", key, data);
  const raw = utf8(
    JSON.stringify({ ...root, pages: [root.pages[0], key] }),
  ).buffer;
  const newId = await digest(raw);
  await s.put("root", newId, raw);
  await check(newId);
  const body = await digest(utf8("a").buffer);
  s.blocks.set(body, utf8("x").buffer);
  await a.rejects(() =>
    restoreArchive(
      s,
      vault,
      id,
      async (p) => {
        writes.push(p);
      },
      progress,
      limit,
      new Set(["a.md"]),
    ),
  );
  a.deepEqual(writes, []);
});

test("partial desktop: deterministic isolation, full-selection alias, cap includes older folders", async () => {
  const v = localVault({ "A/a.md": "newer" }),
    s = memory();
  const files = {
    "A/a.md": utf8("a").buffer,
    "A/b.png": utf8("b").buffer,
    "C.md": utf8("c").buffer,
  };
  const { id } = await save(files, s);
  const { restoreDesktop, recoveryDirectory } = desktop(v);
  const run = (selection) =>
    restoreDesktop(
      v,
      s,
      vault,
      id,
      progress,
      limit,
      selection,
      undefined,
      true,
    );
  const subset = new Set(["A/b.png", "A/a.md"]);
  const dest = await run(subset);
  a.equal(dest, await recoveryDirectory(id, subset, 3));
  a.deepEqual(v.getFileByPath(dest + "/A/a.md").data, files["A/a.md"]);
  a.deepEqual(v.getFileByPath(dest + "/A/b.png").data, files["A/b.png"]);
  a.equal(v.getFileByPath(dest + "/C.md"), undefined);
  a.deepEqual(v.getFileByPath("A/a.md").data, utf8("newer").buffer);
  await a.rejects(() => run(new Set(["A/a.md", "A/b.png"])), /已存在|占用/);
  const full = await run(new Set(Object.keys(files)));
  a.equal(full, ".qingzhu-recovered-v1-" + id.slice(0, 24));
  await a.rejects(() => run(), /已存在|占用/);
  for (let i = 0; i < 7; i++)
    v.dirs.add(".qingzhu-recovered-v1-" + String(i).padStart(24, "0"));
  await run(new Set(["C.md"]));
  const before = [...v.dirs];
  await a.rejects(() => run(new Set(["A/a.md"])), /10/);
  a.deepEqual([...v.dirs], before);
});
test("desktop recovery: v1 empty leaf folders are verified before writing and restored only for full recovery", async () => {
  const s = memory(),
    v = localVault();
  const { id } = await save({ "A/a.md": utf8("x").buffer }, s);
  const root = await archiveSummary(s, vault, id);
  const add = async (emptyDirs) => {
    const raw = utf8(JSON.stringify({ ...root, emptyDirs })).buffer;
    const key = await digest(raw);
    await s.put("root", key, raw);
    return key;
  };
  const { restoreDesktop } = desktop(v);
  const run = (key, selection) =>
    restoreDesktop(
      v,
      s,
      vault,
      key,
      progress,
      limit,
      selection,
      undefined,
      true,
    );
  for (const bad of [
    null,
    "x",
    [""],
    ["../hidden"],
    [".obsidian"],
    ["x", "X"],
    ["x", "x/y"],
    ["x/y", "x"],
  ]) {
    const key = await add(bad);
    await a.rejects(() => archiveSummary(s, vault, key));
  }
  for (const bad of [["A"], ["A/a.md"], ["A/a.md/folder"], ["a/b"]]) {
    const key = await add(bad);
    await a.rejects(() => archiveItems(s, vault, key, progress));
    await a.rejects(() => run(key));
    await a.rejects(() => run(key, new Set(["A/a.md"])));
    a.equal(v.entries.size, 0);
    a.equal(v.dirs.size, 0);
  }
  const key = await add(["A/empty", "B/c/d"]);
  const partial = await run(key, new Set(["A/a.md"]));
  a.equal(v.dirs.has(partial + "/A/empty"), false);
  a.equal(v.dirs.has(partial + "/B"), false);
  const full = await run(key);
  a.notEqual(full, partial);
  for (const dir of ["A/empty", "B", "B/c", "B/c/d"])
    a.ok(v.dirs.has(full + "/" + dir));
});
test("desktop recovery: recheck destination and cap after transfer, leave interrupted files alone", async () => {
  const s = memory(),
    { id } = await save(
      { "a.md": utf8("a").buffer, "b.md": utf8("b").buffer },
      s,
    );
  const v = localVault();
  const dest = await desktop(v).recoveryDirectory(id);
  const run = (v) =>
    desktop(v).restoreDesktop(
      v,
      s,
      vault,
      id,
      progress,
      limit,
      undefined,
      undefined,
      true,
    );
  const original = s.get;
  for (const occupied of [true, false]) {
    const v = localVault();
    const root = await archiveSummary(s, vault, id);
    s.get = async (kind, key) => {
      const bytes = await original(kind, key);
      if (kind === "block" && !root.pages.includes(key)) {
        if (occupied) v.dirs.add(dest);
        else
          for (let i = 0; i < 10; i++)
            v.dirs.add(".qingzhu-recovered-v1-" + String(i).padStart(24, "0"));
      }
      return bytes;
    };
    await a.rejects(() => run(v), occupied ? /已存在|占用/ : /10/);
    a.equal(v.entries.size, 0);
    s.get = original;
  }
  const create = v.createBinary;
  v.createBinary = async (path, data) => {
    if (path.endsWith("/b.md")) throw Error("disk full");
    return create(path, data);
  };
  await a.rejects(() => run(v), /disk full/);
  await a.rejects(() => run(v), /已存在|占用/);
  a.equal(v.entries.size, 1);
  a.deepEqual(v.getFileByPath(dest + "/a.md").data, utf8("a").buffer);
});
