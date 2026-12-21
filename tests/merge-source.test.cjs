const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  vault,
  bind,
  uuid,
  utf8,
  digest,
  scan,
  apply,
  entries,
  readHistory,
} = require("./fake.cjs");
const noop = () => {};

// Two independently committed roots for the same path. The third commit
// would resolve both roots, so it must not be published on a stale choice.
async function fork(path, local = "local", selected = "cloud") {
  const state = bind(uuid(), uuid(), "test");
  state.attachments = true;
  const v = vault(local === null ? {} : { [path]: local });
  const index = new Map();
  const data = new Map();
  async function publish(raw) {
    const id = await digest(raw);
    index.set(id, raw);
    return id;
  }
  async function branch(body) {
    const rev = uuid();
    const bytes = body === null ? null : utf8(body).buffer;
    data.set(rev, bytes);
    const change = {
      path,
      size: bytes?.byteLength ?? 0,
      hash: bytes && (await digest(bytes)),
      parents: [],
    };
    return publish(
      utf8(
        JSON.stringify({
          v: 1,
          rev,
          vault: state.id,
          device: uuid(),
          time: Date.now(),
          changes: [change],
        }),
      ).buffer,
    );
  }
  await branch("other");
  const pick = await branch(selected);
  const channel = {
    id: state.id,
    device: state.device,
    list: async () => [...index.keys()],
    entry: async (id) => index.get(id),
    fetch: async (rev) => data.get(rev),
    commit: publish,
    send: async (rev, name, bytes) => {
      assert.equal(name, path);
      data.set(rev, bytes);
    },
  };
  const plan = () => scan(v, channel, state, noop);
  const p = await plan();
  assert.equal(p.rows[0].heads.length, 2);
  const merge = (trashFile) =>
    apply(
      p,
      noop,
      new Map([[path, pick]]),
      undefined,
      undefined,
      undefined,
      trashFile,
    );
  return { v, channel, index, plan, merge };
}

for (const [path, local, change] of [
  ["x.md", "local", "rename"],
  ["x.png", "local", "replace"],
  ["x.md", null, "replace"],
  ["x.md", "cloud", "rename"],
  ["x.png", "local", "edit"],
  ["x.md", "local", "same stat"],
]) {
  test(`merge source: ${path} from ${local}, ${change} after sending`, async () => {
    const { v, channel, index, plan, merge } = await fork(path, local);
    const heads = [...index.keys()];
    const original = channel.send;
    channel.send = async (...args) => {
      await original(...args);
      const f = v.getFileByPath(path);
      assert.deepEqual(f.data, utf8("cloud").buffer);
      if (change === "rename" || change === "replace") {
        await v.rename(f, "moved-" + path);
        if (change === "replace") await v.createBinary(path, f.data);
      } else {
        await v.process(f, () => (change === "edit" ? "recent edit" : "fresh"));
      }
    };
    await assert.rejects(merge(), /变化|移动|替换|修改/);
    assert.deepEqual([...index.keys()], heads);
    const conflict = (await plan()).rows.find((r) => r.path === path);
    assert.equal(conflict.kind, "冲突");
    assert.deepEqual(
      conflict.heads.map((h) => h.id),
      heads,
    );
    if (change === "rename" || change === "replace") {
      assert.deepEqual(
        v.getFileByPath("moved-" + path).data,
        utf8("cloud").buffer,
      );
      if (change === "replace")
        assert.deepEqual(v.getFileByPath(path).data, utf8("cloud").buffer);
    } else {
      assert.deepEqual(
        v.getFileByPath(path).data,
        utf8(change === "edit" ? "recent edit" : "fresh").buffer,
      );
    }
    if (local === "local") {
      const [copy] = await entries(v);
      assert(copy.protected);
      assert.deepEqual((await readHistory(v, copy)).data, utf8(local).buffer);
    }
  });
}

for (const [path, local, selected] of [
  ["x.png", "local", "cloud"],
  ["x.md", "local", ""],
  ["x.md", "local", null],
]) {
  test(`merge source: stable choice ${path} → ${selected}`, async () => {
    const { v, index, plan, merge } = await fork(path, local, selected);
    if (selected === null) {
      await assert.rejects(merge(), /手动确认删除/);
      assert.equal(index.size, 2);
      assert.deepEqual(v.getFileByPath(path).data, utf8(local).buffer);
    }
    await merge(async (file) => {
      assert.equal(selected, null);
      assert.equal(file, v.getFileByPath(path));
      const [copy] = await entries(v);
      assert(copy.protected);
      assert.deepEqual((await readHistory(v, copy)).data, utf8(local).buffer);
      return v.entries.delete(file.path);
    });
    assert.equal(index.size, 3);
    const [row] = (await plan()).rows;
    assert.equal(row.kind, "一致");
    assert.equal(row.heads.length, 1);
    if (selected === null) assert(!v.getFileByPath(path));
    else assert.deepEqual(v.getFileByPath(path).data, utf8(selected).buffer);
  });
}
