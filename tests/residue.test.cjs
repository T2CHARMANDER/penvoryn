const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  fake,
  Drive,
  Http,
  uuid,
  vault,
  bind,
  scan,
  applyBatches,
  defaults,
  utf8,
  planResidue,
  loadBinding,
  saveBinding,
} = require("./fake.cjs");
const noop = () => {};
const day = 86400000;
for (const change of ["identity", "body", "reappeared"]) {
  test("safety823 draft late " + change, async () => {
    const t = await setup();
    const rev = await t.interrupt("first");
    await t.edit("base");
    await t.run();
    const key = t.bodies().find((p) => p.includes(rev));
    const item = t.api.nodes.get(key);
    if (change === "reappeared") t.api.nodes.delete(key);
    const p = await t.preview();
    if (change === "reappeared") {
      const inspect = t.c.inspectOld;
      t.c.inspectOld = async (...args) => {
        const result = await inspect(...args);
        t.api.nodes.set(key, item);
        return result;
      };
    } else {
      const remove = t.c.removeOld;
      t.c.removeOld = async (...args) => {
        const check = args[4];
        args[4] = async () => {
          await check();
          if (change === "identity") item.fs_id += 8888;
          else item.data = utf8("other").buffer;
        };
        return remove(...args);
      };
    }
    await assert.rejects(p.execute(true, noop, t.save), /变化/);
    assert.equal(t.deletes(), 0);
    assert.ok(t.api.nodes.has(key));
    assert.equal(t.state().drafts.length, 1);
  });
}
async function setup() {
  const api = fake(),
    id = uuid(),
    v = vault({ "笔记.md": "base" }),
    drive = new Drive(new Http(api.send, noop), {
      id,
      access: "fake-access",
      root: api.root,
      name: "demo",
    });
  await drive.initialize("demo");
  const c = await drive.channel(id, true);
  // App.loadLocalStorage returns null for an unused vault slot.
  let stored = "null";
  const app = {
    saveLocalStorage(_, s) {
      stored = JSON.stringify(s);
    },
    loadLocalStorage() {
      return JSON.parse(stored);
    },
  };
  const save = (s) => saveBinding(app, s),
    state = () => loadBinding(app);
  save(bind(id, id, "demo"));
  const run = async (auto = false) =>
    applyBatches(
      await scan(v, c, state(), noop, auto),
      noop,
      new Map(),
      defaults,
      save,
    );
  await run();
  const edit = (val) => v.process(v.getFileByPath("笔记.md"), () => val);
  const interrupt = async (val) => {
    await edit(val);
    const commit = c.commit;
    c.commit = async () => {
      throw Error("offline");
    };
    try {
      await assert.rejects(run(), /offline/);
    } finally {
      c.commit = commit;
    }
    return state().pending.rev;
  };
  const preview = (now = Date.now() + 2 * day) =>
    planResidue(v, c, state(), noop, now);
  const bodies = () => [...api.nodes.keys()].filter((p) => p.endsWith(".md"));
  const deletes = () =>
    api.calls.filter((r) => r.url.includes("filemanager")).length;
  return {
    api,
    c,
    v,
    save,
    state,
    run,
    edit,
    interrupt,
    preview,
    bodies,
    deletes,
  };
}
for (const problem of ["content", "size", "identity", "read failure"])
  test("review isolation: " + problem, async () => {
    const t = await setup();
    const old = await t.interrupt("first");
    const safe = await t.interrupt("second");
    await t.edit("base");
    await t.run();
    const key = t.bodies().find((path) => path.includes(old));
    const item = t.api.nodes.get(key);
    if (problem === "read failure") {
      const inspect = t.c.inspectOld;
      t.c.inspectOld = async (...args) => {
        if (args[0] === safe) throw Error("network");
        return inspect(...args);
      };
      await assert.rejects(t.preview(), /network/);
      assert.equal(t.deletes(), 0);
      assert.equal(t.state().drafts.length, 2);
      return;
    }
    if (problem === "identity") item.fs_id += 100000;
    else if (problem === "size") item.size++;
    else item.data = utf8("other").buffer;
    const p = await t.preview();
    assert.deepEqual(
      p.skipped.map((x) => x.rev),
      [old],
    );
    assert.deepEqual(
      p.items.map((x) => x.rev),
      [safe],
    );
    assert.equal(t.deletes(), 0);
    assert.equal(await p.execute(true, noop, t.save), 1);
    assert.ok(t.api.nodes.has(key));
    assert.deepEqual(
      t.state().drafts.map((x) => x.rev),
      [old],
    );
    const retry = await t.preview();
    assert.equal(retry.items.length, 0);
    await assert.rejects(retry.execute(true, noop, t.save));
    assert.equal(t.deletes(), 1);
  });
