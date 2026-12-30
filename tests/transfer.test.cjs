const { test } = require("node:test");
const assert = require("node:assert/strict");
const { load, harness } = require("./core-host.cjs");
const api = load([
  "core",
  "state",
  "ledger",
  "local",
  "blocks",
  "transfer",
  "protocol",
  "history",
]);
const make = (...a) => harness(api, ...a);
test("switch does not retroactively propagate an observed one-way tombstone", async () => {
  const { a, b } = await pair("oneway");
  await a.remove("a.md");
  await a.run();
  assert.equal((await b.run("upload")).stats.removed, 0);
  b.state.mode = "sync";
  assert.equal(await kind(b, "sync"), "conflict");
  assert.equal((await b.run("sync")).stats.removed, 0);
  assert.equal(b.get("a.md"), "first");
});
test("one explicit removal cannot sweep up unrelated uploads", async () => {
  const { a, b } = await pair("oneway");
  await b.remove("a.md");
  await b.v.createBinary("new.md", api.utf8("not approved").buffer);
  const plan = await b.scan("upload");
  const out = await b.apply(plan, {
    choices: new Map([["a.md", { decision: "remove" }]]),
  });
  assert.equal(out.stats.up, 0);
  assert.equal(out.stats.removed, 1);
  const idx = await a.open();
  assert.equal(idx.heads.has("new.md"), false);
  assert.equal(idx.heads.get("a.md")[0].content, null);
});
test("partial failure exposes only already applied items", async () => {
  const a = await make({ "a.md": "A", "b.md": "B" });
  await a.run();
  const b = await make({}, "sync", a.store);
  const plan = await b.scan();
  let stats;
  const apply = plan.local.apply.bind(plan.local);
  plan.local.apply = async (...args) => {
    if (args[0] === "b.md") throw new Error("interrupt");
    return apply(...args);
  };
  await assert.rejects(
    b.apply(plan, {
      progress: (value) => {
        stats = value;
      },
    }),
    /interrupt/,
  );
  assert.equal(stats.down, 1);
  assert.equal(b.get("a.md"), "A");
  assert(!b.v.entries.has("b.md"));
});
async function pair(mode = "sync") {
  const a = await make({ "a.md": "first" });
  await a.run();
  const b = await make({}, mode, a.store);
  await b.run(mode === "sync" ? "sync" : "download");
  return { a, b };
}
const kind = async (a, task) =>
  (await a.scan(task)).rows.find((r) => r.path === "a.md").kind;
