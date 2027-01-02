const { test } = require("node:test"),
  assert = require("node:assert/strict");
const { guard, load, harness } = require("./core-host.cjs");
const { vault } = require("./fake.cjs"),
  host = require("./desktop-host.cjs");
const api = load([
  "core",
  "state",
  "ledger",
  "local",
  "blocks",
  "transfer",
  "protocol",
  "history",
  "points",
]);
const start = Date.UTC(2023, 1, 1, 0, 0, 1),
  day = 86400000;
async function make(files = { "a.md": "1" }, mode = "oneway", s) {
  const v = vault(files);
  global.window = { require: host(v) };
  const h = await harness(api, {}, mode, s, true, v);
  delete global.window;
  h.state.verifyFull = true;
  h.point = async (t = start, auto = false, g = guard()) =>
    api.point(
      h.store,
      await h.open(),
      h.state,
      h.ledger,
      h.local,
      h.deletes,
      g,
      auto,
      false,
      t,
    );
  h.list = async () =>
    api.checkpoints(h.store, await h.open(), h.ledger.checkpoints);
  return h;
}
test("private scope never leaves this device; old point signatures remain readable", async () => {
  const h = await make({
    "open.md": "visible",
    "PrivateFolder/hidden.md": "hiddenSample",
  });
  h.state.exclude = "PrivateFolder\nNotEvenPresent";
  await h.run();
  const p = await h.point();
  for (const group of Object.values(h.store.data))
    for (const bytes of group.values())
      assert(
        !/PrivateFolder|NotEvenPresent|hiddenSample/.test(
          new TextDecoder().decode(bytes),
        ),
      );
  h.state.exclude = "notevenpresent/\nPRIVATEFOLDER/\nprivatefolder";
  assert.equal(await h.point(start + day), undefined);
  const idx = await h.open();
  const { id, ...root } = p;
  const rows = await api.pointFiles(h.store, idx, p);
  root.exclude = "OldScope";
  root.signature = api.hashText(
    JSON.stringify([
      root.exclude,
      rows.map((v) => [v.path, v.content.hash, !!v.directory]),
    ]),
  );
  const data = api.encode(root);
  const old = await api.digest(data);
  h.store.data.checkpoint.delete(id);
  h.store.data.checkpoint.set(old, data);
  h.ledger.checkpoints = new Set([old]);
  const legacy = (await h.list()).active[0];
  assert.deepEqual(await api.pointFiles(h.store, idx, legacy), rows);
  assert.equal(await h.point(start + 2 * day), undefined);
  assert.equal(h.store.data.checkpoint.size, 1);
});
test("independent disaster recovery without any current journal or device baseline", async () => {
  const a = await make({ "example.md": "![[x.svg]]", "x.svg": "picture" });
  await a.run();
  const point = await a.point();
  const current = await a.open();
  a.store.data.journal.clear();
  for (const id of current.pages) a.store.data.pages.delete(id);
  const fresh = await make({}, "oneway", a.store);
  await assert.rejects(fresh.open());
  const source = { vault: a.store.id };
  const list = await api.checkpoints(a.store, source);
  assert.equal(list.active[0].id, point.id);
  const dir = await api.restore(fresh.local, a.store, source, list.active[0]);
  assert.equal(fresh.get(dir + "/example.md"), "![[x.svg]]");
  assert.equal(fresh.get(dir + "/x.svg"), "picture");
  assert.equal(fresh.ledger.base.size, 0);
});
test("no point for incomplete source, cellular restriction, partial mobile client", async () => {
  const h = await make();
  await assert.rejects(h.point());
  await h.run();
  h.state.sendFiles = false;
  await assert.rejects(h.point());
  h.state.sendFiles = true;
  await assert.rejects(
    api.point(
      h.store,
      await h.open(),
      h.state,
      h.ledger,
      h.local,
      h.deletes,
      guard(),
      false,
      true,
      start,
    ),
  );
  const mobile = await harness(api, {}, "sync", h.store);
  await mobile.run();
  mobile.state.verifyFull = true;
  await assert.rejects(
    api.point(
      h.store,
      await h.open(),
      mobile.state,
      mobile.ledger,
      mobile.local,
      mobile.deletes,
      guard(),
      false,
    ),
  );
  assert.equal(h.store.data.checkpoint.size, 0);
});
test("dedup and date quota are remote, manual extra allowed, no automatic points on sync", async () => {
  const h = await make();
  await h.run();
  assert(await h.point(start, true));
  assert.equal(await h.point(start + 1), undefined);
  const y = await make({}, "sync", h.store);
  await y.run();
  await y.edit("a.md", "2");
  await y.run();
  assert.equal(h.store.data.checkpoint.size, 1);
  assert.equal(await y.point(start + 20, true), undefined);
  assert(await y.point(start + 30, false));
  assert.equal((await h.list()).active.length, 2);
  assert.equal(await y.point(start + day, true), undefined);
});
test("11th failed point preserves ten, completed rotation only after verification", async () => {
  const h = await make();
  for (let i = 0; i < 10; i++) {
    await h.edit("a.md", String(i));
    await h.run();
    await h.point(start + day * i, true);
  }
  const list = await h.list();
  assert.equal(list.active.length, 10);
  await h.edit("a.md", "11");
  await h.run();
  const data = h.store.data.objects.get(api.hashText("11"));
  new Uint8Array(data)[0] ^= 1;
  await assert.rejects(h.point(start + 10 * day, true));
  assert.deepEqual((await h.list()).active, list.active);
  new Uint8Array(data)[0] ^= 1;
  await h.point(start + 10 * day, true);
  const newest = await h.list();
  assert.equal(newest.active.length, 10);
  assert(!newest.active.find((p) => p.id === list.active[9].id));
  const summary = await api.space(
    h.store,
    await h.open(),
    api.defaults,
    h.ledger,
    Date.now() + 100 * day,
  );
  assert.equal(summary.physical, false);
  assert.equal(summary.points, 10);
  assert.equal(summary.retiredPoints, 1);
  const total = (maps) =>
    maps
      .flatMap((map) => [...map.values()])
      .reduce((n, b) => n + b.byteLength, 0);
  const { journal, pages, checkpoint } = h.store.data;
  const first = list.active[9];
  assert.equal(summary.metadata, total([journal, pages, checkpoint]));
  assert.equal(
    summary.retiredMetadata,
    checkpoint.get(first.id).byteLength +
      pages.get(first.contents.pages[0]).byteLength,
  );
  assert.equal(summary.pointBlocked, false);
  assert(summary.extra > 0);
  const point = newest.active[9];
  h.store.data.checkpoint.delete(point.id);
  await assert.rejects(h.list());
});
test("retired metadata guard stops only additional manifests, including manual ones", async () => {
  const h = await make();
  for (let i = 0; i < 11; i++) {
    await h.edit("a.md", String(i));
    await h.run();
    await h.point(start + day * i);
  }
  const list = h.store.list;
  const original = await h.list();
  h.store.list = async (k) => {
    const entries = await list(k);
    if (k === "pages")
      entries.set(original.all[0].contents.pages[0], 2 * 1024 ** 3);
    return entries;
  };
  const x = await api.space(h.store, await h.open(), api.defaults);
  assert(x.pointBlocked && !Object.hasOwn(x, "blocked"));
  assert.equal(await h.point(start + 11 * day), undefined);
  await h.edit("a.md", "different");
  await h.run();
  const n = h.store.data.pages.size;
  for (const automatic of [false, true])
    await assert.rejects(h.point(start + 12 * day, automatic), /清单.*保护线/);
  assert.equal(h.store.data.pages.size, n);
  assert.deepEqual((await h.list()).active, original.active);
});
test("selective restore reads only the middle note of a shared block", async () => {
  const h = await make({ "a.md": "before", "b.md": "middle", "c.md": "after" });
  await h.run();
  const p = await h.point();
  const clean = await make({}, "oneway", h.store);
  const get = h.store.get;
  let calls = 0;
  h.store.get = async (k, id, range) => {
    const data = await get(k, id, range);
    if (k === "objects") {
      calls++;
      assert.equal(new TextDecoder().decode(data), "middle");
    }
    return data;
  };
  const dest = await api.restore(
    clean.local,
    h.store,
    await clean.open(),
    p,
    new Set(["b.md"]),
  );
  assert.equal(clean.get(dest + "/b.md"), "middle");
  assert.equal(calls, 1);
});
test("shared body and deletion protect existing points, old device does not resurrect", async () => {
  const a = await make({ "a.md": "same", "b.md": "same" }, "sync");
  await a.run();
  const p = await a.point();
  const b = await make({}, "oneway", a.store);
  await b.run("download");
  await a.remove("a.md");
  await a.run();
  assert.equal((await b.run("upload")).stats.up, 0);
  const idx = await a.open();
  assert.equal((await api.pointFiles(a.store, idx, p)).length, 2);
  const space = await api.space(a.store, idx, api.defaults);
  assert.equal(space.current, 4);
  assert.equal(space.extra, 0);
  const clean = await make({}, "oneway", a.store);
  const dest = await api.restore(clean.local, a.store, await clean.open(), p);
  assert.equal(clean.get(dest + "/a.md"), "same");
  assert.equal(clean.get(dest + "/b.md"), "same");
  assert.equal(clean.ledger.base.size, 0);
  const sub = await api.restore(
    clean.local,
    a.store,
    idx,
    p,
    new Set(["a.md"]),
  );
  assert.notEqual(sub, dest);
  assert.equal(clean.get(sub + "/a.md"), "same");
  assert.equal(clean.v.entries.has(sub + "/b.md"), false);
});
test("missing page, forged row and changed source before point prevent success", async () => {
  const a = await make();
  await a.run();
  const get = a.store.get;
  a.store.get = async (k, id) => {
    if (k === "objects") await a.edit("a.md", "2");
    return get(k, id);
  };
  await assert.rejects(a.point());
  assert.equal(a.store.data.checkpoint.size, 0);
  a.store.get = get;
  await a.run();
  const p = await a.point();
  await assert.rejects(
    api.pointFiles(a.store, await a.open(), { ...p, bytes: 300 }),
  );
  a.store.data.pages.delete(p.contents.pages[0]);
  await assert.rejects(api.pointFiles(a.store, await a.open(), p));
});
test("same tick at midnight never produces a root stamped for the wrong day", async () => {
  const h = await make();
  await h.run();
  const t = Date.UTC(2024, 0, 1) - 1;
  await h.point(t);
  await h.edit("a.md", "v2");
  await h.run();
  await assert.rejects(h.point(t));
  assert.equal(h.store.data.checkpoint.size, 1);
  const p = await h.point(t + 1, true);
  assert.equal(p.date, "2024-01-01");
  await assert.rejects(h.point(t));
  assert.equal((await h.list()).active.length, 2);
});
test("restore resumes only verified targets and never claims unrelated files", async () => {
  const a = await make({ "d/a.md": "A", "d/b.md": "B" });
  await a.run();
  const p = await a.point(),
    b = await make({}, "oneway", a.store);
  const restore = () => api.restore(b.local, a.store, { vault: a.store.id }, p);
  const first = await restore();
  assert.equal(await restore(), first);
  assert.equal(
    [...b.v.dirs].filter((d) => d.startsWith(".qingzhu-") && !d.includes("/"))
      .length,
    1,
  );
  b.v.entries.delete(first + "/d/b.md");
  assert.equal(await restore(), first);
  assert.equal(b.get(first + "/d/b.md"), "B");
  b.v.entries.delete(first + "/d/b.md");
  await b.v.createBinary(first + "/extra.md", api.utf8("not managed").buffer);
  await assert.rejects(restore());
  assert.equal(b.get(first + "/extra.md"), "not managed");
  assert(!b.v.entries.has(first + "/d/b.md"));
  b.v.entries.delete(first + "/extra.md");
  for (const k of b.v.entries.keys())
    if (k.includes("/restore-")) b.v.entries.delete(k);
  await assert.rejects(restore());
  assert(!b.v.entries.has(first + "/d/b.md"));
});

