const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  vault,
  fake,
  Http,
  Drive,
  uuid,
  bind,
  scan,
  fileVersions,
  readVersion,
  rollback,
  digest,
  apply,
  applyBatches,
  utf8,
  loadBinding,
  uploadBinding,
  saveBinding,
  entries,
  readHistory,
  defaults,
  MiB,
  Fingerprints,
  planCloudCleanup,
  planResidue,
  cloudBytes,
} = require("./fake.cjs");
const noop = () => {};
const text = (v, path) => new TextDecoder().decode(v.entries.get(path).data);
async function pair(intercept) {
  const api = fake(),
    id = uuid();
  function driver(device) {
    return new Drive(
      new Http(intercept ? (req) => intercept(req, api.send) : api.send, noop),
      {
        root: api.root,
        id: device,
        access: "fake-access",
        name: "A",
      },
    );
  }
  const a = driver(id),
    b = driver(uuid());
  await a.initialize("demo");
  const make = async (d, create) => {
    const channel = await d.channel(id, create);
    return {
      channel,
      state: bind(id, d.id, "demo"),
      v: vault(),
      async plan(auto = false) {
        return scan(this.v, this.channel, this.state, noop, auto);
      },
      async sync(choices, auto = false) {
        this.state = await apply(
          await this.plan(auto),
          noop,
          new Map(choices),
          defaults,
          undefined,
          undefined,
          choices && !auto
            ? async (f) => this.v.entries.delete(f.path)
            : undefined,
        );
      },
      async add(path, val) {
        return this.v.createBinary(path, utf8(val).buffer);
      },
      async edit(path, val) {
        await this.v.process(this.v.entries.get(path), () => val);
      },
    };
  };
  return { a: await make(a, true), b: await make(b, false), api };
}
const future = () => Date.now() + 31 * 86400000;
for (const auto of [false, true])
  test(
    "scope: aliases, directory boundaries and both sides, auto=" + auto,
    async () => {
      const { a, b } = await pair();
      const path = "资料/Café/私密.md";
      await a.add(path, "remote");
      await a.sync();
      b.state.controlled = false;
      b.state.exclude = "资料\\CAFE\u0301\\\r\n文件.MD\nfuture";
      await b.add("文件.md", "private");
      await b.add("资料/Café2/公开.md", "public");
      const read = b.v.readBinary;
      b.v.readBinary = async (f) => {
        assert.notEqual(f.path, "文件.md");
        return read(f);
      };
      const p = await b.plan(auto);
      assert.deepEqual(
        p.rows.map((r) => r.path),
        ["资料/Café2/公开.md"],
      );
      assert.deepEqual(p.excludedPaths, ["文件.md", path]);
      assert.deepEqual(p.unmatchedLines, [3]);
      await b.sync([], auto);
      assert(!b.v.entries.has(path));
      await a.sync();
      assert(!a.v.entries.has("文件.md"));
      assert.equal(text(a.v, path), "remote");
      assert.equal(text(a.v, "资料/Café2/公开.md"), "public");
    },
  );
