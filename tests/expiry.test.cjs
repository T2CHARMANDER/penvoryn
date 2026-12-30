const { test } = require("node:test");
const assert = require("node:assert/strict");
const { load, harness, guard } = require("./core-host.cjs");
const { fake, vault } = require("./fake.cjs");
const desktop = require("./desktop-host.cjs");
const a = load([
  "core",
  "state",
  "ledger",
  "protocol",
  "local",
  "blocks",
  "history",
  "points",
  "catalog",
  "transfer",
  "baidu/auth",
  "baidu/drive",
]);
const day = 86400000;
const epoch = Math.floor(Date.now() / 1000) * 1000 - 80 * day;
const noop = () => {};
const operations = (api) =>
  api.calls.filter(
    (r) => new URL(r.url).searchParams.get("method") === "filemanager",
  );
function remote(api, send = api.send) {
  return new a.Drive(new a.Http(send, noop), {
    root: api.root,
    id: a.uuid(),
    access: "fake-access",
    name: "Test",
  });
}
async function setup(managed = true) {
  const api = fake(),
    d = remote(api),
    s = await d.prepare(a.uuid());
  if (!managed) delete s.fence;
  const first = await a.publish(
    s,
    undefined,
    d.id,
    [],
    guard(),
    null,
    "Example",
    epoch,
  );
  assert.equal(first.next.managed, managed);
  const open = () => a.openIndex(d.store(s.id));
  const write = async (path, text, n = 0, store = s, idx) => {
    idx ??= await open();
    api.now = epoch + n * day;
    const parents = (idx.heads.get(path) ?? []).map((row) => row.version);
    let content = null;
    if (text !== null) {
      const bytes = a.utf8(text).buffer;
      const id = await a.putChecked(store, "objects", bytes);
      content = {
        size: bytes.byteLength,
        hash: id,
        parts: [[id, 0, bytes.byteLength]],
      };
    }
    const result = (
      await a.publish(
        store,
        idx,
        d.id,
        [{ path, content, parents }],
        guard(),
        undefined,
        undefined,
        epoch + n * day,
      )
    ).next;
    api.now = undefined;
    return result;
  };
  const get = (text) =>
    [...api.nodes.keys()].find((k) =>
      k.endsWith("/" + a.hashText(text) + ".bin"),
    );
  const clean = async (
    n = 70,
    l = a.emptyLedger(),
    store = d.store(s.id),
    idx,
    limits = a.defaults,
    check = noop,
  ) => {
    api.offset = Math.max(0, epoch + (n + 1) * day - Date.now());
    return a.reclaim(
      store,
      idx ?? (await a.openIndex(store)),
      d.id,
      limits,
      l,
      check,
      epoch + n * day,
    );
  };
  const peer = async () => {
    const v = vault({});
    global.window = { require: desktop(v) };
    const h = await harness(a, {}, "sync", d.store(s.id), true, v);
    delete global.window;
    h.state.verifyFull = true;
    await h.run();
    return h;
  };
  const point = async (n = 0) => {
    const h = await peer();
    return a.point(
      h.store,
      await h.open(),
      h.state,
      h.ledger,
      h.local,
      h.deletes,
      guard(),
      false,
      false,
      epoch + n * day,
    );
  };
  return { api, d, s, open, write, get, clean, peer, point };
}
async function pair(managed = true) {
  const t = await setup(managed);
  await t.write("a.md", "old");
  await t.write("a.md", "new", 1);
  return t;
}
for (const [name, duration, remove] of [
  ["a.md", 30, false],
  ["a.png", 14, false],
  ["a.png", 30, true],
  ["a.md", 30, true],
]) {
  test(
    "expiry starts at the successor, no two-version floor: " +
      [name, duration, remove],
    async () => {
      const t = await setup();
      await t.write(name, "original");
      const at = 8 + duration;
      await t.write(name, remove ? null : "changed", 8);
      assert.equal((await t.clean(at - 1 / day)).removed, 0);
      assert(t.get("original"));
      assert.equal(operations(t.api).length, 0);
      const { index, removed } = await t.clean(at);
      assert.equal(removed, 1);
      assert(!t.get("original"));
      assert.equal(index.history.get(name).length, 1);
      const h = await t.peer();
      assert.equal(h.get(name), remove ? "" : "changed");
      assert.equal((await t.clean(75)).removed, 0);
      assert.equal(operations(t.api).length, 1);
    },
  );
}
for (const managed of [true, false])
  test(
    "reissuing a full block never revives the old location: " + managed,
    async () => {
      const t = await setup(managed);
      const big = "x".repeat(4 * 1024 * 1024);
      await t.write("large.txt", big);
      await t.write("large.txt", "now", 1);
      const h = await t.peer();
      await h.edit("large.txt", big);
      if (!managed) {
        await assert.rejects(h.run(), /旧协议/);
        assert.equal((await t.peer()).get("large.txt"), "now");
        assert(t.get(big));
        return;
      }
      assert.equal((await t.clean()).removed, 1);
      const outcome = await h.run();
      assert.equal(outcome.stats.up, 1);
      assert.equal(t.get(big), undefined);
      assert.equal((await t.peer()).get("large.txt"), big);
    },
  );

