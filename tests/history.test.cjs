const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  archive,
  cleanup,
  entries,
  readHistory,
  protectedStage,
  retryHistory,
  localVersions,
  removeOrdinary,
  Local,
  digest,
  expired,
  collectLegacy,
  legacy,
  relocate,
  policy,
  savePolicy,
  defaults,
  MiB,
  inventory,
  vault,
  root,
  uuid,
  utf8,
} = require("./fake.cjs");
const noop = () => {};
async function rollback(v, path, expected, data, report, limit = defaults) {
  const local = new Local({ vault: v }, false, limit, report);
  const file = v.getFileByPath(path);
  const input = file ? local.input(file) : undefined;
  if (input) input.hash = expected;
  else if (expected) throw Error("路径已移除");
  const hash = await digest(data);
  async function* chunks() {
    if (data.byteLength) yield data;
  }
  await local.apply(
    path,
    input,
    { size: data.byteLength, hash },
    chunks(),
    async () => {},
    undefined,
    true,
  );
}
test("alternate between two versions 40 times: two protected payloads, no visible copies", async () => {
  const v = vault({ "a.md": "A" });
  for (let i = 0; i < 40; i++) {
    await rollback(
      v,
      "a.md",
      await digest(v.getFileByPath("a.md").data),
      utf8(i % 2 ? "A" : "B").buffer,
      noop,
    );
  }
  const list = await entries(v);
  assert.equal(list.length, 2);
  assert(list.every((e) => e.protected));
  assert.deepEqual([...v.dirs], [root]);
  assert.equal(inventory(v).accepted.length, 1);
  assert.equal(new TextDecoder().decode(v.getFileByPath("a.md").data), "A");
});
test("recover missing files in place, no clobber if recreated, ambiguous or hidden", async () => {
  const v = vault({ "existing.md": "y" });
  const data = utf8("restore").buffer;
  await rollback(v, "folder/a.md", undefined, data, noop);
  assert.deepEqual(v.getFileByPath("folder/a.md").data, data);
  assert.deepEqual([...v.dirs], ["folder"]);
  for (const path of [
    "folder/a.md",
    "folder/A.md",
    "existing.md",
    "existing.md/child.md",
    ".hidden/x.md",
    "config/x.md",
    "../escape.md",
  ]) {
    await assert.rejects(rollback(v, path, undefined, data, noop));
  }
  assert.equal(
    new TextDecoder().decode(v.getFileByPath("existing.md").data),
    "y",
  );
  assert.equal(v.entries.size, 2);
});
test("collect only confirmed UUID directories, preflight collisions, resume and reverse without data loss", async () => {
  const v = vault();
  const selected = ["BVS-History-" + uuid(), "BVS-Restore-" + uuid()];
  const untouched = [
    "BVS-Restore-旧备份",
    "BVS-Restore-test",
    "BVS-History-mine",
    "BVS-Restore-" + uuid() + ".bin",
    "normal",
  ];
  for (const n of [...selected, ...untouched]) {
    await v.createFolder(n);
    await v.createBinary(n + "/file.md", utf8(n).buffer);
  }
  assert.deepEqual(await legacy(v, false), selected);
  await assert.rejects(collectLegacy(v, [selected[0], "../x"], noop));
  await assert.rejects(collectLegacy(v, [selected[0], selected[0]], noop));
  await v.createFolder(root + "/" + selected[1]);
  await assert.rejects(collectLegacy(v, selected, noop), /同名/);
  assert.deepEqual(await legacy(v, false), selected);
  v.dirs.delete(root + "/" + selected[1]);
  let calls = 0;
  await assert.rejects(
    collectLegacy(v, selected, () => {
      if (++calls === 2) throw Error("stop");
    }),
    /stop/,
  );
  assert.deepEqual(await legacy(v, false), [selected[1]]);
  await collectLegacy(v, await legacy(v, false), noop);
  assert.deepEqual(await legacy(v, true), selected);
  assert.deepEqual(await legacy(v, false), []);
  for (const n of selected) await relocate(v, n, false);
  for (const n of [...selected, ...untouched])
    assert.equal(
      new TextDecoder().decode(v.getFileByPath(n + "/file.md").data),
      n,
    );
  v.configDir = selected[0];
  await assert.rejects(collectLegacy(v, selected, noop));
});
test("protected budget is independent, reuses a verified retry and refuses unsafe rollback", async () => {
  const v = vault({ "b.md": "keep" });
  const limit = { ...defaults, protectedMiB: 1 };
  const data = new ArrayBuffer(MiB - 180);
  await archive(v, "a.bin", data, true, noop, limit);
  await archive(v, "a.bin", data, true, noop, limit);
  assert.equal((await entries(v)).length, 1);
  await assert.rejects(
    rollback(
      v,
      "b.md",
      await digest(utf8("keep").buffer),
      utf8("new").buffer,
      noop,
      limit,
    ),
    /保护副本空间不足/,
  );
  assert.equal(new TextDecoder().decode(v.getFileByPath("b.md").data), "keep");
  await archive(v, "b.md", utf8("other").buffer, false, noop, limit);
  assert.equal((await entries(v)).length, 2);
  assert.equal(
    policy({ loadLocalStorage: () => ({ days: 8 }) }).protectedMiB,
    500,
  );
});
test("0.4 settings keep the old duration; new attachments expire after two weeks", async () => {
  const v = vault();
  const old = policy({
    loadLocalStorage: () => ({ days: 45, count: 10, mib: 500, cloud: 2048 }),
  });
  assert.equal(old.attachmentDays, 45);
  await archive(v, "a.bin", new ArrayBuffer(20), false, noop);
  await archive(v, "a.md", new ArrayBuffer(20), false, noop);
  const list = await entries(v);
  const cutoff = list[0].time + 14 * 86400000;
  assert.equal(expired(list, old, cutoff).length, 0);
  const expiredNow = expired(list, defaults, cutoff);
  assert.equal(expiredNow.length, 1);
  assert.equal((await readHistory(v, expiredNow[0])).path, "a.bin");
});
test("file menu history isolates paths; rollback snapshots current bytes; removal is scoped", async () => {
  const v = vault({ "a/n.md": "today", "b/n.md": "unrelated" });
  await archive(v, "a/n.md", utf8("original").buffer, false, noop);
  await archive(v, "b/n.md", utf8("elsewhere").buffer, false, noop);
  const list = await localVersions(v, "a/n.md");
  assert.equal(list.length, 1);
  const old = await readHistory(v, list[0]);
  const today = await digest(v.entries.get("a/n.md").data);
  await rollback(v, old.path, today, old.data, noop);
  assert.equal(
    new TextDecoder().decode(v.entries.get(old.path).data),
    "original",
  );
  const safety = (await localVersions(v, old.path)).find((e) => e.protected);
  assert.equal(await digest((await readHistory(v, safety)).data), today);
  await assert.rejects(removeOrdinary(v, safety, old.path, noop), /受保护/);
  await assert.rejects(
    removeOrdinary(v, { ...safety, protected: false }, old.path, noop),
  );
  await assert.rejects(removeOrdinary(v, list[0], "b/n.md", noop));
  await removeOrdinary(v, list[0], old.path, noop);
  assert.equal((await entries(v)).length, 2);
  const current = await digest(old.data);
  await rollback(
    v,
    old.path,
    current,
    (await readHistory(v, safety)).data,
    noop,
  );
  assert.equal(await digest(v.entries.get(old.path).data), today);
});
test("no restore after a local edit or when archiving fails; no unsafe targets", async () => {
  const v = vault({ "doc.md": "edited" });
  const data = utf8("back").buffer;
  await assert.rejects(
    rollback(v, "doc.md", await digest(data), utf8("other").buffer, noop),
    /修改/,
  );
  const expected = await digest(v.entries.get("doc.md").data);
  await assert.rejects(
    rollback(v, ".obsidian/secret", expected, data, noop),
    /路径/,
  );
  v.adapter.writeBinary = async () => {
    throw Error("full");
  };
  await assert.rejects(rollback(v, "doc.md", expected, data, noop), /full/);
  assert.equal(await digest(v.entries.get("doc.md").data), expected);
});
const save = (v, p, s, protectedCopy = false) =>
  archive(v, p, utf8(s).buffer, protectedCopy, noop);