test("scope: excluded edits on both sides still conflict after re-enable", async () => {
  const { a, b } = await pair();
  await a.add("Private.md", "initial");
  await a.sync();
  await b.sync();
  b.state.exclude = "PRIVATE.md";
  await b.edit("Private.md", "local");
  await a.edit("Private.md", "remote");
  await a.sync();
  assert.equal((await b.plan(true)).rows.length, 0);
  await b.sync([], true);
  b.state.exclude = "";
  assert.equal((await b.plan()).rows[0].kind, "冲突");
  assert.equal(text(b.v, "Private.md"), "local");
});
test("scope: invalid stored rules stop before remote listing", async () => {
  const { a, api } = await pair();
  const before = api.calls.length;
  for (const bad of [
    "..",
    "*",
    "/abs",
    "C:\\Secret",
    "dir/../private",
    "a//b",
    "/",
    "private./x",
    "foo\u0000bar",
  ]) {
    a.state.exclude = "ok\n" + bad;
    await assert.rejects(a.plan(true), /排除路径第 2 行/);
  }
  assert.equal(api.calls.length, before);
});
test("scope: stale transfer cannot publish an excluded path", async () => {
  const { a, api } = await pair();
  await a.add("A.md", "a");
  const p = await a.plan(),
    before = api.uploads.length;
  a.state.exclude = "A.md";
  await assert.rejects(apply(p, noop), /规则已变化/);
  assert.equal(api.uploads.length, before);
});
const staleConfig = /配置目录已变化/;
const scopedNote = "Sandbox/a.md";
test("config pin: unchanged custom settings stay excluded on both devices", async () => {
  const { a, b } = await pair();
  a.v.configDir = b.v.configDir = "Private";
  await a.add("Private/local.md", "skip");
  await a.add(scopedNote, "shared");
  await a.sync();
  await b.sync();
  assert.equal(text(b.v, scopedNote), "shared");
  assert.equal(b.v.getFileByPath("Private/local.md"), undefined);
  b.v.configDir = "Sandbox";
  await assert.rejects(b.plan(), /受保护路径/);
});
test("config pin: switching during preview stops before reading a now protected file", async () => {
  const { a } = await pair();
  await a.add(scopedNote, "local");
  let reads = 0;
  const read = a.v.readBinary;
  a.v.readBinary = async (file) => {
    reads++;
    return read(file);
  };
  await assert.rejects(
    scan(a.v, a.channel, a.state, (msg) => {
      if (msg.includes(scopedNote)) a.v.configDir = "Sandbox";
    }),
    staleConfig,
  );
  assert.equal(reads, 0);
});
for (const phase of [
  "preview",
  "auto",
  "checkpoint",
  "read",
  "send",
  "index",
  "commit",
]) {
  test("config pin: upload invalidated at " + phase, async () => {
    const { a, api } = await pair();
    a.state.controlled = false;
    await a.add(scopedNote, "synthetic");
    const p = await a.plan(phase === "auto");
    const before = api.uploads.length,
      saves = [];
    let switched = false;
    const change = (at) => {
      if (at === phase && !switched) {
        switched = true;
        a.v.configDir = "Sandbox";
      }
    };
    const read = a.v.readBinary;
    a.v.readBinary = async (file) => {
      const bytes = await read(file);
      change("read");
      return bytes;
    };
    for (const method of ["send", "commit"]) {
      const perform = a.channel[method];
      a.channel[method] = async (...args) => {
        const result = await perform(...args);
        change(method);
        return result;
      };
    }
    change("preview");
    change("auto");
    await assert.rejects(
      applyBatches(
        p,
        (msg) => {
          if (msg === "提交增量索引") change("index");
        },
        new Map(),
        defaults,
        (s) => {
          saves.push(s);
          change("checkpoint");
        },
      ),
      staleConfig,
    );
    assert(saves.every((s) => s.pending && s.base.length === 0));
    if (["preview", "auto"].includes(phase)) assert.equal(saves.length, 0);
    const sent = ["send", "index", "commit"].includes(phase);
    assert.equal(
      api.uploads.length - before,
      phase === "commit" ? 2 : sent ? 1 : 0,
    );
    assert.equal((await a.channel.list()).length, phase === "commit" ? 1 : 0);
    if (sent) {
      a.v.configDir = "config";
      a.state = saves.at(-1);
      await a.sync();
      assert.equal((await a.channel.list()).length, 1);
      assert.equal(api.uploads.length - before, 2);
    }
  });
}
for (const phase of ["preview", "fetch", "folder"]) {
  test("config pin: new download invalidated at " + phase, async () => {
    const { a, b } = await pair();
    await a.add(scopedNote, "shared");
    await a.sync();
    const p = await b.plan();
    if (phase === "preview") b.v.configDir = "Sandbox";
    const fetch = b.channel.fetch,
      mkdir = b.v.createFolder;
    b.channel.fetch = async (...args) => {
      const bytes = await fetch(...args);
      if (phase === "fetch") b.v.configDir = "Sandbox";
      return bytes;
    };
    b.v.createFolder = async (dir) => {
      await mkdir(dir);
      if (phase === "folder") b.v.configDir = "Sandbox";
    };
    await assert.rejects(apply(p, noop), staleConfig);
    assert(!b.v.entries.has(scopedNote));
    if (phase !== "folder") assert(!b.v.dirs.has("Sandbox"));
  });
}
for (const phase of ["replace", "delete", "process"]) {
  test("config pin: protected write invalidated at " + phase, async () => {
    const { a, b } = await pair();
    await a.add(scopedNote, "base");
    await a.sync();
    await b.sync();
    if (phase === "delete") {
      a.v.entries.delete(scopedNote);
      await a.sync([[scopedNote, "delete"]]);
    } else {
      await a.edit(scopedNote, "cloud");
      await a.sync();
    }
    const p = await b.plan();
    const choices =
      phase === "delete"
        ? new Map([[scopedNote, p.rows[0].heads[0].id]])
        : new Map();
    const read = b.v.adapter.readBinary,
      process = b.v.process;
    b.v.adapter.readBinary = async (file) => {
      const bytes = await read(file);
      if (phase !== "process") b.v.configDir = "Sandbox";
      return bytes;
    };
    b.v.process = async (...args) => {
      if (phase === "process") b.v.configDir = "Sandbox";
      return process(...args);
    };
    const forbidden = () => assert.fail("unexpected deletion or checkpoint");
    await assert.rejects(
      applyBatches(p, noop, choices, defaults, forbidden, forbidden),
      staleConfig,
    );
    assert.equal(text(b.v, scopedNote), "base");
    b.v.configDir = "config";
    b.v.adapter.readBinary = read;
    const [record] = await entries(b.v);
    assert.deepEqual(
      (await readHistory(b.v, record)).data,
      utf8("base").buffer,
    );
  });
}
for (const phase of ["rename", "failed create", "occupied", "before removal"]) {
  test("config pin: preserve attachment staging at " + phase, async () => {
    const { a, b } = await pair();
    const path = "Sandbox/a.bin";
    a.state.attachments = b.state.attachments = true;
    await a.add(path, "base");
    await a.sync();
    await b.sync();
    await a.edit(path, "peer");
    await a.sync();
    const rename = b.v.adapter.rename,
      create = b.v.createBinary.bind(b.v),
      read = b.v.adapter.readBinary;
    b.v.adapter.rename = async (from, to) => {
      await rename(from, to);
      if (phase === "rename") b.v.configDir = "Sandbox";
    };
    b.v.createBinary = async (p, data) => {
      if (phase === "failed create" || phase === "occupied") {
        if (phase === "occupied") await create(p, utf8("other").buffer);
        b.v.configDir = "Sandbox";
        throw Error("interrupted");
      }
      return create(p, data);
    };
    b.v.adapter.readBinary = async (p) => {
      const data = await read(p);
      if (
        phase === "before removal" &&
        p.includes("/pending-") &&
        b.v.entries.has(path)
      )
        b.v.configDir = "Sandbox";
      return data;
    };
    await assert.rejects(b.sync(), staleConfig);
    if (phase === "occupied") assert.equal(text(b.v, path), "other");
    else if (phase === "before removal") assert.equal(text(b.v, path), "peer");
    else assert(!b.v.entries.has(path));
    const staged = [...b.v.entries.keys()].find((p) => p.includes("/pending-"));
    assert.equal(text(b.v, staged), "base");
    b.v.configDir = "config";
    b.v.adapter.rename = rename;
    b.v.createBinary = create;
    b.v.adapter.readBinary = read;
    if (phase === "occupied") {
      assert.equal((await b.plan()).rows[0].kind, "冲突");
      await b.sync();
      assert.equal(text(b.v, path), "other");
      assert.equal(text(b.v, staged), "base");
      return;
    }
    await b.sync();
    assert.equal(text(b.v, path), "peer");
    assert(!b.v.entries.has(staged));
    assert.equal((await entries(b.v)).length, 1);
  });
}
test("config pin: revision checks cannot restore into newly protected folders", async () => {
  const v = vault();
  await assert.rejects(
    rollback(
      v,
      scopedNote,
      undefined,
      utf8("saved").buffer,
      noop,
      defaults,
      async () => {
        v.configDir = "Sandbox";
      },
    ),
    staleConfig,
  );
  assert(!v.dirs.has("Sandbox"));
  assert(!v.entries.has(scopedNote));
});
test("config pin: history and cleanup previews expire with the original scope", async () => {
  const { a, api, preview } = await versions();
  const plan = await preview();
  const viewed = await fileVersions(a.v, a.channel, a.state, "file.md", noop);
  a.v.configDir = "Other";
  await assert.rejects(viewed.check(), staleConfig);
  await assert.rejects(plan.execute(true, noop), staleConfig);
  assert(!api.calls.some((c) => c.url.includes("filemanager")));
});
test("config pin: a later batch cannot adopt the new configuration", async () => {
  const { a } = await pair();
  for (let i = 0; i < 101; i++) await a.add("Sandbox/" + i + ".md", "data");
  const p = await a.plan();
  let checkpoint;
  await assert.rejects(
    applyBatches(p, noop, new Map(), defaults, (s) => {
      checkpoint = s;
      if (!s.pending) a.v.configDir = "Sandbox";
    }),
    staleConfig,
  );
  assert.equal(checkpoint.base.length, 100);
  assert.equal(checkpoint.ready, false);
  assert.equal((await a.channel.list()).length, 1);
  a.v.configDir = "config";
  a.state = checkpoint;
  await a.sync();
  assert.equal(a.state.base.length, 101);
  assert.equal((await a.channel.list()).length, 2);
});
test("config pin: retired drafts cannot be removed from an expired preview", async () => {
  const { a, api } = await pair();
  await a.add(scopedNote, "data");
  const commit = a.channel.commit;
  a.channel.commit = async () => {
    throw Error("offline");
  };
  await assert.rejects(
    applyBatches(await a.plan(), noop, new Map(), defaults, (s) => {
      a.state = s;
    }),
    /offline/,
  );
  a.channel.commit = commit;
  await a.edit(scopedNote, "changed");
  await a.sync();
  const p = await planResidue(a.v, a.channel, a.state, noop, future());
  assert.equal(p.items.length, 1);
  a.v.configDir = "Sandbox";
  await assert.rejects(
    p.execute(true, noop, () => assert.fail("unexpected checkpoint")),
    staleConfig,
  );
  assert(!api.calls.some((c) => c.url.includes("filemanager")));
});
test("config pin: a changed history directory cannot be listed during scan", async () => {
  const { a } = await pair();
  a.state.attachments = true;
  a.v.adapter.exists = async () => {
    a.v.configDir = ".bvs-history-v1";
    return true;
  };
  a.v.adapter.list = async () => assert.fail("unexpected history listing");
  await assert.rejects(a.plan(), staleConfig);
});
test("scope: history and stale cleanup respect the same exclusion", async () => {
  const { a, api, preview } = await versions();
  const p = await preview();
  a.state.exclude = "FiLe.MD";
  await assert.rejects(
    fileVersions(a.v, a.channel, a.state, "file.md", noop),
    /范围/,
  );
  assert.equal((await preview()).items.length, 0);
  await assert.rejects(p.execute(true, noop), /规则已变化/);
  assert(!api.calls.some((c) => c.url.includes("filemanager")));
});
for (const action of [
  "remote edit",
  "exclude",
  "same plan",
  "storage failure",
]) {
  test("interrupted two-file upload: " + action, async () => {
    const { a, b, api } = await pair();
    for (const path of ["sub/A.md", "sub/B.md"]) await a.add(path, "initial");
    await a.sync();
    await b.sync();
    await a.edit("sub/A.md", "changed");
    await a.edit("sub/B.md", "second file");
    const run = async () =>
      applyBatches(await a.plan(true), noop, new Map(), defaults, (next) => {
        if (action === "storage failure") throw Error("quota");
        a.state = JSON.parse(JSON.stringify(next));
      });
    const before = api.nodes.size;
    const send = a.channel.send;
    a.channel.send = async (...args) => {
      if (args[1] === "sub/B.md") throw Error("disconnect");
      return send(...args);
    };
    if (action === "storage failure") {
      await assert.rejects(run(), /quota/);
      assert.equal(api.nodes.size, before);
      return;
    }
    await assert.rejects(run(), /disconnect/);
    a.channel.send = send;
    if (action === "remote edit") {
      await b.edit("sub/A.md", "remote");
      await b.sync();
    }
    if (action === "exclude") a.state.exclude = "sub/A.md";
    const count = api.uploads.length;
    await run();
    assert.equal(api.uploads.length - count, 2);
    assert.equal(a.state.pending, undefined);
    assert.equal(text(a.v, "sub/A.md"), "changed");
    const plan = await a.plan(true);
    const r = plan.rows.find((r) => r.path === "sub/A.md");
    if (action === "remote edit") assert.equal(r.kind, "冲突");
    else if (action === "exclude") assert.equal(r, undefined);
    else assert.equal(r.kind, "一致");
    await b.sync();
    assert.equal(text(b.v, "sub/B.md"), "second file");
    assert.equal(
      [...api.nodes.keys()].filter((path) => path.endsWith("/sub/B.md")).length,
      2,
    );
    assert.equal(
      [...api.nodes.keys()].filter((path) => path.endsWith("/sub/A.md")).length,
      action === "remote edit" ? 3 : 2,
    );
    assert.equal(
      text(b.v, "sub/A.md"),
      action === "remote edit"
        ? "remote"
        : action === "exclude"
          ? "initial"
          : "changed",
    );
  });
}
test("empty vaults: second pass after restart creates no remote commit or history", async () => {
  const { a, b, api } = await pair();
  api.calls.length = 0;
  for (const d of [a, b]) {
    await d.sync();
    d.state = structuredClone(d.state);
    await d.sync(undefined, true);
    assert(d.state.ready);
    assert.deepEqual(d.state.base, []);
    assert.deepEqual(await d.channel.list(), []);
    assert.deepEqual(await entries(d.v), []);
  }
  assert(!api.calls.some((r) => r.method === "POST"));
});
for (const failure of [
  "disconnect",
  "truncated",
  "corrupt",
  "partial-status",
]) {
  test(
    "two downloads: resume only unfinished note after " + failure,
    async () => {
      let inject = false;
      const reads = [];
      const { a, b, api } = await pair(async (req, send) => {
        const url = new URL(req.url);
        const path = url.searchParams.get("path");
        const result = await send(req);
        if (url.pathname !== "/download" || !path.includes("/files/"))
          return result;
        reads.push(path.split("/").at(-1));
        if (!inject || !path.endsWith("/b.md")) return result;
        if (failure === "disconnect") throw Error("offline");
        if (failure === "truncated")
          return { ...result, arrayBuffer: result.arrayBuffer.slice(0, 2) };
        if (failure === "corrupt")
          return {
            ...result,
            arrayBuffer: new ArrayBuffer(result.arrayBuffer.byteLength),
          };
        return { ...result, status: 206 };
      });
      for (const p of ["a.md", "b.md"]) await a.add(p, "original");
      await a.sync();
      await b.sync();
      for (const p of ["a.md", "b.md"]) await a.edit(p, "version2");
      await a.sync();
      const original = JSON.stringify(b.state);
      inject = true;
      reads.length = api.calls.length = 0;
      await assert.rejects(
        b.sync(undefined, true),
        /网络请求未完成|下载不完整|校验失败/,
      );
      assert.equal(JSON.stringify(b.state), original);
      assert.equal(text(b.v, "a.md"), "version2");
      assert.equal(text(b.v, "b.md"), "original");
      assert.equal((await entries(b.v)).length, 1);
      b.state = JSON.parse(original);
      inject = false;
      await b.sync(undefined, true);
      assert.match(b.state.last, /下载 1/);
      await b.sync(undefined, true);
      assert.match(b.state.last, /上传 0，下载 0，待处理 0/);
      assert.deepEqual(reads, ["a.md", "b.md", "b.md"]);
      assert.equal(text(b.v, "b.md"), "version2");
      assert.equal((await entries(b.v)).length, 2);
      assert(!api.calls.some((r) => r.method === "POST"));
    },
  );
}
test("ordinary notes named ANDROID-START.md sync normally; custom exclusions still win", async () => {
  const { a, b } = await pair();
  const path = "ANDROID-START.md";
  await a.add(path, "real note");
  a.state.exclude = path;
  assert.equal((await a.plan()).rows.length, 0);
  a.state.exclude = "";
  await a.sync();
  await b.sync();
  assert.equal(text(b.v, path), "real note");
});
test("mixed plan: controlled upload guards recreation but not editing a synced empty file", async () => {
  const { a, b, api } = await pair();
  await a.add("file.md", "old");
  await a.sync();
  await b.sync();
  a.v.entries.delete("file.md");
  await a.sync([["file.md", "delete"]]);
  await b.sync([["file.md", (await b.plan()).rows[0].heads[0].id]]);
  const before = api.uploads.length;
  await b.add("file.md", "");
  await b.sync(undefined, true);
  assert.equal(api.uploads.length, before);
  assert.equal((await b.plan(true)).rows[0].kind, "待手动上传");
  await b.sync();
  await b.edit("file.md", "approved");
  await b.sync(undefined, true);
  await a.sync();
  assert.equal(text(a.v, "file.md"), "approved");
});
test("mixed plan: pending conflict and deletion do not disable 100-file checkpoints", async () => {
  const { a, b } = await pair();
  await a.add("conflict.md", "start");
  await a.add("removed.md", "keep");
  await a.sync();
  await b.sync();
  await a.edit("conflict.md", "local");
  await b.edit("conflict.md", "remote");
  await b.sync();
  a.v.entries.delete("removed.md");
  const old = a.state.base;
  a.state.controlled = false;
  for (let i = 0; i < 101; i++) await a.add(i + ".md", "note-" + i);
  const run = async () =>
    applyBatches(await a.plan(true), noop, new Map(), defaults, (s) => {
      a.state = structuredClone(s);
    });
  let calls = 0;
  const send = a.channel.send;
  a.channel.send = async (...args) => {
    if (++calls === 101) throw Error("interrupted");
    return send(...args);
  };
  await assert.rejects(run(), /interrupted/);
  assert.equal(a.state.base.length, 102);
  assert.match(a.state.last, /上传 100，下载 0，待处理 2.*尚未完成/);
  await run();
  assert.equal(calls, 102);
  assert.match(a.state.last, /上传 1，下载 0，待处理 2/);
  assert.deepEqual(
    a.state.base.filter(
      ([path]) => path === "conflict.md" || path === "removed.md",
    ),
    old,
  );
  assert.equal(text(a.v, "conflict.md"), "local");
  await b.sync();
  assert.equal(text(b.v, "conflict.md"), "remote");
  assert.equal(text(b.v, "removed.md"), "keep");
});
test("mixed plan: a write hold and 100 earlier downloads preserve the interrupted upload", async () => {
  const { a, b, api } = await pair();
  await a.add("z.md", "start");
  await a.sync();
  await b.sync();
  await a.edit("z.md", "edited");
  const run = async (limits = defaults) =>
    applyBatches(
      await scan(a.v, a.channel, a.state, noop, true, undefined, limits),
      noop,
      new Map(),
      limits,
      (s) => {
        a.state = structuredClone(s);
      },
    );
  const commit = a.channel.commit;
  a.channel.commit = async () => {
    throw Error("offline");
  };
  await assert.rejects(run(), /offline/);
  a.channel.commit = commit;
  const ticket = a.state.pending;
  assert.ok(ticket);
  await b.add("first.md", "first");
  await b.sync();
  await run({ ...defaults, cloud: 0 });
  assert.deepEqual(a.state.pending, ticket);
  assert.equal(text(a.v, "first.md"), "first");
  for (let i = 0; i < 100; i++) await b.add(i + ".md", "remote");
  await b.sync();
  const before = api.uploads.length;
  await run();
  assert.equal(api.uploads.length - before, 1, "only the missing index");
  assert.equal(
    a.state.cache.find(([id]) => id === new Map(a.state.base).get("z.md"))[1]
      .rev,
    ticket.rev,
  );
  assert.equal(a.state.pending, undefined);
  assert.equal(a.state.drafts.length, 0);
  assert.match(a.state.last, /上传 1，下载 100，待处理 0/);
});
test("101 files checkpoint after 100; fail on last send and resume without duplicates", async () => {
  const { a, b, api } = await pair();
  for (let i = 0; i < 101; i++) await a.add(i + ".md", "text-" + i);
  const run = async (v, limits = defaults) =>
    applyBatches(await v.plan(), noop, new Map(), limits, (s) => {
      v.state = structuredClone(s);
    });
  const first = api.uploads.length;
  await assert.rejects(run(a, { ...defaults, cloud: 0 }), /预算/);
  assert.equal(api.uploads.length, first);
  let calls = 0;
  const send = a.channel.send;
  a.channel.send = async (...args) => {
    if (++calls === 101) throw Error("lost connection");
    return send(...args);
  };
  await assert.rejects(run(a), /lost connection/);
  assert.equal(a.state.ready, false);
  assert.equal(a.state.cache.length, 1);
  assert.equal(a.state.base.length, 100);
  assert.match(a.state.last, /尚未完成/);
  assert.equal(
    (await a.plan()).rows.filter((r) => r.kind === "上传").length,
    1,
  );
  await run(a);
  assert.equal(a.state.ready, true);
  assert.equal(a.state.base.length, 101);
  assert.equal(calls, 102);
  await run(b);
  assert.match(b.state.last, /下载 101/);
  for (let i = 0; i < 101; i++) assert.equal(text(b.v, i + ".md"), "text-" + i);
});
test("retention uses replacement age and rechecks the retained fallback even after preview", async () => {
  const { a, api, preview } = await versions();
  assert.equal(
    (
      await planCloudCleanup(
        a.v,
        a.channel,
        a.state,
        noop,
        Date.now() + 29 * 86400000,
      )
    ).items.length,
    0,
  );
  const plan = await preview();
  const mid = [...api.nodes.values()].find(
    (n) => n.path.endsWith("/file.md") && n.data.byteLength === 6,
  );
  mid.data = utf8("damage").buffer;
  await assert.rejects(plan.execute(true, noop), /校验失败/);
  assert(!api.calls.some((c) => c.url.includes("filemanager")));
});
test("14 day attachments, 30 day notes; a cancelled operation removes nothing", async () => {
  const { a, api } = await pair();
  a.state.attachments = true;
  for (const data of ["old", "middle", "new"]) {
    for (const path of ["a.bin", "a.md"])
      await (data === "old" ? a.add(path, data) : a.edit(path, data));
    await a.sync();
  }
  const day = (n) =>
    planCloudCleanup(a.v, a.channel, a.state, noop, Date.now() + n * 86400000);
  assert.equal((await day(13)).items.length, 0);
  const eligible = await day(15);
  assert.deepEqual(
    eligible.items.map((i) => i.path),
    ["a.bin"],
  );
  assert.equal((await day(31)).items.length, 2);
  await assert.rejects(
    eligible.execute(true, () => {
      throw Error("cancel");
    }),
    /cancel/,
  );
  assert(!api.calls.some((c) => c.url.includes("filemanager")));
});
for (const path of ["restore.md", "restore.svg"]) {
  test(
    "safety823 restore rejects an identical replacement during digest: " + path,
    async () => {
      const { a } = await pair();
      await a.add(path, "same");
      const old = a.v.getFileByPath(path);
      const run = rollback(
        a.v,
        path,
        await digest(old.data),
        utf8("other").buffer,
        noop,
      );
      await a.v.rename(old, "moved-" + path);
      await a.add(path, "same");
      await assert.rejects(run, /替换|移动/);
      assert.equal(text(a.v, path), "same");
      assert.equal(text(a.v, "moved-" + path), "same");
    },
  );
}
test("safety823 restore rechecks the selected revision before replacing", async () => {
  const { a } = await pair();
  await a.add("a.md", "same");
  const hash = await digest(a.v.getFileByPath("a.md").data);
  await assert.rejects(
    rollback(
      a.v,
      "a.md",
      hash,
      utf8("other").buffer,
      noop,
      undefined,
      async () => {
        throw Error("revision changed");
      },
    ),
    /revision changed/,
  );
  assert.equal(text(a.v, "a.md"), "same");
});
test("safety823 old body reappears before a missing receipt can be recorded", async () => {
  const { a, api, preview } = await versions();
  const old = [...api.nodes.values()].find(
    (n) =>
      n.path.endsWith("/file.md") && new TextDecoder().decode(n.data) === "old",
  );
  api.nodes.delete(old.path);
  const p = await preview();
  assert(p.items[0].missing);
  const inspect = a.channel.inspectOld;
  a.channel.inspectOld = async (...args) => {
    const result = await inspect(...args);
    api.nodes.set(old.path, old);
    return result;
  };
  await assert.rejects(p.execute(true, noop), /变化/);
  assert.equal((await a.channel.removed()).size, 0);
  assert(!api.calls.some((c) => c.url.includes("filemanager")));
});
async function versions() {
  const ctx = await pair(),
    { a, b } = ctx;
  await a.add("file.md", "old");
  await a.sync();
  await b.sync();
  await a.edit("file.md", "middle");
  await a.sync();
  await a.edit("file.md", "now");
  await a.sync();
  return {
    ...ctx,
    preview: () => planCloudCleanup(a.v, a.channel, a.state, noop, future()),
  };
}
for (const phase of [
  "after preview",
  "during local read",
  "late remote body",
  "late remote id",
]) {
  test("safety823 cloud cleanup stops " + phase, async () => {
    const { a, api, preview } = await versions();
    const p = await preview();
    const swap = async () => {
      await a.v.rename(a.v.getFileByPath("file.md"), "moved.md");
      await a.add("file.md", "now");
    };
    if (phase === "after preview") await swap();
    else if (phase === "during local read") {
      const read = a.v.readBinary.bind(a.v);
      let n = 0;
      a.v.readBinary = async (f) => {
        const data = await read(f);
        if (++n === 3) await swap();
        return data;
      };
    } else {
      const old = [...api.nodes.values()].find(
        (n) =>
          n.path.endsWith("/file.md") &&
          new TextDecoder().decode(n.data) === "old",
      );
      const remove = a.channel.removeOld;
      a.channel.removeOld = async (...args) => {
        const check = args[4];
        args[4] = async () => {
          await check();
          if (phase.endsWith("body")) old.data = utf8("bad").buffer;
          else old.fs_id += 50000;
        };
        return remove(...args);
      };
    }
    await assert.rejects(p.execute(true, noop), /变化|替换|移动/);
    assert(!api.calls.some((c) => c.url.includes("filemanager")));
    assert.equal((await a.channel.removed()).size, 0);
  });
}
for (const target of ["remote", "local"])
  test(
    "history final lookup: abort on a late " + target + " edit",
    async () => {
      const { a, b, api, preview } = await versions();
      const p = await preview();
      const remove = a.channel.removeOld;
      a.channel.removeOld = async (...args) => {
        if (target === "remote") {
          await b.sync();
          await b.edit("file.md", "remote");
          await b.sync();
        } else await a.edit("file.md", "new");
        return remove(...args);
      };
      await assert.rejects(p.execute(true, noop), /变化/);
      assert(!api.calls.some((c) => c.url.includes("filemanager")));
      assert.equal(text(a.v, "file.md"), target === "remote" ? "now" : "new");
      assert.equal((await a.channel.removed()).size, 0);
    },
  );