test("large points reuse unchanged pages across edits and insertions, remain independently restorable", async (t) => {
  const files = Object.fromEntries(
    Array.from({ length: 2000 }, (_, i) => [
      "note/" + String(i).padStart(4, "0") + ".md",
      "n" + i,
    ]),
  );
  const h = await make(files);
  await h.run();
  const first = await h.point();
  const prev = new Set(first.contents.pages);
  assert(prev.size >= 4);
  const newer = async (time) => {
    await h.run();
    h.store.calls.length = 0;
    const p = await h.point(time);
    const puts = h.store.calls.filter(
      ([op, k]) => op === "put" && k === "pages",
    );
    assert.equal(puts.length, 1);
    assert.equal(
      p.contents.pages.filter((id) => prev.has(id)).length,
      prev.size - 1,
    );
    const size = (id) => h.store.data.pages.get(id).byteLength;
    const bytes = (ids) => ids.reduce((n, id) => n + size(id), 0);
    const changed = size(puts[0][2]),
      total = bytes(p.contents.pages);
    assert(changed < total / 6);
    t.diagnostic(
      "Manifest bytes " +
        changed +
        " / " +
        total +
        "; reused " +
        (prev.size - 1) +
        " of " +
        prev.size +
        " pages",
    );
    return p;
  };
  await h.edit("note/0001.md", "edited");
  const second = await newer(start + day);
  await h.v.createBinary("a.md", new TextEncoder().encode("prefix").buffer);
  const third = await newer(start + 2 * day);
  const direct = { vault: h.store.id };
  for (const [p, n, expected] of [
    [first, 2000, "n1"],
    [second, 2000, "edited"],
    [third, 2001, "edited"],
  ]) {
    const rows = await api.pointFiles(h.store, direct, p);
    assert.equal(rows.length, n);
    const row = rows.find((r) => r.path === "note/0001.md");
    assert.equal(row.content.hash, api.hashText(expected));
    await api.verifyAll(h.store, row.content);
  }
  const idx = await h.open();
  const refs = [first, second, third].flatMap((p) => p.contents.pages);
  h.store.calls.length = 0;
  const summary = await api.space(h.store, idx, api.defaults, h.ledger);
  assert.equal(summary.unfinished, 0);
  const pageReads = h.store.calls.filter(
    ([op, k]) => op === "get" && k === "pages",
  );
  assert.equal(pageReads.length, new Set(refs).size);
  assert(pageReads.length < refs.length);
  await h.edit("note/0001.md", "changed again");
  await h.run();
  const bad = h.store.data.pages.get(first.contents.pages.at(-1));
  new Uint8Array(bad)[1] ^= 1;
  await assert.rejects(h.point(start + 3 * day), /校验/);
  await assert.rejects(
    api.space(h.store, await h.open(), api.defaults, h.ledger),
    /校验/,
  );
  assert.equal(h.store.data.checkpoint.size, 3);
});