test("config: never inspect or modify history under the configuration folder", async (t) => {
  const v = vault();
  await save(v, "a.md", "keep");
  const [record] = await entries(v);
  const read = t.mock.method(v.adapter, "stat");
  const exists = t.mock.method(v.adapter, "exists");
  const list = t.mock.method(v.adapter, "list");
  for (const config of [
    root,
    root + "/settings",
    root.toUpperCase() + "\\settings",
  ]) {
    v.configDir = config;
    await assert.rejects(entries(v), /配置目录/);
    await assert.rejects(legacy(v, true), /配置目录/);
    await assert.rejects(readHistory(v, record), /配置目录/);
    await assert.rejects(removeOrdinary(v, record, "a.md", noop), /配置目录/);
    await assert.rejects(cleanup(v, defaults, noop), /配置目录/);
    await assert.rejects(save(v, "a.md", "no"), /配置目录/);
  }
  for (const op of [read, exists, list]) assert.equal(op.mock.callCount(), 0);
  assert.deepEqual([...v.entries.keys()], [record.file]);
  v.configDir = root + "-other";
  assert.deepEqual((await readHistory(v, record)).data, utf8("keep").buffer);
});

test("config: recheck after each storage step before listing, reading or saving", async (t) => {
  for (const [step, next] of [
    ["exists", "mkdir"],
    ["mkdir", "writeBinary"],
    ["writeBinary", "readBinary"],
    ["stat", "readBinary"],
    ["exists", "list"],
  ]) {
    const v = vault();
    if (step === "stat" || next === "list") await save(v, "a.md", "keep");
    const [record] = await entries(v);
    const actual = v.adapter[step];
    v.adapter[step] = async (...args) => {
      const result = await actual(...args);
      v.configDir = "private";
      return result;
    };
    const later = t.mock.method(v.adapter, next);
    await assert.rejects(
      step === "stat"
        ? readHistory(v, record)
        : next === "list"
          ? entries(v)
          : save(v, "private/n.md", "old"),
      /配置目录/,
    );
    assert.equal(later.mock.callCount(), 0, step + " -> " + next);
  }
});