test("review isolation: a full page of replaced objects does not hide the next page", async () => {
  const t = await setup();
  for (let i = 0; i < 21; i++)
    await t.v.createBinary(i + ".md", utf8("abcd").buffer);
  const rev = await t.interrupt("temp");
  await t.edit("final");
  await t.run();
  const list = t.state().drafts[0].files;
  const changed = list
    .slice(0, 20)
    .map((f) => t.bodies().find((path) => path.endsWith(rev + "/" + f.path)));
  for (const path of changed) t.api.nodes.get(path).data = utf8("swap").buffer;
  let inspected = 0;
  const inspect = t.c.inspectOld;
  t.c.inspectOld = async (...args) => {
    inspected++;
    return inspect(...args);
  };
  const first = await t.preview();
  assert.equal(inspected, 20);
  assert.equal(first.items.length, 0);
  assert.equal(first.skipped.length, 20);
  assert.equal(first.next, 20);
  const second = await planResidue(
    t.v,
    t.c,
    t.state(),
    noop,
    Date.now() + 2 * day,
    first.next,
  );
  assert.equal(inspected, 22);
  assert.equal(second.next, undefined);
  assert.equal(second.items.length, 2);
  assert.equal(t.deletes(), 0);
  await second.execute(true, noop, t.save);
  assert.equal(t.deletes(), 2);
  assert.equal(t.state().drafts[0].files.length, 20);
  assert(changed.every((path) => t.api.nodes.has(path)));
});
test("controlled retry: idle checks between confirmations do not duplicate stored bodies", async () => {
  const t = await setup();
  const path = "手机待确认.md";
  await t.v.createBinary(path, utf8("hold-819").buffer);
  const commit = t.c.commit;
  t.c.commit = async () => {
    throw Error("interrupted");
  };
  for (let i = 0; i < 3; i++) {
    await assert.rejects(t.run(), /interrupted/);
    await t.run(true);
    assert.match(t.state().last, /上传 0，下载 0，待处理 1/);
    assert.equal((await t.c.list()).length, 1);
  }
  t.c.commit = commit;
  await t.run();
  assert.equal((await t.c.list()).length, 2);
  assert.equal(t.bodies().filter((p) => p.endsWith("/" + path)).length, 1);
  assert.equal(t.state().pending, undefined);
  assert.equal(t.state().drafts.length, 0);
  assert.equal(t.deletes(), 0);
});
for (const mode of [
  "downloads",
  "edited",
  "conflict",
  "lost reply",
  "unrelated upload",
]) {
  test("controlled retry: " + mode, async () => {
    const t = await setup();
    const path = "手机待确认.md";
    const file = await t.v.createBinary(path, utf8("hold-819").buffer);
    const commit = t.c.commit;
    t.c.commit = async (data) => {
      if (mode === "lost reply") await commit(data);
      throw Error("interrupted");
    };
    await assert.rejects(t.run(), /interrupted/);
    const ticket = t.state().pending;
    t.c.commit = commit;
    if (mode === "downloads" || mode === "conflict") {
      const id = uuid();
      const peer = await new Drive(new Http(t.api.send, noop), {
        root: t.api.root,
        id,
        access: "fake-access",
        name: "peer",
      }).channel(t.state().id);
      const v = vault();
      let s = bind(t.state().id, id, "demo");
      if (mode === "conflict")
        await v.createBinary(path, utf8("peer-819").buffer);
      else
        for (let i = 0; i < 101; i++)
          await v.createBinary(i + ".md", utf8("peer").buffer);
      await applyBatches(
        await scan(v, peer, s, noop),
        noop,
        new Map(),
        defaults,
        (next) => {
          s = next;
        },
      );
    }
    if (mode === "edited") await t.v.process(file, () => "edit-819");
    if (mode === "unrelated upload") await t.edit("new");
    const before = t.api.uploads.length;
    await t.run(true);
    await t.run(true);
    assert.equal(
      t.api.uploads.length - before,
      mode === "unrelated upload" ? 2 : 0,
    );
    const read = (p) => new TextDecoder().decode(t.v.getFileByPath(p).data);
    assert.equal(read(path), mode === "edited" ? "edit-819" : "hold-819");
    if (mode === "downloads") {
      assert.equal(read("100.md"), "peer");
      assert.equal(t.v.getFiles().length, 103);
      assert.deepEqual(t.state().pending, ticket);
      assert.equal((await t.preview()).items.length, 0);
      await t.run();
      assert.equal(t.api.uploads.length - before, 1, "index only");
      assert.equal(t.state().drafts.length, 0);
    } else if (mode === "lost reply") {
      assert.equal((await t.c.list()).length, 2);
      assert.equal(t.state().drafts.length, 0);
      assert.match(t.state().last, /待处理 0/);
    } else {
      assert.equal((await t.preview()).items[0].rev, ticket.rev);
      assert.match(t.state().last, /待处理 1/);
      if (mode === "conflict") {
        const p = await scan(t.v, t.c, t.state(), noop);
        assert.equal(p.rows.find((r) => r.path === path).kind, "冲突");
      } else if (mode === "edited") {
        await t.run();
        const newest = t
          .state()
          .cache.find(([id]) => id === new Map(t.state().base).get(path))[1];
        assert.notEqual(newest.rev, ticket.rev);
        assert.equal(
          new TextDecoder().decode(await t.c.fetch(newest.rev, path)),
          "edit-819",
        );
      }
    }
    assert.equal(t.state().pending, undefined);
    assert.equal(t.deletes(), 0);
  });
}
test("manual reversion to base still allows settling an abandoned batch", async () => {
  const t = await setup();
  await t.interrupt("temp");
  await t.edit("base");
  const p = await scan(t.v, t.c, t.state(), noop);
  assert.equal(require("./fake.cjs").unchangedPlan(p), false);
  await t.run();
  assert.equal((await t.preview()).items.length, 1);
  assert.equal((await t.c.list()).length, 1);
});
test("abandoned uploads: partial cleanup resumes only remaining files", async () => {
  const t = await setup();
  await t.interrupt("first");
  await t.interrupt("second");
  await t.edit("last");
  await t.run();
  const p = await t.preview();
  const remove = t.c.removeOld;
  let n = 0;
  t.c.removeOld = async (...args) => {
    if (++n === 2) throw Error("offline");
    await remove(...args);
  };
  await assert.rejects(p.execute(true, noop, t.save), /offline/);
  assert.equal(t.deletes(), 1);
  const again = await t.preview();
  assert.equal(again.items.length, 1);
  assert.equal(again.items[0].rev, p.items[1].rev);
  await again.execute(true, noop, t.save);
  assert.equal(t.deletes(), 2);
  assert.equal(t.bodies().length, 2);
});
test("abandoned uploads: byte allowance protects the next write without deleting anything", async () => {
  const t = await setup();
  await t.interrupt("draft");
  await t.edit("base");
  await t.run();
  const s = t.state();
  const { draft, full } = require("./fake.cjs").residue;
  const files = Array.from({ length: 32 }, (_, i) => ({
    path: i + ".md",
    size: 2097152,
    hash: "a".repeat(64),
    number: i + 1,
  }));
  s.drafts = [await draft(s, uuid(), Date.now(), files)];
  assert.equal(full(s.drafts), true);
  assert.equal(full([{ ...s.drafts[0], files: files.slice(1) }]), false);
  t.save(s);
  await t.edit("new");
  await assert.rejects(t.run(), /保护上限/);
  assert.equal(t.bodies().length, 2);
  assert.equal(t.deletes(), 0);
});
test("abandoned uploads: multiple replacements survive restart; reclaim without touching history", async () => {
  const t = await setup();
  const old = await t.interrupt("draft1");
  await t.interrupt("draft2");
  await t.edit("final");
  await t.run();
  assert.equal(t.bodies().length, 4);
  assert.equal(t.state().drafts?.length, 2);
  assert.equal((await t.preview(Date.now())).items.length, 0);
  const plan = await t.preview();
  assert.equal(plan.items.length, 2);
  assert.equal(plan.items[0].rev, old);
  assert.equal(t.deletes(), 0);
  await assert.rejects(plan.execute(false, noop, t.save));
  await plan.execute(true, noop, t.save);
  assert.equal(t.deletes(), 2);
  assert.equal(t.bodies().length, 2);
  assert.deepEqual(
    t.bodies().map((p) => new TextDecoder().decode(t.api.nodes.get(p).data)),
    ["base", "final"],
  );
  assert.equal((await t.c.list()).length, 2);
  assert.equal((await t.preview()).items.length, 0);
  await assert.rejects(plan.execute(true, noop, t.save));
});
for (const scenario of [
  "late commit",
  "identity",
  "changed body",
  "cancel",
  "missing",
  "lost delete reply",
  "tamper",
  "foreign device",
  "changed before delete",
  "commit during final lookup",
  "commit during final body verification",
  "swap while rechecking last index",
]) {
  test("abandoned uploads: " + scenario, async () => {
    const t = await setup();
    let delayed;
    const commit = t.c.commit;
    const rev = await t.interrupt("draft");
    const body = t.bodies().find((p) => p.includes(rev));
    const item = t.api.nodes.get(body);
    t.c.commit = async (raw) => {
      delayed = raw;
      throw Error("lost");
    };
    await assert.rejects(t.run(), /lost/);
    t.c.commit = commit;
    assert.equal((await t.preview()).items.length, 0);
    await t.edit("base");
    await t.run();
    if (scenario === "tamper") {
      const s = t.state();
      s.drafts[0].files[0].path = "changed.md";
      t.save(s);
      await assert.rejects(t.preview(), /绑定/);
    } else if (scenario === "foreign device") {
      t.c.device = uuid();
      await assert.rejects(t.preview(), /授权/);
    } else if (scenario === "missing") {
      t.api.nodes.delete(body);
      const p = await t.preview();
      assert.equal(p.items[0].missing, true);
      await p.execute(true, noop, t.save);
      assert.deepEqual(t.state().drafts, []);
    } else {
      const p = await t.preview();
      assert.equal(p.items.length, 1);
      if (scenario === "late commit") await commit(delayed);
      if (scenario === "identity") item.fs_id += 9999;
      if (scenario === "commit during final lookup") {
        const remove = t.c.removeOld;
        t.c.removeOld = async (...args) => {
          await commit(delayed);
          return remove(...args);
        };
      }
      if (scenario === "changed body") item.data = utf8("wrong").buffer;
      if (
        scenario === "commit during final body verification" ||
        scenario === "swap while rechecking last index"
      ) {
        const remove = t.c.removeOld;
        let injected = false;
        t.c.removeOld = async (...args) => {
          const check = args[6];
          args[6] = async () => {
            if (scenario.startsWith("commit")) {
              await commit(delayed);
              injected = true;
            }
            await check();
            if (scenario.startsWith("swap")) {
              item.fs_id += 50000;
              injected = true;
            }
          };
          return remove(...args);
        };
        await assert.rejects(p.execute(true, noop, t.save), /变化/);
        assert(injected);
        assert(t.api.nodes.has(body));
        assert.equal(t.state().drafts.length, 1);
        assert.equal(t.deletes(), 0);
        return;
      }
      if (scenario === "changed before delete") {
        const inspect = t.c.inspectOld;
        t.c.inspectOld = async (...args) => {
          const result = await inspect(...args);
          await commit(delayed);
          return result;
        };
      }
      if (scenario === "lost delete reply") {
        const remove = t.c.removeOld;
        t.c.removeOld = async (...args) => {
          await remove(...args);
          throw Error("lost");
        };
        await assert.rejects(p.execute(true, noop, t.save), /lost/);
        const again = await t.preview();
        assert.equal(again.items[0].missing, true);
        await again.execute(true, noop, t.save);
        assert.equal(t.deletes(), 1);
        return;
      }
      await assert.rejects(
        p.execute(
          true,
          () => {
            if (scenario === "cancel") throw Error("stop");
          },
          t.save,
        ),
      );
      if (scenario === "late commit") {
        assert.equal((await t.preview()).items.length, 0);
        await t.run();
        assert.equal(t.state().drafts.length, 0);
      }
    }
    assert.equal(t.deletes(), 0);
  });
}
test("abandoned uploads: failures before first write do not consume any allowance", async () => {
  const t = await setup();
  for (let i = 0; i < 100; i++)
    await t.v.createBinary(i + ".md", utf8("test").buffer);
  const original = t.c.send;
  t.c.send = async () => {
    throw Error("early");
  };
  for (let i = 0; i < 6; i++) {
    await t.edit("changed" + i);
    // Ensure the first batch itself changes.
    await t.v.process(t.v.getFileByPath("0.md"), () => String(i));
    await assert.rejects(t.run(), /early/);
  }
  t.c.send = original;
  await t.v.process(t.v.getFileByPath("0.md"), () => "final");
  await t.run();
  assert.equal(t.state().drafts.length, 0);
  assert.equal(t.bodies().length, 102);
});
test("abandoned uploads: repeated changes cap writes and require a fresh preview for each 20 files", async () => {
  const t = await setup();
  for (let i = 0; i < 100; i++)
    await t.v.createBinary(i + ".md", utf8("test").buffer);
  const commit = t.c.commit;
  t.c.commit = async () => {
    throw Error("early");
  };
  for (let i = 0; i < 6; i++) {
    await t.v.process(t.v.getFileByPath("0.md"), () => String(i));
    await assert.rejects(t.run(), /early/);
  }
  t.c.commit = commit;
  await t.v.process(t.v.getFileByPath("0.md"), () => "final");
  await assert.rejects(t.run(), /保护上限/);
  assert.equal(t.bodies().length, 601);
  assert.equal(t.state().pending, undefined);
  const p = await t.preview();
  assert.equal(p.items.length, 20);
  await p.execute(true, noop, t.save);
  assert.equal(t.state().drafts[0].files.length, 80);
  assert.equal(t.deletes(), 20);
});