test("stale one-way upload never overwrites, skips preserve common base", async () => {
  const { a, b } = await pair("oneway");
  const old = b.ledger.base.get("a.md");
  await a.edit("a.md", "newer");
  await a.run();
  b.store.calls.length = 0;
  const out = await b.run("upload", { origin: "automatic" });
  assert.equal(out.stats.skipped, 1);
  assert.deepEqual(b.ledger.base.get("a.md"), old);
  assert.equal(b.store.calls.filter(([op]) => op === "put").length, 0);
  assert.equal(b.get("a.md"), "first");
  await b.edit("a.md", "other");
  assert.equal(await kind(b, "upload"), "conflict");
  assert.equal(await kind(b, "download"), "conflict");
  await b.run("download");
  assert.equal(b.get("a.md"), "other");
});
test("explicit download never pushes, doesn't run automatically, no echo", async () => {
  const { a, b } = await pair("oneway");
  await a.edit("a.md", "other");
  await a.run();
  b.store.calls.length = 0;
  await assert.rejects(b.run("download", { origin: "automatic" }));
  await b.run("download");
  assert.equal(b.get("a.md"), "other");
  assert.equal((await b.run("upload")).stats.up, 0);
  assert.equal(b.store.calls.filter(([op]) => op === "put").length, 0);
});
test("conflicts protect current content; scan alone changes no ledger", async () => {
  const { a, b } = await pair();
  await a.edit("a.md", "alpha");
  await b.edit("a.md", "bravo");
  await a.run();
  const old = structuredClone(b.ledger);
  const plan = await b.scan();
  assert.deepEqual(b.ledger, old);
  assert.equal(plan.stats.pending, 1);
  assert.equal((await b.apply(plan)).stats.pending, 1);
  const version = plan.rows[0].heads[0].version;
  await b.apply(plan, {
    choices: new Map([["a.md", { decision: "remote", version }]]),
  });
  assert.equal(b.get("a.md"), "alpha");
  const [e] = await api.localVersions(b.v, "a.md");
  assert(e.protected);
  assert.equal(
    new TextDecoder().decode((await api.readHistory(b.v, e)).data),
    "bravo",
  );
  assert.equal((await b.run()).stats.up, 0);
});
test("deletion requires explicit intent; other device preserves protected original", async () => {
  const { a, b } = await pair();
  await a.remove("a.md", false);
  assert.equal(await kind(a), "check");
  assert.equal((await a.run()).stats.removed, 0);
  a.deletes.set("a.md", {
    generation: a.state.generation,
    version: a.ledger.base.get("a.md").version,
  });
  assert.equal((await a.run()).stats.removed, 1);
  assert.equal((await b.run()).stats.removed, 1);
  assert(!b.v.entries.has("a.md"));
  assert((await api.localVersions(b.v, "a.md"))[0].protected);
  assert.equal((await b.run()).stats.up, 0);
});
test("local delete versus cloud edit, deleted versus offline edit, recreated name", async () => {
  for (const reverse of [true, false]) {
    const { a, b } = await pair();
    await a.remove("a.md");
    await b.edit("a.md", "bravo");
    if (reverse) {
      await b.run();
      assert.equal(await kind(a), "conflict");
    } else {
      await a.run();
      assert.equal(await kind(b), "conflict");
    }
  }
  const { a } = await pair();
  await a.remove("a.md");
  await a.v.createBinary("a.md", api.utf8("new").buffer);
  a.deletes.get("a.md").again = true;
  assert.equal(await kind(a), "conflict");
});
test("one-way never links deletion, not even after switching by itself", async () => {
  const { a, b } = await pair("oneway");
  await b.remove("a.md");
  for (const task of ["upload", "download"])
    assert.equal(await kind(b, task), "skip");
  Object.assign(b.state, api.change(b.state, { ...b.state, mode: "sync" }), {
    ready: true,
    review: "",
  });
  assert.equal(await kind(b, "sync"), "check");
  assert.equal(await kind(a), "equal");
});
test("suspect multi delete blocks; unrelated safe files proceed", async () => {
  const h = await make(
    Object.fromEntries(
      Array.from({ length: 10 }, (_, i) => [i + ".md", "old"]),
    ),
  );
  await h.run();
  for (let i = 0; i < 3; i++) await h.remove(i + ".md");
  await h.edit("8.md", "new");
  const out = await h.run();
  assert.equal(out.stats.removed, 0);
  assert.equal(out.stats.up, 1);
  assert.equal(out.stats.pending, 3);
});
test("incoming active note changes immediately before process; user text survives", async () => {
  const { a, b } = await pair();
  await a.edit("a.md", "alpha");
  await a.run();
  const original = b.v.process;
  b.v.process = async (f, fn) => {
    await original(f, () => "manual");
    return original(f, fn);
  };
  assert.equal((await b.run()).stats.pending, 1);
  assert.equal(b.get("a.md"), "manual");
});
test("upload source edits after sending data invalidate stale mutation, uncommitted object reusable", async () => {
  const a = await make({ "a.md": "first" });
  const put = a.store.put;
  a.store.put = async (k, id, b) => {
    await put(k, id, b);
    if (k === "objects") await a.edit("a.md", "other");
  };
  await assert.rejects(a.run());
  assert.equal(a.store.data.journal.size, 1);
  assert.equal(a.ledger.base.size, 0);
  a.store.put = put;
  await a.edit("a.md", "first");
  await a.run();
  assert.equal(a.store.data.objects.size, 1);
});
test("missing or corrupted deletion protection stops removal", async () => {
  const { a, b } = await pair();
  await a.remove("a.md");
  await a.run();
  a.store.data.objects.clear();
  await assert.rejects(b.run());
  assert.equal(b.get("a.md"), "first");
});
test("same byte size edits, active notes, rule exclusions, unknown network", async () => {
  const a = await make({
    "a.md": "abc",
    "a.svg": "svg",
    "a.key": "private",
    "secret/ignored.md": "test",
  });
  a.state.exclude = "secret";
  const p = await a.scan();
  assert.equal(p.stats.excluded, 2);
  assert.equal(p.stats.up, 2);
  await a.run();
  assert.equal(a.store.data.objects.size, 2);
  const b = await make({}, "sync", a.store);
  await b.run("sync", {}, true);
  assert.equal(b.ledger.base.has("a.svg"), false);
  assert.equal(b.get("a.md"), "abc");
  await b.run();
  assert.equal(b.get("a.svg"), "svg");
  await a.edit("a.svg", "abc");
  await a.edit("a.md", "xyz");
  await a.run();
  const out = await b.run();
  assert.equal(out.stats.down, 2);
  assert.equal(b.get("a.svg"), "abc");
  assert.equal(b.get("a.md"), "xyz");
});
test("confirmed new files tied to preview and cannot replay automatically", async () => {
  const h = await make({ "a.md": "first" });
  h.state.confirmNew = true;
  assert.equal((await h.run()).stats.pending, 1);
  await assert.rejects(h.run("sync", { origin: "automatic", acceptNew: true }));
  const p = await h.scan();
  await h.edit("a.md", "other");
  await assert.rejects(h.apply(p, { acceptNew: true }));
  assert.equal((await h.run("sync", { acceptNew: true })).stats.up, 1);
});
test("cross-batch small notes reuse checked slices; excluding a neighbor never reads its bytes", async () => {
  const a = await make({
    "a.md": "first-public",
    "b.md": "private-neighbor",
    "c.md": "third-public",
  });
  await a.run();
  const store = a.store;
  const get = store.get;
  const reads = [];
  store.get = async (k, id, range) => {
    const bytes = await get(k, id, range);
    if (k === "objects") reads.push(new TextDecoder().decode(bytes));
    return bytes;
  };
  const b = await make({}, "sync", store);
  b.state.exclude = "b.md";
  await b.run();
  assert.equal(b.get("a.md"), "first-public");
  assert.equal(b.get("c.md"), "third-public");
  assert(!b.v.entries.has("b.md"));
  assert(!reads.some((s) => s.includes("private-neighbor")));
  reads.length = 0;
  await a.v.createBinary("d.md", api.utf8("first-public").buffer);
  await a.run();
  assert.equal(store.data.objects.size, 1);
  assert(!reads.some((s) => s.includes("private-neighbor")));
  const i = await a.open();
  assert.deepEqual(
    i.heads.get("a.md")[0].content,
    i.heads.get("d.md")[0].content,
  );
  await b.run();
  assert.equal(b.get("d.md"), "first-public");
});
test("duplicate selected slice is fetched once per task, always revalidated on restart", async () => {
  const h = await make({
    "one.md": "first",
    "two.md": "shared",
    "three.md": "shared",
  });
  await h.run();
  const b = await make({}, "sync", h.store);
  b.state.exclude = "one.md";
  h.store.calls.length = 0;
  await b.run();
  const reads = () =>
    h.store.calls.filter((r) => r[0] === "get" && r[1] === "objects");
  assert.equal(reads().length, 1);
  assert.equal(reads()[0][3].length, 6);
  assert.equal(b.get("two.md"), "shared");
  assert.equal(b.get("three.md"), "shared");
  const d = await make({}, "sync", h.store);
  d.state.exclude = "one.md";
  new Uint8Array(h.store.data.objects.get(reads()[0][2]))[
    reads()[0][3].start
  ] ^= 1;
  await assert.rejects(d.run(), /校验/);
  assert.equal(reads().length, 2);
  assert(!d.v.entries.has("two.md") && !d.v.entries.has("three.md"));
});
test("bad reused bytes cannot acquire new references, and notes cannot adopt attachment packs", async () => {
  const h = await make({
    "a.md": "first",
    "b.md": "second",
    "file.pdf": "third",
    "pic.jpg": "fourth",
  });
  await h.run();
  const idx = await h.open(),
    [id, start] = idx.heads.get("a.md")[0].content.parts[0];
  const block = new Uint8Array(h.store.data.objects.get(id));
  block[start] ^= 1;
  await h.v.createBinary("copy.md", api.utf8("first").buffer);
  await assert.rejects(h.run(), /校验/);
  assert.equal((await h.open()).heads.has("copy.md"), false);
  block[start] ^= 1;
  await h.v.createBinary("other.md", api.utf8("third").buffer);
  await h.run();
  const next = await h.open();
  assert.notEqual(
    next.heads.get("other.md")[0].content.parts[0][0],
    idx.heads.get("file.pdf")[0].content.parts[0][0],
  );
  assert.deepEqual(
    next.heads.get("copy.md")[0].content,
    idx.heads.get("a.md")[0].content,
  );
});
test("fewer objects than files, notes-only mode, pack verify and unique slices", async () => {
  const files = Object.fromEntries(
    Array.from({ length: 500 }, (_, i) => [i + ".md", String(i)]),
  );
  const h = await make({ ...files, "blank.md": "", "note.svg": "image" });
  await h.run();
  assert.equal(h.store.data.objects.size, 2);
  const b = await make({}, "sync", h.store);
  b.state.receiveFiles = false;
  const out = await b.run();
  assert.equal(out.stats.down, 501);
  for (const [path, value] of Object.entries(files))
    assert.equal(b.get(path), value);
  assert.equal(b.v.entries.has("note.svg"), false);
  assert.equal(b.ledger.base.has("note.svg"), false);
});
for (const n of [4194303, 4194304, 4194305, 12582914, 16777217])
  test("file transport boundary " + n, async () => {
    const bytes = new Uint8Array(n);
    bytes[n - 1] = 33;
    const a = await make({ "file.pdf": bytes.buffer });
    const out = await a.run();
    if (n > api.memoryLimit) {
      assert.equal(out.stats.deferred, 1);
      assert.equal(a.ledger.base.size, 0);
      return;
    }
    const b = await make({}, "sync", a.store);
    assert.equal((await b.run()).stats.down, 1);
    assert.equal(
      await api.digest(b.v.entries.get("file.pdf").data),
      await api.digest(bytes.buffer),
    );
    bytes[n - 1] = 122;
    const before = a.store.data.objects.size;
    await a.run();
    assert.equal(a.store.data.objects.size, before + 1);
  });