test("config: stale callbacks cannot evict history, reuse a retry or move a legacy folder", async () => {
  const v = vault();
  const original = v.configDir;
  const change = () => {
    v.configDir = "switched";
  };
  const keep = await save(v, "a.md", "keep");
  await save(v, "a.md", "newer");
  const [record] = await entries(v);
  const reuse = retryHistory(v, defaults);
  await assert.rejects(removeOrdinary(v, record, "a.md", change), /配置目录/);
  await assert.rejects(reuse("a.md", "target", "hash"), /配置目录/);
  v.configDir = original;
  await assert.rejects(
    cleanup(v, { ...defaults, count: 1 }, (label) => {
      if (!label) change();
    }),
    /配置目录/,
  );
  assert(v.entries.has(keep));
  assert.equal(v.entries.size, 2);
  v.configDir = original;
  const dir = "BVS-History-" + uuid();
  await v.createFolder(dir);
  await assert.rejects(collectLegacy(v, [dir], change), /配置目录/);
  assert(v.dirs.has(dir));
  v.configDir = original;
  const exists = v.adapter.exists;
  v.adapter.exists = async (p) => {
    if (p === root + "/" + dir) v.configDir = dir;
    return exists(p);
  };
  await assert.rejects(relocate(v, dir, true), /配置目录/);
  assert(v.dirs.has(dir));
});

test("config: a directory change during a failed expiry read stops the entire batch", async (t) => {
  const v = vault();
  const now = Date.now();
  t.mock.method(Date, "now", () => now - 31 * 86400000);
  await save(v, "a.md", "first");
  await save(v, "b.md", "second");
  Date.now.mock.restore();
  const read = v.adapter.readBinary;
  let calls = 0;
  v.adapter.readBinary = async (file) => {
    if (++calls === 1) {
      v.configDir = "new-config";
      throw Error("interrupted");
    }
    return read(file);
  };
  await assert.rejects(cleanup(v, defaults, noop), /配置目录/);
  assert.equal(calls, 1);
  assert.equal(v.entries.size, 2);
});

test("config: switching while checking an existing protection cannot authorize replacement", async (t) => {
  const v = vault();
  const file = await save(v, "a.md", "old", true);
  const read = t.mock.method(v.adapter, "readBinary");
  await assert.rejects(
    archive(v, "a.md", utf8("old").buffer, true, () => {
      v.configDir = "other";
    }),
    /配置目录/,
  );
  assert.equal(read.mock.callCount(), 0);
  assert.deepEqual([...v.entries.keys()], [file]);
});

test("config: do not remove a verified replacement stage after a configuration switch", async () => {
  const v = vault({ "image.png": "new" });
  const record = await save(v, "image.png", "old", true);
  const stage = protectedStage(record, await digest(utf8("new").buffer));
  await v.adapter.writeBinary(stage, utf8("old").buffer);
  await assert.rejects(
    cleanup(v, defaults, () => {
      v.configDir = root;
    }),
    /配置目录/,
  );
  assert(v.entries.has(stage));
  assert(v.entries.has(record));
  v.configDir = "other";
  await cleanup(v, defaults, noop);
  assert(!v.entries.has(stage));
  assert(v.entries.has(record));
});

