const test = require("node:test"),
  assert = require("node:assert/strict");
const fs = require("node:fs"),
  path = require("node:path");
const {
  archive,
  entries,
  readHistory,
  rollback,
  digest,
  utf8,
  defaults,
  MiB,
  inventory,
  cleanup,
  root,
  fake,
  Drive,
  Http,
  uuid,
  bind,
  scan,
  applyBatches,
  Fingerprints,
} = require("./fake.cjs");
const noop = () => {};
const disk = require("./disk.cjs");
test("disk: two independent vaults, 201 notes and binary, serialized checkpoint recovery, hidden history", async (t) => {
  const api = fake(),
    id = uuid();
  async function device(deviceId, create) {
    const drive = new Drive(new Http(api.send, noop), {
      root: api.root,
      id: deviceId,
      access: "fake-access",
      name: "disk",
    });
    if (create) await drive.initialize("disk");
    const channel = await drive.channel(id, create),
      v = disk();
    t.diagnostic(path.basename(v.base));
    let state = bind(id, deviceId, "disk");
    state.attachments = true;
    let checkpoints = 0;
    return {
      v,
      channel,
      plan: () => scan(v, channel, state, noop),
      async sync(stop = false) {
        await applyBatches(
          await this.plan(),
          noop,
          new Map(),
          defaults,
          (next) => {
            state = JSON.parse(JSON.stringify(next));
            if (stop && !next.pending && ++checkpoints === 1)
              throw Error("restart");
          },
        );
        return state;
      },
    };
  }
  const a = await device(id, true),
    b = await device(uuid(), false);
  for (let i = 0; i < 201; i++)
    await a.v.createBinary("笔记" + i + ".md", utf8("电脑" + i).buffer);
  await a.v.createBinary("附件.bin", Uint8Array.of(0, 2, 255).buffer);
  await assert.rejects(a.sync(true), /restart/);
  assert.equal(
    (await a.plan()).rows.filter((r) => r.kind === "上传").length,
    102,
  );
  assert.equal((await a.sync()).cache.length, 3);
  assert.match((await b.sync()).last, /下载 202/);
  for (const f of a.v.getFiles())
    assert.deepEqual(
      await a.v.readBinary(f),
      await b.v.adapter.readBinary(f.path),
    );
  const note = "笔记100.md";
  await b.v.process(b.v.getFileByPath(note), () => "手机修改");
  await b.sync();
  const state = await a.sync();
  assert.deepEqual(await a.v.adapter.readBinary(note), utf8("手机修改").buffer);
  const history = await entries(a.v);
  assert.equal(history.length, 1);
  assert.deepEqual(
    (await readHistory(a.v, history[0])).data,
    utf8("电脑100").buffer,
  );
  assert(!fs.readdirSync(a.v.base).some((p) => p.startsWith("BVS-History-")));
  const fp = new Fingerprints();
  const read = a.v.readBinary;
  let reads = 0;
  a.v.readBinary = async (f) => {
    reads++;
    return read(f);
  };
  for (let n = 0; n < 2; n++)
    assert(
      (await scan(a.v, a.channel, state, noop, true, fp)).rows.every(
        (r) => r.kind === "一致",
      ),
    );
  assert.equal(reads, 202);
});
test("disk: attachment, text, independent capacity, hidden copies and failed rollback", async (t) => {
  const v = disk();
  t.diagnostic(path.basename(v.base));
  const bin = Uint8Array.from([0, 255, 23]).buffer;
  const next = Uint8Array.from([1, 254, 35]).buffer;
  await v.createBinary("附件.bin", bin);
  await rollback(v, "附件.bin", await digest(bin), next, noop);
  assert.deepEqual(await v.adapter.readBinary("附件.bin"), next);
  const original = utf8("before").buffer;
  await v.createBinary("笔记.md", original);
  await rollback(
    v,
    "笔记.md",
    await digest(original),
    utf8("after").buffer,
    noop,
  );
  await archive(v, "笔记.md", original, true, noop);
  for (let i = 0; i < 15; i++)
    await archive(v, "笔记.md", utf8("old" + i).buffer, false, noop);
  assert.equal(await cleanup(v, defaults, noop), 5);
  const list = await entries(v);
  assert.equal(list.length, 12);
  const protectedItems = await Promise.all(
    list.filter((e) => e.protected).map((e) => readHistory(v, e)),
  );
  assert.deepEqual(protectedItems.find((e) => e.path === "附件.bin").data, bin);
  assert.deepEqual(
    protectedItems.find((e) => e.path === "笔记.md").data,
    original,
  );
  assert.equal((await v.adapter.list(root)).files.length, 12);
  const big = new ArrayBuffer(MiB);
  await v.createBinary("大.bin", big);
  await assert.rejects(
    rollback(v, "大.bin", await digest(big), next, noop, {
      ...defaults,
      protectedMiB: 1,
    }),
    /保护副本空间不足/,
  );
  assert.deepEqual(await v.adapter.readBinary("大.bin"), big);
  assert.equal(inventory(v).accepted.length, 3);
  assert(!fs.readdirSync(v.base).some((p) => p.startsWith("BVS-History-")));
});