test("binary edits on both devices remain divergent until explicit choice, no duplicate copies", async () => {
  const a = await make({ "file.bin": "aa" });
  await a.run();
  const b = await make({}, "sync", a.store);
  await b.run();
  const set = (v, val) => {
    v.entries.get("file.bin").data = new Uint8Array(val).buffer;
  };
  set(a.v, [0, 255]);
  set(b.v, [255, 0]);
  await a.run();
  const p = await b.scan();
  assert.equal(p.rows.find((r) => r.path === "file.bin").kind, "conflict");
  assert.equal((await b.apply(p)).stats.pending, 1);
  assert.deepEqual(
    [...new Uint8Array(b.v.entries.get("file.bin").data)],
    [255, 0],
  );
  const latest = [...p.index.heads.get("file.bin")][0];
  await b.apply(p, {
    choices: new Map([
      ["file.bin", { decision: "remote", version: latest.version }],
    ]),
  });
  assert.deepEqual(
    [...new Uint8Array(b.v.entries.get("file.bin").data)],
    [0, 255],
  );
  const versions = await api.localVersions(b.v, "file.bin");
  assert(versions.some((e) => e.protected));
  for (let i = 0; i < 3; i++) assert.equal((await b.run()).stats.down, 0);
  assert.equal(
    (await api.localVersions(b.v, "file.bin")).length,
    versions.length,
  );
});
test("rename competing with a remote edit preserves both paths, verified movement removes only the original", async () => {
  for (const concurrent of [false, true]) {
    const { a, b } = await pair();
    const f = b.v.entries.get("a.md");
    await b.v.rename(f, "b.md");
    b.deletes.set("a.md", {
      version: b.ledger.base.get("a.md").version,
      generation: b.state.generation,
      to: "b.md",
    });
    if (concurrent) {
      await a.edit("a.md", "fresh");
      await a.run();
    }
    const result = await b.run();
    assert.equal(result.stats.up, 1);
    assert.equal(result.stats.removed, concurrent ? 0 : 1);
    const idx = await b.open();
    assert.equal(idx.heads.get("b.md")[0].content.hash, api.hashText("first"));
    assert.equal(
      idx.heads.get("a.md")[0].content?.hash,
      concurrent ? api.hashText("fresh") : undefined,
    );
    if (concurrent) assert.equal(result.stats.pending, 1);
  }
});
test("new-device bulk download batches remote checks, replacement still checks each head", async () => {
  const a = await make(
    Object.fromEntries(
      Array.from({ length: 257 }, (_, i) => ["dir/" + i + ".md", "data" + i]),
    ),
  );
  await a.run();
  const b = await make({}, "oneway", a.store);
  const p = await b.scan("download");
  a.store.calls.length = 0;
  assert.equal((await b.apply(p)).stats.down, 257);
  const checks = a.store.calls.filter(
    ([op, k]) => op === "list" && k === "journal",
  ).length;
  assert(checks >= 10 && checks < 60);
  for (let i = 0; i < 5; i++)
    await a.edit("dir/" + i + ".md", "data" + (i + 10));
  await a.run();
  const q = await b.scan("download");
  a.store.calls.length = 0;
  assert.equal((await b.apply(q)).stats.down, 5);
  assert(
    a.store.calls.filter(([op, k]) => op === "list" && k === "journal")
      .length >= 7,
  );
});
test("protected storage accounts for existing large and partial records", async () => {
  const h = await make({ "note.md": "data" });
  const path = api.root + "/large-" + api.hashText("large") + ".bin";
  await h.v.adapter.mkdir(api.root);
  await h.v.adapter.writeBinary(path, new ArrayBuffer(1024 ** 2 - 10));
  const f = h.v.entries.get("note.md"),
    input = h.local.input(f);
  input.hash = await api.compute(input);
  const l = new api.Local(
    h.host,
    false,
    { ...api.defaults, protectedMiB: 1 },
    () => {},
  );
  await assert.rejects(
    l.apply("note.md", input, null, undefined, async () => {}),
  );
  assert.equal(h.get("note.md"), "data");
});
test("long offline beyond deletion window cannot revive notes by resending an old copy", async () => {
  const { a, b } = await pair();
  await a.remove("a.md");
  await a.run();
  const idx = await b.open(),
    latest = idx.heads.get("a.md")[0];
  assert.equal(latest.content, null);
  const save = Date.now;
  try {
    Date.now = () => latest.at + 86400000 * 180;
    assert.equal((await b.run()).stats.removed, 1);
    assert.equal((await b.run()).stats.up, 0);
    assert.equal((await b.open()).heads.get("a.md")[0].content, null);
  } finally {
    Date.now = save;
  }
});
test("cannot remove a remote file never verified locally", async () => {
  const a = await make({ "a.md": "only remote" });
  await a.run();
  const b = await make({}, "oneway", a.store);
  const plan = await b.scan("upload");
  assert.equal(plan.rows[0].kind, "skip");
  await assert.rejects(
    b.apply(plan, { choices: new Map([["a.md", { decision: "remove" }]]) }),
  );
  assert((await a.open()).heads.get("a.md")[0].content);
});
test("mobile stat zero on a nonempty file is established from two agreeing reads; no phantom uploads", async () => {
  const a = await make({ "photo.svg": "<svg>first</svg>", "zero.md": "" });
  await a.run();
  const b = await make({}, "sync", a.store);
  await b.run();
  const f = b.v.entries.get("photo.svg"),
    stat = f.stat;
  stat.size = 0;
  assert.equal((await b.scan()).stats.unchanged, 2);
  const n = a.store.data.journal.size;
  assert.equal((await b.run()).stats.up, 0);
  assert.equal(a.store.data.journal.size, n);
  assert.equal(stat.size, 0);
  await a.edit("photo.svg", "<svg>other</svg>");
  await a.run();
  const originalProcess = b.v.process;
  let count = 0;
  b.v.process = async (...args) => {
    count++;
    return originalProcess(...args);
  };
  assert.equal((await b.run()).stats.down, 1);
  assert.equal(count, 1);
  assert.equal(f, b.v.entries.get("photo.svg"));
  assert.equal(b.get("photo.svg"), "<svg>other</svg>");
  f.stat.size = 0;
  const initial = b.v.readBinary;
  let seen = 0;
  b.v.readBinary = async (file) => {
    const data = await initial(file);
    if (file === f && ++seen === 1)
      file.data = api.utf8("<svg>third</svg>").buffer;
    return data;
  };
  assert.equal(
    (await b.scan()).rows.find((r) => r.path === f.path).kind,
    "check",
  );
  assert.equal(b.get("photo.svg"), "<svg>third</svg>");
});
test("new empty note is valid; unexpected truncation cannot overwrite existing text by itself", async () => {
  const a = await make({ "a.md": "safe", "b.md": "" });
  await a.run();
  const b = await make({}, "sync", a.store);
  await b.run();
  await a.edit("a.md", "");
  const result = await a.run();
  assert.equal(result.stats.up, 0);
  assert.equal(result.stats.pending, 1);
  await b.run();
  assert.equal(b.get("a.md"), "safe");
  assert.equal(b.get("b.md"), "");
});
test("stop after moving old binary keeps one receipt and stops before next path, errors restore old file", async () => {
  for (const fail of [false, true]) {
    const x = await make({ "a.png": "old", "z.md": "old text" });
    await x.run();
    const y = await make({}, "sync", x.store);
    await y.run();
    await x.edit("a.png", "new");
    await x.edit("z.md", "new text");
    await x.run();
    let stopped = false,
      result;
    const guard = () => {
      if (stopped) throw Error("stopped");
    };
    const local = new api.Local(
      y.host,
      false,
      api.defaults,
      () => {},
      guard,
      undefined,
      undefined,
      () => {},
    );
    const p = await y.scan();
    p.local = local;
    const rename = y.v.adapter.rename;
    y.v.adapter.rename = async (...args) => {
      await rename(...args);
      if (args[0] === "a.png") stopped = true;
    };
    const create = y.v.createBinary;
    y.v.createBinary = async (...args) => {
      if (args[0] === "a.png" && fail) throw Error("storage full");
      return create.apply(y.v, args);
    };
    await assert.rejects(
      y.apply(p, { progress: (s) => (result = s) }),
      fail ? /storage full/ : /stopped/,
    );
    assert(stopped);
    assert.equal(y.get("a.png"), fail ? "old" : "new");
    assert.equal(y.get("z.md"), "old text");
    assert.equal(result.down, fail ? 0 : 1);
    assert.throws(() => local.guard(), /stopped/);
    assert.equal((await api.staging(y.v)).count, 0);
  }
});

