const { test } = require("node:test");
const assert = require("node:assert/strict");
const { buildSync } = require("esbuild");
const {
  fake,
  uuid,
  vault,
  Http,
  Drive,
  uploadId,
  utf8,
  digest,
  restoreArchive,
  ARCHIVE_BUDGET,
} = require("./fake.cjs");
const bundle = { exports: {} };
new Function(
  "module",
  buildSync({
    entryPoints: ["src/upload.ts"],
    bundle: true,
    write: false,
    format: "cjs",
    platform: "browser",
  }).outputFiles[0].text,
)(bundle);
const { checkTree, publish, uploadReview, version, ordered } = bundle.exports;
const noop = () => {};
async function environment() {
  const api = fake();
  api.allowArchive = true;
  const device = uuid(),
    id = await uploadId(device);
  const b = { id, device, name: "源", purpose: "upload", last: "", v: 2 };
  const drive = new Drive(new Http(api.send, noop), {
    root: api.root,
    id: device,
    access: "fake-access",
    name: "test",
  });
  const v = vault({ "A.md": "first", "B.bin": "y" });
  const source = () =>
    v.getFiles().map((f) => ({
      path: f.path,
      size: f.stat.size,
      read: () => v.readBinary(f),
    }));
  const open = (write = false) => drive.archive(id, write);
  const review = async () =>
    uploadReview(
      await open(),
      b,
      source,
      await checkTree(v, source, noop),
      noop,
    );
  const commit = async (r, store) =>
    publish(v, b, store ?? (await open(true)), source, r, noop, ARCHIVE_BUDGET);
  const save = async () => {
    const result = await commit(await review());
    b.last = result.id;
    return result;
  };
  const restore = async (root) => {
    const files = {};
    await restoreArchive(
      await open(),
      id,
      root,
      async (path, data) => {
        files[path] = new TextDecoder().decode(data);
      },
      noop,
      ARCHIVE_BUDGET,
    );
    return files;
  };
  return { v, api, b, open, review, commit, save, restore, source };
}

test("separate upload: A,B -> edited A,C -> original A,B; no growth on repeat, old B still recoverable", async () => {
  const { save, restore, review, v, api, open, b } = await environment();
  v.dirs.add("empty");
  const first = await save(),
    initial = api.uploads.length;
  assert.equal((await save()).written, 0);
  assert.equal(api.uploads.length, initial);
  assert.deepEqual(
    (await version(await open(), b.id, first.id)).root.emptyDirs,
    ["empty"],
  );
  await v.process(v.getFileByPath("A.md"), () => "new");
  await v.rename(v.getFileByPath("B.bin"), "C.bin");
  const r = await review();
  assert.equal(r.added, 1);
  assert.deepEqual(r.removed, ["B.bin"]);
  const second = await save();
  assert.deepEqual(await restore(first.id), { "A.md": "first", "B.bin": "y" });
  assert.deepEqual(await restore(second.id), { "A.md": "new", "C.bin": "y" });
  assert(!v.getFileByPath("B.bin"));
  await v.process(v.getFileByPath("A.md"), () => "first");
  await v.rename(v.getFileByPath("C.bin"), "B.bin");
  const third = await save();
  assert.notEqual(third.id, first.id);
  assert.equal(third.written, 1);
  assert.equal((await review()).head.id, third.id);
  assert.equal((await save()).written, 0);
  assert.equal((await review()).ids.length, 3);
  assert(
    api.uploads.every((path) =>
      path.startsWith(api.root + "/archives-v1/" + b.id + "/"),
    ),
  );
});

test("upload: interruption after root create, next explicit confirmation reuses the same version", async () => {
  const { open, review, save, commit, api } = await environment();
  const store = await open(true),
    put = store.put;
  store.put = async (...a) => {
    const added = await put(...a);
    if (a[0] === "root") throw Error("lost reply");
    return added;
  };
  await assert.rejects(commit(await review(), store), /lost reply/);
  assert((await review()).unexpected);
  const written = api.uploads.length;
  assert.equal((await save()).written, 0);
  assert.equal(written, api.uploads.length);
  assert.equal((await review()).ids.length, 1);
});

