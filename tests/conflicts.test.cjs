const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"),
  path = require("node:path");
const disk = require("./disk.cjs");
const {
  fake,
  Drive,
  Http,
  uuid,
  bind,
  scan,
  applyBatches,
  defaults,
  entries,
  readHistory,
  fileVersions,
  readVersion,
  root,
  utf8,
  Fingerprints,
} = require("./fake.cjs");
const noop = () => {};
const asset = "等长.png",
  note = "之前.md",
  moved = "之后.md";
const bytes = (n) => Uint8Array.of(0, 255, n, 1).buffer;
async function pair(t) {
  const api = fake(),
    id = uuid();
  async function device(device, first) {
    const drive = new Drive(new Http(api.send, noop), {
      root: api.root,
      id: device,
      access: "fake-access",
      name: "conflicts",
    });
    if (first) await drive.initialize("conflicts");
    const channel = await drive.channel(id, first);
    let state = {
      ...bind(id, device, "conflicts"),
      attachments: true,
      auto: true,
    };
    let v = disk(),
      fp = new Fingerprints();
    t.diagnostic(path.basename(v.base));
    return {
      get v() {
        return v;
      },
      get state() {
        return state;
      },
      reopen() {
        v = disk(v.base);
        state = structuredClone(state);
        fp = new Fingerprints();
      },
      plan(auto = false) {
        return scan(v, channel, state, noop, auto, fp);
      },
      async sync(choices, preview) {
        return applyBatches(
          preview ?? (await this.plan(!choices)),
          noop,
          new Map(choices),
          defaults,
          (next) => {
            state = structuredClone(next);
          },
          choices ? this.trashFile : undefined,
        );
      },
      async cloud(p) {
        const { versions } = await fileVersions(v, channel, state, p, noop);
        return Promise.all(versions.map((x) => readVersion(channel, x)));
      },
      async read(p) {
        return v.adapter.readBinary(p);
      },
      edit(n) {
        fs.writeFileSync(path.join(v.base, asset), Buffer.from(bytes(n)), {
          flag: "r+",
        });
        fp.invalidate(asset);
      },
    };
  }
  return { a: await device(id, true), b: await device(uuid(), false), api };
}
async function diverge(t) {
  const { a, b, api } = await pair(t);
  await a.v.createBinary(asset, bytes(1));
  await a.sync([]);
  await b.sync();
  await b.sync();
  const base = b.state.base;
  a.edit(2);
  b.edit(3);
  await a.sync();
  const writes = api.uploads.length;
  for (let i = 0; i < 3; i++) {
    if (i === 1) b.reopen();
    const result = await b.sync();
    assert.match(result.last, /上传 0，下载 0，待处理 1/);
    assert.deepEqual(result.base, base);
    assert.equal((await b.plan()).rows[0].kind, "冲突");
    assert.deepEqual(await b.read(asset), bytes(3));
    assert.equal((await entries(b.v)).length, 0);
    assert.equal(api.uploads.length, writes);
  }
  return { a, b, api };
}
for (const local of [true, false])
  test(
    "disk: resolve equal-size offline binary conflict, prefer " +
      (local ? "local" : "remote"),
    async (t) => {
      const { a, b, api } = await diverge(t);
      const p = await b.plan();
      await b.sync([[asset, local ? "local" : p.rows[0].heads[0].id]], p);
      const writes = api.uploads.length;
      for (const d of [a, b]) {
        d.reopen();
        await d.sync();
        await d.sync();
        assert.equal((await d.plan()).rows[0].kind, "一致");
        assert.deepEqual(await d.read(asset), bytes(local ? 3 : 2));
        assert.deepEqual(
          fs.readdirSync(d.v.base).filter((f) => !f.startsWith(".")),
          [asset],
        );
      }
      assert.equal(api.uploads.length, writes);
      const versions = await b.cloud(asset);
      assert.equal(versions.length, local ? 3 : 2);
      assert(
        versions.some((v) => Buffer.from(v).equals(Buffer.from(bytes(2)))),
      );
      const losing = local ? a : b;
      const list = await entries(losing.v);
      assert.equal(list.length, 1);
      assert.equal(list[0].protected, !local);
      assert.deepEqual(
        (await readHistory(losing.v, list[0])).data,
        bytes(local ? 2 : 3),
      );
      assert.equal((await losing.v.adapter.list(root)).files.length, 1);
    },
  );