test("a deletion needs a matching verified retirement for this vault and namespace", async () => {
  const t = await pair(),
    idx = await t.open(),
    key = a.hashText("new");
  for (const kind of ["objects", "pages", "journal"])
    await assert.rejects(t.s.fence.remove(key, kind));
  await assert.rejects(t.s.fence.verify(idx.decisions, [key], []));
  assert.equal(operations(t.api).length, 0);
  assert(t.get("new"));
});
for (const fault of ["missing", "corrupt"])
  test("invalid decision chain prevents any removal: " + fault, async () => {
    const t = await pair();
    const k = [...t.api.nodes.keys()].find(
      (path) => path.includes("/sequence/") && path.endsWith(".json"),
    );
    const row = t.api.nodes.get(k),
      original = structuredClone(row);
    if (fault === "missing") t.api.nodes.delete(k);
    else new Uint8Array(row.data)[135] ^= 2;
    await assert.rejects(t.clean());
    assert.equal(operations(t.api).length, 0);
    assert(t.get("old"));
    assert.equal((await t.open()).retired.size, 0);
    t.api.nodes.set(k, original);
    assert.equal((await t.clean()).removed, 1);
    assert(t.get("new"));
  });
test("delayed retry revalidates longer protection, conflict and the time of replacement", async () => {
  const t = await pair();
  const st = t.d.store(t.s.id);
  st.fence.remove = async () => {
    throw Error("offline");
  };
  await assert.rejects(t.clean(55, undefined, st), /offline/);
  const index = await t.open();
  assert(index.retired.has(a.hashText("old")));
  assert.equal(
    (
      await t.clean(60, undefined, undefined, index, {
        ...a.defaults,
        days: 90,
      })
    ).removed,
    0,
  );
  const ledger = a.emptyLedger();
  ledger.held.add("a.md");
  assert.equal((await t.clean(72, ledger)).removed, 0);
  assert.equal((await t.clean(24)).removed, 0);
  assert(t.get("old"));
  assert.equal(operations(t.api).length, 0);
  assert.equal((await t.clean(71)).removed, 1);
  const after = await t.open();
  assert.equal(
    (await a.space(t.s, after, { ...a.defaults, days: 90 })).orphanCount,
    0,
  );
  assert(t.get("new"));
});
for (const previous of ["ours", "unknown", "shared", "uncertain"]) {
  test(
    "an abandoned upload is retired only with positive creation evidence: " +
      previous,
    async () => {
      const t = await setup();
      const path = "abandoned.md";
      if (previous === "unknown")
        await a.putChecked(t.s, "objects", a.utf8("unused").buffer);
      const h = await harness(
        a,
        { [path]: "unused" },
        "sync",
        t.d.store(t.s.id),
      );
      const drafts = new a.DraftSlices(),
        put = h.store.put;
      h.store.put = async (k, id, data) => {
        await put(k, id, data);
        if (k === "objects") {
          await h.edit(path, "replacement");
          if (previous === "uncertain") throw new a.TransmissionFailure("lost");
        }
      };
      await assert.rejects(h.run("sync", { drafts }));
      h.store.put = put;
      assert(t.get("unused"));
      assert.equal((await t.clean()).removed, 0);
      if (previous === "shared") await t.write("another.md", "unused");
      await h.run("sync", { drafts });
      const idx = await t.open();
      assert.equal(idx.discarded.size, previous === "ours" ? 1 : 0);
      const result = await t.clean();
      assert.equal(result.removed, previous === "ours" ? 1 : 0);
      assert.equal(!!t.get("unused"), previous !== "ours");
      const peer = await t.peer();
      assert.equal(peer.get(path), "replacement");
      if (previous === "shared") assert.equal(peer.get("another.md"), "unused");
      await peer.edit(path, "unused");
      await peer.run();
      const file = (await t.open()).heads.get(path)[0];
      if (previous === "ours")
        assert.notEqual(file.content.parts[0][0], a.hashText("unused"));
      assert.equal((await t.peer()).get(path), "unused");
    },
  );
}
for (const fault of ["local-fast", "no-date", "no-mtime", "published-late"]) {
  test("device time cannot shorten retention: " + fault, async () => {
    const t = await pair();
    const s = remote(t.api, async (req) => {
      const reply = await t.api.send(req);
      if (new URL(req.url).searchParams.get("method") === "list") {
        if (fault === "local-fast")
          reply.headers.date = new Date(epoch + 10 * day).toUTCString();
        if (fault === "no-date") delete reply.headers;
        if (fault === "no-mtime" || fault === "published-late")
          for (const entry of reply.json.list ?? [])
            entry.server_mtime =
              fault === "no-mtime" ? undefined : Math.floor(Date.now() / 1000);
      }
      return reply;
    }).store(t.s.id);
    const receipt = await t.clean(72, undefined, s);
    assert.equal(receipt.removed, 0);
    assert.equal(operations(t.api).length, 0);
    assert(t.get("old"));
  });
}
test("after verified retirement the same session makes no full body listing on an empty check", async () => {
  const t = await pair(),
    cache = new Set();
  for (const n of [0, 1]) {
    const s = t.d.store(t.s.id);
    const idx = await a.openIndex(s);
    t.api.calls.length = 0;
    const outcome = await a.reclaim(
      s,
      idx,
      t.d.id,
      a.defaults,
      a.emptyLedger(),
      noop,
      Date.now(),
      cache,
    );
    assert.equal(outcome.removed, 1 - n);
    if (n) assert.equal(t.api.calls.length, 0);
  }
});

