const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { serialize, deserialize } = require("node:v8");
const {
  fake,
  Drive,
  Http,
  uuid,
  bind,
  vault,
  scan,
  apply,
  applyBatches,
  defaults,
  fileVersions,
  readVersion,
} = require("./fake.cjs");

const note = "测试 目录/重启.md";
const noop = () => {};
function device(api, id) {
  return new Drive(new Http(api.send, noop), {
    root: api.root,
    id,
    access: "fake-access",
    name: "restart",
  });
}

async function interrupted() {
  const api = fake(),
    id = uuid(),
    drive = device(api, id);
  await drive.initialize("demo");
  const channel = await drive.channel(id, true);
  const v = vault({ [note]: "first" });
  const state = bind(id, id, "demo");
  state.auto = true;
  const baseline = await apply(await scan(v, channel, state, noop), noop);
  let persisted = JSON.stringify(baseline);
  await v.process(v.getFileByPath(note), () => "second");
  const plan = await scan(v, channel, baseline, noop, true);
  assert.equal(plan.rows[0].kind, "上传");
  if (process.argv[2] === "--exit-before-index")
    channel.commit = async () => {
      process.stdout.write(serialize({ nodes: api.nodes, persisted }), () =>
        process.exit(78),
      );
      return new Promise(() => {});
    };
  await applyBatches(plan, noop, new Map(), defaults, (state) => {
    if (state.pending) {
      persisted = JSON.stringify(state);
      return;
    }
    // Exit at the storage boundary. Only the provider and OLD binding survive.
    const data = serialize({ nodes: api.nodes, persisted });
    process.stdout.write(data, () => process.exit(77));
  });
}

if (["--exit-before-save", "--exit-before-index"].includes(process.argv[2])) {
  interrupted().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
} else {
  test("restart before index: verify the immutable body without re-uploading", async () => {
    const child = spawnSync(
      process.execPath,
      [__filename, "--exit-before-index"],
      { timeout: 15000, windowsHide: true },
    );
    assert.ifError(child.error);
    assert.equal(child.status, 78, child.stderr.toString());
    const { nodes, persisted } = deserialize(child.stdout);
    const api = fake();
    for (const [path, item] of nodes)
      if (path !== api.root) api.add(path, item.data);
    const old = JSON.parse(persisted);
    const channel = await device(api, old.device).channel(old.id);
    assert.equal((await channel.list()).length, 1);
    const v = vault({ [note]: "second" });
    const result = await applyBatches(
      await scan(v, channel, old, noop, true),
      noop,
      new Map(),
      defaults,
      noop,
    );
    assert.equal(result.pending, undefined);
    assert.equal(result.cache.at(-1)[1].rev, old.pending.rev);
    assert.equal((await channel.list()).length, 2);
    assert.equal(
      [...api.nodes.keys()].filter((p) => p.endsWith("/" + note)).length,
      2,
    );
    assert.equal(api.uploads.length, 1);
    assert.equal(
      api.calls.some(
        (req) =>
          req.method === "POST" &&
          typeof req.body === "string" &&
          new URLSearchParams(req.body).get("path")?.includes("/files/"),
      ),
      false,
    );
    assert.equal(
      (await scan(v, channel, result, noop, true)).rows[0].kind,
      "一致",
    );
  });
  test("restart after remote commit before local checkpoint: no replay or silent overwrite", async () => {
    const child = spawnSync(
      process.execPath,
      [__filename, "--exit-before-save"],
      {
        timeout: 15000,
        windowsHide: true,
      },
    );
    assert.ifError(child.error);
    assert.equal(child.status, 77, child.stderr.toString());
    const { nodes, persisted } = deserialize(child.stdout);
    const api = fake();
    for (const [path, item] of nodes)
      if (path !== api.root) api.add(path, item.data);
    const old = JSON.parse(persisted);
    assert.equal(old.cache.length, 1);
    const channel = await device(api, old.device).channel(old.id);
    assert.equal((await channel.list()).length, 2);
    for (const content of ["second", "edited again"]) {
      const v = vault({ [note]: content });
      const plan = await scan(v, channel, JSON.parse(persisted), noop, true);
      const conflict = content !== "second";
      assert.equal(plan.rows[0].kind, conflict ? "冲突" : "一致");
      const result = await apply(plan, noop);
      assert.equal(result.cache.length, 2);
      if (conflict) assert.deepEqual(result.base, old.base);
      else assert.equal(result.base[0][1], plan.rows[0].heads[0].id);
      assert.equal(
        new TextDecoder().decode(v.getFileByPath(note).data),
        content,
      );
      const { versions } = await fileVersions(v, channel, result, note, noop);
      assert.equal(versions.length, 2);
      assert.equal(
        new TextDecoder().decode(
          await readVersion(channel, plan.rows[0].heads[0]),
        ),
        "second",
      );
      assert(!api.calls.some((req) => req.method === "POST"));
    }
  });
}