test("disk: stale conflict choices reject a third edit on either side", async (t) => {
  const { a, b } = await diverge(t);
  const p = await b.plan();
  const choice = [[asset, p.rows[0].heads[0].id]];
  b.edit(4);
  await assert.rejects(b.sync(choice, p), /预览后本地文件已修改/);
  const next = await b.plan();
  a.edit(5);
  await a.sync();
  await assert.rejects(b.sync(choice, next), /远程版本已变化/);
  assert.deepEqual(await b.read(asset), bytes(4));
  assert.deepEqual(await a.read(asset), bytes(5));
  assert.equal((await entries(b.v)).length, 0);
});
test("disk: binary conflict retry after creation fails, single protected history", async (t) => {
  const { b } = await diverge(t);
  const choice = [[asset, (await b.plan()).rows[0].heads[0].id]];
  const base = b.state.base;
  for (let i = 0; i < 2; i++) {
    b.v.createBinary = async () => {
      throw Error("no space");
    };
    await assert.rejects(b.sync(choice), /no space/);
    b.reopen();
    assert.deepEqual(b.state.base, base);
    assert.deepEqual(await b.read(asset), bytes(3));
    assert.equal((await b.plan()).rows[0].kind, "冲突");
  }
  await b.sync(choice);
  assert.deepEqual(await b.read(asset), bytes(2));
  assert.equal((await b.v.adapter.list(root)).files.length, 1);
  const [saved] = await entries(b.v);
  assert(saved.protected);
  assert.deepEqual((await readHistory(b.v, saved)).data, bytes(3));
});
test("disk: interruption after conflict replacement should not leak a second hidden copy", async (t) => {
  const { b } = await diverge(t);
  const choice = [[asset, (await b.plan()).rows[0].heads[0].id]];
  const remove = b.v.adapter.remove;
  b.v.adapter.remove = async (p) => {
    if (p.endsWith(".bin")) throw Error("interrupted cleanup");
    return remove(p);
  };
  await assert.rejects(b.sync(choice), /interrupted cleanup/);
  b.reopen();
  await b.sync();
  assert.deepEqual(await b.read(asset), bytes(2));
  assert.equal((await b.plan()).rows[0].kind, "一致");
  const [saved] = await entries(b.v);
  assert(saved.protected);
  assert.deepEqual((await readHistory(b.v, saved)).data, bytes(3));
  assert.deepEqual((await b.v.adapter.list(root)).files, [saved.file]);
});
for (const rename of [false, true])
  test(
    "disk: offline note edit vs " +
      (rename ? "rename" : "deletion") +
      " and explicit recovery",
    async (t) => {
      const { a, b, api } = await pair(t);
      await a.v.createBinary(note, utf8("base").buffer);
      await a.sync([]);
      await b.sync();
      await b.v.process(b.v.getFileByPath(note), () => "offline");
      await a.v.adapter.rename(note, rename ? moved : ".trash-test.md");
      a.reopen();
      const pending = await a.plan(true);
      assert.equal(pending.rows.find((r) => r.path === note).kind, "本地删除");
      if (rename)
        assert.equal(
          pending.rows.find((r) => r.path === moved).kind,
          "待手动上传",
        );
      await a.sync([[note, "delete"]]);
      b.reopen();
      await b.sync();
      const writes = api.uploads.length;
      await b.sync();
      assert.equal(api.uploads.length, writes);
      assert.equal(
        (await b.plan()).rows.find((r) => r.path === note).kind,
        "冲突",
      );
      assert.deepEqual(await b.read(note), utf8("offline").buffer);
      if (rename) assert.deepEqual(await b.read(moved), utf8("base").buffer);
      await b.sync([[note, "local"]]);
      await a.sync();
      for (const d of [a, b]) {
        assert.deepEqual(await d.read(note), utf8("offline").buffer);
        if (rename) assert.deepEqual(await d.read(moved), utf8("base").buffer);
        assert((await d.plan()).rows.every((r) => r.kind === "一致"));
      }
    },
  );