test("a restore in progress pins the oldest point across a rotation, then releases its bytes", async () => {
  const t = await setup();
  let p;
  for (let n = 0; n < 10; n++) {
    await t.write("a.md", "copy" + n, n);
    const row = await t.point(n);
    if (n === 0) p = row;
  }
  const h = await t.peer(),
    store = h.store;
  const ready = Promise.withResolvers(),
    resume = Promise.withResolvers();
  const read = store.get;
  store.get = async (k, id, ...args) => {
    if (k === "objects" && id === a.hashText("copy0")) {
      ready.resolve();
      await resume.promise;
    }
    return read(k, id, ...args);
  };
  const active = a.restore(h.local, store, await h.open(), p);
  await ready.promise;
  try {
    assert.equal((await t.open()).readers.size, 1);
    await t.write("a.md", "copy10", 10);
    assert(await t.point(10));
    assert.equal((await t.clean()).removed, 0);
    assert(t.get("copy0"));
  } finally {
    resume.resolve();
  }
  const dest = await active;
  assert.equal(h.get(dest + "/a.md"), "copy0");
  assert.equal((await t.open()).readers.size, 0);
  assert.equal((await t.clean()).removed, 1);
  assert(!t.get("copy0"));
});
test("offline deletion: verify an unchanged peer locally, keep an edited peer in conflict", async () => {
  const t = await setup();
  await t.write("a.md", "original");
  const [same, edited] = await Promise.all([t.peer(), t.peer()]);
  await edited.edit("a.md", "new device text");
  await t.write("a.md", null, 1);
  await t.write("other.md", "later", 2);
  assert.equal((await t.clean(31)).removed, 1);
  assert.equal((await same.run()).stats.removed, 1);
  assert(!same.v.entries.has("a.md"));
  assert.equal(same.get("other.md"), "later");
  assert.equal((await edited.run()).stats.pending, 1);
  assert.equal(edited.get("a.md"), "new device text");
  assert.equal(edited.get("other.md"), "later");
  assert(!t.get("original"));
});
function delayed(store, method, stage) {
  const reached = Promise.withResolvers(),
    resume = Promise.withResolvers();
  const raw = store.fence[method];
  let intercepted = false;
  const hold = async () => {
    intercepted = true;
    reached.resolve();
    await resume.promise;
  };
  store.fence[method] = async (...args) => {
    if (!intercepted && stage === "before") await hold();
    const x = await raw(...args);
    if (!intercepted && stage === "after") await hold();
    return x;
  };
  return { ready: reached.promise, release: resume.resolve };
}
for (const side of ["clean", "writer", "point"]) {
  test(
    "claim ordering wins against stale publication, also between decision and listing: " +
      side,
    async () => {
      const t = await pair();
      const writeStore = t.d.store(t.s.id);
      const stale = await a.openIndex(writeStore);
      const content = stale.history.get("a.md")[0].content;
      const change = () =>
        a.publish(
          writeStore,
          stale,
          t.d.id,
          [{ path: "copy.md", content, parents: [] }],
          guard(),
        );
      const cleanStore = t.d.store(t.s.id);
      const delay = delayed(
        cleanStore,
        "claim",
        side === "clean" ? "after" : "before",
      );
      const cleaning = t.clean(70, undefined, cleanStore);
      await delay.ready;
      try {
        if (side === "writer") await change();
        if (side === "point") await t.point(2);
        if (side === "clean")
          await assert.rejects(change(), a.ConcurrentCommit);
      } finally {
        delay.release();
      }
      if (side === "clean") {
        assert.equal((await cleaning).removed, 1);
        assert(!t.get("old"));
        assert(!(await t.open()).heads.has("copy.md"));
      } else {
        await assert.rejects(cleaning, a.ConcurrentCommit);
        assert(t.get("old"));
        assert.equal(operations(t.api).length, 0);
        if (side === "writer") {
          assert.equal((await t.peer()).get("copy.md"), "old");
          assert.equal((await t.clean()).removed, 0);
        } else {
          assert.equal((await t.clean()).removed, 1);
        }
      }
      assert.equal((await t.peer()).get("a.md"), "new");
    },
  );
}
test("parallel cleaners issue one retirement; a paused remove cannot touch a new upload of identical bytes", async () => {
  const t = await pair(),
    st = t.d.store(t.s.id);
  const slow = delayed(st, "remove", "before");
  const run = t.clean(70, undefined, st);
  await slow.ready;
  const h = await t.peer();
  try {
    const copy = t.get("old");
    assert(copy);
    await h.edit("a.md", "old");
    await h.run();
    assert.equal((await t.clean()).removed, 1);
    assert(!t.api.nodes.has(copy));
  } finally {
    slow.release();
  }
  assert.equal((await run).removed, 0);
  assert.equal(operations(t.api).length, 1);
  assert.equal((await t.peer()).get("a.md"), "old");
});
test("a delayed writer cannot revive a retired address after a cleanup has won the slot", async () => {
  const t = await pair(),
    s = t.d.store(t.s.id);
  const idx = await a.openIndex(s);
  const pause = delayed(s, "claim", "before");
  const stale = a.publish(
    s,
    idx,
    t.d.id,
    [
      {
        path: "b.md",
        content: idx.history.get("a.md")[0].content,
        parents: [],
      },
    ],
    guard(),
  );
  await pause.ready;
  try {
    assert.equal((await t.clean()).removed, 1);
  } finally {
    pause.release();
  }
  await assert.rejects(stale, a.ConcurrentCommit);
  assert.equal((await t.open()).heads.has("b.md"), false);
  assert.equal((await t.peer()).get("a.md"), "new");
});
test("neither age nor remote-only status retires a current file; shared data outlives its last reference", async () => {
  const t = await pair();
  await t.write("b.md", "old", 5);
  assert.equal((await t.clean(70)).removed, 0);
  await t.write("b.md", null, 50);
  assert.equal((await t.clean(79)).removed, 0);
  assert.equal((await t.clean(80)).removed, 1);
  assert(t.get("new"));
});
test("v2 is never silently converted or physically cleaned", async () => {
  const t = await pair(false);
  assert.equal((await t.clean(200)).removed, 0);
  assert(t.get("old"));
  assert.equal(operations(t.api).length, 0);
  assert.equal((await t.open()).managed, false);
});
test("custom windows, held paths, explicit protection and ledger bases remain authoritative", async () => {
  const t = await pair();
  const l = a.emptyLedger(),
    idx = await t.open(),
    v = idx.history.get("a.md")[0];
  for (const type of ["base", "held", "kept", "custom"]) {
    const ledger = a.emptyLedger();
    if (type === "base")
      ledger.base.set("a.md", { version: v.version, hash: v.content.hash });
    if (type === "held") ledger.held.add("a.md");
    if (type === "kept") ledger.kept.add(v.version);
    const limits = type === "custom" ? { ...a.defaults, days: 90 } : a.defaults;
    assert.equal(
      (await t.clean(70, ledger, undefined, idx, limits)).removed,
      0,
    );
    assert(t.get("old"));
  }
  assert.equal((await t.clean(70, l)).removed, 1);
});
test("a whole missing checkpoint tail on a fresh device blocks retirement", async () => {
  const t = await setup();
  await t.write("a.md", "old");
  const point = await t.point();
  await t.write("a.md", "new", 1);
  assert.equal((await t.clean()).removed, 0);
  const blind = remote(t.api, async (req) => {
    const response = await t.api.send(req);
    if (new URL(req.url).searchParams.get("dir")?.endsWith("/checkpoint"))
      response.json.list = [];
    return response;
  }).store(t.s.id);
  await assert.rejects(t.clean(80, undefined, blind), /缺少已确认恢复点/);
  assert(t.get("old"));
  assert.equal(operations(t.api).length, 0);
  const h = await t.peer();
  const folder = await a.restore(h.local, h.store, { vault: t.s.id }, point);
  assert.equal(h.get(folder + "/a.md"), "old");
});
test("ten verified recovery points survive rotation and cleanup independently of the live journal", async () => {
  const t = await setup();
  for (let n = 0; n < 11; n++) {
    await t.write("item.md", "word" + n, n);
    assert(await t.point(n));
    if (n === 9) assert.equal((await t.clean(75)).removed, 0);
  }
  const item = t.api.nodes.get(t.get("word7"));
  const b = item.data;
  item.data = new ArrayBuffer(b.byteLength);
  await assert.rejects(t.clean(), /校验|完整/);
  assert.equal(operations(t.api).length, 0);
  item.data = b;
  const usage = await t.clean();
  assert.equal(usage.removed, 1);
  assert.equal(usage.pagesRemoved, 1);
  assert.equal(usage.index.dropped.size, 1);
  for (const id of usage.index.dropped)
    assert(!(await t.s.list("pages")).has(id));
  const size = await a.space(t.s, usage.index, a.defaults, a.emptyLedger());
  assert.equal(size.orphanCount, 0);
  assert(!t.get("word0"));
  const list = await a.checkpoints(t.s, { vault: t.s.id });
  assert.equal(list.active.length, 10);
  const h = await t.peer();
  for (const [n, p] of list.active.entries()) {
    const dir = await a.restore(h.local, h.store, { vault: t.s.id }, p);
    assert.equal(h.get(dir + "/item.md"), "word" + (10 - n));
  }
});
test("a retained expired copy cannot feed deduplication, and a delayed delete cannot hit the fresh copy", async () => {
  const t = await setup();
  await t.write("n.md", "old");
  const p = await t.point();
  await t.write("n.md", "new", 2);
  const h = await t.peer();
  await h.edit("n.md", "old");
  await h.run();
  const index = await t.open();
  const id = index.heads.get("n.md")[0].content.parts[0][0];
  assert.notEqual(id, a.hashText("old"));
  assert(t.get("old"));
  const folder = await a.restore(h.local, h.store, { vault: t.s.id }, p);
  assert.equal(h.get(folder + "/n.md"), "old");
  assert.equal((await t.clean()).removed, 0);
  const y = await t.peer();
  assert.equal(y.get("n.md"), "old");
});
for (const fault of [
  "before",
  "after",
  "rate",
  "rejected",
  "wrong",
  "false-success",
  "different-id",
  "tamper",
  "stop",
]) {
  test(
    "exact physical deletion fails closed; a restart only targets still-present expired data: " +
      fault,
    async () => {
      const t = await pair();
      const old = t.get("old"),
        fresh = t.get("new");
      const item = t.api.nodes.get(old);
      const backup = structuredClone(item);
      let active = false,
        triggered = false;
      const noisy = remote(t.api, async (req) => {
        const q = new URL(req.url).searchParams;
        if (q.get("method") === "filemanager") {
          triggered = true;
          if (fault === "before") throw Error("offline");
          if (fault === "after") {
            await t.api.send(req);
            throw Error("lost");
          }
          if (fault === "rate") return { status: 429 };
          return {
            status: 200,
            json: {
              errno: 0,
              info: [
                {
                  path: fault === "wrong" ? fresh : old,
                  errno: fault === "rejected" ? -7 : 0,
                },
              ],
            },
          };
        }
        const res = await t.api.send(req);
        if (
          q.get("path") === old &&
          new URL(req.url).pathname === "/download"
        ) {
          active = true;
          if (fault === "different-id") item.fs_id += 5000;
        }
        return res;
      }).store(t.s.id);
      if (fault === "tamper") item.data = new ArrayBuffer(item.size);
      const check = () => {
        if (fault === "stop") throw Error("cancelled");
      };
      await assert.rejects(
        t.clean(75, undefined, noisy, undefined, undefined, check),
      );
      if (fault === "different-id") assert(active);
      assert.equal(
        triggered,
        !["stop", "different-id", "tamper"].includes(fault),
      );
      assert.equal(!t.api.nodes.has(old), fault === "after");
      assert(t.api.nodes.has(fresh));
      if (t.api.nodes.has(old)) t.api.nodes.set(old, backup);
      const next = await t.clean(75);
      assert.equal(next.removed, fault === "after" ? 0 : 1);
      assert(!t.api.nodes.has(old));
      assert.equal((await t.peer()).get("a.md"), "new");
      assert.equal((await t.clean(75)).removed, 0);
    },
  );
}