test("one approved empty directory doesn't confirm other paths or allow a file action", async () => {
  const x = await make({ "a.md": "keep pending" });
  x.state.confirmNew = true;
  await x.v.createFolder("empty");
  x.v.getAllFolders = () => [{ path: "empty", children: [] }];
  const p = await x.scan();
  const r = p.rows.find((r) => r.path === "empty");
  assert.equal(r.kind, "confirm");
  const result = await x.apply(p, {
    choices: new Map([["empty", { decision: "local" }]]),
  });
  assert.equal(result.stats.up, 1);
  assert.equal(result.stats.pending, 1);
  const idx = await x.open();
  assert(idx.heads.get("empty")[0].directory);
  assert(!idx.heads.has("a.md"));
  const y = await make({}, "sync", x.store);
  await y.run();
  assert(y.v.getFolderByPath("empty"));
});
test("attachment direction, restored tombstone and explicit recheck share the executor's allowed decisions", async () => {
  const { a, b } = await pair();
  await a.remove("a.md");
  await a.run();
  b.ledger.held.add("a.md");
  const p = await b.scan(),
    r = p.rows[0];
  const remove = { decision: "remote", version: r.heads[0].version };
  assert.equal(r.kind, "held");
  assert.equal(api.canChoose(p, r, remove), false);
  await assert.rejects(b.apply(p, { choices: new Map([[r.path, remove]]) }));
  assert.equal(api.canChoose(p, r, { decision: "local" }), true);
  const x = await make({ "f.svg": "remote" });
  await x.run();
  const y = await make({ "f.svg": "local" }, "sync", x.store);
  for (const send of [false, true]) {
    y.state.sendFiles = send;
    y.state.receiveFiles = !send;
    const plan = await y.scan(),
      row = plan.rows[0];
    assert.equal(row.kind, "conflict");
    const up = { decision: "local" },
      down = { decision: "remote", version: row.heads[0].version };
    assert.equal(api.canChoose(plan, row, up), send);
    assert.equal(api.canChoose(plan, row, down), !send);
    await assert.rejects(
      y.apply(plan, { choices: new Map([[row.path, send ? down : up]]) }),
    );
    assert.equal(y.get("f.svg"), "local");
  }
});
test("a truncated file is never automatically accepted; explicit decision after review works", async () => {
  const { a, b } = await pair();
  await a.edit("a.md", "");
  assert.equal((await a.run("sync", { origin: "automatic" })).stats.up, 0);
  const p = await a.scan();
  assert.equal(p.rows[0].kind, "conflict");
  assert.match(p.rows[0].warning, /空文件/);
  const upload = await a.apply(p, {
    choices: new Map([["a.md", { decision: "local" }]]),
  });
  assert.equal(upload.stats.up, 1);
  const q = await b.scan(),
    r = q.rows[0];
  assert.equal(r.kind, "conflict");
  assert.equal((await b.run()).stats.down, 0);
  assert.equal(b.get("a.md"), "first");
  await b.apply(q, {
    choices: new Map([
      [r.path, { decision: "remote", version: r.heads[0].version }],
    ]),
  });
  assert.equal(b.get("a.md"), "");
});