test("space does not report a new concurrent point as unreferenced even if the journal is unchanged", async () => {
  const h = await make();
  await h.run();
  const idx = await h.open(),
    list = h.store.list;
  let changed = false;
  h.store.list = async (k) => {
    if (!changed && k === "objects") {
      changed = true;
      await h.point();
    }
    return list(k);
  };
  await assert.rejects(api.space(h.store, idx, api.defaults), /恢复点.*变化/);
  const p = (await h.list()).active[0];
  assert.equal((await api.pointFiles(h.store, idx, p)).length, 1);
  const x = await api.space(h.store, idx, api.defaults);
  assert.equal(x.points, 1);
  assert.equal(x.unfinished, 0);
});
test("space protects the entire unresolved branch ancestry and blocks short retained objects", async () => {
  const h = await make();
  await h.run();
  const idx = await h.open();
  const parent = idx.heads.get("a.md")[0];
  let wake,
    count = 0;
  const barrier = new Promise((resolve) => {
    wake = resolve;
  });
  const g = {
    ...guard(),
    async check() {
      if (++count === 2) wake();
      await barrier;
    },
  };
  const fork = async (text) => {
    const id = await api.putChecked(h.store, "objects", api.utf8(text).buffer);
    return api.publish(
      h.store,
      idx,
      api.uuid(),
      [
        {
          path: "a.md",
          parents: [parent.version],
          content: {
            size: text.length,
            hash: id,
            parts: [[id, 0, text.length]],
          },
        },
      ],
      g,
    );
  };
  await Promise.all([fork("x"), fork("y")]);
  const split = await h.open();
  assert.equal(split.heads.get("a.md").length, 2);
  const check = () =>
    api.space(h.store, split, api.defaults, h.ledger, Date.now() + 100 * day);
  const x = await check();
  assert.equal(x.extra, 0);
  assert.equal(x.retained, 1);
  h.store.data.objects.set(parent.content.hash, new ArrayBuffer(0));
  await assert.rejects(check(), /正文不完整/);
});