test("a corrupt same-length replacement preserves the prior revision and its visibility", async () => {
  const t = await pair(),
    item = t.api.nodes.get(t.get("new")),
    bytes = item.data;
  item.data = new ArrayBuffer(bytes.byteLength);
  await assert.rejects(t.clean(), /校验|完整/);
  assert.equal((await t.open()).history.get("a.md").length, 2);
  assert.equal(operations(t.api).length, 0);
  assert(t.get("old"));
  item.data = bytes;
  assert.equal((await t.clean()).removed, 1);
});

test("a late retry using an expired slice is rejected before probing bytes; an independent live copy is valid", async () => {
  const t = await pair(),
    idx = await t.open(),
    content = idx.history.get("a.md")[0].content;
  const file = {
    path: "copy.md",
    size: 3,
    hash: content.hash,
    read: () => a.split(a.utf8("old").buffer),
  };
  const receipt = new Map([[file.path, { content }]]);
  const before = t.api.calls.length;
  await assert.rejects(
    a.uploadFiles(t.s, [file], noop, idx, undefined, receipt),
    a.ConcurrentCommit,
  );
  assert.equal(t.api.calls.length, before);
  const live = await t.write("live.md", "old", 2);
  const out = await a.uploadFiles(t.s, [file], noop, live, undefined, receipt);
  assert.equal(out.get(file.path).hash, content.hash);
  assert.equal((await t.clean()).removed, 0);
});
test("a source reaching its deadline during transfer cannot be published by the old plan", async () => {
  const t = await setup();
  await t.write("a.md", "old");
  const idx = await t.write("a.md", "new", 64);
  const source = idx.history.get("a.md")[0].content;
  const check = a.replacementGuard(t.s, idx, a.defaults, a.emptyLedger());
  assert.equal(check.elapsed.size, 0);
  t.s.fence.clock = () => epoch + 95 * day;
  await assert.rejects(check.check([source]), a.ConcurrentCommit);
  assert.equal(operations(t.api).length, 0);
});