for (const reason of [
  "missing",
  "edited",
  "changed-stage",
  "damaged-history",
  "old-format",
  "rollback",
])
  test(
    "disk: protected replacement after interruption: " + reason,
    async (t) => {
      const { b } = await diverge(t);
      const remove = b.v.adapter.remove;
      b.v.adapter.remove = async (p) => {
        if (p.endsWith(".bin")) throw Error("stop");
        return remove(p);
      };
      const { rollback, digest } = require("./fake.cjs");
      await assert.rejects(
        rollback(b.v, asset, await digest(bytes(3)), bytes(1), noop),
        /stop/,
      );
      b.reopen();
      const files = async () => (await b.v.adapter.list(root)).files;
      const [protectedCopy] = await entries(b.v);
      assert(protectedCopy.protected);
      let stage = (await files()).find((p) => p.endsWith(".bin"));
      assert(stage.startsWith(root + "/replace-"));
      const modify = (p) =>
        fs.writeFileSync(path.join(b.v.base, p), Buffer.from(bytes(7)), {
          flag: "r+",
        });
      if (reason === "missing") await b.v.adapter.rename(asset, ".moved.png");
      if (reason === "edited") b.edit(6);
      if (reason === "changed-stage") modify(stage);
      if (reason === "damaged-history") modify(protectedCopy.file);
      if (reason === "old-format") {
        const old = root + "/BVS-History-" + uuid() + ".bin";
        await b.v.adapter.rename(stage, old);
        stage = old;
      }
      const { cleanup } = require("./fake.cjs");
      if (reason === "damaged-history")
        await assert.rejects(cleanup(b.v, defaults, noop));
      else await cleanup(b.v, defaults, noop);
      assert(await b.v.adapter.exists(protectedCopy.file));
      if (reason === "rollback") {
        assert.deepEqual(await files(), [protectedCopy.file]);
        assert.deepEqual(
          (await readHistory(b.v, protectedCopy)).data,
          bytes(3),
        );
        assert.deepEqual(await b.read(asset), bytes(1));
      } else {
        assert.deepEqual(
          await b.read(stage),
          bytes(reason === "changed-stage" ? 7 : 3),
        );
        if (reason === "missing") assert(!(await b.v.adapter.exists(asset)));
        if (reason === "edited")
          assert.deepEqual(await b.read(asset), bytes(6));
      }
    },
  );

for (const scenario of ["withdraw", "keep-name", "edit-again", "stale"]) {
  test(
    "disk: local uncommitted rename vs remote edit: " + scenario,
    async (t) => {
      const { a, b, api } = await pair(t);
      const original = utf8("base\n").buffer,
        mobile = utf8("base\nphone\n").buffer;
      await a.v.createBinary(note, original);
      await a.sync([]);
      await b.sync();
      await a.v.adapter.rename(note, moved);
      a.reopen();
      await a.sync();
      await b.v.process(b.v.getFileByPath(note), () => "base\nphone\n");
      await b.sync();
      const writes = api.uploads.length;
      await a.sync();
      const p = await a.plan();
      assert.equal(p.rows.find((r) => r.path === note).kind, "冲突");
      assert.equal(p.rows.find((r) => r.path === moved).kind, "上传");
      assert.deepEqual(await a.read(moved), original);
      assert.equal(api.uploads.length, writes);
      if (scenario === "withdraw") {
        await a.v.adapter.rename(moved, note);
        a.reopen();
        assert.match((await a.sync()).last, /上传 0，下载 1，待处理 0/);
        assert.equal(api.uploads.length, writes);
        assert.deepEqual(
          (await readHistory(a.v, (await entries(a.v))[0])).data,
          original,
        );
      } else {
        // Human-reviewed synthesis, not automatic rename detection.
        const selected = p.rows.find((r) => r.path === note).heads[0];
        const verified = await readVersion(p.channel, selected);
        assert.deepEqual(verified, mobile);
        await a.v.process(a.v.getFileByPath(moved), () =>
          new TextDecoder().decode(verified),
        );
        const reviewed = await a.plan();
        const editAgain = () =>
          b.v.process(b.v.getFileByPath(note), () => "base\nphone\nsecond\n");
        if (scenario === "stale") {
          await editAgain();
          await b.sync();
          await assert.rejects(
            a.sync([[note, "delete"]], reviewed),
            /远程版本已变化/,
          );
          assert.equal((await a.cloud(moved)).length, 0);
          assert.deepEqual(
            await b.read(note),
            utf8("base\nphone\nsecond\n").buffer,
          );
          return;
        }
        await a.sync([[note, "delete"]], reviewed);
        if (scenario === "edit-again") await editAgain();
        b.reopen();
        await b.sync();
        assert.deepEqual(await b.read(moved), mobile);
        const row = (await b.plan()).rows.find((r) => r.path === note);
        if (scenario === "edit-again") {
          assert.equal(row.kind, "冲突");
          assert.deepEqual(
            await b.read(note),
            utf8("base\nphone\nsecond\n").buffer,
          );
          return;
        }
        assert.equal(row.kind, "远程删除");
        assert.deepEqual(await b.read(note), mobile);
        b.trashFile = async (f) => b.v.adapter.rename(f.path, ".trash-test.md");
        await b.sync([[note, row.heads[0].id]]);
        assert((await entries(b.v))[0].protected);
        assert.deepEqual(await b.read(".trash-test.md"), mobile);
        assert(
          (await a.cloud(note)).some((buf) =>
            Buffer.from(buf).equals(Buffer.from(mobile)),
          ),
        );
      }
      const finalWrites = api.uploads.length;
      for (const d of [a, b]) {
        d.reopen();
        await d.sync();
        assert((await d.plan()).rows.every((r) => r.kind === "一致"));
        const only = scenario === "withdraw" ? note : moved;
        assert.deepEqual(
          d.v.getFiles().map((f) => f.path),
          [only],
        );
        assert.deepEqual(await d.read(only), mobile);
      }
      assert.equal(api.uploads.length, finalWrites);
    },
  );
}