test("default retention: 30 days, 10 per path and 500 MiB; exempt protected records", () => {
  const now = Date.now();
  const records = Array.from({ length: 12 }, (_, i) => ({
    time: now - i,
    group: "a",
    bytes: 10,
    file: String(i),
  }));
  records.push(
    { time: now - 30 * 86400000, group: "b", bytes: 1, file: "expired" },
    {
      time: now - 40 * 86400000,
      group: "c",
      bytes: 1,
      file: "keep",
      protected: true,
    },
    { time: now - 50, group: "d", bytes: 500 * MiB, file: "capacity" },
  );
  assert.deepEqual(
    expired(records, defaults, now).map((e) => e.file),
    ["10", "11", "capacity", "expired"],
  );
  assert.throws(() => expired(records, { ...defaults, count: 0 }, now));
});
test("many ordinary downloads stay hidden; conflict and legacy copies survive", async () => {
  const v = vault({ "笔记.md": "current" });
  for (let i = 0; i < 35; i++) await save(v, "笔记.md", "old" + i);
  await save(v, "笔记.md", "conflict", true);
  await save(v, "other.md", "other");
  const foreign = root + "/unmanaged.file";
  await v.adapter.writeBinary(foreign, new ArrayBuffer(1));
  assert.equal(await cleanup(v, defaults, noop), 25);
  assert.equal(await cleanup(v, defaults, noop), 0);
  assert(await v.adapter.exists(foreign));
  assert.equal((await entries(v)).length, 12);
  assert.equal(inventory(v).accepted.length, 1);
  assert(!v.getFiles().some((f) => f.path.startsWith("BVS-History-")));
  const conflict = (await entries(v)).find((e) => e.protected);
  const restored = await readHistory(v, conflict);
  assert.equal(new TextDecoder().decode(restored.data), "conflict");
  assert.equal(
    new TextDecoder().decode(v.entries.get("笔记.md").data),
    "current",
  );
  assert.equal(inventory(v).accepted.length, 1);
});
test("a corrupt newer version cannot crowd the only good copy out of a path's count", async (t) => {
  const v = vault();
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const good = await save(v, "a.md", "intact");
  now++;
  const bad = await save(v, "a.md", "broken");
  const raw = new Uint8Array(v.entries.get(bad).data);
  raw[raw.length - 1] ^= 1;
  const limit = { ...defaults, count: 1 };
  await assert.rejects(cleanup(v, limit, noop), /校验/);
  const list = await localVersions(v, "a.md");
  assert.deepEqual(
    list.map((e) => e.file),
    [bad, good],
  );
  assert.deepEqual((await readHistory(v, list[1])).data, utf8("intact").buffer);
});
test("malformed history metadata blocks pruning even when the stored digest matches", async () => {
  const v = vault();
  await v.adapter.mkdir(root);
  const path = "safe.md";
  const group = await digest(utf8(path).buffer);
  const time = Date.now() - (defaults.days + 1) * 86400000;
  for (const extra of [{ id: {} }, { target: ["a".repeat(64)] }]) {
    const header = { format: "bvs-local-1", kind: "n", time, path, ...extra };
    const raw = utf8(JSON.stringify(header) + "\nsaved").buffer;
    const file =
      root +
      "/n-" +
      [time, raw.byteLength, group, await digest(raw)].join("-") +
      ".bvh";
    await v.adapter.writeBinary(file, raw);
  }
  const list = await entries(v);
  assert.equal(list.length, 2);
  for (const record of list) {
    await assert.rejects(readHistory(v, record), /校验/);
  }
  await assert.rejects(cleanup(v, defaults, noop), /校验/);
  assert.deepEqual(await entries(v), list);
});
test("a truncated attachment cannot consume the budget and evict another path", async (t) => {
  const v = vault();
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const good = await archive(v, "a.bin", new ArrayBuffer(MiB / 2), false, noop);
  now++;
  const bad = await archive(v, "b.bin", new ArrayBuffer(MiB / 2), false, noop);
  const limit = { ...defaults, mib: 1 };
  const preview = expired(await entries(v), limit);
  assert.deepEqual(
    preview.map((e) => e.file),
    [good],
  );
  const copy = v.entries.get(bad).data;
  v.entries.get(bad).data = copy.slice(0, -1);
  await assert.rejects(cleanup(v, limit, noop, preview), /校验/);
  assert(await v.adapter.exists(good));
  assert(await v.adapter.exists(bad));
  v.entries.get(bad).data = copy;
  assert.equal(await cleanup(v, limit, noop, preview), 1);
  assert(!(await v.adapter.exists(good)));
  assert(await v.adapter.exists(bad));
});
test("manual cleanup cannot expand beyond the preview when another version ages out", async (t) => {
  const v = vault();
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const old = await save(v, "a.md", "old");
  now++;
  const next = await save(v, "b.md", "next");
  now += defaults.days * 86400000 - 1;
  const preview = expired(await entries(v), defaults);
  assert.deepEqual(
    preview.map((e) => e.file),
    [old],
  );
  now++;
  assert.equal(await cleanup(v, defaults, noop, preview), 1);
  assert(!(await v.adapter.exists(old)));
  assert(await v.adapter.exists(next));
  assert.equal(await cleanup(v, defaults, noop, []), 0);
  assert.equal(await cleanup(v, defaults, noop), 1);
});
test("only read retained payloads that justify eviction; never remove a preview item that now fits", async (t) => {
  const v = vault();
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const first = await save(v, "a.md", "first");
  now++;
  const second = await save(v, "a.md", "second");
  await save(v, "b.md", "unrelated");
  await save(v, "a.md", "protected", true);
  const limit = { ...defaults, count: 1 };
  const preview = expired(await entries(v), limit);
  const read = t.mock.method(v.adapter, "readBinary");
  assert.equal(await cleanup(v, defaults, noop), 0);
  assert.equal(read.mock.callCount(), 0);
  assert.equal(await cleanup(v, limit, noop, preview), 1);
  assert.deepEqual(
    read.mock.calls.map((c) => c.arguments[0]),
    [second, first],
  );
  now++;
  const third = await save(v, "a.md", "third");
  const changed = expired(await entries(v), limit);
  await v.adapter.remove(third);
  assert.equal(await cleanup(v, limit, noop, changed), 0);
  assert(await v.adapter.exists(second));
});
test("damaged records, forged paths, legacy folders and binaries are never silently pruned", async () => {
  const v = vault();
  await assert.rejects(save(v, "../outside.md", "bad"));
  await assert.rejects(
    archive(v, "safe.md", new ArrayBuffer(MiB), false, noop, {
      ...defaults,
      mib: 1,
    }),
    /预算/,
  );
  await save(v, "safe.md", "x".repeat(MiB));
  const [e] = await entries(v);
  new Uint8Array(v.entries.get(e.file).data).fill(0, 100);
  await assert.rejects(readHistory(v, e));
  await assert.rejects(cleanup(v, { ...defaults, mib: 1 }, noop), /校验/);
  assert(await v.adapter.exists(e.file));
  const old = "BVS-History-" + uuid(),
    bin = "BVS-History-" + uuid() + ".bin";
  await v.createFolder(old);
  await v.createFolder("BVS-History-mine");
  await v.createBinary(old + "/test.md", utf8("saved").buffer);
  await v.createBinary(bin, new ArrayBuffer(10));
  assert.deepEqual(await legacy(v, false), [old, bin]);
  await assert.rejects(relocate(v, "BVS-History-mine", true));
  for (const item of [old, bin]) await relocate(v, item, true);
  assert.deepEqual(await legacy(v, true), [old, bin]);
  await v.createFolder(old);
  await assert.rejects(relocate(v, old, false), /目标已存在/);
  await relocate(v, bin, false);
  assert(await v.adapter.exists(root + "/" + old + "/test.md"));
  assert(await v.adapter.exists(bin));
});
test("local retention policy roundtrips and rejects invalid input", () => {
  const app = {
    loadLocalStorage: () => app.value,
    saveLocalStorage: (_, p) => (app.value = structuredClone(p)),
  };
  assert.deepEqual(policy(app), defaults);
  const next = { ...defaults, mib: 60, days: 4, count: 2 };
  app.value = { ...next, cloud: 1024 };
  assert.deepEqual(policy(app), next);
  savePolicy(app, next);
  assert.deepEqual(policy(app), next);
  assert.throws(() => savePolicy(app, { ...next, days: NaN }));
  assert.deepEqual(policy(app), next);
  for (const damaged of ["bad", [], 0, { days: "8" }, { protectedMiB: 0 }]) {
    app.value = damaged;
    assert.throws(() => policy(app), /历史设置/);
    assert.deepEqual(app.value, damaged);
  }
});