test("normalized custom settings are excluded from remote plans too", async () => {
  const name = "work/My Settings/note.md";
  const a = await make({ [name]: "remote", "good.md": "keep" });
  await a.run();
  const v = require("./fake.cjs").vault({});
  v.configDir = "Work\\My Settings/";
  const b = await make({}, "sync", a.store, false, v);
  const p = await b.scan();
  assert.equal(p.rows.find((r) => r.path === name).kind, "exclude");
  assert.equal((await b.apply(p)).stats.down, 1);
  assert(!v.entries.has(name));
  assert.equal(b.get("good.md"), "keep");
});

async function interruptedBatch() {
  const h = await make({ "a.md": "alpha", "b.md": "bravo", "c.md": "charm" });
  const drafts = new api.DraftSlices();
  const put = h.store.put;
  h.store.put = async (k, id, b) => {
    await put(k, id, b);
    if (k === "objects") await h.edit("b.md", "beta");
  };
  await assert.rejects(h.run("sync", { drafts }));
  h.store.put = put;
  assert.equal(h.store.data.journal.size, 1);
  assert.equal(h.ledger.base.size, 0);
  const [pack] = h.store.data.objects.keys();
  assert.equal(pack, api.hashText("alphabravocharm"));
  h.store.calls.length = 0;
  return { h, drafts, pack };
}