// The disk fixtures have no access to a real recycle bin.
async function deletedPair(t) {
  const { a, b, api } = await pair(t);
  await a.v.createBinary(note, utf8("base").buffer);
  await a.sync([]);
  await b.sync();
  await a.v.adapter.rename(note, ".trash-test.md");
  await a.sync([[note, "delete"]]);
  await b.v.process(b.v.getFileByPath(note), () => "edit");
  b.reopen();
  const p = await b.plan();
  assert.equal(p.rows[0].kind, "冲突");
  const deletion = p.rows[0].heads[0];
  assert.equal(deletion.hash, null);
  return { a, b, api, p, choice: [[note, deletion.id]] };
}

test("disk: deletion preview cannot erase a later cloud edit; other files still transfer", async (t) => {
  const { a, b, api } = await pair(t);
  await a.v.createBinary(note, utf8("base").buffer);
  await a.v.createBinary(asset, bytes(1));
  await a.sync([]);
  await b.sync();
  await a.v.adapter.rename(note, ".trash-test.md");
  const p = await a.plan();
  assert.equal(p.rows.find((r) => r.path === note).kind, "本地删除");
  await b.v.process(b.v.getFileByPath(note), () => "edit");
  b.edit(2);
  await b.sync();
  const writes = api.uploads.length;
  await assert.rejects(a.sync([[note, "delete"]], p), /远程版本已变化/);
  a.reopen();
  assert.match((await a.sync()).last, /上传 0，下载 1，待处理 1/);
  assert.deepEqual(await a.read(asset), bytes(2));
  assert.deepEqual(await a.read(".trash-test.md"), utf8("base").buffer);
  assert.equal(await a.v.adapter.exists(note), false);
  const next = await a.plan();
  const row = next.rows.find((r) => r.path === note);
  assert.equal(row.kind, "冲突");
  await a.sync([[note, row.heads[0].id]], next);
  a.reopen();
  await a.sync();
  assert.deepEqual(await a.read(note), utf8("edit").buffer);
  assert.equal(api.uploads.length, writes);
});

