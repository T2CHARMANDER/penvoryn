const test = require("node:test"),
  assert = require("node:assert/strict");
const disk = require("./disk.cjs"),
  fs = require("node:fs"),
  path = require("node:path");
const {
  fake,
  uuid,
  Drive,
  Http,
  bind,
  scan,
  applyBatches,
  defaults,
  entries,
  readHistory,
  root,
} = require("./fake.cjs");
const noop = () => {};
const childProcess = require("node:child_process");
const { serialize, deserialize } = require("node:v8");
const asset = "中断.png";
const before = Uint8Array.of(0, 1, 255).buffer;
const after = Uint8Array.of(0, 3, 255).buffer;
async function receiver(api, id, device) {
  return new Drive(new Http(api.send, noop), {
    root: api.root,
    id: device,
    access: "fake-access",
    name: "disk",
  }).channel(id);
}

async function stopDuringDownload(stage) {
  const api = fake(),
    id = uuid(),
    dev = uuid();
  const drive = new Drive(new Http(api.send, noop), {
    root: api.root,
    id,
    access: "fake-access",
    name: "disk",
  });
  await drive.initialize("disk");
  const from = await drive.channel(id, true),
    to = await receiver(api, id, dev);
  const sender = require("./fake.cjs").vault({ [asset]: before }),
    target = disk();
  const state = (device) => ({
    ...bind(id, device, "disk"),
    auto: true,
    attachments: true,
    controlled: false,
  });
  const sync = async (v, c, s) =>
    applyBatches(
      await scan(v, c, s, noop, true),
      noop,
      new Map(),
      defaults,
      noop,
    );
  const sent = await sync(sender, from, state(id));
  const saved = await sync(target, to, state(dev));
  sender.getFileByPath(asset).data = after;
  await sync(sender, from, sent);
  const stop = () =>
    new Promise(() => {
      process.stdout.write(
        serialize({ nodes: api.nodes, saved, dir: target.base }),
        () => process.exit(78),
      );
    });
  const move = target.adapter.rename,
    create = target.createBinary;
  if (stage === "moved")
    target.adapter.rename = async (...args) => {
      await move(...args);
      return stop();
    };
  if (stage === "created")
    target.createBinary = async (...args) => {
      await create(...args);
      return stop();
    };
  if (stage === "network") to.fetch = stop;
  await sync(target, to, saved);
}

if (process.argv[2] === "exit-download") {
  stopDuringDownload(process.argv[3]).catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
} else
  for (const stage of [
    "network",
    "moved",
    "created",
    "recreated",
    "tampered",
    "changed-after-preview",
  ]) {
    test("download process exit: " + stage, async (t) => {
      const child = childProcess.spawnSync(
        process.execPath,
        [
          __filename,
          "exit-download",
          ["network", "created"].includes(stage) ? stage : "moved",
        ],
        { timeout: 15000, windowsHide: true },
      );
      assert.ifError(child.error);
      assert.equal(child.status, 78, child.stderr.toString());
      const { nodes, saved, dir } = deserialize(child.stdout);
      assert.equal(path.dirname(dir), path.resolve(".runtime"));
      t.diagnostic(path.basename(dir));
      const api = fake();
      for (const [p, n] of nodes) if (p !== api.root) api.add(p, n.data);
      const v = disk(dir),
        c = await receiver(api, saved.id, saved.device);
      const edit = Uint8Array.of(9, 9, 9).buffer;
      const temp = (await v.adapter.exists(root))
        ? (await v.adapter.list(root)).files.find((f) => f.endsWith(".bin"))
        : undefined;
      assert.equal(!!temp, stage !== "network");
      if (stage === "recreated") await v.createBinary(asset, edit);
      const corrupt = () =>
        fs.writeFileSync(path.join(dir, temp), Buffer.from(edit), {
          flag: "r+",
        });
      if (stage === "tampered") corrupt();
      const plan = await scan(v, c, saved, noop, true);
      if (stage === "recreated" || stage === "tampered") {
        assert.equal(plan.rows[0].kind, "冲突");
        const done = await applyBatches(plan, noop, new Map(), defaults, noop);
        assert.deepEqual(done.base, saved.base);
        if (stage === "recreated")
          assert.deepEqual(await v.adapter.readBinary(asset), edit);
        else assert(!(await v.adapter.exists(asset)));
        assert.deepEqual(
          await v.adapter.readBinary(temp),
          stage === "tampered" ? edit : before,
        );
        assert(!api.calls.some((r) => r.method === "POST"));
        return;
      }
      assert.equal(plan.rows[0].kind, stage === "created" ? "一致" : "下载");
      if (stage === "changed-after-preview") {
        corrupt();
        await assert.rejects(
          applyBatches(plan, noop, new Map(), defaults, noop),
          /中断记录/,
        );
        assert(!(await v.adapter.exists(asset)));
        assert.deepEqual(await v.adapter.readBinary(temp), edit);
        return;
      }
      const done = await applyBatches(plan, noop, new Map(), defaults, noop);
      assert.deepEqual(await v.adapter.readBinary(asset), after);
      assert.equal((await scan(v, c, done, noop, true)).rows[0].kind, "一致");
      const history = await entries(v);
      assert.equal(history.length, 1);
      assert.deepEqual((await readHistory(v, history[0])).data, before);
      assert.deepEqual(fs.readdirSync(path.join(dir, root)), [
        path.basename(history[0].file),
      ]);
      assert(!api.calls.some((r) => r.method === "POST"));
    });
  }