test("pruning is explicit, keeps immutable indexes, two revisions, old offline baselines and correct bytes", async () => {
  const { a, b, api, preview } = await versions();
  assert.equal(
    (await planCloudCleanup(a.v, a.channel, a.state, noop)).items.length,
    0,
  );
  const ids = await a.channel.list(),
    p = await preview();
  assert.equal(p.items.length, 1);
  assert.equal(p.items[0].bytes, 3);
  await assert.rejects(p.execute(false, noop), /确认/);
  assert(!api.calls.some((c) => c.url.includes("filemanager")));
  assert.equal(await p.execute(true, noop), 1);
  await assert.rejects(p.execute(true, noop));
  assert.deepEqual(await a.channel.list(), ids);
  assert.equal((await preview()).items.length, 0);
  const after = await a.plan();
  assert.equal(cloudBytes(after.cache, after.removed), 9);
  assert.equal(
    (await fileVersions(a.v, a.channel, a.state, "file.md", noop)).versions
      .length,
    2,
  );
  await b.sync();
  assert.equal(text(b.v, "file.md"), "now");
  assert.equal(
    api.calls.filter((c) => c.url.includes("filemanager")).length,
    1,
  );
});
test("cleanup refuses changed plans, excluded paths, mismatched payloads and modified local files", async () => {
  const { a, api, preview } = await versions();
  a.state.exclude = "file.md";
  assert.equal((await preview()).items.length, 0);
  a.state.exclude = "";
  const stale = await preview();
  await a.edit("file.md", "different");
  await assert.rejects(stale.execute(true, noop), /本机已变化/);
  assert.equal((await preview()).items.length, 0);
  await a.edit("file.md", "now");
  const changed = await preview();
  await a.add("other.md", "different");
  await a.sync();
  await assert.rejects(changed.execute(true, noop), /远程版本已变化/);
  const old = [...api.nodes.values()].find((n) => n.path.endsWith("/file.md"));
  old.data = utf8("bad").buffer;
  await assert.rejects(preview(), /不匹配/);
  assert(!api.calls.some((c) => c.url.includes("filemanager")));
});
test("20 item cleanup limit, changed file identity and a preview recheck before deletion", async () => {
  const { a, api, preview } = await versions();
  for (let i = 0; i < 21; i++) {
    await a.edit("file.md", "r" + i);
    await a.sync();
  }
  const p = await preview();
  assert.equal(p.items.length, 20);
  const old = [...api.nodes.values()].find((n) => n.path.endsWith("/file.md"));
  const id = old.fs_id;
  old.fs_id += 100000;
  await assert.rejects(p.execute(true, noop), /变化/);
  old.fs_id = id;
  const pending = await preview();
  const original = a.channel.inspectOld;
  a.channel.inspectOld = async (...args) => {
    const result = await original(...args);
    await a.edit("file.md", "busy!");
    return result;
  };
  await assert.rejects(pending.execute(true, noop), /本机已变化/);
  assert(!api.calls.some((c) => c.url.includes("filemanager")));
});
test("interrupted receipt is repaired without a second deletion; divergent offline edits survive", async () => {
  const { a, b, api, preview } = await versions();
  const remember = a.channel.remember;
  a.channel.remember = async () => {
    throw Error("interrupted");
  };
  await assert.rejects((await preview()).execute(true, noop), /interrupted/);
  a.channel.remember = remember;
  const retry = await preview();
  assert(retry.items[0].missing);
  await retry.execute(true, noop);
  assert.equal(
    api.calls.filter((c) => c.url.includes("filemanager")).length,
    1,
  );
  await b.edit("file.md", "offline");
  assert.equal((await b.plan()).rows[0].kind, "冲突");
  await b.sync(undefined, true);
  assert.equal(text(b.v, "file.md"), "offline");
});
test("warm automatic scans re-read dirty, remotely changed and manual paths even with identical stat", async () => {
  const { a, b } = await versions();
  await b.sync();
  const fp = new Fingerprints(),
    read = b.v.readBinary;
  let reads = 0;
  b.v.readBinary = async (f) => {
    reads++;
    return read(f);
  };
  const run = (auto = true) => scan(b.v, b.channel, b.state, noop, auto, fp);
  await run();
  await run();
  assert.equal(reads, 1);
  await b.edit("file.md", "abc");
  fp.invalidate("file.md");
  assert.equal((await run()).rows[0].kind, "上传");
  await b.edit("file.md", "now");
  await run();
  await b.edit("file.md", "xyz");
  assert.equal((await run(false)).rows[0].kind, "上传");
  await a.edit("file.md", "pc1");
  await a.sync();
  assert.equal((await run()).rows[0].kind, "冲突");
});
test("file revisions: lazy read, device labels, stale remote guard, rollback becomes a new revision", async () => {
  const { a, b, api } = await pair();
  const path = "project/Note.md";
  await a.add(path, "first");
  await a.add("other/Note.md", "skip");
  await a.sync();
  await b.sync();
  await a.edit(path, "second");
  await a.sync();
  await b.sync();
  api.calls.length = 0;
  b.v.readBinary = async () => {
    throw Error("no vault scan");
  };
  const list = () => fileVersions(b.v, b.channel, b.state, path, noop);
  const history = await list();
  assert(!api.calls.some((c) => c.url.includes("download")));
  assert.equal(history.versions.length, 2);
  assert(
    history.versions.every(
      (h) => h.path === path && h.device === a.state.device,
    ),
  );
  await history.check();
  b.v.readBinary = async (f) => f.data;
  await a.edit(path, "third");
  await a.sync();
  await assert.rejects(history.check(), /已变化/);
  await b.sync();
  const fresh = await list();
  const chosen = fresh.versions.find(
    (h) => h.hash === history.versions.find((x) => x.size === 5).hash,
  );
  const content = await readVersion(b.channel, chosen);
  await fresh.check();
  await rollback(
    b.v,
    path,
    await digest(b.v.entries.get(path).data),
    content,
    noop,
  );
  assert.equal(
    (await b.plan(true)).rows.find((r) => r.path === path).kind,
    "上传",
  );
  await b.sync(undefined, true);
  await a.sync();
  assert.equal(text(a.v, path), "first");
  assert.equal((await list()).versions.length, 4);
  b.state.exclude = "project";
  await assert.rejects(list(), /同步范围/);
});
test("two devices exchange raw incremental files in both directions, no ZIP, no downloads at rest", async () => {
  const { a, b, api } = await pair();
  await a.add("中文/one.md", "hello");
  await a.add("2.md", "other");
  await a.add("empty.md", "");
  await a.sync();
  await b.sync();
  assert.equal(text(b.v, "中文/one.md"), "hello");
  assert.equal(text(b.v, "empty.md"), "");
  assert(!api.uploads.some((n) => n.endsWith(".zip")));
  const raw = [...api.nodes.values()].find((n) =>
    n.path.endsWith("/中文/one.md"),
  );
  assert.equal(new TextDecoder().decode(raw.data), "hello");
  api.calls.length = 0;
  api.uploads.length = 0;
  await b.sync();
  assert(
    !api.calls.some((c) => c.url.includes("download") || c.method === "POST"),
  );
  await b.edit("中文/one.md", "phone");
  await b.sync();
  await a.sync();
  assert.equal(text(a.v, "中文/one.md"), "phone");
  assert.equal(api.uploads.filter((n) => n.includes("/files/")).length, 1);
  assert.equal(text(a.v, "2.md"), "other");
  const currentPlan = await a.plan();
  assert(currentPlan.rows.every((r) => !("history" in r) && !r.hasHistory));
  const old = (
    await fileVersions(a.v, a.channel, a.state, "中文/one.md", noop)
  ).versions.find(
    (h) => h.id !== a.state.base.find(([path]) => path === "中文/one.md")[1],
  );
  assert.equal(
    new TextDecoder().decode(await readVersion(a.channel, old)),
    "hello",
  );
});
test("conflicting edits, controlled upload, explicit delete and safe recovery", async () => {
  const { a, b } = await pair();
  await a.add("a.md", "original");
  assert.equal((await a.plan(true)).rows[0].kind, "待手动上传");
  await a.sync();
  await b.sync();
  await a.edit("a.md", "PC");
  await b.edit("a.md", "phone");
  await a.sync(undefined, true);
  const p = await b.plan();
  assert.equal(p.rows[0].kind, "冲突");
  await b.sync();
  assert.equal(text(b.v, "a.md"), "phone");
  await b.sync([["a.md", p.rows[0].heads[0].id]]);
  assert.equal(text(b.v, "a.md"), "PC");
  const [copy] = await entries(b.v);
  assert(copy.protected);
  assert.equal(
    new TextDecoder().decode((await readHistory(b.v, copy)).data),
    "phone",
  );
  a.v.entries.delete("a.md");
  assert.equal((await a.plan()).rows[0].kind, "本地删除");
  await a.sync([["a.md", "delete"]]);
  assert.equal(
    (await planCloudCleanup(a.v, a.channel, a.state, noop, future())).items
      .length,
    0,
  );
  await b.sync();
  assert.equal(text(b.v, "a.md"), "PC");
  const row = (await b.plan()).rows[0];
  assert.equal(row.kind, "远程删除");
  await b.sync([["a.md", row.heads[0].id]]);
  assert(!b.v.entries.has("a.md"));
  const saved = await entries(b.v);
  assert.equal(saved.length, 2);
  assert(saved.every((e) => e.protected));
  const previous = await readHistory(
    b.v,
    saved.find((e) => e.file !== copy.file),
  );
  await rollback(b.v, previous.path, undefined, previous.data, noop);
  assert.equal(text(b.v, "a.md"), "PC");
  assert.equal((await b.plan()).rows[0].kind, "上传");
});
test("attachment replacement without a baseline stops before saving or moving files", async () => {
  const { a, b } = await pair();
  const path = "file.png";
  a.state.attachments = b.state.attachments = true;
  await a.add(path, "first");
  await a.sync();
  await b.sync();
  await a.edit(path, "second");
  await a.sync();
  const plan = await b.plan();
  const row = plan.rows.find((r) => r.path === path);
  assert.equal(row.kind, "下载");
  delete row.base;
  const original = b.v.entries.get(path);
  const files = [...b.v.entries.keys()];
  await assert.rejects(apply(plan, noop, new Map()), /基线/);
  assert.deepEqual([...b.v.entries.keys()], files);
  assert.equal(b.v.entries.get(path), original);
  assert.equal(text(b.v, path), "first");
  await b.sync();
  assert.equal(text(b.v, path), "second");
});
test("manual scope, one-way, binary replacement, size skips and source changed after preview", async () => {
  const { a, b } = await pair();
  a.state.attachments = true;
  await a.add("skip/one.md", "omit");
  a.state.exclude = "skip";
  await a.add("img.png", "old");
  await a.sync();
  assert.equal((await b.plan()).rows.length, 0);
  b.state.attachments = true;
  b.state.mode = "push";
  await b.sync();
  assert(!b.v.entries.size);
  b.state.mode = "pull";
  await b.sync();
  assert.equal(text(b.v, "img.png"), "old");
  await a.edit("img.png", "new");
  const p = await a.plan();
  await a.edit("img.png", "latest");
  await assert.rejects(apply(p, noop), /修改/);
  await a.sync();
  await b.sync();
  assert.equal(text(b.v, "img.png"), "latest");
  assert.equal((await entries(b.v)).length, 1);
  assert(![...b.v.entries.keys()].some((p) => p.endsWith(".bin")));
  await b.add("local.md", "never push");
  await b.sync();
  await a.sync();
  assert(!a.v.entries.has("local.md"));
  await a.v.createBinary("big.png", new ArrayBuffer(4194305));
  assert((await a.plan()).ignored >= 2);
  assert.deepEqual((await a.plan()).oversized, ["big.png"]);
});
test("cloud budget blocks additions before any upload, permits downloads", async () => {
  const { a, b, api } = await pair();
  await a.add("a.md", "a");
  await a.sync();
  await b.sync();
  await b.add("full.md", "x".repeat(MiB));
  const calls = api.uploads.length;
  await assert.rejects(
    apply(await b.plan(), noop, new Map(), { ...defaults, cloud: 1 }),
    /预算/,
  );
  assert.equal(api.uploads.length, calls);
  await a.edit("a.md", "remote");
  await a.sync();
  b.state.mode = "pull";
  await apply(await b.plan(), noop, new Map(), { ...defaults, cloud: 1 });
  assert.equal(text(b.v, "a.md"), "remote");
  const [old] = await entries(b.v);
  assert.equal(
    new TextDecoder().decode((await readHistory(b.v, old)).data),
    "a",
  );
});
test("attachment retries after restart preserve one verified original per remote change", async () => {
  const { a, b } = await pair();
  const path = "图.png";
  a.state.attachments = b.state.attachments = true;
  await a.add(path, "old");
  await a.sync();
  await b.sync();
  await a.edit(path, "updated");
  await a.sync();
  const create = b.v.createBinary;
  b.v.createBinary = async () => {
    throw Error("disk full");
  };
  for (let i = 0; i < 4; i++) {
    b.state = JSON.parse(JSON.stringify(b.state));
    await assert.rejects(b.sync(), /disk full/);
    assert.equal(text(b.v, path), "old");
    assert.equal((await entries(b.v)).length, 1);
  }
  b.v.createBinary = create;
  await b.sync();
  assert.equal(text(b.v, path), "updated");
  assert.equal((await entries(b.v)).length, 1);
  assert(![...b.v.entries.keys()].some((p) => p.endsWith(".bin")));
  for (const value of ["old", "updated"]) {
    await a.edit(path, value);
    await a.sync();
    await b.sync();
  }
  assert.equal((await entries(b.v)).length, 3);
});
test("offline edits survive remote delete and rename vs edit does not delete the edited path", async () => {
  for (const moved of [true, false]) {
    const { a, b } = await pair();
    await a.add("a.md", "base");
    await a.sync();
    await b.sync();
    await b.edit("a.md", "offline");
    if (moved) {
      await a.v.rename(a.v.entries.get("a.md"), "new.md");
      await b.sync();
      await a.sync(undefined, true);
      assert.equal(
        (await a.plan()).rows.find((r) => r.path === "a.md").kind,
        "冲突",
      );
      assert.equal(text(a.v, "new.md"), "base");
      assert.equal(text(b.v, "a.md"), "offline");
      assert(!b.v.entries.has("new.md"));
    } else {
      a.v.entries.delete("a.md");
      await a.sync([["a.md", "delete"]]);
      await b.sync(undefined, true);
      assert.equal((await b.plan()).rows[0].kind, "冲突");
      assert.equal(text(b.v, "a.md"), "offline");
      await b.sync([["a.md", "local"]]);
      await a.sync();
      assert.equal(text(a.v, "a.md"), "offline");
    }
  }
});
test("divergent binary edits are held; one-way choices cannot write in reverse", async () => {
  const { a, b } = await pair(),
    path = "x.png";
  a.state.attachments = b.state.attachments = true;
  await a.v.createBinary(path, Uint8Array.of(255, 0, 1).buffer);
  await a.sync();
  await b.sync();
  new Uint8Array(a.v.entries.get(path).data)[2] = 2;
  new Uint8Array(b.v.entries.get(path).data)[2] = 3;
  await a.sync();
  await b.sync(undefined, true);
  const r = (await b.plan()).rows[0];
  assert.equal(r.kind, "冲突");
  b.state.mode = "push";
  await assert.rejects(b.sync([[path, r.heads[0].id]]));
  b.state.mode = "pull";
  await assert.rejects(b.sync([[path, "local"]]));
  assert.equal(new Uint8Array(b.v.entries.get(path).data)[2], 3);
  await b.sync([[path, r.heads[0].id]]);
  const [e] = await entries(b.v);
  assert(e.protected);
  assert.equal(new Uint8Array((await readHistory(b.v, e)).data)[2], 3);
  assert.equal(new Uint8Array(b.v.entries.get(path).data)[2], 2);
  assert.equal((await b.plan()).rows[0].kind, "一致");
});
test("retry after a failed Markdown write rejects a damaged candidate, never replaces the original", async () => {
  const { a, b } = await pair();
  await a.add("a.md", "before");
  await a.sync();
  await b.sync();
  await a.edit("a.md", "after");
  await a.sync();
  const process = b.v.process;
  b.v.process = async () => {
    throw Error("read only");
  };
  for (let i = 0; i < 3; i++) await assert.rejects(b.sync(), /read only/);
  const list = await entries(b.v);
  assert.equal(list.length, 1);
  const bytes = new Uint8Array(b.v.entries.get(list[0].file).data);
  bytes[bytes.length - 1] ^= 1;
  b.v.process = process;
  await assert.rejects(b.sync(), /校验/);
  assert.equal(text(b.v, "a.md"), "before");
  assert.equal((await entries(b.v)).length, 1);
  bytes[bytes.length - 1] ^= 1;
  await b.sync();
  assert.equal(text(b.v, "a.md"), "after");
  assert.equal((await entries(b.v)).length, 1);
});
for (const errno of [110, 31190]) {
  test(
    "mid-upload failure " +
      errno +
      " hides partial uploads and resumes with one commit",
    async () => {
      let fail = false,
        sent = 0;
      const { a, b } = await pair(async (req, send) => {
        if (
          fail &&
          new URL(req.url).searchParams.get("method") === "precreate" &&
          ++sent === 2
        )
          return { status: 200, json: { errno } };
        return send(req);
      });
      await a.add("a.md", "first");
      await a.add("b.md", "second");
      fail = true;
      await assert.rejects(a.sync(), errno === 110 ? /授权无效/ : /空间不足/);
      assert.equal(sent, 2);
      assert.equal(a.state.base.length, 0);
      assert.equal((await b.plan()).rows.length, 0);
      assert.equal(text(a.v, "a.md"), "first");
      fail = false;
      await a.sync();
      await b.sync();
      assert.equal(text(b.v, "a.md"), "first");
      assert.equal(text(b.v, "b.md"), "second");
      assert.equal(b.state.cache.length, 1);
    },
  );
}
test("lost commit reply after upload reuses the remote commit without duplicates", async () => {
  const { a, b, api } = await pair();
  await a.add("a.md", "once");
  const commit = a.channel.commit;
  a.channel.commit = async (...args) => {
    await commit(...args);
    throw Error("timeout");
  };
  await assert.rejects(a.sync(), /timeout/);
  a.channel.commit = commit;
  const uploads = api.uploads.length;
  await a.sync();
  await b.sync();
  assert.equal(text(b.v, "a.md"), "once");
  assert.equal(api.uploads.length, uploads);
  assert.equal(a.state.cache.length, 1);
});
test("bad history readback or interrupted attachment replacement preserves the original", async () => {
  const { a, b } = await pair();
  a.state.attachments = b.state.attachments = true;
  await a.add("img.png", "old");
  await a.sync();
  await b.sync();
  await a.edit("img.png", "changed");
  await a.sync();
  const storage = b.v.adapter;
  const read = storage.readBinary;
  storage.readBinary = async () => new ArrayBuffer(0);
  await assert.rejects(b.sync(), /历史回读失败/);
  assert.equal(text(b.v, "img.png"), "old");
  storage.readBinary = read;
  const create = b.v.createBinary;
  b.v.createBinary = async () => {
    throw Error("full");
  };
  await assert.rejects(b.sync(), /full/);
  assert.equal(text(b.v, "img.png"), "old");
  b.v.createBinary = create;
  await b.sync();
  assert.equal(text(b.v, "img.png"), "changed");
});
test("an explicit host cancellation never advances the baseline even if another app moved the file", async () => {
  const { a, b } = await pair();
  const path = "test.md";
  await a.add(path, "base");
  await a.sync();
  await b.sync();
  a.v.entries.delete(path);
  await a.sync([[path, "delete"]]);
  const plan = await b.plan();
  const choice = new Map([[path, plan.rows[0].heads[0].id]]);
  const prior = structuredClone(b.state.base);
  await assert.rejects(
    applyBatches(
      plan,
      noop,
      choice,
      defaults,
      () => assert.fail("cancelled deletion was recorded"),
      async (file) => {
        await b.v.rename(file, "elsewhere.md");
        return false;
      },
    ),
    /取消或未完成/,
  );
  assert.deepEqual(b.state.base, prior);
  assert.equal(text(b.v, "elsewhere.md"), "base");
  assert((await entries(b.v))[0].protected);
});
for (const result of [undefined, true]) {
  test(
    "host deletion requires an explicit decision, verified history and actual success: " +
      result,
    async () => {
      const { a, b } = await pair();
      const path = "test.md";
      await a.add(path, "base");
      await a.sync();
      await b.sync();
      a.v.entries.delete(path);
      await a.sync([[path, "delete"]]);
      const before = structuredClone(b.state.base);
      b.v.trash = () => assert.fail("no fallback to Vault.trash");
      await b.sync(undefined, true);
      const plan = await b.plan();
      const head = plan.rows[0].heads[0];
      const choices = new Map([[path, head.id]]);
      const saves = [];
      const remove = (trashFile) =>
        applyBatches(
          plan,
          noop,
          choices,
          defaults,
          (s) => saves.push(s),
          trashFile,
        );
      await assert.rejects(remove(), /文件管理器/);
      assert.equal((await entries(b.v)).length, 0);
      const verify = async (file) => {
        assert.equal(file, b.v.getFileByPath(path));
        const records = await entries(b.v);
        assert.equal(records.length, 1);
        assert(records[0].protected);
        assert.deepEqual(
          (await readHistory(b.v, records[0])).data,
          utf8("base").buffer,
        );
      };
      await assert.rejects(
        remove(async (file) => {
          await verify(file);
          throw Error("host refused deletion");
        }),
        /host refused deletion/,
      );
      for (const response of [false, true, undefined]) {
        await assert.rejects(
          remove(async (file) => {
            await verify(file);
            return response;
          }),
          /取消或未完成/,
        );
      }
      assert.equal(text(b.v, path), "base");
      assert.deepEqual(b.state.base, before);
      assert.equal(saves.length, 0);
      const next = await remove(async (file) => {
        await verify(file);
        assert(b.v.entries.delete(file.path));
        return result;
      });
      assert.deepEqual(saves, [next]);
      assert.equal(new Map(next.base).get(path), head.id);
      assert(!b.v.entries.has(path));
      assert.equal((await entries(b.v)).length, 1);
    },
  );
}
for (const change of [
  "rename",
  "replace",
  "restore elsewhere",
  "remote edit",
  "edited during read",
]) {
  test(
    "late change: never trash a different file or honor an obsolete tombstone: " +
      change,
    async () => {
      const { a, b, api } = await pair();
      const path = "test.md";
      await a.add(path, "base");
      await a.sync();
      await b.sync();
      a.v.entries.delete(path);
      await a.sync([[path, "delete"]]);
      const plan = await b.plan();
      const id = plan.rows[0].heads[0].id;
      const original = b.v.getFileByPath(path);
      if (change === "replace") {
        await b.v.rename(original, "moved.md");
        await b.add(path, "base");
      }
      const read = b.v.readBinary;
      let reads = 0;
      b.v.readBinary = async (f) => {
        const data = await read(f);
        if (++reads === 2) {
          if (change === "rename") await b.v.rename(f, "moved.md");
          if (change === "edited during read") {
            await b.edit(path, "keep");
            f.stat.mtime = (f.stat.mtime ?? 0) + 1;
          }
          if (change === "restore elsewhere") {
            await b.v.rename(f, "moved.md");
            await b.add(path, "different");
          }
        }
        return data;
      };
      if (change === "remote edit") {
        const write = b.v.adapter.writeBinary;
        b.v.adapter.writeBinary = async (...args) => {
          await write(...args);
          await a.add(path, "remote");
          await a.sync();
        };
      }
      const prior = structuredClone(b.state.base);
      const trashed = [];
      const trashFile = async (f) => {
        trashed.push(f.path);
      };
      await assert.rejects(
        apply(
          plan,
          noop,
          new Map([[path, id]]),
          defaults,
          undefined,
          undefined,
          trashFile,
        ),
        /变化|移动|替换/,
      );
      assert.deepEqual(trashed, []);
      assert.deepEqual(b.state.base, prior);
      assert.equal(
        text(b.v, original.path),
        change === "edited during read" ? "keep" : "base",
      );
      assert.equal(
        (await a.channel.list()).length,
        change === "remote edit" ? 3 : 2,
      );
      assert(!api.calls.some((c) => c.url.includes("filemanager")));
    },
  );
}