for (const stage of ["before-trash", "after-trash"]) {
  test(
    "disk: offline draft survives interrupted trash, explicit restore only: " +
      stage,
    async (t) => {
      const { a, b, api, p, choice } = await deletedPair(t);
      const prior = b.state.base,
        writes = api.uploads.length;
      const trash = async (f) => b.v.adapter.rename(f.path, ".trash-test.md");
      b.trashFile = async (...args) => {
        assert.equal(args.length, 1);
        const [f] = args;
        if (stage === "after-trash") await trash(f);
        throw Error("trash interruption");
      };
      await assert.rejects(b.sync(choice, p), /trash interruption/);
      assert.deepEqual(b.state.base, prior);
      b.reopen();
      await b.sync();
      if (stage === "before-trash") {
        assert.equal((await b.plan()).rows[0].kind, "冲突");
        assert.deepEqual(await b.read(note), utf8("edit").buffer);
        b.trashFile = trash;
        await b.sync(choice);
      }
      for (const d of [a, b]) {
        d.reopen();
        await d.sync();
        await d.sync();
        assert.equal(await d.v.adapter.exists(note), false);
        assert.equal((await d.plan()).rows[0].kind, "一致");
      }
      assert.equal(api.uploads.length, writes);
      assert.deepEqual(await b.read(".trash-test.md"), utf8("edit").buffer);
      const list = await entries(b.v);
      assert.equal(list.length, 1);
      assert(list[0].protected);
      const saved = await readHistory(b.v, list[0]);
      assert.deepEqual(saved.data, utf8("edit").buffer);
      assert.deepEqual(await b.cloud(note), [utf8("base").buffer]);
      const { rollback } = require("./fake.cjs");
      await rollback(b.v, note, undefined, saved.data, noop);
      const before = (await b.plan()).ids.length;
      await b.sync();
      b.reopen();
      assert.equal((await b.plan(true)).rows[0].kind, "待手动上传");
      assert.equal((await b.plan()).ids.length, before);
      assert.equal(api.uploads.length, writes);
      await b.sync([], await b.plan(false));
      const after = (await b.plan()).ids.length;
      assert.equal(after, before + 1);
      for (const d of [a, b]) {
        d.reopen();
        await d.sync();
        await d.sync();
        assert.deepEqual(await d.read(note), saved.data);
        assert.equal((await d.plan()).ids.length, after);
      }
      assert.equal((await b.cloud(note)).length, 2);
      assert.equal((await entries(b.v)).length, 1);
    },
  );
}

test("disk: late change during protected archive keeps both local paths and rescan sees conflict", async (t) => {
  const { b, p, choice, api } = await deletedPair(t);
  const writes = api.uploads.length;
  const read = b.v.readBinary;
  let reads = 0;
  b.v.readBinary = async (file) => {
    const data = await read(file);
    if (++reads === 2) {
      await b.v.adapter.rename(note, moved);
      await b.v.createBinary(note, utf8("next").buffer);
    }
    return data;
  };
  let calls = 0;
  b.trashFile = async () => {
    calls++;
  };
  await assert.rejects(b.sync(choice, p), /变化|移动|替换/);
  assert.equal(calls, 0);
  b.reopen();
  await b.sync();
  assert.deepEqual(await b.read(moved), utf8("edit").buffer);
  assert.deepEqual(await b.read(note), utf8("next").buffer);
  assert.equal(api.uploads.length, writes);
  const kinds = new Map((await b.plan(true)).rows.map((r) => [r.path, r.kind]));
  assert.equal(kinds.get(note), "冲突");
  assert.equal(kinds.get(moved), "待手动上传");
  const records = await entries(b.v);
  assert.equal(records.length, 1);
  assert(records[0].protected);
  assert.deepEqual(
    (await readHistory(b.v, records[0])).data,
    utf8("edit").buffer,
  );
});

test("disk: edit after a deletion preview invalidates the decision", async (t) => {
  const { b, p, choice, api } = await deletedPair(t);
  const writes = api.uploads.length;
  await b.v.process(b.v.getFileByPath(note), () => "next");
  b.trashFile = async () => assert.fail("stale delete");
  await assert.rejects(b.sync(choice, p), /预览后本地文件已修改/);
  b.reopen();
  await b.sync();
  assert.equal((await b.plan()).rows[0].kind, "冲突");
  assert.deepEqual(await b.read(note), utf8("next").buffer);
  assert.equal((await entries(b.v)).length, 0);
  assert.equal(api.uploads.length, writes);
});
