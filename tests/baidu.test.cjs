const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  fake,
  Http,
  Account,
  Drive,
  uuid,
  validateRoot,
  trusted,
  vaultName,
  vaultOptions,
} = require("./fake.cjs");
const noop = () => {};
const credentials = {
  key: "fake-key",
  secret: "fake-secret",
  root: "/apps/测试",
};
async function setup(api = fake()) {
  const http = new Http(api.send, noop);
  const storage = {
    value: "",
    getSecret() {
      return this.value;
    },
    setSecret(k, v) {
      this.value = v;
    },
  };
  const acc = new Account(storage, http, uuid());
  const p = await acc.begin(credentials);
  await acc.finish(credentials, p);
  const session = await acc.connect();
  const drive = new Drive(http, session);
  return { acc, api, drive, session, http, storage };
}
test("device flow, refresh on expiry, disconnect clears only plugin key", async () => {
  const { storage, api, acc } = await setup();
  const id = acc.load().id;
  storage.value = JSON.stringify({ ...acc.load(), expires: 0 });
  assert.equal((await acc.connect()).id, id);
  const grants = api.calls.filter((c) =>
    new URL(c.url).pathname.endsWith("/token"),
  );
  assert.deepEqual(
    grants.map((c) => new URLSearchParams(c.body).get("grant_type")),
    ["device_token", "refresh_token"],
  );
  for (const c of grants) {
    assert.equal(c.method, "POST");
    assert.equal(c.contentType, "application/x-www-form-urlencoded");
    assert.equal(new URL(c.url).search, "");
  }
  acc.clear();
  assert.equal(acc.load(), undefined);
  await assert.rejects(acc.connect());
});
test("device request and token failures keep credentials out of URLs, retries and messages", async () => {
  const sent = [];
  const value = "example" + " +&=/% 中文";
  const config = { ...credentials, key: value, secret: value + "!" };
  const http = new Http(async (r) => {
    sent.push(r);
    if (sent.length === 1)
      return {
        status: 200,
        json: {
          device_code: value + "?",
          user_code: "sample",
          expires_in: 100,
          verification_url: "https://openapi.baidu.com/device",
        },
      };
    throw Error(value);
  }, noop);
  const acc = new Account(
    { getSecret: () => "", setSecret: () => assert.fail("must not save") },
    http,
    uuid(),
  );
  const p = await acc.begin(config);
  await assert.rejects(
    acc.finish(config, p),
    (e) => !e.message.includes(value),
  );
  assert.equal(sent.length, 2);
  for (const r of sent) {
    assert.equal(r.method, "POST");
    assert.equal(new URL(r.url).search, "");
    assert.equal(new URLSearchParams(r.body).get("client_id"), value);
  }
  const form = new URLSearchParams(sent[1].body);
  assert.equal(form.get("client_secret"), config.secret);
  assert.equal(form.get("code"), p.code);
  assert(!new URLSearchParams(sent[0].body).has("client_secret"));
  for (const key of [
    "client_id",
    "Client_Secret",
    "code",
    "refresh_token",
    "device_code",
    "user_code",
    "AppKey",
    "app_secret",
    "secret",
    "accessToken",
  ]) {
    await assert.rejects(
      http.call("https://openapi.baidu.com/oauth/2.0/token", { [key]: value }),
    );
    await assert.rejects(
      http.call(
        "https://openapi.baidu.com/oauth/2.0/token?" +
          key +
          "=" +
          encodeURIComponent(value),
        {},
      ),
    );
  }
  assert.equal(sent.length, 2);
});
test("reject sensitive verification links without exposing the returned value", async () => {
  const api = fake();
  const marker = "dummy" + "-redirect";
  const http = new Http(async (req) => {
    const reply = await api.send(req);
    reply.json.verification_url =
      "https://openapi.baidu.com/device?access_token=" + marker;
    return reply;
  }, noop);
  const acc = new Account({}, http, uuid());
  await assert.rejects(
    acc.begin(credentials),
    (e) => !e.message.includes(marker),
  );
});
test("reject corrupted credentials and malformed refresh without replacing the stored session", async () => {
  const api = fake();
  const { storage, acc } = await setup({
    send: async (req) => {
      const reply = await api.send(req);
      if (
        typeof req.body === "string" &&
        new URLSearchParams(req.body).get("grant_type") === "refresh_token"
      )
        reply.json.expires_in = Number.MAX_VALUE;
      return reply;
    },
  });
  const previous = acc.load();
  api.calls.length = 0;
  for (const bad of [
    null,
    [],
    { ...previous, root: [api.root] },
    { ...previous, expires: "0" },
  ]) {
    const raw = JSON.stringify(bad);
    storage.value = raw;
    await assert.rejects(acc.connect(), /连接记录损坏/);
    assert.equal(storage.value, raw);
  }
  assert.equal(api.calls.length, 0);
  const expired = JSON.stringify({ ...previous, expires: 0 });
  storage.value = expired;
  await assert.rejects(acc.connect(), /未返回完整授权/);
  assert.equal(storage.value, expired);
  assert.equal(api.calls.length, 1);
});
test("malformed user info cannot impersonate the account by string coercion", async () => {
  const api = fake();
  let uk = "11";
  const { storage, acc } = await setup({
    send: (req) =>
      req.url.includes("method=uinfo")
        ? Promise.resolve({ status: 200, json: { uk } })
        : api.send(req),
  });
  const previous = storage.value;
  for (uk of [[11], { id: 11 }, 1.2, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(acc.connect(), /无法识别百度账号/);
    assert.equal(storage.value, previous);
  }
});
test("invalid response envelopes fail closed and never echo response details", async () => {
  for (const json of [
    null,
    [],
    { error: ["fake-secret"] },
    { errno: null },
    { error_code: "0" },
  ]) {
    const http = new Http(async () => ({ status: 200, json }), noop);
    await assert.rejects(
      http.call("https://pan.baidu.com", {}),
      /百度响应异常。$/,
    );
  }
});
test("name picker handles same names, Unicode, duplicate prefixes and invalid input", () => {
  for (const bad of [" ", "abc\nxyz", "x\u202e", "a".repeat(81)])
    assert.throws(() => vaultName(bad));
  assert.equal(vaultName("  项目 e\u0301  "), "项目 é");
  const first = uuid(),
    second =
      first.slice(0, 9) + (first[9] === "a" ? "b" : "a") + first.slice(10);
  const opts = vaultOptions([
    { id: first, name: "笔记" },
    { id: second, name: "笔记" },
    { id: uuid(), name: "资料" },
  ]);
  assert.notEqual(opts[0][1], opts[1][1]);
  assert.equal(opts[2][1], "资料");
  const split = vaultOptions([{ id: first, name: "笔记" }], [first, second]);
  assert.equal(split[0][1], opts[0][1]);
});
test("rejects unsafe remote roots, links and remote object names", async () => {
  for (const p of [
    "/",
    "/apps",
    "/apps/../x",
    "/apps/..",
    "/apps/%2e",
    "/apps/a/b",
    "/apps/ x",
    "/apps/a\\b",
  ])
    assert.throws(() => validateRoot(p));
  for (const url of [
    "file:///x",
    "http://pan.baidu.com",
    "https://notbaidu.com",
    "https://pan.baidu.com" + "@evil.com",
    "https://a.baidu.com:9000",
  ])
    assert.throws(() => trusted(url));
  const { drive } = await setup();
  await assert.rejects(drive.identity("../"));
  await assert.rejects(drive.channel("../../../"));
});
test("errors, cancellation and API codes do not expose secrets", async () => {
  for (const errno of [-6, -8, -10, 111, 31034, 31190]) {
    const http = new Http(
      async () => ({ status: 200, json: { errno, msg: "secret" } }),
      noop,
    );
    await assert.rejects(
      http.call("https://pan.baidu.com", { method: "test" }),
      (e) => e.code === errno && !e.message.includes("secret"),
    );
  }
  const http = new Http(async () => {
    throw Error("secret");
  }, noop);
  await assert.rejects(
    http.call("https://pan.baidu.com", {}),
    (e) => !e.message.includes("secret"),
  );
  const stopped = new Http(
    async () => assert.fail(),
    () => {
      throw Error("cancel");
    },
  );
  await assert.rejects(stopped.call("https://pan.baidu.com", {}), /cancel/);
});
test("reauthorize is pinned to the same app, root and owner, never changes device", async () => {
  const { acc, storage } = await setup();
  const first = acc.load(),
    old = storage.value;
  for (const c of [
    { ...credentials, key: "other" },
    { ...credentials, root: "/apps/新库" },
  ]) {
    await assert.rejects(acc.finish(c, await acc.begin(c), first.id));
    assert.equal(storage.value, old);
  }
  await acc.finish(credentials, await acc.begin(credentials), first.id);
  assert.equal(acc.load().id, first.id);
});
const { load, guard } = require("./core-host.cjs");
const {
  publish,
  openIndex,
  putChecked,
  verified,
  utf8,
  compare,
  selected,
  migrate,
  hashText,
  split,
  oldSync,
  oldArchive,
  newerSource,
  checkSource,
  digest,
  encode,
} = load(["legacy", "core", "protocol", "state", "blocks"]);
test("empty metadata refresh is bounded and never weakens read checks", async () => {
  const api = fake();
  let mode, metas, bodies;
  const { drive } = await setup({
    send: async (req) => {
      const res = await api.send(req);
      if (!mode) return res;
      const u = new URL(req.url);
      if (u.searchParams.get("method") === "filemetas") {
        metas++;
        const [item] = res.json.list;
        if (mode === "denied") return { ...res, json: { errno: -6, list: [] } };
        if (mode === "limited") return { ...res, status: 429 };
        if (mode === "invalid")
          return { ...res, json: { errno: 0, list: [null] } };
        if (mode === "multiple")
          return { ...res, json: { errno: 0, list: [item, item] } };
        if (mode === "missing") return { ...res, json: { errno: 0 } };
        if (mode === "entryError")
          return { ...res, json: { errno: 0, list: [{ ...item, errno: -6 }] } };
        if (
          mode === "twice" ||
          (metas === 1 && mode !== "late") ||
          (metas === 2 && mode === "late")
        )
          return { ...res, json: { errno: 0, list: [] } };
        if (mode === "foreign") item.fs_id++;
        if (mode === "moved") item.path += ".extra";
        if (mode === "resized") item.size++;
        if (mode === "unsafe") item.dlink = "https://example.org";
      } else if (u.pathname === "/download") {
        bodies++;
        if (["late", "early"].includes(mode)) return { ...res, status: 404 };
        if (mode === "short")
          return { ...res, arrayBuffer: utf8("abc").buffer };
        if (mode === "corrupt")
          return { ...res, arrayBuffer: utf8("xyzABC").buffer };
      }
      return res;
    },
  });
  const store = await drive.prepare(uuid());
  const data = utf8("abcdef").buffer;
  const key = await putChecked(store, "objects", data);
  const writes = api.uploads.length;
  for (mode of [
    "whole",
    "range",
    "twice",
    "early",
    "late",
    "short",
    "foreign",
    "moved",
    "resized",
    "unsafe",
    "corrupt",
    "invalid",
    "multiple",
    "denied",
    "limited",
    "missing",
    "entryError",
  ]) {
    metas = bodies = 0;
    if (mode === "whole")
      assert.deepEqual(await verified(store, "objects", key), data);
    else if (mode === "range")
      assert.deepEqual(
        await store.get("objects", key, { start: 1, length: 3 }),
        utf8("bcd").buffer,
      );
    else await assert.rejects(verified(store, "objects", key));
    assert.equal(
      metas,
      [
        "invalid",
        "multiple",
        "denied",
        "limited",
        "missing",
        "entryError",
      ].includes(mode)
        ? 1
        : 2,
      mode,
    );
    assert.equal(
      bodies,
      ["whole", "range", "early", "late", "short", "corrupt"].includes(mode)
        ? 1
        : 0,
      mode,
    );
    assert.equal(api.uploads.length, writes);
  }
});

test("direct 404 refreshes only a matching read, even for ranges", async () => {
  const api = fake();
  let mode, metas, bodies;
  const { drive } = await setup({
    send: async (req) => {
      const res = await api.send(req);
      if (!mode) return res;
      const url = new URL(req.url);
      if (url.searchParams.get("method") === "filemetas") {
        metas++;
        if (mode === "api") return { ...res, status: 404 };
        const meta = res.json.list[0];
        meta.dlink += "&ticket=" + metas;
        if (metas === 2 && mode === "changed") meta.fs_id++;
        if (metas === 2 && mode === "invalid") meta.size++;
        if (metas === 2 && mode === "untrusted")
          meta.dlink = "https://example.org";
      } else if (url.pathname === "/download") {
        bodies++;
        if (bodies === 1 || mode === "gone") return { ...res, status: 404 };
        if (mode === "corrupt")
          return { ...res, arrayBuffer: utf8("xyzABC").buffer };
      }
      return res;
    },
  });
  const store = await drive.prepare(uuid());
  const data = utf8("abcdef").buffer;
  const key = await putChecked(store, "objects", data);
  const writes = api.uploads.length;
  for (mode of [
    "whole",
    "range",
    "gone",
    "api",
    "changed",
    "invalid",
    "untrusted",
    "corrupt",
  ]) {
    metas = bodies = 0;
    const start = api.calls.length;
    if (mode === "range")
      assert.deepEqual(
        await store.get("objects", key, { start: 1, length: 3 }),
        utf8("bcd").buffer,
      );
    else if (mode === "whole")
      assert.deepEqual(await verified(store, "objects", key), data);
    else await assert.rejects(verified(store, "objects", key));
    assert.equal(metas, mode === "api" ? 1 : 2);
    assert.equal(
      bodies,
      mode === "api"
        ? 0
        : ["changed", "invalid", "untrusted"].includes(mode)
          ? 1
          : 2,
    );
    const calls = api.calls.slice(start);
    assert(calls.every((r) => r.method === "GET"));
    assert.equal(api.uploads.length, writes);
    const reads = calls.filter((r) => new URL(r.url).pathname === "/download");
    for (const [i, r] of reads.entries()) {
      assert.equal(new URL(r.url).searchParams.get("ticket"), String(i + 1));
      assert.equal(r.headers.Range, mode === "range" ? "bytes=1-3" : undefined);
    }
  }
});
test("scoped byte download rejects unsolicited full data and bad ranges", async () => {
  const api = fake();
  let mode = "ok";
  const requested = [];
  const { drive } = await setup({
    send: async (req) => {
      const r = await api.send(req);
      if (!req.headers.Range) return r;
      requested.push(req.headers.Range);
      if (mode === "busy" || mode === "short") {
        const fault = mode;
        mode = "ok";
        return fault === "busy"
          ? { ...r, status: 500 }
          : { ...r, arrayBuffer: r.arrayBuffer.slice(0, -1) };
      }
      if (mode === "full")
        return { status: 200, arrayBuffer: utf8("abcdef").buffer };
      if (mode === "bad")
        return { ...r, headers: { "Content-Range": "bytes 0-2/6" } };
      return r;
    },
  });
  const store = await drive.prepare(uuid());
  const key = await putChecked(store, "objects", utf8("abcdef").buffer);
  const slice = () => store.get("objects", key, { start: 1, length: 3 });
  assert.deepEqual(await slice(), utf8("bcd").buffer);
  for (mode of ["full", "bad"]) {
    requested.length = 0;
    await assert.rejects(slice());
    assert.deepEqual(requested, ["bytes=1-3"]);
  }
  for (mode of ["busy", "short"]) {
    requested.length = 0;
    assert.deepEqual(await slice(), utf8("bcd").buffer);
    assert.deepEqual(requested, ["bytes=1-3", "bytes=1-3"]);
  }
  await assert.rejects(store.get("objects", key, { start: 4, length: 3 }));
});
test("only v2 namespace; stable identity, names and non-overwriting addressing", async () => {
  const { drive, api } = await setup(),
    id = uuid(),
    store = await drive.prepare(id);
  const { next } = await publish(
    store,
    undefined,
    drive.id,
    [],
    guard(),
    null,
    "Name",
  );
  assert.deepEqual(await drive.remotes(), [id]);
  await publish(store, next, drive.id, [], guard(), null, "New");
  assert.equal((await openIndex(drive.store(id))).name, "New");
  const bytes = utf8("hello").buffer;
  const hash = await putChecked(store, "objects", bytes);
  const n = api.uploads.length;
  await putChecked(drive.store(id), "objects", bytes);
  assert.equal(api.uploads.length, n);
  assert.equal((await store.list("objects")).get(hash), 5);
  assert.deepEqual(await verified(store, "objects", hash), bytes);
  await assert.rejects(drive.prepare(id));
  assert(
    ![...api.nodes.keys()].some(
      (p) => p.includes("/vaults/") || p.includes("/archives-v1/"),
    ),
  );
});
test("only directory listings add nonces; link reads also bypass cached responses", async () => {
  const api = fake(),
    seen = new Map();
  const { drive } = await setup({
    send: async (req) => {
      const q = new URL(req.url).searchParams;
      if (q.get("method") !== "list") return api.send(req);
      if (seen.has(req.url)) return seen.get(req.url);
      const res = await api.send(req);
      seen.set(req.url, res);
      return res;
    },
  });
  const id = uuid(),
    store = await drive.prepare(id);
  assert.equal((await store.list("journal")).size, 0);
  const { next } = await publish(
    store,
    undefined,
    drive.id,
    [],
    guard(),
    null,
    "One",
  );
  assert.equal((await openIndex(drive.store(id))).name, "One");
  const other = (await setup(api)).drive;
  await publish(other.store(id), next, other.id, [], guard(), null, "Two");
  assert.equal((await openIndex(store, next.ids)).name, "Two");
  const nonces = new Set();
  for (const req of api.calls) {
    const q = new URL(req.url).searchParams;
    if (q.get("method") === "list") {
      assert.equal(req.method, "GET");
      assert.equal(req.headers["Cache-Control"], "no-cache, no-store");
      assert(q.get("_") && !nonces.has(q.get("_")));
      nonces.add(q.get("_"));
    } else {
      assert(!q.has("_"));
      const link =
        q.get("method") === "filemetas" ||
        new URL(req.url).pathname === "/download";
      assert.equal(
        req.headers["Cache-Control"],
        link ? "no-cache, no-store" : undefined,
      );
    }
  }
  assert(nonces.size > 5);
});
test("different list views recover a strict stale subset, never stitch crossed snapshots", async () => {
  for (const kind of ["journal", "pages", "checkpoint"]) {
    const api = fake();
    const id = uuid();
    const dir = api.root + "/unified-vaults-v2/" + id + "/" + kind;
    const observations = [];
    let filter = "first";
    const { drive } = await setup({
      send: async (req) => {
        const q = new URL(req.url).searchParams;
        const reply = await api.send(req);
        if (q.get("dir") !== dir || !reply.json.list.length) return reply;
        const view = observations.length;
        observations.push([q.get("desc"), q.get("limit")]);
        const rows = reply.json.list;
        if (
          (filter === "first" && view === 0) ||
          (filter === "second" && view === 1)
        )
          rows.pop();
        if (filter === "split") rows.splice(view % 2, 1);
        if (filter === "short" && view !== 1) rows.pop();
        if (filter === "identity" && view === 1) rows[0].fs_id += 1;
        if (filter === "size" && view === 1) rows[0].size += 1;
        if (filter === "fingerprint" && view === 1) rows[0].md5 += "b";
        if (filter === "reverse") rows.reverse();
        return reply;
      },
    });
    const store = await drive.prepare(id);
    for (let i = 0; i < 4; i++)
      api.add(dir + "/" + hashText("item" + i) + ".json", utf8("row").buffer);
    for (filter of [
      "first",
      "second",
      "reverse",
      "split",
      "short",
      "identity",
      "size",
      "fingerprint",
    ]) {
      observations.length = 0;
      if (["first", "second", "reverse"].includes(filter)) {
        assert.equal((await store.list(kind)).size, 4);
        assert.equal(observations.length, filter === "reverse" ? 2 : 3);
        assert.notEqual(observations[0][0], observations[1][0]);
        assert.equal(
          new Set(observations.map((x) => x[1])).size,
          observations.length,
        );
      } else await assert.rejects(store.list(kind), /目录/);
      assert(observations.length <= 3);
    }
    assert.equal(api.uploads.length, 0);
  }
});
test("a stale provider query key cannot hide a journal commit from its writer or a new device", async () => {
  const api = fake(),
    fixed = new Map();
  const client = await setup({
    send: async (req) => {
      const q = new URL(req.url).searchParams;
      if (!q.get("dir")?.endsWith("/journal")) return api.send(req);
      const key = q.get("order") + ":" + q.get("desc") + ":" + q.get("limit");
      if (fixed.has(key)) return fixed.get(key);
      const r = await api.send(req);
      if (!r.json.list.length && q.get("desc") === "0") fixed.set(key, r);
      return r;
    },
  });
  const store = await client.drive.prepare(uuid());
  await store.list("journal");
  const { id } = await publish(
    store,
    undefined,
    client.drive.id,
    [],
    guard(),
    undefined,
    "new",
  );
  const fresh = await openIndex(client.drive.store(store.id), [id]);
  assert.equal(fresh.ids.size, 1);
  assert.equal(api.uploads.length, 1);
});
test("a missing post-write row gets one new read only; a second miss stays unverified", async () => {
  for (const missing of [1, 2]) {
    const api = fake();
    let checks = 0;
    const { drive } = await setup({
      send: async (req) => {
        const res = await api.send(req);
        if (
          new URL(req.url).searchParams.get("dir")?.endsWith("/pages") &&
          res.json.list.length &&
          ++checks <= missing
        )
          return { ...res, json: { ...res.json, list: [] } };
        return res;
      },
    });
    const store = await drive.prepare(uuid()),
      data = utf8("example").buffer;
    const write = putChecked(store, "pages", data);
    if (missing === 1) assert.equal(await write, await digest(data));
    else await assert.rejects(write, /未能核实云端提交/);
    assert.equal(checks, 2);
    assert.equal(api.uploads.length, 1);
  }
});
test("provider paging/duplicate/error and metadata boundaries fail closed", async () => {
  const api = fake();
  const { drive } = await setup(api);
  const id = uuid(),
    store = await drive.prepare(id);
  const dir = api.root + "/unified-vaults-v2/" + id + "/journal";
  for (let i = 0; i < 2001; i++)
    api.add(dir + "/" + hashText(String(i)) + ".json", utf8("j").buffer);
  assert.equal((await store.list("journal")).size, 2001);
  const { drive: bad } = await setup({
    ...api,
    send: async (req) => {
      const url = new URL(req.url);
      if (Number(url.searchParams.get("start")) > 0) {
        url.searchParams.set("start", "0");
        return api.send({ ...req, url: url.href });
      }
      return api.send(req);
    },
  });
  await assert.rejects(bad.store(id).list("journal"));
  api.badMD5 = true;
  await assert.rejects(putChecked(store, "pages", utf8("test").buffer));
  api.badMD5 = false;
  const hash = await putChecked(store, "pages", utf8("test").buffer);
  for (const changed of [
    { fs_id: [1] },
    { size: "4" },
    { path: "other" },
    { isdir: 1 },
  ]) {
    const { drive: other } = await setup({
      ...api,
      send: async (req) => {
        const x = await api.send(req);
        if (req.url.includes("method=filemetas"))
          Object.assign(x.json.list[0], changed);
        return x;
      },
    });
    await assert.rejects(verified(other.store(id), "pages", hash));
  }
});
test("read-only old sync + archive, compare, require explicit choice, resume after lost receipt", async () => {
  const { api, drive } = await setup();
  const id = uuid(),
    archive = uuid(),
    rev = uuid(),
    path = "a.md",
    buf = utf8("abc").buffer;
  const root = api.root + "/vaults/" + id,
    dir = root + "/system/v1",
    log = dir + "/manifests/incremental-v1";
  for (const p of [
    api.root + "/vaults",
    root,
    root + "/system",
    dir,
    dir + "/manifests",
    log,
    root + "/files",
    root + "/files/" + rev,
  ])
    api.add(p);
  api.add(
    dir + "/vault.json",
    encode({
      format: "baidu-vault-sync",
      layoutVersion: 1,
      vaultId: id,
      displayName: "Demo",
    }),
  );
  const entry = encode({
    v: 1,
    vault: id,
    rev,
    device: uuid(),
    time: Date.now(),
    changes: [{ path, hash: await digest(buf), size: 3, parents: [] }],
  });
  api.add(log + "/" + (await digest(entry)) + ".json", entry);
  api.add(root + "/files/" + rev + "/" + path, buf);
  const base = api.root + "/archives-v1/" + archive;
  for (const p of [
    api.root + "/archives-v1",
    base,
    base + "/roots",
    base + "/blocks",
  ])
    api.add(p);
  const addBlock = async (b) => {
    const key = await digest(b),
      d = base + "/blocks/" + key.slice(0, 2);
    if (!api.nodes.has(d)) api.add(d);
    api.add(d + "/" + key + ".bin", b);
    return key;
  };
  const block = await addBlock(utf8("xy").buffer);
  const page = await addBlock(
    encode({ files: [[path, 2, block]], blocks: [block] }),
  );
  const doc = encode({
    v: 1,
    vault: archive,
    count: 1,
    bytes: 2,
    pages: [page],
  });
  const point = await digest(doc);
  api.add(base + "/roots/" + point + ".json", doc);
  const s = await oldSync(drive, id, noop),
    a = await oldArchive(drive, archive, point, noop);
  assert.equal(compare(s, a).get(path).kind, "different");
  assert.throws(() => selected(s, a, new Map(), "CustomSettings"));
  assert.equal(api.uploads.length, 0);
  const choice = selected(s, a, new Map([[path, point]]), "CustomSettings");
  const dest = await drive.prepare(uuid());
  const g = guard();
  const put = dest.put;
  dest.put = async (k, ...args) => {
    await put(k, ...args);
    if (k === "journal") throw Error("lost");
  };
  await assert.rejects(migrate(dest, drive.id, "New", choice, g, noop));
  dest.put = put;
  const idx = await migrate(dest, drive.id, "New", choice, g, noop);
  assert(idx.staged);
  assert.equal(idx.heads.get(path)[0].content.hash, block);
  assert.equal((await dest.list("journal")).size, 1);
  await assert.rejects(
    publish(dest, idx, drive.id, [], g, undefined, "Premature"),
  );
  const { next } = await publish(
    dest,
    idx,
    drive.id,
    [],
    g,
    undefined,
    "New",
    Date.now(),
    { activate: idx.tips[0] },
  );
  assert(!next.staged);
  assert.equal(
    (await migrate(dest, drive.id, "New", choice, g, noop)).staged,
    false,
  );
  assert.equal((await oldSync(drive, id, noop)).stamp, s.stamp);
  assert.equal((await oldArchive(drive, archive, point, noop)).stamp, a.stamp);
  assert.equal(await newerSource(drive, next.migration), false);
  await checkSource(drive, s);
  await checkSource(drive, a);
  const extra = encode({
    v: 1,
    vault: archive,
    count: 1,
    bytes: 2,
    pages: [page],
    emptyDirs: ["second"],
  });
  const more = api.add(
    base + "/roots/" + (await digest(extra)) + ".json",
    extra,
  );
  more.server_mtime = 1700000030;
  const records = await drive.archive(archive),
    roots = await records.roots();
  assert.equal(roots[0], await digest(extra));
  assert.equal(records.modified(roots[0]), 1700000030000);
  assert.equal(await newerSource(drive, next.migration), true);
  await assert.rejects(checkSource(drive, a));
  const n = api.uploads.length;
  api.add(log + "/" + (await digest(doc)) + ".json", doc);
  await assert.rejects(checkSource(drive, s));
  assert.equal(api.uploads.length, n);
});
test("migration preview enforces the actual vault config path, including empty folders", () => {
  const file = {
    path: "Work/Private/settings.json",
    size: 3,
    revision: "ok",
    hash: "ok",
  };
  const data = { heads: new Map([[file.path, [file]]]) };
  assert.equal(selected(data, undefined, new Map(), "Other").files.length, 1);
  assert.throws(() => selected(data, undefined, new Map(), "work/private"));
  const folder = { ...file, path: "Work/Private", directory: true, size: 0 };
  assert.throws(() =>
    selected(
      undefined,
      { heads: new Map([[folder.path, [folder]]]) },
      new Map(),
      "Work/Private",
    ),
  );
});

test("expired addresses are not probed; failed reads of retained data cannot be rebuilt", async () => {
  const e = load([
    "baidu/drive",
    "baidu/auth",
    "protocol",
    "core",
    "blocks",
    "catalog",
    "ledger",
    "history",
  ]);
  for (const fault of [
    "absent",
    "shard",
    "stale",
    "quota",
    "auth",
    "meta",
    "connection",
  ]) {
    const { api, session } = await setup();
    let watch = false,
      hits = 0;
    const data = e.utf8("sample").buffer;
    const target = await e.digest(data);
    const drive = new e.Drive(
      new e.Http(async (req) => {
        const q = new URL(req.url).searchParams;
        if (
          watch &&
          q.get("method") === "list" &&
          q.get("dir").endsWith("/objects/" + target.slice(0, 2))
        ) {
          hits++;
          if (fault === "stale" && hits <= 2)
            return { status: 200, json: { errno: 0, list: [] } };
          if (fault === "auth") return { status: 200, json: { errno: -7 } };
          if (fault === "connection") throw Error("offline");
          if (fault === "quota") return { status: 429 };
        }
        if (watch && fault === "meta" && q.get("method") === "filemetas")
          return { status: 200, json: { errno: -9 } };
        return api.send(req);
      }, noop),
      session,
    );
    const device = e.uuid(),
      s = await drive.prepare(e.uuid()),
      path = "note.md";
    let index;
    if (fault === "absent") api.offset = 1000 - Date.now();
    for (const [n, text] of ["sample", "second", "latest"].entries()) {
      const b = e.utf8(text).buffer,
        id = await e.putChecked(s, "objects", b);
      const content = {
        hash: id,
        size: b.byteLength,
        parts: [[id, 0, b.byteLength]],
      };
      const parents = index ? [index.heads.get(path)[0].version] : [];
      index = (
        await e.publish(
          s,
          index,
          device,
          [{ path, parents, content }],
          guard(),
          undefined,
          index ? undefined : "Test",
          fault === "absent" ? 1000 + n : Date.now() - 1000 + n,
        )
      ).next;
    }
    api.offset = 0;
    const file = [...api.nodes.keys()].find((k) =>
      k.endsWith("/" + target + ".bin"),
    );
    assert(file);
    if (!["stale", "meta"].includes(fault)) api.nodes.delete(file);
    if (fault === "shard")
      api.nodes.delete(file.slice(0, file.lastIndexOf("/")));
    const next = drive.store(s.id),
      count = api.uploads.length;
    watch = true;
    const send = () =>
      e.uploadFiles(
        next,
        [
          {
            path,
            size: data.byteLength,
            hash: target,
            read: () => e.split(data),
          },
        ],
        noop,
        index,
        undefined,
        undefined,
        e.replacementGuard(next, index, e.defaults, e.emptyLedger()),
      );
    if (fault === "absent") {
      const c = (await send()).get(path);
      assert.equal(hits, 0);
      assert.notEqual(c.parts[0][0], target);
      await e.verifyAll(drive.store(s.id), c);
      assert.equal(api.uploads.length, count + 1);
    } else {
      await assert.rejects(send());
      assert.equal(api.uploads.length, count);
    }
  }
});

test("an uncertain object probe is read-only, shard-scoped and cannot turn failures into misses", async () => {
  const api = fake();
  const calls = [];
  let mode = "ok";
  const { drive } = await setup({
    send: async (req) => {
      const query = new URL(req.url).searchParams;
      if (query.get("method") === "list") {
        calls.push(query.get("dir"));
        if (mode === "offline") throw Error("disconnected");
        if (mode === "limit") return { status: 429 };
        if (mode === "denied") return { status: 200, json: { errno: -7 } };
      }
      const response = await api.send(req);
      if (mode === "bad" && response.json?.list?.length)
        response.json.list[0].path += ".unexpected";
      return response;
    },
  });
  const vault = uuid(),
    store = await drive.prepare(vault);
  const bytes = utf8("exact").buffer,
    id = await digest(bytes);
  assert.equal(await store.hasObject(id, 5), false);
  await putChecked(store, "objects", bytes);
  calls.length = 0;
  const before = api.uploads.length;
  const other = drive.store(vault);
  assert.equal(await other.hasObject(id, 5), true);
  assert.equal(calls.length, 2);
  assert(calls.every((d) => d.endsWith("/objects/" + id.slice(0, 2))));
  await assert.rejects(other.hasObject(id, 4), /长度/);
  for (mode of ["offline", "limit", "denied", "bad"])
    await assert.rejects(other.hasObject(id, 5));
  assert.equal(api.uploads.length, before);
});