test("a changed upload plan can adopt verified slices without reading a superseded neighbor", async () => {
  const { h, drafts, pack } = await interruptedBatch();
  const before = [...h.store.data.objects.values()].reduce(
    (n, x) => n + x.byteLength,
    0,
  );
  const out = await h.run("sync", { drafts });
  assert.equal(out.stats.up, 3);
  assert.deepEqual(
    h.store.calls
      .filter(([op, k, id]) => op === "get" && k === "objects" && id === pack)
      .map((r) => r[3]),
    [
      { start: 0, length: 5 },
      { start: 10, length: 5 },
    ],
  );
  const after = [...h.store.data.objects.values()].reduce(
    (n, x) => n + x.byteLength,
    0,
  );
  assert.equal(after - before, 4);
  assert.equal(drafts.forScope(h.store, h.state.generation).size, 0);
  const b = await make({}, "sync", h.store);
  await b.run();
  assert.deepEqual(["a.md", "b.md", "c.md"].map(b.get), [
    "alpha",
    "beta",
    "charm",
  ]);
});

test("an unpublished pack must pass a new range check; new scope cannot adopt old hints", async () => {
  const { h, drafts, pack } = await interruptedBatch();
  new Uint8Array(h.store.data.objects.get(pack))[0] ^= 1;
  await assert.rejects(h.run("sync", { drafts }), /校验/);
  assert.equal(h.store.data.journal.size, 1);
  h.state.generation = api.uuid();
  await h.run("sync", { drafts });
  const i = await h.open();
  for (const [path] of i.heads)
    assert.notEqual(i.heads.get(path)[0].content.parts[0][0], pack);
});