test("automatic point preflight reuses only verified unchanged roots, never publication checks", async () => {
  const h = await make();
  await h.run();
  const cache = new api.Cache();
  const p = await h.point(start, true);
  const run = async (t) =>
    api.point(
      h.store,
      await h.open(),
      h.state,
      h.ledger,
      h.local,
      h.deletes,
      guard(),
      true,
      false,
      t,
      cache,
    );
  await run(start + 1);
  assert.equal(cache.snapshot(h.store.id).length, 0);
  const mark = h.store.calls.length;
  await run(start + 2);
  const checkpointCalls = () =>
    h.store.calls
      .slice(mark)
      .filter((c) => c[1] === "checkpoint")
      .map((c) => c[0]);
  assert.deepEqual(checkpointCalls(), ["list"]);
  await h.edit("a.md", "2");
  await h.run();
  assert(await run(start + day));
  assert(checkpointCalls().filter((t) => t === "get").length >= 3);
  h.store.data.checkpoint.set(p.id, new ArrayBuffer(21));
  await assert.rejects(run(start + day + 1), /未通过校验/);
  h.store.data.checkpoint.delete(p.id);
  await assert.rejects(run(start + day + 2), /缺少已确认恢复点/);
});

async function writeVersion(h, path, text, at) {
  const idx = await h.open();
  let content = null;
  if (text !== null) {
    const bytes = api.utf8(text).buffer;
    const hash = await api.putChecked(h.store, "objects", bytes);
    content = {
      hash,
      size: bytes.byteLength,
      parts: [[hash, 0, bytes.byteLength]],
    };
  }
  const parents = (idx.heads.get(path) ?? []).map((v) => v.version);
  return api.publish(
    h.store,
    idx,
    h.state.device,
    [{ path, parents, content }],
    guard(),
    undefined,
    undefined,
    at,
  );
}

async function pastFile(
  path = "note.md",
  value = "old",
  point = false,
  clock = start,
) {
  const h = await make({});
  const put = async (text, n) => {
    const bytes = api.utf8(text).buffer;
    const content = {
      size: bytes.byteLength,
      hash: await api.digest(bytes),
      parts: [],
    };
    for await (const b of api.split(bytes)) {
      const id = await api.putChecked(h.store, "objects", b);
      content.parts.push([id, 0, b.byteLength]);
    }
    const idx = await h.open();
    await api.publish(
      h.store,
      idx,
      h.state.device,
      [
        {
          path,
          parents: (idx.heads.get(path) ?? []).map((v) => v.version),
          content,
        },
      ],
      guard(),
      undefined,
      undefined,
      clock + day * n,
    );
    return content;
  };
  const first = await put(value, 0);
  if (point) {
    await h.run("download");
    assert(await h.point(start));
  }
  await put("second", 1);
  await put("latest", 2);
  return { h, first, path, value };
}

for (const task of ["sync", "upload"]) {
  test(
    "a retired attachment is republished away from its old address: " + task,
    async () => {
      const { h, first, path, value } = await pastFile("icon.svg", "icon-00");
      const old = first.parts[0][0];
      assert(h.store.data.objects.delete(old));
      const y = await harness(
        api,
        {},
        task === "sync" ? "sync" : "oneway",
        h.store,
      );
      await y.run(task === "sync" ? "sync" : "download");
      await y.edit(path, value);
      assert.equal((await y.run(task, { origin: "automatic" })).stats.up, 1);
      const c = (await y.open()).heads.get(path)[0].content;
      assert(c.parts.every(([id]) => id !== old));
      h.store.data.objects.delete(old);
      await api.verifyAll(y.store, c);
      const z = await make({}, "sync", h.store);
      await z.run();
      assert.equal(z.get(path), value);
      assert.equal((await y.run(task)).stats.up, 0);
      assert(await z.point());
    },
  );
}
test("a protected missing original is not a normal retirement", async () => {
  for (const protection of ["point", "custom", "device", "recent"]) {
    const { h, path, value, first } = await pastFile(
      "note.md",
      "old",
      protection === "point",
      protection === "recent" ? Date.now() - 4 * day : start,
    );
    const y = await make({}, "sync", h.store);
    await y.run();
    if (protection === "device") y.ledger.held.add(path);
    if (protection === "custom")
      y.local.limits = { ...api.defaults, days: 100000 };
    if (protection === "recent") {
      await y.edit(path, "second");
      h.store.data.objects.delete(api.hashText("second"));
    } else {
      if (protection === "device")
        await y.v.createBinary("another.md", api.utf8(value).buffer);
      else await y.edit(path, value);
      h.store.data.objects.delete(first.parts[0][0]);
    }
    const image = structuredClone(h.store.data);
    await assert.rejects(y.run());
    assert.deepEqual(h.store.data, image);
    assert.equal(y.ledger.base.get(path).hash, api.hashText("latest"));
  }
});

