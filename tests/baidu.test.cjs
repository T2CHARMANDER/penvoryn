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
  assert(api.calls.some((c) => c.url.includes("grant_type=refresh_token")));
  acc.clear();
  assert.equal(acc.load(), undefined);
  await assert.rejects(acc.connect());
});
test("reject corrupted credentials and malformed refresh without replacing the stored session", async () => {
  const api = fake();
  const { storage, acc } = await setup({
    send: async (req) => {
      const reply = await api.send(req);
      if (req.url.includes("grant_type=refresh_token"))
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
test("malformed metadata is never coerced into a matching file number or followed to download", async () => {
  const { api, drive, session } = await setup();
  await drive.initialize("test");
  for (const corrupt of [
    () => null,
    (item) => ({ ...item, fs_id: [item.fs_id] }),
    (item) => ({ ...item, size: String(item.size) }),
    (item) => ({ ...item, dlink: [item.dlink] }),
  ]) {
    api.calls.length = 0;
    const local = new Drive(
      new Http(async (req) => {
        const reply = await api.send(req);
        if (req.url.includes("method=filemetas"))
          reply.json.list[0] = corrupt(reply.json.list[0]);
        return reply;
      }, noop),
      session,
    );
    await assert.rejects(
      local.identity(drive.id),
      (e) => e.name === "Error" && !e.message.includes("fake-access"),
    );
    assert(api.calls.at(-1).url.includes("method=filemetas"));
  }
});
test("remote object gate rejects hidden paths, control characters, traversal and private output before network", async () => {
  const { api, drive } = await setup();
  await drive.initialize("test");
  const channel = await drive.channel(drive.id, true);
  api.calls.length = 0;
  const rev = uuid();
  for (const path of [
    ".obsidian/config.json",
    "notes/.hidden/abc",
    "BVS-History-test/abc",
    "../x",
    "x/y\u001fz",
    "n/a\\b",
    "错".repeat(256),
  ]) {
    await assert.rejects(channel.fetch(rev, path));
    await assert.rejects(channel.send(rev, path, new ArrayBuffer(1)));
  }
  for (const code of [0, 1, 9, 10, 13, 31, 127]) {
    const value = "a" + String.fromCharCode(code) + "b";
    assert.throws(() => vaultName(value));
    assert.throws(() => validateRoot("/apps/" + value));
  }
  assert.equal(api.calls.length, 0);
  const bytes = new Uint8Array([1, 2]).buffer;
  await channel.send(rev, "笔记/示例 1.md", bytes);
  assert.deepEqual(await channel.fetch(rev, "笔记/示例 1.md"), bytes);
});
test("remote identity works without entering old backup storage", async () => {
  const { api, session, http, drive } = await setup();
  assert.deepEqual(await drive.sources(), []);
  await drive.initialize("test vault");
  const root = api.root + "/vaults/" + drive.id + "/system/v1/versions";
  assert(!api.nodes.has(root));
  api.add(root);
  api.add(root + "/bvs-backup-v1");
  const before = api.calls.length;
  const other = new Drive(http, { ...session, id: uuid() });
  assert.deepEqual(await other.sources(), [drive.id]);
  assert.equal(await other.identity(drive.id), "test vault");
  await other.channel(drive.id);
  assert.equal(other.history, undefined);
  assert.equal(other.open, undefined);
  for (const c of api.calls.slice(before))
    assert.doesNotMatch(
      decodeURIComponent(c.url),
      /versions|method=(?:create|precreate|upload)/,
    );
  for (const node of api.nodes.values())
    if (node.data)
      assert.doesNotMatch(
        new TextDecoder().decode(node.data),
        /fake-secret|fake-access|fake-key|refresh_token/,
      );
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
test("display name changes propagate without overwriting identity, content or re-binding", async () => {
  const { api, session, http, drive } = await setup();
  const id = drive.id,
    other = new Drive(http, { ...session, id: uuid() });
  await drive.initialize("个人");
  const channel = await drive.channel(id, true);
  const before = new Map(api.nodes);
  assert.equal(channel.name, "个人");
  await other.rename(id, "个人", " 工作 ");
  assert.equal((await drive.channel(id)).name, "工作");
  const writes = api.uploads.length;
  await other.rename(id, "个人", "工作");
  await assert.rejects(drive.rename(id, "个人", "错名"), /其他设备/);
  await assert.rejects(drive.initialize("重建"), /加入远程库/);
  assert.equal(api.uploads.length, writes);
  await drive.rename(id, "工作", "家用");
  assert.equal(await other.identity(id), "家用");
  assert.equal(api.nodes.size, before.size + 1);
  for (const [p, entry] of before) assert.equal(api.nodes.get(p), entry);
  const alias = api.nodes.get(
    api.root + "/vaults/" + id + "/system/v1/display-name.json",
  );
  const bad = new TextEncoder().encode(
    JSON.stringify({ format: "bvs-display-1", id: uuid(), name: "假名" }),
  );
  alias.data = bad.buffer;
  alias.size = bad.byteLength;
  await assert.rejects(other.rename(id, "家用", "新名"), /不匹配/);
  assert.equal(api.uploads.length, writes + 1);
});
test("lost rename response: verify remote state before retry, no duplicate writes", async () => {
  const { api, session, drive } = await setup();
  await drive.initialize("A");
  const interrupted = new Drive(
    new Http(async (req) => {
      const result = await api.send(req);
      if (req.url.includes("method=create")) throw Error("disconnected");
      return result;
    }, noop),
    session,
  );
  await assert.rejects(interrupted.rename(drive.id, "A", "B"), /网络/);
  const n = api.uploads.length;
  assert.equal(await drive.rename(drive.id, "A", "B"), "B");
  assert.equal(api.uploads.length, n);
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
    "https://pan.baidu.com@evil.com",
    "https://a.baidu.com:9000",
  ])
    assert.throws(() => trusted(url));
  const { drive } = await setup();
  await assert.rejects(drive.identity("../"));
  await assert.rejects(drive.channel("../../../"));
});
test("pagination, repeated result defense and upload integrity", async () => {
  const { api, drive } = await setup();
  api.add(api.root + "/vaults");
  for (let n = 0; n < 104; n++) api.add(api.root + "/vaults/" + uuid());
  assert.equal((await drive.sources()).length, 104);
  assert(api.calls.some((c) => c.url.includes("start=100")));
  api.badMD5 = true;
  await assert.rejects(drive.initialize("demo"), /分片校验/);
  assert(![...api.nodes.keys()].some((k) => k.endsWith("vault.json")));
  api.badMD5 = false;
  await drive.initialize("demo");
  assert([...api.nodes.keys()].some((k) => k.endsWith("vault.json")));
  const http = new Http(
    async () => ({
      status: 200,
      json: {
        list: Array(100).fill({
          path: "/apps/t/vaults/a",
          server_filename: "a",
          isdir: 1,
        }),
      },
    }),
    noop,
  );
  await assert.rejects(
    new Drive(http, { root: "/apps/t", id: uuid() }).sources(),
    /目录内容/,
  );
});
test("errors, cancellation and API codes do not expose secrets", async () => {
  for (const errno of [-6, -8, -10, 111, 31034, 31190]) {
    const http = new Http(
      async () => ({ status: 200, json: { errno, msg: "secret" } }),
      noop,
    );
    await assert.rejects(
      http.call("https://pan.baidu.com", { secret: "key" }),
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