test("lost journal after draft reuse retries the exact original layout after restart", async () => {
  const { h, drafts } = await interruptedBatch();
  const put = h.store.put;
  let receipt;
  h.store.put = async (k, id, b) => {
    if (k === "journal") throw Error("offline");
    await put(k, id, b);
  };
  await assert.rejects(
    h.run("sync", {
      drafts,
      remember: (kind, id, data) => {
        receipt = data;
      },
    }),
    /offline/,
  );
  h.store.put = put;
  const prior = await api.pendingRows(h.store, receipt, h.state.device);
  const out = await h.run("sync", {
    drafts: new api.DraftSlices(),
    receipt: prior.paths,
    retry: () => receipt,
  });
  assert.equal(out.stats.up, 3);
  assert(h.store.data.journal.has(api.hashText(receipt)));
  assert.equal(h.store.data.journal.size, 2);
  assert.equal(h.store.data.objects.size, 2);
});

for (const task of ["sync", "upload"]) {
  test(
    "a changed single draft avoids a stale index and can join a new batch: " +
      task,
    async () => {
      const h = await make(
        { "a.md": "alpha" },
        task === "sync" ? "sync" : "oneway",
      );
      const drafts = new api.DraftSlices(),
        put = h.store.put;
      const options = {
        drafts,
        origin: task === "sync" ? "manual" : "automatic",
      };
      h.store.put = async (k, id, b) => {
        await put(k, id, b);
        if (k === "objects") await h.edit("a.md", "changed");
      };
      await assert.rejects(h.run(task, options));
      assert.equal(h.store.data.pages.size, 0);
      assert.equal(h.store.data.journal.size, 1);
      assert.equal(h.ledger.base.size, 0);
      h.store.put = put;
      await h.edit("a.md", "alpha");
      await h.v.createBinary("b.md", api.utf8("beta").buffer);
      const id = api.hashText("alpha");
      const original = h.store.data.objects.get(id);
      h.store.data.objects.set(id, api.utf8("ALPHA").buffer);
      await assert.rejects(h.run(task, options), /校验/);
      assert.equal(h.store.data.journal.size, 1);
      h.store.data.objects.set(id, original);
      const result = await h.run(task, options);
      assert.equal(result.stats.up, 2);
      assert.deepEqual(
        new Set(h.store.data.objects.keys()),
        new Set([id, api.hashText("beta")]),
      );
      assert.equal(drafts.forScope(h.store, h.state.generation).size, 0);
      const other = await make({}, "sync", h.store);
      await other.run();
      assert.deepEqual(
        [other.get("a.md"), other.get("b.md")],
        ["alpha", "beta"],
      );
    },
  );
}

