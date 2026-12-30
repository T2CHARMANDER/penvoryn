const { test } = require("node:test"),
  assert = require("node:assert/strict"),
  fs = require("node:fs"),
  path = require("node:path"),
  crypto = require("node:crypto");
const { load, harness } = require("./core-host.cjs"),
  disk = require("./disk.cjs");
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
test("partial stage must match source before resume", async () => {
  const v = disk();
  global.window = { require };
  try {
    v.adapter.getBasePath = () => v.base;
    v.getFolderByPath = () => null;
    const h = await harness(api, {}, "oneway", null, true, v);
    const body = new Uint8Array(17 * 1024 ** 2 + 123);
    body[body.length - 1] = 11;
    body[7] = 44;
    const hash = await api.digest(body.buffer),
      target = "test.bin",
      stage = path.join(v.base, ".bvs-history-v1/incoming-" + hash + ".bin");
    const apply = (chunks) =>
      h.local.apply(
        target,
        undefined,
        { size: body.length, hash },
        chunks,
        async () => {},
      );
    const interrupted = async function* () {
      yield body.slice(0, api.MAX).buffer;
      throw Error("drop");
    };
    await assert.rejects(apply(interrupted()), /drop/);
    assert.equal(fs.statSync(stage).size, api.MAX);
    assert.deepEqual(await api.staging(v), { count: 1, bytes: api.MAX });
    for (let i = 0; i < 19; i++)
      fs.writeFileSync(
        path.join(
          path.dirname(stage),
          "incoming-" + i.toString(16).padStart(64, "0") + ".bin",
        ),
        Buffer.of(i),
      );
    assert.deepEqual(await api.staging(v), { count: 20, bytes: api.MAX + 19 });
    await assert.rejects(h.local.allowNewStage(), /暂存积压/);
    const slice = body.slice(0, 128);
    slice[7] = 1;
    fs.writeFileSync(stage, slice);
    await assert.rejects(apply(api.split(body.buffer)), /一致/);
    assert.equal(fs.statSync(stage).size, 128);
    assert.equal(fs.readFileSync(stage)[7], 1);
    assert(!fs.existsSync(path.join(v.base, target)));
    fs.writeFileSync(stage, body.subarray(0, 128));
    await apply(api.split(body.buffer));
    assert(!fs.existsSync(stage));
    assert.equal(
      crypto
        .createHash("sha256")
        .update(fs.readFileSync(path.join(v.base, target)))
        .digest("hex"),
      hash,
    );
  } finally {
    delete global.window;
    assert.equal(path.dirname(v.base), path.resolve(".runtime"));
    assert(path.basename(v.base).startsWith("disk-060-"));
    fs.rmSync(v.base, { recursive: true });
  }
});
test("desktop 101 MiB upload, streaming download and verify, no overwrite when destination races", async () => {
  const a = disk(),
    b = disk();
  const size = 101 * 1024 ** 2 + 37;
  const name = "example.bin",
    dest = path.join(b.base, name);
  const bytes = new Uint8Array(size);
  bytes[size - 1] = 100;
  const hash = crypto.createHash("sha256").update(bytes).digest("hex");
  const f = await a.createBinary(name, bytes.buffer);
  f.stat.mtime = fs.statSync(path.join(a.base, name)).mtimeMs;
  global.window = { require };
  for (const v of [a, b]) {
    v.adapter.getBasePath = () => v.base;
    v.getFolderByPath = () => null;
    v.readBinary = async () => assert.fail("must not fully buffer");
  }
  try {
    const x = await harness(api, {}, "oneway", null, true, a),
      y = await harness(api, {}, "oneway", x.store, true, b);
    assert.equal((await x.run("upload")).stats.up, 1);
    assert.equal(x.store.data.objects.size, 2);
    const initial = await y.scan("download");
    fs.writeFileSync(dest, "race", { flag: "wx" });
    const race = await y.apply(initial);
    assert.equal(race.stats.pending, 1);
    assert.equal(race.stats.down, 0);
    assert.equal(y.ledger.base.size, 0);
    assert.equal(fs.readFileSync(dest, "utf8"), "race");
    fs.renameSync(dest, path.join(b.base, "race.bin"));
    assert.equal((await y.run("download")).stats.down, 1);
    assert.equal(
      crypto.createHash("sha256").update(fs.readFileSync(dest)).digest("hex"),
      hash,
    );
  } finally {
    delete global.window;
    for (const v of [a, b]) {
      assert.equal(path.dirname(v.base), path.resolve(".runtime"));
      assert(path.basename(v.base).startsWith("disk-060-"));
      fs.rmSync(v.base, { recursive: true });
    }
  }
});
test("stop during exclusive copy finishes one verified item and keeps a changed or partial stage", async () => {
  const v = disk();
  let stopped = false,
    valid = true;
  const promises = {
    ...fs.promises,
    copyFile: async (...args) => {
      await fs.promises.copyFile(...args);
      stopped = true;
    },
  };
  global.window = {
    require: (mod) => (mod === "fs" ? { promises } : require(mod)),
  };
  try {
    v.adapter.getBasePath = () => v.base;
    v.getFolderByPath = () => null;
    const host = { vault: v };
    const check = () => {
      if (stopped) throw Error("stopped");
    };
    const identity = () => {
      if (!valid) throw Error("identity");
    };
    const local = new api.Local(
      host,
      true,
      api.defaults,
      () => {},
      check,
      undefined,
      undefined,
      identity,
    );
    const pathName = "isolated.bin",
      content = new Uint8Array(16 * 1024 ** 2 + 11);
    content[12] = 3;
    const size = content.byteLength,
      hash = await api.digest(content.buffer);
    const stage = path.join(
        v.base,
        ".bvs-history-v1/incoming-" + hash + ".bin",
      ),
      dest = path.join(v.base, pathName);
    await local.apply(
      pathName,
      undefined,
      { size, hash },
      api.split(content.buffer),
      async () => {},
    );
    assert(stopped);
    assert.equal(fs.existsSync(stage), false);
    assert.equal(
      crypto.createHash("sha256").update(fs.readFileSync(dest)).digest("hex"),
      hash,
    );
    assert.throws(() => local.guard(), /stopped/);
    stopped = false;
    const reconcile = () =>
      local.reconcileStages([{ path: pathName, size, hash }]);
    fs.writeFileSync(stage, content.slice(0, 11), { flag: "wx" });
    await reconcile();
    assert.equal(fs.statSync(stage).size, 11);
    const changed = content.slice();
    changed[12] = 44;
    fs.writeFileSync(stage, changed);
    await reconcile();
    assert.equal(fs.readFileSync(stage)[12], 44);
    fs.writeFileSync(stage, content);
    fs.writeFileSync(dest, changed);
    await reconcile();
    assert(fs.existsSync(stage));
    fs.writeFileSync(dest, content);
    await reconcile();
    assert(!fs.existsSync(stage));
    assert(fs.existsSync(dest));
    valid = false;
    assert.throws(() => local.finish(), /identity/);
  } finally {
    delete global.window;
    assert(
      path.dirname(v.base) === path.resolve(".runtime") &&
        path.basename(v.base).startsWith("disk-060-"),
    );
    fs.rmSync(v.base, { recursive: true });
  }
});