async function ten() {
  const t = await environment();
  const keys = [];
  for (let i = 0; i < 10; i++) {
    await t.v.process(t.v.getFileByPath("A.md"), () => String(i));
    keys.push((await t.save()).id);
  }
  return {
    ...t,
    keys,
    edit: (n) => t.v.process(t.v.getFileByPath("A.md"), () => String(n)),
  };
}
test("rolling: unchanged head costs nothing; shared data and unknown objects survive 12 rotations", async () => {
  const { api, save, edit, restore, review, keys, open } = await ten();
  const junk = utf8("uncommitted").buffer,
    key = await digest(junk);
  const store = await open(true);
  await store.put("block", key, junk);
  const count = () => [...api.nodes.values()].filter((n) => !n.isdir).length;
  const before = count();
  assert.equal((await save()).written, 0);
  for (let i = 10; i < 22; i++) {
    await edit(i);
    keys.push((await save()).id);
    const r = await review();
    assert.equal(r.head.id, keys[i]);
    assert.deepEqual(r.ids, keys.slice(-10).sort());
    assert.equal(count(), before);
  }
  assert.deepEqual(await (await open()).get("block", key), junk);
  for (let i = 12; i < 22; i++)
    assert.deepEqual(await restore(keys[i]), {
      "A.md": String(i),
      "B.bin": "y",
    });
});
test("interrupted before retirement: verify again, resume only cleanup; newer edits require fresh preview", async () => {
  const { keys, api, review, open, edit, commit, save, restore } = await ten();
  await edit(10);
  const s = await open(true);
  s.retire = async () => {
    throw Error("offline");
  };
  await assert.rejects(commit(await review(), s));
  const r = await review();
  assert.equal(r.pending, true);
  assert.equal(r.ids.length, 11);
  const n = api.uploads.length;
  await edit(11);
  const done = await commit(await review());
  assert.equal(done.reconciled, true);
  assert.equal(done.sourceVerified, false);
  assert.equal(api.uploads.length, n);
  assert.deepEqual((await review()).ids, keys.slice(1).concat(done.id).sort());
  assert.equal((await restore(done.id))["A.md"], "10");
  assert.equal((await restore((await save()).id))["A.md"], "11");
});
test("rolling: lost root deletion reply, a fresh client only reclaims unshared blocks", async () => {
  const { v, b, api, source, keys, edit, restore, open } = await ten();
  const dir = api.root + "/archives-v1/" + b.id;
  const rootPath = dir + "/roots/" + keys[0] + ".json";
  const [page] = (await version(await open(), b.id, keys[0])).root.pages;
  const oldPage = dir + "/blocks/" + page.slice(0, 2) + "/" + page + ".bin";
  const deleted = [];
  let persisted = null;
  function restart() {
    const log = {
      read: async () => structuredClone(persisted),
      write: async (entry) => {
        persisted = structuredClone(entry);
      },
    };
    const send = async (req) => {
      if (new URL(req.url).searchParams.get("method") !== "filemanager")
        return api.send(req);
      const [path] = JSON.parse(new URLSearchParams(req.body).get("filelist"));
      deleted.push(path);
      const reply = await api.send(req);
      if (path === rootPath) throw Error("lost root reply");
      return reply;
    };
    const drive = new Drive(new Http(send, noop), {
      root: api.root,
      id: b.device,
      access: "fake-access",
      name: "test",
    });
    const open = (write) => drive.archive(b.id, write);
    return {
      review: async () =>
        uploadReview(await open(false), b, source, [], noop, log),
      commit: async (r) =>
        publish(v, b, await open(true), source, r, noop, ARCHIVE_BUDGET, log),
    };
  }
  // Same packed bytes as point 1, but the renamed file needs a new manifest.
  await edit(0);
  await v.rename(v.getFileByPath("A.md"), "A1.md");
  const first = restart();
  await assert.rejects(first.commit(await first.review()), /网络请求未完成/);
  assert.deepEqual(deleted, [rootPath]);
  assert(!api.nodes.has(rootPath));
  const retained = keys.slice(1).concat(persisted.head);
  const written = api.uploads.length;
  await v.process(v.getFileByPath("A1.md"), () => "new draft");
  const next = restart();
  const r = await next.review();
  assert(r.pending);
  assert.deepEqual(r.ids, [...retained].sort());
  const done = await next.commit(r);
  assert.equal(done.id, retained.at(-1));
  assert(done.reconciled && !done.sourceVerified);
  assert.equal(api.uploads.length, written);
  assert.equal(persisted, null);
  assert.deepEqual(deleted, [rootPath, oldPage]);
  for (let i = 1; i < keys.length; i++)
    assert.deepEqual(await restore(keys[i]), {
      "A.md": String(i),
      "B.bin": "y",
    });
  assert.deepEqual(await restore(done.id), { "A1.md": "0", "B.bin": "y" });
  b.last = done.id;
  const fresh = await next.review();
  assert(!fresh.pending);
  const saved = await next.commit(fresh);
  assert.equal((await restore(saved.id))["A1.md"], "new draft");
});
test("rolling: after commit damaged new data cannot cost the oldest point", async () => {
  const { keys, review, open, edit, commit, restore } = await ten();
  await edit(10);
  const s = await open(true),
    put = s.put,
    get = s.get;
  let block = "",
    saved = false;
  s.put = async (k, id, ...rest) => {
    if (k === "block" && !block) block = id;
    const wrote = await put(k, id, ...rest);
    if (k === "root") saved = true;
    return wrote;
  };
  s.get = (k, id) =>
    saved && id === block ? Promise.resolve(utf8("broken").buffer) : get(k, id);
  await assert.rejects(commit(await review(), s));
  assert.equal((await review()).ids.length, 11);
  assert.equal((await restore(keys[0]))["A.md"], "0");
});
test("upload: divergent tips or missing ancestors are never sorted by clock or extended", async () => {
  const { b, save, review, open, restore, api } = await environment();
  const first = await save();
  const store = await open(true),
    root = (await version(store, b.id, first.id)).root;
  const other = utf8(
    JSON.stringify({
      ...root,
      upload: { ...root.upload, time: root.upload.time + 1 },
    }),
  ).buffer;
  const name = await digest(other);
  await store.put("root", name, other);
  const before = api.uploads.length;
  await assert.rejects(review(), /分叉/);
  assert.equal((await restore(first.id))["B.bin"], "y");
  assert.equal(api.uploads.length, before);
  assert.throws(
    () =>
      ordered([
        { id: "other", root: { upload: { name: "abc", parent: "missing" } } },
      ]),
    /缺失/,
  );
});
test("upload: a file missing in the index, folder change or invalid segment stops before writes", async () => {
  const { v, api, review, commit, source } = await environment();
  const r = await review();
  v.dirs.add("extra");
  await assert.rejects(commit(r), /目录/);
  await assert.rejects(
    checkTree(v, () => source().slice(1), noop),
    /实际目录/,
  );
  v.dirs.add("E");
  v.dirs.add("e");
  await assert.rejects(review(), /路径/);
  assert.equal(api.uploads.length, 0);
});