for (const mode of ["oneway", "sync"])
  test(
    "incremental safety: truncated packed predecessor never advances " + mode,
    async () => {
      const h = await make(
        { "a.md": "before", "b.md": "middle", "c.md": "after" },
        mode,
      );
      await h.run();
      const idx = await h.open();
      const [id, offset, length] = idx.heads.get("b.md")[0].content.parts[0];
      assert(offset > 0);
      const old = h.store.data.objects.get(id);
      h.store.data.objects.set(id, old.slice(0, offset + length - 1));
      await h.edit("b.md", "edited");
      h.store.calls.length = 0;
      await assert.rejects(h.run(), /原版本不完整/);
      assert(!h.store.calls.some(([op]) => op === "put"));
      assert.equal(h.get("b.md"), "edited");
      assert.equal(
        h.ledger.base.get("b.md").version,
        idx.heads.get("b.md")[0].version,
      );
      h.store.data.objects.set(id, old);
      const writes = await h.run();
      assert.equal(writes.stats.up, 1);
      assert.equal(writes.stats.removed, 0);
      assert.equal(writes.stats.pending, 0);
    },
  );

test("whole chunks and a short tail: expired addresses are never reissued, even if present", async () => {
  const original = "X".repeat(api.MAX) + "Y".repeat(api.MAX) + "end";
  const { h, path, first } = await pastFile("clip.bin", original);
  const [gone, stable, tail] = first.parts.map(([k]) => k);
  h.store.data.objects.delete(gone);
  h.store.data.objects.delete(tail);
  const b = await make({}, "sync", h.store);
  await b.run();
  await b.edit(path, original);
  h.store.calls.length = 0;
  const put = h.store.put;
  let pending;
  h.store.put = async (k, i, bytes) => {
    if (k === "journal") throw Error("commit stopped");
    return put(k, i, bytes);
  };
  await assert.rejects(
    b.run("sync", {
      remember: (_k, _i, data) => {
        pending = data;
      },
    }),
    /commit stopped/,
  );
  h.store.put = put;
  assert(pending);
  const size = h.store.data.objects.size;
  const entries = await api.pendingRows(h.store, pending, b.state.device);
  const out = await b.run("sync", {
    receipt: entries.paths,
    retry: () => pending,
  });
  assert.equal(out.stats.up, 1);
  assert.equal(h.store.data.objects.size, size);
  assert(
    !h.store.calls.some(
      ([op, k, id]) =>
        op === "put" && k === "objects" && [tail, stable].includes(id),
    ),
  );
  assert(
    !h.store.calls.some(
      ([op, k, id]) => k === "objects" && [gone, stable, tail].includes(id),
    ),
  );
  const now = (await b.open()).heads.get(path)[0].content;
  assert(now.parts.every(([id]) => ![gone, stable, tail].includes(id)));
  const lengths = [];
  for await (const chunk of api.receive(h.store, now))
    lengths.push(chunk.byteLength);
  assert.deepEqual(lengths, [api.MAX, api.MAX, 3]);
  await api.verifyAll(h.store, now);
  const c = await make({}, "sync", h.store);
  await c.run();
  assert.equal(c.get(path), original);
  const point = await c.point();
  const fresh = await make({}, "oneway", h.store);
  const restored = await api.restore(
    fresh.local,
    h.store,
    { vault: h.store.id },
    point,
  );
  assert.equal(api.hashText(fresh.get(restored + "/" + path)), first.hash);
  await c.v.createBinary("copy.bin", api.utf8(original).buffer);
  h.store.calls.length = 0;
  await c.run();
  assert(!h.store.calls.some(([op, k]) => op === "put" && k === "objects"));
  assert.deepEqual(
    (await c.open()).heads.get("copy.bin")[0].content.parts,
    now.parts,
  );
});
test("do not reinterpret a failed, unstable or corrupt historical read as retirement", async () => {
  for (const fault of [
    "download",
    "probe",
    "metadata",
    "changes",
    "point",
    "corruption",
    "wrong-id",
  ]) {
    const { h, first, path, value } = await pastFile(
      "note.md",
      "old",
      false,
      ["point", "changes"].includes(fault) ? start : Date.now() - 3 * day,
    );
    const id = first.parts[0][0],
      b = await make({}, "sync", h.store);
    await b.run();
    await b.edit(path, value);
    const idx = await b.open();
    const raw = h.store.get;
    if (fault === "corruption")
      new Uint8Array(h.store.data.objects.get(id))[0] ^= 1;
    else if (fault === "download" || fault === "wrong-id") {
      h.store.get = async (k, i, ...args) => {
        if (i === id)
          throw fault === "download"
            ? Error("missing")
            : new api.MissingObject(api.hashText("another"));
        return raw(k, i, ...args);
      };
    } else {
      h.store.data.objects.delete(id);
      if (fault === "probe")
        h.store.hasObject = async () => {
          throw new Error("offline");
        };
      if (fault === "metadata") h.store.hasObject = async () => true;
      if (fault === "changes") {
        const list = h.store.list;
        let first = true;
        h.store.list = async (kind) => {
          if (!first || kind !== "checkpoint") return list(kind);
          first = false;
          await api.publish(
            h.store,
            idx,
            api.uuid(),
            [],
            guard(),
            null,
            "Renamed",
          );
          return list(kind);
        };
      }
      if (fault === "point") {
        const list = h.store.list;
        let n = 0;
        h.store.list = async (k) => {
          const rows = await list(k);
          if (k === "checkpoint" && ++n === 2) rows.set(id, 1);
          return rows;
        };
      }
    }
    const count = h.store.data.journal.size;
    await assert.rejects(b.run());
    assert.equal(b.get(path), value);
    assert.equal(b.ledger.base.get(path).hash, api.hashText("latest"));
    assert.equal(
      h.store.data.journal.size,
      count + (fault === "changes" ? 1 : 0),
    );
  }
});