test("late change: a file recreated during remote validation blocks publishing its deletion", async () => {
  const { a, b } = await pair();
  await a.add("test.md", "base");
  await a.sync();
  await b.sync();
  a.v.entries.delete("test.md");
  const p = await a.plan();
  const list = a.channel.list;
  let checks = 0;
  a.channel.list = async () => {
    const ids = await list();
    if (++checks === 2) await a.add("test.md", "new draft");
    return ids;
  };
  await assert.rejects(
    apply(p, noop, new Map([["test.md", "delete"]])),
    /变化|修改|重新比较/,
  );
  assert.equal((await list()).length, 1);
  assert.equal(text(a.v, "test.md"), "new draft");
  assert.equal((await b.plan()).rows[0].kind, "一致");
  assert.equal((await a.plan()).rows[0].kind, "上传");
});

test("late change: moved file cannot supply bytes under its former upload path", async () => {
  const { a } = await pair();
  const f = await a.add("test.md", "draft");
  const p = await a.plan();
  const read = a.v.readBinary;
  a.v.readBinary = async (file) => {
    const data = await read(file);
    await a.v.rename(f, "private/test.md");
    return data;
  };
  await assert.rejects(apply(p, noop), /变化|移动|替换/);
  assert.equal((await a.channel.list()).length, 0);
  assert.equal(text(a.v, "private/test.md"), "draft");
});
for (const path of ["test.md", "test.png"]) {
  test(
    "late same-stat save: manual batch stays unpublished " + path,
    async () => {
      const { a, b } = await pair();
      a.state.attachments = b.state.attachments = true;
      const f = await a.add(path, "base");
      await a.add("more.md", "base");
      await a.sync();
      await b.sync();
      await a.edit(path, "next");
      await a.edit("more.md", "next");
      const stat = { ...f.stat };
      const send = a.channel.send;
      a.channel.send = async (...args) => {
        await send(...args);
        if (args[1] === path) await a.edit(path, "last");
      };
      await assert.rejects(a.sync(), /变化/);
      assert.deepEqual(f.stat, stat);
      assert.equal(text(a.v, path), "last");
      assert.equal((await a.channel.list()).length, 1);
      await b.sync();
      assert.equal(text(b.v, path), "base");
      assert.equal(text(b.v, "more.md"), "base");
      a.channel.send = send;
      await a.sync();
      await b.sync();
      assert.equal(text(b.v, path), "last");
      assert.equal(text(b.v, "more.md"), "next");
      assert.equal((await a.channel.list()).length, 2);
    },
  );
}
for (const change of ["moved", "replaced", "edited"]) {
  test(
    "late change: never publish a stale upload after its body was sent: " +
      change,
    async () => {
      const { a, b } = await pair();
      const f = await a.add("test.md", "base");
      await a.sync();
      await b.sync();
      await a.edit("test.md", "next");
      const p = await a.plan(true);
      const send = a.channel.send;
      a.channel.send = async (...args) => {
        await send(...args);
        if (change === "edited") {
          await a.edit("test.md", "last save");
          return;
        }
        await a.v.rename(f, "moved.md");
        if (change === "replaced") await a.add("test.md", "same");
      };
      await assert.rejects(apply(p, noop), /变化|移动|替换/);
      assert.equal((await a.channel.list()).length, 1);
      assert.equal(
        text(a.v, f.path),
        change === "edited" ? "last save" : "next",
      );
      await b.sync();
      assert.equal(text(b.v, "test.md"), "base");
    },
  );
}