for (const reuse of [false, true])
  test(
    "postcommit equal-size edit is reported without losing the snapshot: " +
      reuse,
    async () => {
      const { v, save, review, open, commit, restore } = await environment();
      if (reuse) assert.equal((await save()).sourceVerified, true);
      const store = await open(true),
        put = store.put;
      store.put = async (...args) => {
        if (args[0] === "root")
          await v.process(v.getFileByPath("A.md"), () => "after");
        return put(...args);
      };
      const saved = await commit(await review(), store);
      assert.equal(saved.sourceVerified, false);
      assert.equal((await restore(saved.id))["A.md"], "first");
      assert.equal((await review()).ids.length, 1);
      assert.equal((await restore((await save()).id))["A.md"], "after");
    },
  );
test("incomplete listing cannot be extended", async () => {
  const { v, b, source, open, review, commit, api } = await environment();
  const store = await open(true);
  store.incomplete = () => true;
  await assert.rejects(
    uploadReview(store, b, source, await checkTree(v, source, noop), noop),
    /缺失/,
  );
  await assert.rejects(commit(await review(), store), /缺失/);
  assert.equal(api.uploads.length, 0);
});
for (const changed of [true, false])
  test(
    "precommit inventory rejects a competing head even on unchanged data: " +
      changed,
    async () => {
      const { save, open, v, review, commit, restore } = await environment();
      const first = await save();
      if (changed) await v.process(v.getFileByPath("A.md"), () => "changed");
      const baseline = await review();
      const store = await open(true),
        put = store.put;
      store.put = async (...args) => {
        if (args[0] === "root") {
          const other = utf8("other process").buffer;
          await (await open(true)).put("root", await digest(other), other);
        }
        return put(...args);
      };
      await assert.rejects(commit(baseline, store), /已变化/);
      assert.equal((await (await open()).roots()).length, 2);
      assert.equal((await restore(first.id))["A.md"], "first");
    },
  );