test("retention uses actual server landing even if only one second later", async () => {
  const t = await pair(),
    idx = await t.open(),
    commit = idx.tips[0];
  const node = [...t.api.nodes.values()].find((item) =>
    item.path.endsWith("/journal/" + commit + ".json"),
  );
  assert.equal(node.server_mtime * 1000, epoch + day);
  node.server_mtime += 1;
  assert.equal((await t.clean(31)).removed, 0);
  assert.equal((await t.clean(31 + 999 / day)).removed, 0);
  assert.equal((await t.clean(31 + 1000 / day)).removed, 1);
  assert.equal(operations(t.api).length, 1);
});

test("cleaning a note does not download unrelated restore data or excluded attachments", async () => {
  const t = await setup();
  await t.write("assets/movie.mp4", "unrelated");
  await t.point(1);
  await t.write("assets/old.png", "private", 2);
  await t.write("assets/old.png", "recent", 3);
  await t.write("a.md", "old", 4);
  await t.write("a.md", "new", 5);
  const forbidden = new Set(["unrelated", "private", "recent"].map(t.get));
  assert.equal(forbidden.size, 3);
  const s = t.d.store(t.s.id),
    idx = await a.openIndex(s);
  t.api.calls.length = 0;
  const r = await a.reclaim(
    s,
    idx,
    t.d.id,
    a.defaults,
    a.emptyLedger(),
    noop,
    Date.now(),
    new Set(),
    (path) => !!path?.endsWith(".md"),
  );
  assert.equal(r.removed, 1);
  assert(!t.get("old"));
  assert.equal(operations(t.api).length, 1);
  for (const req of t.api.calls) {
    const url = new URL(req.url);
    if (url.pathname === "/download")
      assert(!forbidden.has(url.searchParams.get("path")));
  }
  for (const p of forbidden) assert(t.api.nodes.has(p));
  assert.equal((await t.clean()).removed, 1);
  assert(t.get("unrelated"));
  assert(!t.get("private"));
  assert(t.get("recent"));
});

test("a dropped cleaning decision is projected verbatim; a later pass removes only the proven stale object", async () => {
  const t = await pair(),
    writer = t.d.store(t.s.id),
    before = await t.open();
  let winner;
  const claim = writer.fence.claim;
  writer.fence.claim = async (...args) => {
    winner = await claim(...args);
    throw Error("lost receipt");
  };
  await assert.rejects(t.clean(70, undefined, writer), /lost receipt/);
  assert.equal((await t.open()).ids.size, before.ids.size);
  assert.equal(operations(t.api).length, 0);
  await assert.rejects(t.clean(71), a.SlotLost);
  const projected = await t.open();
  assert.equal(projected.ids.size, before.ids.size + 1);
  assert(projected.ids.has(await a.digest(winner)));
  assert.equal(operations(t.api).length, 0);
  assert.equal((await t.clean(72)).removed, 1);
  assert.equal((await t.clean(73)).removed, 0);
  assert.equal(operations(t.api).length, 1);
  assert(t.get("new"));
});