test("stale preview, independent changes without base, missing index, corrupt transport fail closed", async () => {
  const { a, b, api } = await pair();
  await a.add("a.md", "pc");
  await b.add("a.md", "phone");
  const stale = await b.plan();
  await a.sync();
  await assert.rejects(apply(stale, noop), /远程版本已变化/);
  assert.equal((await b.plan()).rows[0].kind, "冲突");
  b.v.entries.delete("a.md");
  const p = await b.plan();
  const obj = [...api.nodes.values()].find((n) => n.path.endsWith("/a.md"));
  obj.data = utf8("xx").buffer;
  await assert.rejects(apply(p, noop), /校验失败/);
  assert(!b.v.entries.has("a.md"));
  api.nodes.delete(
    [...api.nodes.keys()].find((k) =>
      k.endsWith(a.state.cache[0][0] + ".json"),
    ),
  );
  await assert.rejects(a.plan(), /缺失/);
});
for (const pickLocal of [true, false])
  test(
    "simultaneous commits preserve branches, choose " +
      (pickLocal ? "local" : "remote"),
    async () => {
      const { a, b } = await pair();
      await a.add("a.md", "a");
      await b.add("a.md", "b");
      const [pa, pb] = await Promise.all([a.plan(), b.plan()]);
      let count = 0,
        release;
      const gate = new Promise((r) => (release = r));
      for (const c of [a.channel, b.channel]) {
        const commit = c.commit;
        c.commit = async (data) => {
          if (++count === 2) release();
          await gate;
          return commit(data);
        };
      }
      [a.state, b.state] = await Promise.all([
        apply(pa, noop),
        apply(pb, noop),
      ]);
      const r = (await a.plan()).rows[0];
      assert.equal(r.kind, "冲突");
      assert.equal(r.heads.length, 2);
      const picked = r.heads.find((h) => h.device === a.state.device);
      const fetch = b.channel.fetch;
      let reads = 0;
      b.channel.fetch = async (...args) => {
        reads++;
        return fetch(...args);
      };
      if (pickLocal) {
        await a.sync([["a.md", "local"]]);
        assert.equal((await b.plan()).rows[0].kind, "下载");
        await b.sync();
        assert.equal(text(b.v, "a.md"), "a");
      } else {
        await b.sync([["a.md", picked.id]]);
        assert.equal(reads, 1);
      }
      assert.equal((await a.plan()).rows[0].kind, "一致");
      await a.sync();
      await a.edit("a.md", "a2");
      await a.sync();
      assert.equal((await b.plan()).rows[0].kind, "下载");
      await b.sync();
      assert.equal(text(b.v, "a.md"), "a2");
      assert.equal(
        (await planCloudCleanup(a.v, a.channel, a.state, noop, future())).items
          .length,
        0,
      );
    },
  );