// Simulate an empty replacement computer: only the authorized provider survives.
// Real filesystem in the test workspace; no remote sessions or production notes.
test("desktop disaster drill: fresh device, two recoverable states, no local DB or sync index", async () => {
  const fs = require("node:fs"),
    path = require("node:path");
  const code = buildSync({
    entryPoints: ["src/obsidian/desktop-archive.ts"],
    bundle: true,
    write: false,
    format: "cjs",
    platform: "browser",
  }).outputFiles[0].text;
  const host = { exports: {} };
  new Function("module", "window", code)(host, { require });
  const { restoreDesktop } = host.exports;
  const fixture = async () => {
    const { v, save, api } = await environment();
    v.dirs.add("资料");
    v.dirs.add("空目录");
    await v.createBinary("资料/说明.md", utf8("旧稿").buffer);
    await v.process(v.getFileByPath("A.md"), () => "[[资料/说明]]\n![[B.bin]]");
    await save();
    await v.process(v.getFileByPath("资料/说明.md"), () => "新稿");
    await save();
    api.calls.length = 0;
    return api;
  };
  const api = await fixture();
  const drive = new Drive(new Http(api.send, noop), {
    root: api.root,
    id: uuid(),
    access: "fake-access",
    name: "test",
  });
  assert.deepEqual(await drive.sources(), []);
  const sources = await drive.archiveSources();
  assert.equal(sources.length, 1);
  const id = sources[0],
    store = await drive.archive(id, false);
  const roots = ordered(
    await Promise.all((await store.roots()).map((k) => version(store, id, k))),
  );
  assert.equal(roots.length, 2);
  const target = require("./disk.cjs")();
  target.adapter.getBasePath = () => target.base;
  const files = (dir) => fs.readdirSync(dir, { withFileTypes: true });
  target.adapter.list = async (p) => {
    assert.equal(p, "/");
    const entries = files(target.base);
    return {
      files: entries.filter((i) => i.isFile()).map((i) => i.name),
      folders: entries.filter((i) => i.isDirectory()).map((i) => i.name),
    };
  };

  await target.createBinary("A.md", utf8("existing").buffer);
  const get = (root, part) =>
    restoreDesktop(
      target,
      store,
      id,
      root.id,
      noop,
      ARCHIVE_BUDGET,
      part,
      undefined,
      true,
    );
  const latest = await get(roots[0]);
  const base = path.join(target.base, latest);
  assert.deepEqual(
    files(base)
      .map((i) => i.name)
      .sort(),
    ["A.md", "B.bin", "空目录", "资料"].sort(),
  );
  assert.equal(fs.readdirSync(path.join(base, "空目录")).length, 0);
  const text = fs.readFileSync(path.join(base, "A.md"), "utf8");
  const linked = [...text.matchAll(/\[\[([^\]]+)\]\]/g)].map((m) =>
    path.join(base, m[1] + (m[1].endsWith(".bin") ? "" : ".md")),
  );
  assert.deepEqual(
    linked.map((p) => fs.readFileSync(p, "utf8")),
    ["新稿", "y"],
  );
  const part = await get(roots[1], new Set(["资料/说明.md"]));
  assert.equal(
    fs.readFileSync(path.join(target.base, part, "资料/说明.md"), "utf8"),
    "旧稿",
  );
  assert.equal(
    fs.readFileSync(path.join(target.base, "A.md"), "utf8"),
    "existing",
  );
  await assert.rejects(get(roots[0]), /已存在/);
  assert.equal(files(target.base).length, 3);
  assert(api.calls.every((req) => req.method === "GET"));
});

test("rolling re-checks same size edits during retirement and preserves the new draft", async () => {
  const { open, edit, commit, review, restore, save } = await ten();
  await edit(10);
  const s = await open(true),
    retire = s.retire;
  s.retire = async (...args) => {
    await retire(...args);
    if (args[0] === "root") await edit(11);
  };
  const result = await commit(await review(), s);
  assert.equal(result.sourceVerified, false);
  assert.equal((await restore(result.id))["A.md"], "10");
  assert.equal((await restore((await save()).id))["A.md"], "11");
});
test("rolling stops if the last known point is itself the retirement candidate", async () => {
  const { b, keys, edit, commit, review, restore } = await ten();
  b.last = keys[0];
  await edit(10);
  await assert.rejects(commit(await review()), /缺失/);
  assert.deepEqual((await review()).ids, keys.slice().sort());
  assert.equal((await restore(keys[0]))["A.md"], "0");
});
test("rolling refuses a changed journal or a gap beyond its planned cutoff", async () => {
  const { b, keys, v, edit, save, review, source, open } = await ten();
  await edit(10);
  const tip = await save();
  const candidates = [await digest(utf8("not mine").buffer)];
  const log = {
    read: async () => ({ head: tip.id, candidates }),
    write: async () => assert.fail(),
  };
  const s = await open(true);
  s.retire = async () => assert.fail();
  const r = await uploadReview(s, b, source, [], noop, log);
  await assert.rejects(
    publish(v, b, s, source, r, noop, ARCHIVE_BUDGET, log),
    /缺失/,
  );
  const group = await Promise.all(
    (await review()).ids.map((id) => version(s, b.id, id)),
  );
  assert.throws(() => ordered(group.filter((x) => x.id !== keys[1])), /缺失/);
  assert.throws(() => ordered(group.filter((x) => x.id !== keys[5])), /缺失/);
});
test("unknown or no free space allows unchanged data, never new writes", async () => {
  const { save, api, v, restore } = await environment();
  const start = await save(),
    written = api.uploads.length;
  for (const used of [api.quota.total, -1]) {
    api.quota.used = used;
    assert.equal((await save()).written, 0);
    await v.process(v.getFileByPath("A.md"), () => "draft");
    await assert.rejects(save(), /容量|空间/);
    await v.process(v.getFileByPath("A.md"), () => "first");
    assert.equal(api.uploads.length, written);
    assert.equal((await restore(start.id))["A.md"], "first");
  }
});