test("one live slice holds the entire pack; an expired neighbor cannot mask damage", async () => {
  const h = await make({});
  const a = "note.md",
    b = "other.md";
  const bytes = api.utf8("oldnew").buffer;
  const id = await api.putChecked(h.store, "objects", bytes);
  await api.publish(
    h.store,
    await h.open(),
    h.state.device,
    [a, b].map((path, i) => ({
      path,
      parents: [],
      content: {
        hash: api.hashText(i ? "new" : "old"),
        size: 3,
        parts: [[id, 3 * i, 3]],
      },
    })),
    guard(),
    undefined,
    undefined,
    start,
  );
  await writeVersion(h, a, "second", start + day);
  await writeVersion(h, a, "latest", start + 2 * day);
  const y = await make({}, "sync", h.store);
  await y.run();
  await y.edit(a, "old");
  h.store.data.objects.delete(id);
  const saved = structuredClone(h.store.data);
  await assert.rejects(y.run(), api.MissingObject);
  assert.deepEqual(h.store.data, saved);
  assert.equal(y.get(a), "old");
  assert.equal(y.get(b), "new");
  assert.equal(y.ledger.base.get(a).hash, api.hashText("latest"));
});

test("a receipt cannot silently change layout if the old slice disappears", async () => {
  const { h, first, path, value } = await pastFile();
  const b = await make({}, "sync", h.store);
  await b.run();
  await b.edit(path, value);
  const put = h.store.put;
  let pending;
  h.store.put = async (k, ...args) => {
    if (k === "journal") throw Error("journal offline");
    return put(k, ...args);
  };
  await assert.rejects(
    b.run("sync", {
      remember: (_k, _i, data) => {
        pending = data;
      },
    }),
    /journal offline/,
  );
  h.store.put = put;
  const receipt = (await api.pendingRows(h.store, pending, b.state.device))
    .paths;
  const actual = receipt.get(path).content.parts[0][0];
  assert.notEqual(actual, first.parts[0][0]);
  assert(h.store.data.objects.delete(actual));
  const snap = structuredClone(h.store.data);
  await assert.rejects(
    b.run("sync", { receipt, retry: () => pending }),
    api.MissingObject,
  );
  assert.deepEqual(h.store.data, snap);
  assert.equal(b.ledger.base.get(path).hash, api.hashText("latest"));
});