test("5,000 cached revisions: full validation without re-downloading the index or creating files", async () => {
  const id = uuid(),
    state = bind(id, id, "scale"),
    v = vault();
  state.ready = true;
  for (let i = 0; i < 5000; i++) {
    const commit = {
      v: 1,
      vault: id,
      device: id,
      rev: uuid(),
      time: i,
      changes: [{ path: "old/" + i + ".md", parents: [], hash: null, size: 0 }],
    };
    const key = await digest(utf8(JSON.stringify(commit)).buffer);
    state.cache.push([key, commit]);
    state.base.push([commit.changes[0].path, key]);
  }
  const channel = {
    id,
    device: id,
    list: async () => state.cache.map(([key]) => key),
    entry: () => assert.fail(),
  };
  const p = await scan(v, channel, state, noop);
  assert.equal(p.rows.length, 5000);
  assert(p.rows.every((r) => r.kind === "一致" && !r.hasHistory));
  await apply(p, noop);
  assert.equal(v.entries.size, 0);
});
test("persistent binding, state loss or device swap cannot silently reuse a different account", async () => {
  const { a, b } = await pair();
  const app = {
    loadLocalStorage() {
      return this.s;
    },
    saveLocalStorage(k, s) {
      this.s = structuredClone(s);
    },
  };
  saveBinding(app, a.state);
  assert.deepEqual(loadBinding(app), a.state);
  await assert.rejects(
    scan(a.v, b.channel, loadBinding(app), noop),
    /授权已变化/,
  );
  app.s.v = 99;
  assert.throws(() => loadBinding(app));
  saveBinding(app);
  assert(!loadBinding(app));
});
test("binding rejects malformed nested values and keeps v1 defaults and v2 mode isolated", async () => {
  const { a } = await pair();
  await a.add("keep.md", "original");
  await a.sync();
  const [id, commit] = a.state.cache[0];
  let value = a.state;
  const app = { loadLocalStorage: () => value };
  assert.deepEqual(loadBinding(app), a.state);
  const draft = {
    rev: uuid(),
    proof: id,
    retired: 0,
    files: [{ path: "keep.md", hash: id, size: 8 }],
  };
  for (const changed of [
    { pending: null },
    { pending: { rev: uuid(), signature: id, time: "1" } },
    { drafts: [null] },
    { drafts: [{ ...draft, files: [null] }] },
    { drafts: [{ ...draft, files: [{ ...draft.files[0], number: "1" }] }] },
    { drafts: [{ ...draft, retired: 1 }] },
    { cache: [[id, { ...commit, changes: [null] }]] },
    {
      cache: [
        [id, { ...commit, changes: [{ ...commit.changes[0], parents: [1] }] }],
      ],
    },
    { base: [[{}, id]] },
    { network: "invalid" },
  ]) {
    value = { ...a.state, ...changed };
    assert.throws(() => loadBinding(app), /绑定记录损坏/);
  }
  value = {
    v: 2,
    purpose: "upload",
    id: uuid(),
    device: uuid(),
    name: "demo",
    last: "",
  };
  assert.deepEqual(uploadBinding(app), value);
  assert.equal(loadBinding(app), undefined);
  value.auto = true;
  assert.throws(() => uploadBinding(app), /上传模式记录异常/);
  assert.throws(() => loadBinding(app), /上传模式记录异常/);
});
test("storage pressure: keep every known ID and baseline, rebuild verified payloads once on restart", async () => {
  const { a, api } = await versions();
  let stored;
  const app = {
    saveLocalStorage(k, s) {
      if (JSON.stringify(s).length >= JSON.stringify(a.state).length)
        throw Error("quota");
      stored = structuredClone(s);
    },
    loadLocalStorage() {
      return structuredClone(stored);
    },
  };
  saveBinding(app, a.state);
  assert.deepEqual(stored.base, a.state.base);
  assert.deepEqual(
    stored.cache,
    a.state.cache.map(([id]) => [id, null]),
  );
  assert.deepEqual(loadBinding(app), a.state);
  const restarted = { ...app };
  let reads = 0;
  const get = a.channel.entry;
  a.channel.entry = async (id) => {
    reads++;
    return get(id);
  };
  const check = () => scan(a.v, a.channel, loadBinding(restarted), noop);
  assert.equal((await check()).rows[0].kind, "一致");
  assert.equal(reads, 3);
  await check();
  assert.equal(reads, 3);
  const id = stored.cache[0][0];
  api.nodes.delete([...api.nodes.keys()].find((k) => k.endsWith(id + ".json")));
  await assert.rejects(check(), /缺失/);
  assert.throws(
    () =>
      saveBinding(
        {
          ...app,
          saveLocalStorage() {
            throw Error("full");
          },
        },
        a.state,
      ),
    /存储空间/,
  );
  stored.cache[0][0] = "invalid";
  assert.throws(() => loadBinding(app), /损坏/);
});
test("oversize batch manifest fails before the first body upload", async () => {
  const { a, api } = await pair();
  const plan = await a.plan();
  const path = "测".repeat(200) + ".md";
  plan.rows = Array.from({ length: 6500 }, (_, i) => ({
    path: i + "/" + path,
    local: "1".repeat(64),
    kind: "上传",
    heads: [],
  }));
  const before = api.uploads.length;
  await assert.rejects(apply(plan, noop), /尚未传输/);
  assert.equal(api.uploads.length, before);
});
test("4 MiB binary roundtrip, one byte beyond skipped without deleting remote", async () => {
  const { a, b, api } = await pair();
  a.state.attachments = b.state.attachments = true;
  const bytes = new Uint8Array(4 * MiB);
  bytes[0] = 97;
  bytes[bytes.length - 1] = 243;
  const file = await a.v.createBinary("边界.bin", bytes.buffer);
  await a.sync();
  await b.sync();
  assert.deepEqual(b.v.getFileByPath("边界.bin").data, bytes.buffer);
  const reverse = bytes.slice();
  reverse[1] = 131;
  b.v.getFileByPath("边界.bin").data = reverse.buffer;
  await b.sync();
  await a.sync();
  const fresh = a.v.getFileByPath("边界.bin");
  assert.deepEqual(fresh.data, reverse.buffer);
  assert.notEqual(fresh, file);
  fresh.data = new ArrayBuffer(bytes.length + 1);
  fresh.stat.size = bytes.length + 1;
  const count = api.uploads.length;
  assert.deepEqual((await a.plan()).oversized, ["边界.bin"]);
  await a.sync();
  await b.sync();
  assert.equal(api.uploads.length, count);
  assert.deepEqual(b.v.getFileByPath("边界.bin").data, reverse.buffer);
});
test("large vault: 3,000 small Markdown files match with no upload or download", async () => {
  const id = uuid(),
    device = uuid(),
    state = bind(id, device, "large"),
    v = vault(),
    changes = [];
  const data = utf8("payload").buffer,
    hash = await digest(data);
  for (let i = 0; i < 3000; i++) {
    const path = "资料/" + i + ".md";
    await v.createBinary(path, data);
    changes.push({ path, parents: [], hash, size: data.byteLength });
  }
  const commit = {
    v: 1,
    vault: id,
    device,
    rev: uuid(),
    time: Date.now(),
    changes,
  };
  const key = await digest(utf8(JSON.stringify(commit)).buffer);
  state.cache = [[key, commit]];
  state.base = changes.map((f) => [f.path, key]);
  state.ready = true;
  const channel = { id, device, list: async () => [key] };
  const plan = await scan(v, channel, state, noop);
  assert.equal(plan.rows.length, 3000);
  assert(plan.rows.every((r) => r.kind === "一致"));
  assert.equal((await apply(plan, noop)).base.length, 3000);
});