for (const landed of [false, true]) {
  test(
    "lost body acknowledgement with changed neighbors verifies selected bytes only: " +
      landed,
    async () => {
      const h = await make({
        "a.md": "alpha",
        "b.md": "bravo",
        "c.md": "charlie",
      });
      const drafts = new api.DraftSlices(),
        put = h.store.put;
      h.store.put = async (k, id, bytes) => {
        if (k !== "objects" || landed) await put(k, id, bytes);
        if (k === "objects") throw new api.TransmissionFailure("offline");
      };
      await assert.rejects(h.run("sync", { drafts }), /offline/);
      h.store.put = put;
      assert.equal(h.ledger.base.size, 0);
      assert.equal(h.store.data.journal.size, 1);
      await h.edit("b.md", "new");
      const probe = h.store.hasObject;
      h.store.hasObject = async () => {
        throw Error("unavailable");
      };
      const n = h.store.data.objects.size;
      await assert.rejects(h.run("sync", { drafts }), /unavailable/);
      assert.equal(h.store.data.objects.size, n);
      assert.equal(h.store.data.journal.size, 1);
      h.store.hasObject = probe;
      const block = api.hashText("alphabravocharlie");
      if (landed) {
        const entry = h.store.data.objects.get(block);
        new Uint8Array(entry)[0] ^= 1;
        await assert.rejects(h.run("sync", { drafts }), /校验/);
        assert.equal(h.store.data.journal.size, 1);
        new Uint8Array(entry)[0] ^= 1;
      }
      h.store.calls.length = 0;
      await h.run("sync", { drafts });
      assert.equal(h.store.calls.filter(([op]) => op === "probe").length, 1);
      const reads = h.store.calls.filter(
        ([op, k, id]) => op === "get" && k === "objects" && id === block,
      );
      assert.deepEqual(
        reads.map((c) => c[3]),
        landed
          ? [
              { start: 0, length: 5 },
              { start: 10, length: 7 },
            ]
          : [],
      );
      const expected = landed
        ? [block, api.hashText("new")]
        : [api.hashText("alphanewcharlie")];
      assert.deepEqual(new Set(h.store.data.objects.keys()), new Set(expected));
      assert.equal(h.store.data.journal.size, 2);
      const other = await make({}, "sync", h.store);
      await other.run();
      assert.deepEqual(["a.md", "b.md", "c.md"].map(other.get), [
        "alpha",
        "new",
        "charlie",
      ]);
    },
  );
}

test("A failed whole-pack digest must not be downgraded to a lost write acknowledgement", async () => {
  const h = await make({ "a.md": "alpha", "b.md": "bravo" }, "sync"),
    drafts = new api.DraftSlices();
  const put = h.store.put;
  h.store.put = async (k, id, b) => {
    await put(k, id, b);
    if (k === "objects") new Uint8Array(h.store.data.objects.get(id))[7] ^= 1;
  };
  await assert.rejects(h.run("sync", { drafts }), /校验/);
  h.store.put = put;
  assert.equal(h.store.data.journal.size, 1);
  await h.edit("b.md", "new");
  await h.run("sync", { drafts });
  const i = await h.open();
  for (const versions of i.heads.values()) {
    const part = versions[0].content.parts[0][0];
    await api.verified(h.store, "objects", part);
    assert.notEqual(part, api.hashText("alphabravo"));
  }
});