test("reuse verified live data, bypass expired duplicates and reject damaged retained history", async () => {
  for (const scenario of ["live", "historical", "damaged"]) {
    const h = await make({});
    const first = await writeVersion(h, "x.md", "same", start);
    const put = async (text, at) => {
      const id = await api.putChecked(
        h.store,
        "objects",
        api.utf8(".." + text + "..").buffer,
      );
      const content = {
        size: text.length,
        hash: api.hashText(text),
        parts: [[id, 2, text.length]],
      };
      await api.publish(
        h.store,
        await h.open(),
        h.state.device,
        [{ path: "y.md", parents: [], content }],
        guard(),
        undefined,
        undefined,
        at,
      );
      return id;
    };
    const absent = await put("same", start + day);
    for (const path of scenario === "live" ? ["y.md"] : ["x.md", "y.md"]) {
      await writeVersion(h, path, "middle", start + day * 2);
      await writeVersion(h, path, "latest", start + day * 3);
    }
    const phone = await harness(api, {}, "sync", h.store);
    await phone.run();
    const entry = first.next.heads.get("x.md")[0].content;
    if (scenario === "damaged")
      phone.local.limits = { ...api.defaults, days: 100000 };
    if (scenario === "damaged")
      new Uint8Array(h.store.data.objects.get(entry.parts[0][0]))[0] ^= 1;
    if (scenario !== "damaged") h.store.data.objects.delete(absent);
    else new Uint8Array(h.store.data.objects.get(absent))[2] ^= 1;
    await phone.v.createBinary("z.md", api.utf8("same").buffer);
    h.store.calls.length = 0;
    if (scenario === "damaged") {
      await assert.rejects(phone.run(), /校验/);
      assert.equal((await phone.open()).heads.get("z.md"), undefined);
    } else {
      assert.equal((await phone.run()).stats.up, 1);
      const actual = (await phone.open()).heads.get("z.md")[0].content;
      if (scenario === "historical") {
        assert(![absent, entry.parts[0][0]].includes(actual.parts[0][0]));
        assert(
          !h.store.calls.some(
            ([op, k, id]) =>
              k === "objects" && [absent, entry.parts[0][0]].includes(id),
          ),
        );
        await api.verifyAll(h.store, actual);
        continue;
      }
      assert.deepEqual(actual, entry);
    }
    assert(!h.store.calls.some(([op, k]) => op === "put" && k === "objects"));
  }
});
test("retirement recheck includes a concurrent point published while the journal page is written", async () => {
  const { h, first, path, value } = await pastFile();
  const id = first.parts[0][0],
    b = await make({}, "sync", h.store);
  await b.run();
  await b.edit(path, value);
  h.store.data.objects.delete(id);
  const original = h.store.put,
    count = h.store.data.journal.size;
  let published = false;
  h.store.put = async (k, key, v) => {
    await original(k, key, v);
    if (k === "pages" && !published) {
      published = true;
      const c = await make({}, "sync", h.store);
      await c.run();
      assert(await c.point());
    }
  };
  await assert.rejects(b.run(), /恢复点/);
  assert.equal(published, true);
  assert.equal(h.store.data.journal.size, count);
  assert.equal(b.ledger.base.get(path).hash, api.hashText("latest"));
  const size = h.store.data.objects.size;
  assert.equal((await b.run()).stats.up, 1);
  assert.equal(h.store.data.objects.size, size);
});
test("a missing replacement or lost write response cannot advance the baseline or create a second object", async () => {
  for (const fault of ["late loss", "lost response", "low space"]) {
    const { h, first, path, value } = await pastFile();
    const b = await make({}, "sync", h.store);
    await b.run();
    await b.edit(path, value);
    h.store.data.objects.delete(first.parts[0][0]);
    const prior = h.store.data.objects.size,
      count = h.store.data.journal.size;
    const put = h.store.put,
      available = h.store.available;
    let address;
    if (fault === "low space") h.store.available = async () => 0;
    h.store.put = async (k, id, data) => {
      await put(k, id, data);
      if (k === "objects") {
        address = id;
        if (fault === "lost response")
          throw new api.TransmissionFailure("offline");
      }
      if (k === "pages" && fault === "late loss")
        h.store.data.objects.delete(address);
    };
    await assert.rejects(b.run());
    assert.equal(h.store.data.journal.size, count);
    assert.equal(
      h.store.data.objects.size,
      prior + (fault === "lost response" ? 1 : 0),
    );
    assert.equal(b.ledger.base.get(path).hash, api.hashText("latest"));
    h.store.put = put;
    h.store.available = available;
    assert.equal((await b.run()).stats.up, 1);
    assert.equal(h.store.data.objects.size, prior + 1);
    const c = (await b.open()).heads.get(path)[0].content;
    if (address) assert.equal(c.parts[0][0], address);
    await api.verifyAll(h.store, c);
  }
});
test("reuse of an offset attachment reads only its verified part, never the surrounding bytes", async () => {
  for (const pad of ["", "prefix"]) {
    const h = await make({});
    const src = "v".repeat(135000),
      hash = api.hashText(src);
    const id = await api.putChecked(
      h.store,
      "objects",
      api.utf8(pad + src + "other").buffer,
    );
    const content = {
      hash,
      size: src.length,
      parts: [[id, pad.length, src.length]],
    };
    await api.publish(
      h.store,
      await h.open(),
      h.state.device,
      [{ path: "a.bin", parents: [], content }],
      guard(),
    );
    const phone = await harness(api, {}, "sync", h.store);
    await phone.run();
    await phone.v.createBinary("b.bin", api.utf8(src).buffer);
    h.store.calls.length = 0;
    await phone.run();
    assert.deepEqual(
      h.store.calls.filter(([op, k]) => op === "get" && k === "objects"),
      [["get", "objects", id, { start: pad.length, length: src.length }]],
    );
    assert.deepEqual(
      (await phone.open()).heads.get("b.bin")[0].content,
      content,
    );
  }
});
test("a lost receipt preserves distinct layouts for paths with identical bytes", async () => {
  const h = await make({}),
    raw = "payload",
    hash = api.hashText(raw),
    paths = ["a.md", "b.md"];
  const b = await make({}, "sync", h.store);
  const records = [];
  for (const [idx, path] of paths.entries()) {
    const id = await api.putChecked(
      h.store,
      "objects",
      api.utf8(".".repeat(idx) + raw).buffer,
    );
    records.push({
      path,
      parents: [],
      content: { hash, size: raw.length, parts: [[id, idx, raw.length]] },
    });
    await b.v.createBinary(path, api.utf8(raw).buffer);
  }
  const g = guard();
  let receipt;
  g.remember = (_k, _id, text) => {
    receipt = text;
    throw Error("before publish");
  };
  await assert.rejects(
    api.publish(h.store, await h.open(), b.state.device, records, g),
    /before publish/,
  );
  h.store.calls.length = 0;
  const saved = (await api.pendingRows(h.store, receipt, b.state.device)).paths;
  const out = await b.run("sync", { receipt: saved, retry: () => receipt });
  assert.equal(out.stats.up, 2);
  assert(h.store.data.journal.has(api.hashText(receipt)));
  assert(!h.store.calls.some(([op, k]) => op === "put" && k !== "journal"));
  const idx = await b.open();
  for (const row of records)
    assert.deepEqual(idx.heads.get(row.path)[0].content, row.content);
});
test("an outstanding receipt cannot write new objects or index pages for a changed plan", async () => {
  for (const change of [
    "new",
    "subset",
    "empty",
    "missing page",
    "changed page",
    "different parents",
  ]) {
    const h = await make({ "a.md": "first", "b.md": "next" }, "sync");
    let pending;
    const put = h.store.put;
    h.store.put = async (k, ...args) => {
      if (k === "journal") throw Error("ack unavailable");
      return put(k, ...args);
    };
    await assert.rejects(
      h.run("sync", {
        remember: (_k, _id, text) => {
          pending = text;
        },
      }),
      /ack unavailable/,
    );
    h.store.put = put;
    const receipt = (await api.pendingRows(h.store, pending, h.state.device))
      .paths;
    const key = JSON.parse(pending).batch.pages[0];
    if (change === "missing page") h.store.data.pages.delete(key);
    if (change === "changed page")
      new Uint8Array(h.store.data.pages.get(key))[0] ^= 1;
    if (change === "different parents") {
      const rows = [...receipt.values()];
      rows[0].parents.push(api.hashText("another"));
      const batch = await api.pages(h.store, rows);
      pending = JSON.stringify({ ...JSON.parse(pending), batch });
    }
    const saved = structuredClone(h.store.data);
    if (change === "new")
      await h.v.createBinary("c.md", api.utf8("added").buffer);
    if (change === "empty") await h.v.createBinary("c.md", api.utf8("").buffer);
    if (change === "subset") await h.remove("a.md", false);
    h.store.calls.length = 0;
    await assert.rejects(
      h.run("sync", { receipt, retry: () => pending }),
      /原提交|missing|校验/,
    );
    assert(!h.store.calls.some(([op]) => op === "put"), change);
    assert.equal(h.store.data.pages.size, saved.pages.size, change);
    assert.deepEqual(h.store.data, saved);
  }
});
test("storage respects replacement time, custom limits, deletion after recreation, and device protection", async () => {
  const h = await make({});
  const put = (path, text, n) => writeVersion(h, path, text, start + n * day);
  await put("n.md", "A", 0);
  await put("n.md", "AA", 4);
  await put("n.md", "AAA", 6);
  await put("x.svg", "BBBB", 0);
  await put("x.svg", "BB", 3);
  await put("x.svg", "BBB", 5);
  await put("gone.svg", "CCCCCCCC", 0);
  await put("gone.svg", null, 7);
  await put("gone.svg", "C", 10);
  await put("skew.md", "DDDDDDDDDDDDDDDD", 3);
  await put("skew.md", "DD", 1);
  await put("skew.md", "DDD", 2);
  const idx = await h.open();
  const check = (n, limits = api.defaults, offset = 0) =>
    api.space(h.store, idx, limits, h.ledger, start + n * day + offset);
  assert.equal((await check(17, undefined, -1)).extra, 0);
  assert.equal((await check(17)).extra, 4);
  assert.equal((await check(19, undefined, -1)).extra, 4);
  assert.equal((await check(19)).extra, 6);
  assert.equal((await check(34, undefined, -1)).extra, 8);
  assert.equal((await check(34)).extra, 9);
  assert.equal((await check(37, undefined, -1)).extra, 11);
  const gone = await check(37);
  assert.equal(gone.extra, 19);
  assert.equal(gone.expiredCount, 6);
  assert.equal(gone.physical, false);
  assert.equal(
    (await check(37, { ...api.defaults, days: 90, attachmentDays: 60 })).extra,
    0,
  );
  const base = idx.history.get("n.md")[0];
  h.ledger.base.set("n.md", { version: base.version, hash: base.content.hash });
  h.ledger.held.add("x.svg");
  const protectedSpace = await check(150);
  assert.equal(protectedSpace.extra, 12);
  assert.equal(protectedSpace.expiredCount, 3);
  assert.equal(protectedSpace.unfinished, 0);
  assert.equal(protectedSpace.retained, gone.retained + 7);
  await api.verifyAll(h.store, idx.history.get("gone.svg")[0].content);
});
test("space never makes a shared or uncommitted object eligible, and rechecks a late journal", async () => {
  const h = await make({ "a.md": "a", "b.md": "b" });
  await h.run();
  const packed = (await h.open()).heads.get("b.md")[0].content;
  for (const text of ["c", "d"]) {
    await h.edit("a.md", text);
    await h.run();
  }
  const check = async () =>
    api.space(
      h.store,
      await h.open(),
      api.defaults,
      h.ledger,
      Date.now() + 100 * day,
    );
  assert.equal((await check()).extra, 1);
  assert.equal((await check()).current, 3);
  const pending = await api.putChecked(
    h.store,
    "objects",
    api.utf8("unpublished").buffer,
  );
  const before = await check();
  assert.deepEqual(
    [before.orphanCount, before.unfinished, before.expiredCount],
    [1, 11, 1],
  );
  const list = h.store.list;
  let n = 0;
  h.store.list = async (kind) => {
    if (kind === "checkpoint" && ++n === 2)
      await writeVersion(h, "c.md", "unpublished", Date.now());
    return list(kind);
  };
  await assert.rejects(check(), /其他设备/);
  h.store.list = list;
  const after = await check();
  assert.equal(after.unfinished, 0);
  assert.equal(after.extra, 1);
  assert(h.store.data.objects.has(pending));
  await api.verifyAll(h.store, packed);
});

test("editing while point bodies are checked cannot leave an avoidable page; final checks still compare bytes", async () => {
  for (const phase of ["body", "page"]) {
    const h = await make({ "a.md": "old" });
    await h.run();
    const before = h.store.data.pages.size;
    const get = h.store.get;
    let edited = false;
    h.store.get = async (k, ...args) => {
      const bytes = await get(k, ...args);
      if (
        !edited &&
        ((phase === "body" && k === "objects") ||
          (phase === "page" &&
            k === "pages" &&
            h.store.data.pages.size > before))
      ) {
        edited = true;
        await h.edit("a.md", phase === "body" ? "longer" : "new");
      }
      return bytes;
    };
    await assert.rejects(h.point());
    assert(edited);
    if (phase === "body") assert.equal(h.store.data.pages.size, before);
    assert.equal(h.store.data.checkpoint.size, 0);
    h.store.get = get;
    await h.run();
    assert(await h.point());
  }
});
