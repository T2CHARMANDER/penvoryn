const test = require("node:test"),
  assert = require("node:assert/strict"),
  vm = require("node:vm");
const { readFileSync } = require("node:fs");
const release = require("../manifest.json");
const bindingKey = "baidu-vault-sync-binding-v1";
const instanceKey = "baidu-vault-sync-instance-v1";
const retentionKey = "baidu-vault-sync-retention-v1";
const {
  privateId,
  packaged,
  fake,
  Drive,
  Http,
  vault,
  bind,
  uuid,
  scan,
  apply,
  utf8,
  entries,
  archive,
  readHistory,
  fileVersions,
  readVersion,
} = require("./fake.cjs");
function retryClock() {
  let now = Date.now();
  return class extends Date {
    static now() {
      return now;
    }
    static advance(ms) {
      now += ms;
    }
  };
}
async function fixture(deadline, peer) {
  const api = peer?.api ?? fake(),
    id = peer?.restart?.id ?? uuid(),
    v = peer?.restart?.v ?? vault({ "Test.md": "a" }),
    drive = new Drive(new Http(api.send, () => {}), {
      id,
      access: "fake-access",
      name: "n",
      root: api.root,
    });
  if (!peer?.api) await drive.initialize("automation");
  const channel = await drive.channel(peer?.id ?? id, !peer?.api);
  const manifest = peer?.kit?.manifest ?? release;
  v.adapter.read = async (path) => {
    assert.equal(path, v.configDir + "/community-plugins.json");
    return JSON.stringify([manifest.id]);
  };
  // Obsidian scopes local storage to the vault, not the plugin folder.
  // A device ID and the vault's secret-slot UUID need not be the same.
  const local = peer?.restart?.local
    ? new Map(JSON.parse(JSON.stringify([...peer.restart.local])))
    : new Map([
        [instanceKey, uuid()],
        [
          bindingKey,
          peer?.restart?.state ?? {
            ...bind(peer?.id ?? id, id, "automation"),
            auto: true,
          },
        ],
      ]);
  const slot = "baidu-vault-sync-private-v1-" + local.get(instanceKey);
  const secrets =
    peer?.restart?.secrets ??
    new Map([
      [
        slot,
        JSON.stringify({
          key: "fake-key",
          secret: "fake-secret",
          root: api.root,
          id,
          access: "fake-access",
          refresh: "refresh",
          expires: (peer?.clock ?? Date).now() + 30 * 86400000,
          owner: "11",
        }),
      ],
    ]);
  let timer, periodic, daily;
  const events = {},
    doc = { hidden: false },
    nav = { onLine: true, connection: peer?.connection },
    errors = [];
  const win = {
    document: doc,
    clearTimeout() {
      timer = undefined;
    },
    setTimeout(fn, ms) {
      timer = { fn, ms };
      return 1;
    },
    ...deadline,
    setInterval(fn, ms) {
      peer?.intervals?.push({ fn, ms });
      if (ms === 15000) return 4;
      if (ms === 86400000) {
        daily = { fn, ms };
        return 3;
      }
      periodic = { fn, ms };
      return 2;
    },
  };
  const host = {
    Platform: { isMobile: !!peer?.mobile, isDesktopApp: !peer?.mobile },
    TFile: class {},
    FileView: class {},
    arrayBufferToBase64: (data) => Buffer.from(data).toString("base64"),
    requestUrl: (...args) => api.send(...args),
    Plugin: class {
      addSettingTab() {}
      addCommand() {}
      registerEvent() {}
      registerDomEvent(_, name, fn) {
        events[name] = fn;
      }
      registerInterval() {}
    },
    PluginSettingTab: class {},
    Modal: class {
      contentEl = { empty() {} };
      open() {}
      close() {
        this.onClose();
      }
    },
    Notice: class {
      constructor(msg) {
        errors.push(msg);
      }
    },
  };
  const bundle = { exports: {} };
  vm.runInNewContext(
    peer?.kit?.code ??
      peer?.code ??
      readFileSync("dist/" + release.id + "/main.js", "utf8"),
    {
      module: bundle,
      Date: peer?.clock ?? Date,
      require: () => host,
      window: win,
      document: doc,
      activeDocument: doc,
      navigator: nav,
      TextEncoder,
      TextDecoder,
      crypto,
      Uint8Array,
      ArrayBuffer,
      DataView,
      URL,
      URLSearchParams,
    },
  );
  const app = {
    vault: v,
    workspace: {
      layoutReady: true,
      onLayoutReady: (f) => f(),
      on: (e, fn) => {
        events[e] = fn;
      },
    },
    loadLocalStorage: (k) => local.get(k) ?? null,
    saveLocalStorage(k, s) {
      if (s == null) local.delete(k);
      else local.set(k, s);
    },
    secretStorage: {
      getSecret: (key) => secrets.get(key) ?? null,
      setSecret: (key, value) => secrets.set(key, value),
    },
  };
  v.on = (e, fn) => {
    events[e] = fn;
  };
  const plugin = new bundle.exports.default();
  plugin.app = app;
  plugin.manifest = manifest;
  plugin.onload();
  return {
    api,
    id,
    v,
    local,
    secrets,
    slot,
    channel,
    plugin,
    host,
    events,
    doc,
    nav,
    errors,
    periodic,
    daily,
    get timer() {
      return timer;
    },
    get state() {
      return local.get(bindingKey);
    },
    async establish() {
      local.set(
        bindingKey,
        await apply(
          await scan(v, channel, local.get(bindingKey), () => {}),
          () => {},
        ),
      );
    },
    async fireTimer() {
      peer?.clock?.advance?.(timer.ms);
      timer.fn();
      for (let i = 0; i < 50 && plugin.running; i++)
        await new Promise((r) => setTimeout(r, 5));
      assert.equal(plugin.running, false);
    },
  };
}
test("upload-only survives restart without invoking sync or old sync-history maintenance", async () => {
  const c = await fixture();
  const state = {
    v: 2,
    purpose: "upload",
    device: c.id,
    id: await require("./fake.cjs").uploadId(c.id),
    name: "资料",
    last: "",
  };
  const t = await fixture(undefined, {
    api: c.api,
    id: c.id,
    restart: { id: c.id, v: c.v, state },
  });
  let reads = 0;
  t.v.adapter.read = async () => {
    reads++;
    throw Error("unexpected");
  };
  t.api.calls.length = 0;
  await t.fireTimer();
  t.events.modify(t.v.getFileByPath("Test.md"));
  await t.fireTimer();
  t.daily.fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(t.api.calls.length, 0);
  assert.equal(reads, 0);
  assert.deepEqual(t.errors, []);
  assert.deepEqual(t.state, state);
  t.plugin.onunload();
  c.plugin.onunload();
});
test("scope: invalid legacy exclusion blocks automatic network calls once warned, then recovers", async () => {
  const c = await fixture();
  await c.establish();
  c.state.exclude = "a\n../private";
  await c.v.process(c.v.getFileByPath("Test.md"), () => "offline");
  const before = c.api.calls.length;
  await c.fireTimer();
  await c.plugin.automatic();
  assert.equal(c.api.calls.length, before);
  assert.equal(c.errors.length, 1);
  assert.match(c.errors[0], /排除路径第 2 行/);
  c.state.exclude = "TEST.MD";
  await c.plugin.automatic();
  assert.match(c.state.last, /上传 0，下载 0.*排除或超限 1/);
  c.plugin.onunload();
});
test("auto: changing configuration during precreate stops the next request and preserves the baseline", async () => {
  const c = await fixture();
  await c.establish();
  const before = JSON.stringify(c.state.base);
  const original = c.v.configDir;
  await c.v.process(c.v.getFileByPath("Test.md"), () => "changed");
  const send = c.api.send;
  let cut;
  c.api.send = async (req) => {
    const response = await send(req);
    if (
      cut === undefined &&
      new URL(req.url).searchParams.get("method") === "precreate"
    ) {
      cut = c.api.calls.length;
      c.v.configDir = "NewConfig";
    }
    return response;
  };
  await c.plugin.automatic();
  assert.ok(cut);
  assert.equal(c.api.calls.length, cut);
  assert.equal(JSON.stringify(c.state.base), before);
  assert.match(c.errors.join(" "), /配置目录/);
  c.v.configDir = original;
  await c.plugin.automatic();
  assert.match(c.state.last, /上传 1/);
  await c.plugin.automatic();
  assert.match(c.state.last, /上传 0，下载 0/);
  c.plugin.onunload();
});
const kit0810 =
  process.env.QINGZHU_CHECK_0810 === "1" ? packaged("0.8.10") : undefined;
if (kit0810)
  test("Android package upgrade 0.8.10: keep binding and rules, publish offline edit once and fetch peer attachment", async () => {
    const pc = await fixture();
    await pc.establish();
    const remote = { api: pc.api, id: pc.id, mobile: true };
    const old = await fixture(undefined, { ...remote, kit: kit0810 });
    await old.establish();
    old.state.exclude = "local";
    old.state.attachments = true;
    await old.fireTimer();
    assert.match(old.state.last, /上传 0，下载 0/);
    old.nav.onLine = false;
    await old.v.process(old.v.getFileByPath("Test.md"), () => "offline");
    await old.v.createBinary("local/private.md", utf8("ignored").buffer);
    await old.v.createBinary("new.md", utf8("requires approval").buffer);
    old.plugin.onunload();
    pc.state.attachments = true;
    pc.state.controlled = false;
    await pc.v.createBinary("peer.png", new Uint8Array([1, 2, 3]).buffer);
    await pc.plugin.automatic();
    const upgraded = await fixture(undefined, { ...remote, restart: old });
    await upgraded.fireTimer();
    for (const k of [
      "id",
      "device",
      "mode",
      "attachments",
      "auto",
      "ready",
      "controlled",
      "exclude",
    ])
      assert.equal(upgraded.state[k], old.state[k], k);
    assert.match(upgraded.state.last, /上传 1，下载 1，待处理 1/);
    assert.deepEqual(
      upgraded.v.getFileByPath("peer.png").data,
      new Uint8Array([1, 2, 3]).buffer,
    );
    await pc.plugin.automatic();
    assert.equal(
      new TextDecoder().decode(pc.v.getFileByPath("Test.md").data),
      "offline",
    );
    assert.ok(
      !pc.v.getFileByPath("new.md") && !pc.v.getFileByPath("local/private.md"),
    );
    upgraded.plugin.onunload();
    const again = await fixture(undefined, { ...remote, restart: upgraded });
    await again.fireTimer();
    assert.match(again.state.last, /上传 0，下载 0，待处理 1/);
    assert.equal((await pc.channel.list()).length, 3);
    again.plugin.onunload();
    pc.plugin.onunload();
  });
if (process.env.QINGZHU_UPGRADE_REPLAY === "1") {
  const current = packaged(release.version);
  assert.equal(current.manifest.id, "penvoryn");
  assert.deepEqual(current.manifest, release);
  for (const oldVersion of [
    "0.8.35",
    "0.8.38",
    "0.8.39",
    "0.8.40",
    "0.8.41",
    "0.8.42",
  ]) {
    const previous = packaged(oldVersion);
    for (const mobile of [false, true]) {
      test(
        oldVersion +
          " offline upgrade and rollback: same vault, credentials and history, mobile=" +
          mobile,
        async () => {
          const pc = await fixture();
          await pc.establish();
          const remote = {
            api: pc.api,
            id: pc.id,
            mobile,
            connection: mobileLink("wifi"),
          };
          const old = await fixture(undefined, { ...remote, kit: previous });
          await old.establish();
          Object.assign(old.state, {
            exclude: "local",
            attachments: true,
            network: "wifi",
          });
          old.local.set(retentionKey, { count: 2, days: 45 });
          const original = new Map(old.secrets);
          const check = async (device) => {
            const keys = new Set();
            const read = device.plugin.app.loadLocalStorage;
            device.plugin.app.loadLocalStorage = (key) => {
              keys.add(key);
              return read(key);
            };
            await device.fireTimer();
            assert.deepEqual(device.errors, []);
            assert.deepEqual(
              keys,
              new Set([bindingKey, instanceKey, retentionKey]),
            );
            assert.equal(device.slot, old.slot);
            assert.deepEqual(device.secrets, original);
            assert.deepEqual(
              device.local.get(retentionKey),
              old.local.get(retentionKey),
            );
            for (const k of [
              "id",
              "device",
              "mode",
              "exclude",
              "auto",
              "ready",
              "controlled",
              "attachments",
              "network",
            ])
              assert.equal(device.state[k], old.state[k], k);
          };
          await editNote(pc, "peer");
          await pc.fireTimer();
          await check(old);
          assert.equal(noteOf(old), "peer");
          const [history] = await entries(old.v);
          assert(history);
          old.nav.onLine = false;
          await editNote(old, "offline");
          await old.v.createBinary("local/skip.md", utf8("excluded").buffer);
          await old.fireTimer();
          old.plugin.onunload();

          const upgraded = await fixture(undefined, {
            ...remote,
            kit: current,
            restart: old,
          });
          await check(upgraded);
          assert.match(upgraded.state.last, /上传 1，下载 0，待处理 0/);
          await pc.plugin.automatic();
          assert.equal(noteOf(pc), "offline");
          assert(!pc.v.getFileByPath("local/skip.md"));
          await editNote(pc, "after upgrade");
          await pc.fireTimer();
          await upgraded.plugin.automatic();
          assert.equal(noteOf(upgraded), "after upgrade");
          assert.deepEqual(
            (await readHistory(upgraded.v, history)).data,
            utf8("a").buffer,
          );
          upgraded.plugin.onunload();

          const writes = pc.api.uploads.length;
          const rollback = await fixture(undefined, {
            ...remote,
            kit: previous,
            restart: upgraded,
          });
          await check(rollback);
          assert.match(rollback.state.last, /上传 0，下载 0，待处理 0/);
          assert.equal(noteOf(rollback), "after upgrade");
          assert.equal((await entries(rollback.v)).length, 2);
          assert.equal(pc.api.uploads.length, writes);
          assert.equal((await pc.channel.list()).length, 4);
          rollback.plugin.onunload();
          pc.plugin.onunload();
        },
      );
    }
  }
  for (const version of [
    "0.8.19",
    "0.8.20",
    "0.8.21",
    "0.8.22",
    "0.8.23",
    "0.8.24",
    "0.8.25",
    "0.8.26",
    "0.8.27",
    "0.8.28",
    "0.8.29",
    "0.8.30",
    "0.8.31",
    "0.8.32",
    "0.8.33",
    "0.8.34",
    "0.8.35",
    "0.8.36",
    "0.8.37",
    "0.8.38",
    "0.8.39",
    "0.8.40",
    "0.8.41",
    "0.8.42",
  ]) {
    const kit = packaged(version);
    for (const phase of ["before index", "lost response", "peer edited"]) {
      test("upgrade replay " + version + ": " + phase, async () => {
        const pc = await fixture();
        await pc.establish();
        const remote = { api: pc.api, id: pc.id, mobile: true };
        const old = await fixture(undefined, { ...remote, kit });
        await old.establish();
        await old.v.process(old.v.getFileByPath("Test.md"), () => "phone");
        const send = pc.api.send;
        let interrupted = false;
        pc.api.send = async (req) => {
          const method = new URL(req.url).searchParams.get("method");
          const index =
            typeof req.body === "string" &&
            new URLSearchParams(req.body)
              .get("path")
              ?.includes("/incremental-v1/");
          if (
            index &&
            method === (phase === "lost response" ? "create" : "precreate")
          ) {
            if (method === "create") await send(req);
            interrupted = true;
            throw Error("offline");
          }
          return send(req);
        };
        await old.plugin.automatic();
        assert(interrupted && old.state.pending);
        old.plugin.onunload();
        pc.api.send = send;
        const diverged = phase === "peer edited";
        if (diverged) {
          await pc.v.process(pc.v.getFileByPath("Test.md"), () => "desktop");
          await pc.plugin.automatic();
        }
        const bodies = () =>
          [...pc.api.nodes.keys()].filter((p) => p.endsWith("/Test.md"));
        const before = bodies().sort();
        assert.equal(before.length, diverged ? 3 : 2);
        let restart = old;
        for (let turn = 0; turn < 2; turn++) {
          const next = await fixture(undefined, {
            ...remote,
            kit: current,
            restart,
          });
          await next.fireTimer();
          await next.plugin.automatic();
          const plan = await scan(next.v, next.channel, next.state, () => {});
          assert.equal(plan.rows[0].kind, diverged ? "冲突" : "一致");
          assert.equal(noteOf(next), "phone");
          assert.equal((await pc.channel.list()).length, 2);
          assert.deepEqual(bodies().sort(), before);
          if (!diverged) assert.equal(next.state.pending, undefined);
          next.plugin.onunload();
          restart = next;
        }
        await pc.plugin.automatic();
        assert.equal(noteOf(pc), diverged ? "desktop" : "phone");
        pc.plugin.onunload();
      });
    }
  }
}
async function trio() {
  const pc = await fixture();
  await pc.establish();
  const peer = { api: pc.api, id: pc.id };
  const clients = [
    pc,
    await fixture(undefined, peer),
    await fixture(undefined, peer),
  ];
  for (const c of clients.slice(1)) await c.establish();
  return clients;
}
const noteOf = (c) =>
  new TextDecoder().decode(c.v.getFileByPath("Test.md").data);
async function editNote(c, text) {
  const f = c.v.getFileByPath("Test.md");
  await c.v.process(f, () => text);
  c.events.modify(f);
}
module.exports = { fixture, editNote, noteOf };

function mobileLink(type) {
  const connection = new EventTarget();
  connection.type = type;
  connection.switchTo = (next) => {
    connection.type = next;
    connection.dispatchEvent(new Event("change"));
  };
  return connection;
}

test("mobile data: Wi-Fi only stops automatic and hint requests until the link returns", async () => {
  const connection = mobileLink("wifi");
  const c = await fixture(undefined, { mobile: true, connection });
  await c.establish();
  c.state.network = "wifi";
  await c.fireTimer();
  connection.switchTo("cellular");
  await editNote(c, "delayed");
  const before = JSON.stringify(c.state);
  c.api.calls.length = 0;
  await c.fireTimer();
  await c.plugin.automatic(true);
  await c.plugin.automatic(false, true);
  assert.equal(c.api.calls.length, 0);
  assert.equal(JSON.stringify(c.state), before);
  connection.switchTo("wifi");
  await c.fireTimer();
  assert.match(c.state.last, /上传 1/);
  assert.equal(c.state.network, "wifi");
  assert.equal((await c.channel.list()).length, 2);
  c.plugin.onunload();
});

test("mobile data: never infer Wi-Fi from connectivity or speed; desktop and legacy defaults still run", async () => {
  for (const [mobile, network, connection, blocked] of [
    [true, "wifi", undefined, true],
    [true, "wifi", { type: "unknown", effectiveType: "4g" }, true],
    [true, "wifi", { type: "ethernet" }, true],
    [true, "all", undefined, false],
    [true, undefined, mobileLink("cellular"), false],
    [false, "wifi", mobileLink("cellular"), false],
  ]) {
    const c = await fixture(undefined, { mobile, connection });
    await c.establish();
    if (network) c.state.network = network;
    await editNote(c, "new");
    c.api.calls.length = 0;
    await c.fireTimer();
    assert.equal(c.api.calls.length === 0, blocked);
    assert.equal((await c.channel.list()).length, blocked ? 1 : 2);
    c.plugin.onunload();
  }
});

test("mobile data: a malformed policy never silently drops a mobile restriction", async () => {
  const c = await fixture(undefined, {
    mobile: true,
    connection: mobileLink("cellular"),
  });
  await c.establish();
  c.state.network = "invalid";
  c.api.calls.length = 0;
  await c.fireTimer();
  assert.equal(c.api.calls.length, 0);
  assert.equal(c.state.network, "invalid");
  c.plugin.onunload();
});
test("mobile data: Markdown flows both ways while all attachments wait with their original bases", async () => {
  const pc = await fixture();
  pc.state.attachments = true;
  const up = "from-phone.png",
    down = "from-pc.pdf";
  for (const path of [up, down])
    await pc.v.createBinary(path, utf8("a").buffer);
  await pc.establish();
  const connection = mobileLink("wifi");
  const phone = await fixture(undefined, {
    api: pc.api,
    id: pc.id,
    mobile: true,
    connection,
  });
  phone.state.attachments = true;
  phone.state.controlled = false;
  phone.state.network = "notes";
  await phone.establish();
  const bases = new Map(phone.state.base);
  const read = (c, path) =>
    new TextDecoder().decode(c.v.getFileByPath(path).data);
  connection.switchTo("cellular");
  await pc.v.process(pc.v.getFileByPath(down), () => "b");
  await editNote(pc, "desktop");
  await pc.fireTimer();
  await phone.v.process(phone.v.getFileByPath(up), () => "c");
  await phone.v.createBinary("Phone.MD", utf8("mobile").buffer);
  pc.api.calls.length = 0;
  await phone.fireTimer();
  assert.equal(noteOf(phone), "desktop");
  assert.equal(read(phone, down), "a");
  assert.equal(read(phone, up), "c");
  assert.equal(phone.state.attachments, true);
  assert.equal(phone.state.network, "notes");
  assert.equal(phone.state.ready, true);
  for (const path of [up, down])
    assert.equal(new Map(phone.state.base).get(path), bases.get(path));
  assert(
    !pc.api.calls.some((req) =>
      [
        new URL(req.url).searchParams.get("path"),
        typeof req.body === "string" &&
          new URLSearchParams(req.body).get("path"),
      ].some((path) => path && (path.endsWith(up) || path.endsWith(down))),
    ),
  );
  await pc.plugin.automatic();
  assert.equal(read(pc, "Phone.MD"), "mobile");
  assert.equal(read(pc, up), "a");
  // No further commit is needed to trigger a download: the index is already cached.
  connection.switchTo("wifi");
  await phone.fireTimer();
  assert.equal(read(phone, down), "b");
  await pc.plugin.automatic();
  assert.equal(read(pc, up), "c");
  assert.equal((await pc.channel.list()).length, 4);
  pc.plugin.onunload();
  phone.plugin.onunload();
});

test("mobile data: interruption after an attachment body preserves its ticket until Wi-Fi retries once", async () => {
  const connection = mobileLink("wifi");
  const c = await fixture(undefined, { mobile: true, connection });
  const path = "pending.png";
  c.state.attachments = true;
  c.state.network = "notes";
  const file = await c.v.createBinary(path, utf8("before").buffer);
  await c.establish();
  await c.v.process(file, () => "after");
  const { api, plugin } = c,
    send = api.send;
  const bodies = () =>
    [...api.nodes.keys()].filter((p) => p.endsWith("/" + path));
  let stoppedAt;
  api.send = async (req) => {
    const answer = await send(req);
    if (
      new URL(req.url).searchParams.get("method") === "create" &&
      new URLSearchParams(req.body).get("path")?.endsWith("/" + path)
    ) {
      stoppedAt = api.calls.length;
      connection.switchTo("cellular");
    }
    return answer;
  };
  await c.fireTimer();
  assert.equal(api.calls.length, stoppedAt);
  api.send = send;
  assert(c.state.pending);
  const rev = c.state.pending.rev;
  assert.equal(bodies().length, 2);
  await plugin.automatic();
  assert.equal(c.state.pending?.rev, rev);
  assert.equal(c.state.drafts.find((d) => d.rev === rev)?.retired, 0);
  connection.switchTo("wifi");
  await c.fireTimer();
  await plugin.automatic();
  assert.equal(c.state.pending, undefined);
  assert.equal(bodies().length, 2);
  assert.equal((await c.channel.list()).length, 2);
  plugin.onunload();
});

test("mobile data: a token already rotated is stored, but no new request after losing Wi-Fi", async () => {
  const connection = mobileLink("wifi");
  const c = await fixture(undefined, { mobile: true, connection });
  await c.establish();
  c.state.network = "wifi";
  const storage = c.plugin.app.secretStorage;
  let secret = { ...JSON.parse(storage.getSecret(c.slot)), expires: 1 };
  storage.getSecret = () => JSON.stringify(secret);
  storage.setSecret = (_, v) => {
    secret = JSON.parse(v);
  };
  const send = c.api.send;
  c.api.calls.length = 0;
  c.api.send = async (req) => {
    const answer = await send(req);
    if (new URL(req.url).pathname.endsWith("/token")) {
      answer.json.refresh_token = "rotated";
      connection.switchTo("cellular");
    }
    return answer;
  };
  await c.fireTimer();
  assert.equal(secret.refresh, "rotated");
  assert.equal(c.api.calls.length, 1);
  assert.equal(c.state.auto, true);
  connection.switchTo("wifi");
  await c.fireTimer();
  assert(c.api.calls.length > 1);
  assert.equal(
    c.api.calls.filter((r) => new URL(r.url).pathname.endsWith("/token"))
      .length,
    1,
  );
  c.plugin.onunload();
});

for (const idle of [false, true])
  test(
    "pace: missing modify at same size and mtime remains a conflict; idle=" +
      idle,
    async () => {
      const { c, tick, clock } = await fastFixture();
      if (idle) {
        clock.advance(360000);
        c.periodic.fn();
        while (c.plugin.running) await new Promise((r) => setImmediate(r));
      }
      const p = await fixture(undefined, { api: c.api, id: c.id });
      await p.establish();
      const f = c.v.getFileByPath("Test.md"),
        stat = { ...f.stat };
      await c.v.process(f, () => "x");
      assert.deepEqual(f.stat, stat);
      await editNote(p, "y");
      await p.fireTimer();
      c.api.calls.length = 0;
      await tick(idle ? 30000 : 15000);
      assert.match(c.state.last, /待处理 1/);
      assert.equal(noteOf(c), "x");
      assert.equal(noteOf(p), "y");
      assert(!c.api.calls.some((req) => req.method === "POST"));
      const plan = await scan(c.v, c.channel, c.state, () => {});
      assert.equal(plan.rows[0].kind, "冲突");
      assert.equal(
        new TextDecoder().decode(
          await readVersion(c.channel, plan.rows[0].heads[0]),
        ),
        "y",
      );
      assert.equal((await c.channel.list()).length, 2);
      c.plugin.onunload();
      p.plugin.onunload();
    },
  );
test("pace: one idle probe midway per successful minute and none after a slow scan", async () => {
  const { c, tick, clock } = await fastFixture();
  clock.advance(360000);
  const full = async () => {
    c.periodic.fn();
    while (c.plugin.running) await new Promise((r) => setImmediate(r));
    c.api.calls.length = 0;
  };
  await full();
  for (const expected of [0, 2, 2, 2]) {
    await tick();
    assert.equal(c.api.calls.length, expected);
  }
  assert(!c.api.calls.some((r) => r.method === "POST"));
  const send = c.api.send;
  c.api.send = async (r) => {
    clock.advance(2500);
    return send(r);
  };
  await full();
  c.api.send = send;
  await tick();
  await tick();
  assert.equal(c.api.calls.length, 0);
  c.plugin.onunload();
});
test("pace: hung second query gets only the balance of five seconds; late answer cannot apply", async () => {
  const { c, quick, clock } = await fastFixture(),
    send = c.api.send;
  let release,
    count = 0;
  const last = JSON.stringify(c.state);
  c.api.send = async (req) => {
    if (++count === 1) {
      clock.advance(3100);
      return send(req);
    }
    return new Promise((done) => {
      release = () => done({ status: 200, json: { errno: 0, list: [] } });
    });
  };
  clock.advance(15000);
  quick.fn();
  for (let i = 0; i < 50 && !release; i++)
    await new Promise((r) => setImmediate(r));
  assert.equal(typeof release, "function");
  assert.equal(c.timer.ms, 1900);
  clock.advance(1900);
  c.timer.fn();
  while (c.plugin.running) await new Promise((r) => setImmediate(r));
  assert.equal(c.timer.ms, 10000);
  release();
  await new Promise((r) => setImmediate(r));
  assert.equal(count, 2);
  assert.equal(JSON.stringify(c.state), last);
  assert.equal(noteOf(c), "a");
  c.plugin.onunload();
});
test("pace: probes check one last index page even at 100 and 201 entries", async () => {
  const { c, tick } = await fastFixture();
  const dir = [...c.api.nodes.keys()].find((k) =>
    k.endsWith("/manifests/incremental-v1"),
  );
  assert(dir);
  for (const n of [100, 201]) {
    while (c.state.cache.length < n) {
      const id = c.state.cache.length.toString(16).padStart(64, "0");
      c.state.cache.push([id, null]);
      c.api.add(dir + "/" + id + ".json", utf8("fake").buffer);
    }
    c.api.calls.length = 0;
    await tick();
    assert.equal(c.api.calls.length, 2);
    assert.equal(
      new URL(c.api.calls[1].url).searchParams.get("start"),
      String(n - (n % 100)),
    );
  }
  c.api.add(dir + "/" + "f".repeat(64) + ".json", utf8("bad").buffer);
  await tick();
  assert(c.api.calls.length > 4);
  assert(!c.api.calls.some((r) => r.method === "POST"));
  assert.equal(noteOf(c), "a");
  assert.equal(c.state.cache.length, 201);
  c.plugin.onunload();
});
test("pace: expired login, pending write and push-only never launch probes", async () => {
  const { c, tick } = await fastFixture();
  c.state.mode = "push";
  await tick();
  c.state.mode = "both";
  c.state.pending = {
    rev: uuid(),
    time: Date.now(),
    signature: "0".repeat(64),
  };
  await tick();
  delete c.state.pending;
  const store = c.plugin.app.secretStorage;
  const session = JSON.parse(store.getSecret(c.slot));
  store.getSecret = () => JSON.stringify({ ...session, expires: 1 });
  await tick();
  assert.equal(c.api.calls.length, 0);
  c.plugin.onunload();
});
test("pace: periodic and local edits preempt the second query without losing the edit", async () => {
  const { c, tick } = await fastFixture();
  const send = c.api.send;
  let once = true;
  c.api.send = async (req) => {
    if (once) {
      once = false;
      await editNote(c, "b");
      c.periodic.fn();
    }
    return send(req);
  };
  await tick();
  assert.equal(c.api.calls.length, 1);
  assert.equal(c.timer.ms, 3000);
  await c.fireTimer();
  assert.match(c.state.last, /上传 1/);
  assert.equal((await c.channel.list()).length, 2);
  c.plugin.onunload();
});
for (const code of [429, 31034])
  test("pace: hidden midway preserves backoff " + code, async () => {
    const { c, tick, clock } = await fastFixture();
    const send = c.api.send;
    let count = 0;
    c.api.send = async (req) => {
      if (++count !== 2) return send(req);
      c.doc.hidden = true;
      return code === 429
        ? { status: 429 }
        : { status: 200, json: { errno: 31034 } };
    };
    await tick();
    assert.equal(c.plugin.cooldownUntil - clock.now(), 60000);
    c.doc.hidden = false;
    c.events.visibilitychange();
    await tick();
    c.periodic.fn();
    assert.equal(count, 2);
    c.plugin.onunload();
  });
test("pace: edit bursts keep the last save, fast tick cannot consume the edit timer", async () => {
  const { c, tick } = await fastFixture();
  for (const value of ["x", "y", "z"]) await editNote(c, value);
  assert.equal(c.timer.ms, 3000);
  const timer = c.timer;
  await tick(500);
  c.periodic.fn();
  assert.equal(c.timer, timer);
  assert.equal(c.api.calls.length, 0);
  await c.fireTimer();
  assert.equal((await c.channel.list()).length, 2);
  assert.match(c.plugin.autoStatus(c.id), /检查.*秒.*传输.*秒/);
  c.plugin.onunload();
});
test("pace: hidden, offline, manual, active and unloaded hosts make no extra requests", async () => {
  const { c, tick } = await fastFixture();
  c.doc.hidden = true;
  await tick();
  c.doc.hidden = false;
  c.nav.onLine = false;
  await tick();
  c.nav.onLine = true;
  c.state.auto = false;
  await tick();
  c.state.auto = true;
  c.plugin.center();
  await tick();
  c.plugin.active.close();
  c.plugin.onunload();
  await tick();
  assert.equal(c.api.calls.length, 0);
});
test("pace: 429 on a hint blocks edit storms and all schedules", async () => {
  const { c, tick, clock } = await fastFixture();
  const send = c.api.send;
  let count = 0;
  c.api.send = async (req) => (++count === 2 ? { status: 429 } : send(req));
  await tick();
  assert.equal(c.plugin.cooldownUntil - clock.now(), 60000);
  await editNote(c, "z");
  await tick();
  c.periodic.fn();
  assert.equal(count, 2);
  clock.advance(45000);
  await c.plugin.automatic();
  assert.match(c.state.last, /上传 1/);
  c.plugin.onunload();
});
async function fastFixture() {
  const clock = retryClock(),
    intervals = [];
  const c = await fixture(undefined, { clock, intervals });
  await c.establish();
  await c.fireTimer();
  c.api.calls.length = 0;
  const quick = intervals.find((i) => i.ms === 15000);
  assert.ok(quick);
  const tick = async (ms = 15000) => {
    clock.advance(ms);
    quick.fn();
    while (c.plugin.running) await new Promise((r) => setImmediate(r));
  };
  return { c, clock, tick, quick };
}

test("pace: bounded foreground hints, full scan still runs on idle", async () => {
  const { c, tick } = await fastFixture();
  const last = c.state.last,
    uploads = c.api.uploads.length;
  for (let i = 1; i <= 24; i++) await tick();
  assert.equal(c.state.last, last);
  assert.equal(c.api.uploads.length, uploads);
  const calls = c.api.calls.map((r) =>
    new URL(r.url).searchParams.get("method"),
  );
  assert.ok(calls.length > 0 && calls.length <= 16);
  assert.ok(calls.every((m, i) => m === (i % 2 ? "list" : "uinfo")));
  const n = c.api.calls.length;
  await tick();
  assert.equal(c.api.calls.length, n);
  c.periodic.fn();
  while (c.plugin.running) await new Promise((r) => setImmediate(r));
  assert(c.api.calls.length > n + 2);
  c.plugin.onunload();
});

test("pace: a changed hint must pass full verification and download exactly once", async () => {
  const { c, tick } = await fastFixture();
  const p = await fixture(undefined, { api: c.api, id: c.id });
  await p.establish();
  await editNote(p, "b");
  await p.fireTimer();
  c.api.calls.length = 0;
  await tick();
  assert.equal(noteOf(c), "b");
  assert.equal((await entries(c.v)).length, 1);
  assert(c.api.calls.some((r) => new URL(r.url).pathname === "/download"));
  assert(!c.api.calls.some((r) => r.method === "POST"));
  await tick();
  assert.equal((await c.channel.list()).length, 2);
  assert.equal((await entries(c.v)).length, 1);
  c.plugin.onunload();
  p.plugin.onunload();
});
test("trio: rotating offline device and lost replies keep one commit per edit", async () => {
  const clients = await trio(),
    { api, channel } = clients[0],
    send = api.send;
  for (let i = 0; i < 18; i++) {
    const writer = clients[i % 3],
      reader = clients[(i + 1) % 3],
      offline = clients[(i + 2) % 3];
    offline.nav.onLine = false;
    const previous = noteOf(offline),
      text = "round-" + String(i).padStart(2, "0");
    await editNote(writer, text);
    let lost = false;
    api.send = async (req) => {
      const reply = await send(req);
      if (new URL(req.url).searchParams.get("method") === "create") {
        const p = new URLSearchParams(req.body).get("path");
        if (i % 2 ? p.endsWith("/Test.md") : p.includes("/incremental-v1/")) {
          lost = true;
          throw Error("reply lost");
        }
      }
      return reply;
    };
    await writer.plugin.automatic();
    api.send = send;
    assert(lost);
    await offline.plugin.automatic();
    assert.equal(noteOf(offline), previous);
    await writer.plugin.automatic();
    await reader.plugin.automatic();
    offline.nav.onLine = true;
    await offline.plugin.automatic();
    for (const c of clients) {
      assert.equal(noteOf(c), text);
      assert(!c.state.pending);
      assert.equal(c.state.base[0][1], writer.state.base[0][1]);
    }
    assert.equal((await channel.list()).length, i + 2);
  }
  for (const c of clients) {
    await c.plugin.automatic();
    assert.match(c.state.last, /上传 0，下载 0/);
    c.plugin.onunload();
  }
  assert.equal(
    [...api.nodes.keys()].filter((p) => p.endsWith("/Test.md")).length,
    19,
  );
  assert.equal((await channel.list()).length, 19);
});
test("trio: three offline edits need two reviewed resolutions and converge without replay", async () => {
  const clients = await trio(),
    { channel } = clients[0];
  const drafts = ["desktop", "phone", "tablet"];
  for (const [i, c] of clients.entries()) {
    c.nav.onLine = false;
    await editNote(c, drafts[i]);
    await c.plugin.automatic();
    c.nav.onLine = true;
  }
  for (const c of clients) await c.plugin.automatic();
  assert.deepEqual(clients.map(noteOf), drafts);
  assert.equal((await channel.list()).length, 2);
  for (const [i, c] of clients.entries()) {
    if (!i) continue;
    const plan = () => scan(c.v, c.channel, c.state, () => {});
    const p = await plan();
    assert.equal(p.rows[0].kind, "冲突");
    const cloud = new TextDecoder().decode(
      await readVersion(c.channel, p.rows[0].heads[0]),
    );
    assert.equal(cloud, drafts.slice(0, i).join("\n"));
    await editNote(c, cloud + "\n" + noteOf(c));
    const result = await apply(
      await plan(),
      () => {},
      new Map([["Test.md", "local"]]),
    );
    c.plugin.app.saveLocalStorage("baidu-vault-sync-binding-v1", result);
  }
  for (const c of clients) {
    await c.plugin.automatic();
    await c.plugin.automatic();
    assert.equal(noteOf(c), drafts.join("\n"));
    assert.match(c.state.last, /上传 0，下载 0，待处理 0/);
    c.plugin.onunload();
  }
  assert.equal((await channel.list()).length, 4);
});
test("two bundled hosts: automatic round trip after a lost reply and a same-size edit", async () => {
  const pc = await fixture();
  await pc.establish();
  const peer = await fixture(undefined, {
    api: pc.api,
    id: pc.id,
    kit: kit0810,
  });
  await peer.establish();
  const edit = async (device, value) => {
    const file = device.v.getFileByPath("Test.md");
    await device.v.process(file, () => value);
    device.events.modify(file);
  };
  const read = (device) =>
    new TextDecoder().decode(device.v.getFileByPath("Test.md").data);
  await edit(pc, "PC-01");
  const send = pc.api.send;
  pc.api.send = async (req) => {
    const result = await send(req);
    if (
      new URL(req.url).searchParams.get("method") === "create" &&
      new URLSearchParams(req.body).get("path")?.endsWith("/Test.md")
    )
      throw Error("lost reply");
    return result;
  };
  await pc.plugin.automatic();
  assert.ok(pc.state.pending);
  pc.api.send = send;
  await peer.plugin.automatic();
  assert.equal(read(peer), "a");
  await pc.plugin.automatic();
  await peer.plugin.automatic();
  assert.equal(read(peer), "PC-01");
  await edit(peer, "MB-02");
  await peer.plugin.automatic();
  await pc.plugin.automatic();
  assert.equal(read(pc), "MB-02");
  assert.equal(pc.state.base[0][1], peer.state.base[0][1]);
  await peer.plugin.automatic();
  await pc.plugin.automatic();
  assert.equal((await pc.channel.list()).length, 3);
  assert.equal(
    [...pc.api.nodes.keys()].filter((p) => p.endsWith("/Test.md")).length,
    3,
  );
  pc.plugin.onunload();
  peer.plugin.onunload();
});
for (const phase of [
  "body reply",
  "index request",
  "index reply",
  "corrupt",
  "edited",
]) {
  test("interrupted automatic upload: " + phase, async () => {
    const c = await fixture();
    await c.establish();
    const { api, v, plugin, channel } = c;
    const base = JSON.stringify(c.state.base);
    const file = v.getFileByPath("Test.md");
    await v.process(file, () => "b");
    const send = api.send;
    const bodies = () =>
      [...api.nodes.keys()].filter((p) => p.endsWith("/Test.md"));
    api.send = async (req) => {
      const method = new URL(req.url).searchParams.get("method");
      const path =
        typeof req.body === "string"
          ? (new URLSearchParams(req.body).get("path") ?? "")
          : "";
      const index = path.includes("/incremental-v1/");
      if (phase !== "index reply" && method === "precreate" && index)
        throw Error("offline");
      const result = await send(req);
      if (
        method === "create" &&
        ((phase === "body reply" && path.endsWith("/Test.md")) ||
          (phase === "index reply" && index))
      )
        throw Error("reply lost");
      return result;
    };
    await plugin.automatic();
    assert.equal(JSON.stringify(c.state.base), base);
    assert.equal(bodies().length, 2);
    if (phase === "corrupt") api.nodes.get(bodies()[1]).data = utf8("x").buffer;
    await plugin.automatic();
    await plugin.automatic();
    assert.equal(bodies().length, 2);
    assert.equal(
      (await channel.list()).length,
      phase === "index reply" ? 2 : 1,
    );
    if (phase !== "index reply") {
      assert.equal(JSON.stringify(c.state.base), base);
      assert.deepEqual(Object.keys(c.state.pending).sort(), [
        "rev",
        "signature",
        "time",
      ]);
    }
    api.send = send;
    if (phase === "edited") await v.process(file, () => "c");
    await plugin.automatic();
    if (phase === "corrupt") {
      assert.equal((await channel.list()).length, 1);
      assert.equal(JSON.stringify(c.state.base), base);
      assert.equal(
        new TextDecoder().decode(api.nodes.get(bodies()[1]).data),
        "x",
      );
    } else {
      assert.equal((await channel.list()).length, 2);
      assert.equal(c.state.pending, undefined);
      const plan = await scan(v, channel, c.state, () => {});
      assert.equal(plan.rows[0].kind, "一致");
      assert.equal(
        new TextDecoder().decode(
          await readVersion(channel, plan.rows[0].heads[0]),
        ),
        phase === "edited" ? "c" : "b",
      );
    }
    assert.equal(bodies().length, phase === "edited" ? 3 : 2);
    plugin.onunload();
  });
}
for (const interruption of ["exclude", "device", "proof"])
  test(
    "safety: restart with a pending upload after change of " + interruption,
    async () => {
      const c = await fixture();
      await c.establish();
      const { api, id, v, channel } = c,
        send = api.send;
      await v.process(v.getFileByPath("Test.md"), () => "not committed");
      api.send = async (req) => {
        if (
          new URL(req.url).searchParams.get("method") === "precreate" &&
          new URLSearchParams(req.body)
            .get("path")
            ?.includes("/incremental-v1/")
        )
          throw Error("unavailable");
        return send(req);
      };
      await c.plugin.automatic();
      assert(c.state.pending);
      const { rev } = c.state.pending,
        oldProof = c.state.drafts[0].proof;
      assert(
        api.nodes.has(
          api.root + "/vaults/" + id + "/files/" + rev + "/Test.md",
        ),
      );
      c.plugin.onunload();
      api.send = send;
      if (interruption === "exclude") c.state.exclude = "TEST.MD";
      if (interruption === "device") c.state.device = uuid();
      if (interruption === "proof") c.state.drafts[0].proof = "0".repeat(64);
      const next = await fixture(undefined, { api, id, restart: c });
      api.calls.length = 0;
      await next.fireTimer();
      assert(!api.calls.some((r) => r.method === "POST"));
      assert.equal((await channel.list()).length, 1);
      if (interruption === "exclude") {
        assert(!next.state.pending);
        assert(next.state.drafts[0].retired > 0);
        assert.match(next.state.last, /排除或超限 1/);
        next.state.exclude = "";
      } else {
        assert.equal(next.state.pending.rev, rev);
        assert(next.errors.length > 0);
        next.state.device = id;
        next.state.drafts[0].proof = oldProof;
      }
      await next.plugin.automatic();
      assert.match(next.state.last, /上传 1/);
      await next.plugin.automatic();
      assert.match(next.state.last, /上传 0，下载 0/);
      assert.equal((await channel.list()).length, 2);
      assert(
        api.nodes.has(
          api.root + "/vaults/" + id + "/files/" + rev + "/Test.md",
        ),
      );
      assert.equal(
        next.state.drafts.length,
        interruption === "exclude" ? 1 : 0,
      );
      next.plugin.onunload();
    },
  );
test("safety: transient empty remote index cannot discard offline edits or restart the vault", async () => {
  const c = await fixture();
  await c.establish();
  const file = c.v.getFileByPath("Test.md");
  await c.v.process(file, () => "offline edit");
  const prior = JSON.stringify(c.state),
    send = c.api.send;
  let empty = 0;
  c.api.calls.length = 0;
  c.api.send = async (req) => {
    const params = new URL(req.url).searchParams;
    if (
      params.get("method") === "list" &&
      params.get("dir")?.endsWith("/incremental-v1")
    ) {
      empty++;
      return { status: 200, json: { errno: 0, list: [] } };
    }
    return send(req);
  };
  await c.plugin.automatic();
  assert(empty > 0);
  assert.match(c.errors.join(" "), /远程版本记录缺失/);
  assert.equal(JSON.stringify(c.state), prior);
  assert(!c.api.calls.some((req) => req.method === "POST"));
  assert.equal(
    new TextDecoder().decode(c.v.getFileByPath("Test.md").data),
    "offline edit",
  );
  c.api.send = send;
  await c.plugin.automatic();
  assert.match(c.state.last, /上传 1/);
  await c.plugin.automatic();
  assert.match(c.state.last, /上传 0，下载 0/);
  assert.equal((await c.channel.list()).length, 2);
  c.plugin.onunload();
});
test("safety: lost local binding cannot upload, rejoining without a baseline retains both edits", async () => {
  const c = await fixture();
  await c.establish();
  const file = c.v.getFileByPath("Test.md");
  await c.v.process(file, () => "new local");
  const before = c.api.calls.length;
  c.plugin.app.loadLocalStorage = () => null;
  await c.plugin.automatic();
  assert.equal(c.api.calls.length, before);
  const fresh = bind(c.id, c.id, "automation");
  const p = await scan(c.v, c.channel, fresh, () => {});
  assert.equal(p.rows[0].kind, "冲突");
  const result = await apply(p, () => {});
  assert.match(result.last, /上传 0，下载 0，待处理 1/);
  assert.equal(
    new TextDecoder().decode(c.v.getFileByPath("Test.md").data),
    "new local",
  );
  assert.equal(
    new TextDecoder().decode(await readVersion(c.channel, p.rows[0].heads[0])),
    "a",
  );
  assert.equal((await c.channel.list()).length, 1);
  c.plugin.onunload();
});
test("safety: protected files never enter published paths, body or index with unrestricted attachments", async () => {
  const c = await fixture();
  await c.establish();
  c.state.controlled = false;
  c.state.attachments = true;
  for (const path of [
    "Config/plugins/any/data.json",
    "config/tokens.md",
    ".obsidian/private.md",
    "sub/.git/secret",
    "BVS-History-old/Test.md",
    "BVS-Restore-legacy/private.png",
  ])
    await c.v.createBinary(path, utf8("never-publish-816").buffer);
  await c.v.createBinary("configuration/public.txt", utf8("public-816").buffer);
  await c.plugin.automatic();
  assert.match(c.state.last, /上传 1，下载 0，待处理 0，排除或超限 6/);
  const published = [...c.api.nodes.values()].filter((n) => n.data);
  assert(published.some((n) => n.path.endsWith("/configuration/public.txt")));
  for (const n of published)
    assert.doesNotMatch(
      n.path + " " + new TextDecoder().decode(n.data),
      /never-publish-816|config\/|private\.png|\.obsidian|\.git\/|BVS-History-|BVS-Restore-|fake-access|fake-secret/i,
    );
  c.plugin.onunload();
});
test("automatic verification: account switch stops pending writes before any POST", async () => {
  const c = await fixture();
  await c.establish();
  await c.v.process(c.v.getFileByPath("Test.md"), () => "b");
  const send = c.api.send;
  let checked = 0;
  c.api.calls.length = 0;
  c.api.send = async (req) => {
    if (new URL(req.url).searchParams.get("method") === "uinfo") {
      checked++;
      return { status: 200, json: { uk: 12, netdisk_name: "other" } };
    }
    return send(req);
  };
  await c.plugin.automatic();
  assert.equal(checked, 1);
  assert.equal(
    c.api.calls.some((r) => r.method === "POST"),
    false,
  );
  assert.equal((await c.channel.list()).length, 1);
  c.plugin.onunload();
});
test("mtime-only update and local vault rename: no remote writes or change of vault", async () => {
  const c = await fixture();
  await c.establish();
  const other = uuid();
  const d = new Drive(new Http(c.api.send, () => {}), {
    id: other,
    access: "fake-access",
    name: "n",
    root: c.api.root,
  });
  await d.initialize("automation");
  const second = await d.channel(other, true);
  c.v.getName = () => "automation";
  c.v.getFileByPath("Test.md").stat.mtime = Date.now() + 5000;
  c.api.calls.length = 0;
  await c.plugin.automatic();
  assert.match(c.state.last, /上传 0/);
  assert.equal(
    c.api.calls.some((r) => r.method === "POST"),
    false,
  );
  await c.v.process(c.v.getFileByPath("Test.md"), () => "b");
  c.events.modify(c.v.getFileByPath("Test.md"));
  await c.plugin.automatic();
  assert.equal(c.state.id, c.id);
  assert.equal((await c.channel.list()).length, 2);
  assert.equal((await second.list()).length, 0);
  for (const { data } of c.api.nodes.values())
    if (data)
      assert.doesNotMatch(
        new TextDecoder().decode(data),
        /fake-access|fake-key|fake-secret|refresh_token/,
      );
  c.plugin.onunload();
});
for (const errno of [110, -6, 31190, -10]) {
  test(
    "automatic failure at index creation stops repeat uploads: " + errno,
    async () => {
      const c = await fixture();
      await c.establish();
      const { v, api, plugin, channel } = c;
      const base = JSON.stringify(c.state.base);
      const file = v.getFileByPath("Test.md");
      await v.process(file, () => "pending");
      const send = api.send;
      api.send = (req) => {
        if (
          new URL(req.url).searchParams.get("method") === "precreate" &&
          new URLSearchParams(req.body)
            .get("path")
            ?.includes("/incremental-v1/")
        )
          return Promise.resolve({ status: 200, json: { errno } });
        return send(req);
      };
      const bodies = () =>
        [...api.nodes.keys()].filter((p) => p.endsWith("/Test.md")).length;
      await plugin.automatic();
      assert.equal(bodies(), 2);
      assert.equal((await channel.list()).length, 1);
      const before = api.calls.length;
      await plugin.automatic();
      await plugin.automatic();
      assert.equal(bodies(), 2);
      assert.equal(api.calls.length, before);
      assert.equal(JSON.stringify(c.state.base), base);
      assert.equal(c.state.auto, false);
      assert.match(c.state.last, /自动同步已暂停/);
      assert.match(
        c.state.last,
        errno === 110 || errno === -6 ? /授权/ : /空间不足/,
      );
      assert.equal(c.errors.length, 1);
      assert.doesNotMatch(
        c.errors.join(" ") + c.state.last,
        /fake-|refresh|pending/,
      );
      api.send = send;
      await v.process(file, () => "latest");
      c.state.auto = true;
      c.events.modify(file);
      await c.fireTimer();
      assert.match(c.state.last, /上传 1/);
      const count = bodies();
      await plugin.automatic();
      assert.equal(bodies(), count);
      assert.equal((await channel.list()).length, 2);
      const { versions } = await fileVersions(
        v,
        channel,
        c.state,
        file.path,
        () => {},
      );
      const head = versions.find((item) => item.id === c.state.base[0][1]);
      assert.equal(
        new TextDecoder().decode(await readVersion(channel, head)),
        "latest",
      );
      plugin.onunload();
    },
  );
}

test("bad baseline: duplicate path must not publish an offline edit over a newer remote", async () => {
  const c = await fixture();
  await c.establish();
  const { v, api, plugin, channel } = c;
  const remote = await apply(
    await scan(vault({ "Test.md": "cloud" }), channel, c.state, () => {}),
    () => {},
  );
  c.state.base.push(remote.base[0]);
  c.state.cache = remote.cache;
  await v.process(v.getFileByPath("Test.md"), () => "offline");
  const before = api.calls.length;
  await plugin.automatic();
  assert.equal(api.calls.length, before);
  assert.equal((await channel.list()).length, 2);
  assert.match(c.errors.at(-1), /绑定记录损坏/);
  assert.deepEqual(v.getFileByPath("Test.md").data, utf8("offline").buffer);
  plugin.onunload();
});

test("cross-ID: a credential for another device is not refreshed or replaced", async () => {
  const c = await fixture();
  await c.establish();
  const store = c.plugin.app.secretStorage;
  const session = JSON.parse(store.getSecret(c.slot));
  const differentDevice = uuid();
  store.getSecret = () =>
    JSON.stringify({ ...session, id: differentDevice, expires: 1 });
  let writes = 0;
  store.setSecret = () => {
    writes++;
  };
  c.api.calls.length = 0;
  const before = structuredClone(c.state);
  await c.plugin.automatic();
  assert.match(c.errors.join(" "), /原绑定设备不符/);
  assert.equal(c.api.calls.length, 0);
  assert.equal(writes, 0);
  assert.deepEqual(structuredClone(c.state), before);
  c.plugin.onunload();
});
test("blocked auto: invalid refresh grant is not replayed or leaked", async () => {
  const c = await fixture();
  await c.establish();
  const store = c.plugin.app.secretStorage;
  const session = JSON.parse(store.getSecret(c.slot));
  store.getSecret = () => JSON.stringify({ ...session, expires: 1 });
  let calls = 0;
  c.api.send = async () => {
    calls++;
    return {
      status: 400,
      json: { error: "invalid_grant", error_description: "fake-secret" },
    };
  };
  await c.plugin.automatic();
  await c.plugin.automatic();
  assert.equal(calls, 1);
  assert.equal(c.state.auto, false);
  assert.match(c.state.last, /授权已过期/);
  assert.doesNotMatch(c.state.last + c.errors.join(" "), /fake-secret/);
  c.plugin.onunload();
});

test("blocked auto: local storage also full, stop in memory until disabled", async () => {
  const c = await fixture();
  await c.establish();
  const { plugin, api } = c;
  const save = plugin.app.saveLocalStorage;
  plugin.app.saveLocalStorage = () => {
    throw Error("quota");
  };
  let calls = 0;
  api.send = async () => {
    calls++;
    return { status: 200, json: { errno: 31190 } };
  };
  await plugin.automatic();
  await plugin.automatic();
  assert.equal(calls, 1);
  assert.match(plugin.autoStatus(c.id), /暂停状态保存失败/);
  plugin.app.saveLocalStorage = save;
  c.state.auto = false;
  plugin.center();
  plugin.active.close();
  assert.equal(plugin.blocked, undefined);
  plugin.onunload();
});

test("30 failed index attempts after a completed batch: bounded objects and exact recovery", async () => {
  const c = await fixture();
  await c.establish();
  c.state.controlled = false;
  const { api, plugin, v, channel } = c;
  for (let i = 0; i < 102; i++)
    await v.createBinary(
      "bulk/" + String(i).padStart(3, "0") + ".md",
      utf8("data" + i).buffer,
    );
  const send = api.send;
  let attempts = 0;
  const names = new Set();
  api.send = async (req) => {
    if (new URL(req.url).searchParams.get("method") === "precreate") {
      const path = new URLSearchParams(req.body).get("path");
      if (path.includes("/incremental-v1/") && ++attempts > 1) {
        names.add(path);
        throw Error("interrupted");
      }
    }
    return send(req);
  };
  await plugin.automatic();
  assert.equal(c.state.base.length, 101);
  const size = api.nodes.size;
  const pending = JSON.stringify(c.state.pending);
  assert.ok(pending);
  for (let n = 1; n < 30; n++) {
    await plugin.automatic();
    assert.equal(api.nodes.size, size);
    assert.equal(JSON.stringify(c.state.pending), pending);
    assert.equal(c.state.base.length, 101);
  }
  assert.equal(attempts, 31);
  assert.equal(names.size, 1);
  api.send = send;
  await plugin.automatic();
  assert.equal(api.nodes.size, size + 1);
  assert.equal(c.state.pending, undefined);
  assert.equal(c.state.base.length, 103);
  assert.equal((await channel.list()).length, 3);
  assert.equal(
    [...api.nodes.keys()].filter((p) => p.endsWith(".md")).length,
    103,
  );
  assert.equal(
    (await scan(v, channel, c.state, () => {})).rows.every(
      (r) => r.kind === "一致",
    ),
    true,
  );
  plugin.onunload();
});
test("blocked auto: keep completed batch and recheck only outstanding files", async () => {
  const c = await fixture();
  await c.establish();
  const { api, v, channel, plugin } = c;
  c.state.controlled = false;
  for (let i = 0; i < 101; i++)
    await v.createBinary(
      "note-" + String(i).padStart(3, "0") + ".md",
      utf8("data-" + i).buffer,
    );
  const send = api.send;
  api.send = (req) => {
    if (
      new URL(req.url).searchParams.get("method") === "precreate" &&
      new URLSearchParams(req.body).get("path")?.endsWith("/note-100.md")
    )
      return Promise.resolve({ status: 200, json: { errno: -10 } });
    return send(req);
  };
  await plugin.automatic();
  assert(!c.state.auto && c.state.ready);
  assert.equal(c.state.cache.length, 2);
  assert.equal(c.state.base.length, 101);
  assert.equal((await channel.list()).length, 2);
  api.send = send;
  api.uploads.length = 0;
  c.state.auto = true;
  await plugin.automatic();
  assert.match(c.state.last, /上传 1/);
  assert.equal(c.state.base.length, 102);
  assert.equal((await channel.list()).length, 3);
  assert.equal(api.uploads.filter((p) => p.endsWith(".md")).length, 1);
  plugin.onunload();
});

test("late commit: quota reported after index write, resume without posting again", async () => {
  const c = await fixture();
  await c.establish();
  const { v, api, plugin, channel } = c;
  await v.process(v.getFileByPath("Test.md"), () => "pending");
  const send = api.send;
  api.send = async (req) => {
    const response = await send(req);
    if (
      new URL(req.url).searchParams.get("method") === "create" &&
      new URLSearchParams(req.body).get("path")?.includes("/incremental-v1/")
    )
      return { status: 200, json: { errno: -10 } };
    return response;
  };
  await plugin.automatic();
  assert.equal(c.state.auto, false);
  assert.equal(c.state.cache.length, 1);
  assert.equal((await channel.list()).length, 2);
  api.send = send;
  api.calls.length = 0;
  c.state.auto = true;
  await plugin.automatic();
  assert.equal(c.state.cache.length, 2);
  assert(!api.calls.some((r) => r.method === "POST"));
  assert.match(c.state.last, /上传 0，下载 0，待处理 0/);
  plugin.onunload();
});

test("soak: daily maintenance keeps protected history and queues edits exactly once", async () => {
  const c = await fixture();
  await c.establish();
  const { v, daily, periodic, plugin, doc } = c;
  const save = (s, protect = false) =>
    archive(v, "Test.md", utf8(s).buffer, protect, () => {});
  const safe = await save("protected", true);
  for (let n = 0; n < 14; n++) await save("old" + n);
  const calls = c.api.calls.length;
  doc.hidden = true;
  daily.fn();
  assert(!plugin.running);
  assert.equal((await entries(v)).length, 15);
  doc.hidden = false;
  daily.fn();
  assert(plugin.running);
  periodic.fn();
  await editNote(c, "during maintenance");
  assert(plugin.deferred);
  for (let i = 0; i < 100 && plugin.running; i++)
    await new Promise((resolve) => setTimeout(resolve, 5));
  assert(!plugin.running);
  assert.equal(c.api.calls.length, calls);
  const remaining = await entries(v);
  assert.equal(remaining.length, 11);
  const kept = remaining.find((e) => e.file === safe);
  assert(kept?.protected);
  assert.deepEqual((await readHistory(v, kept)).data, utf8("protected").buffer);
  await c.fireTimer();
  assert.match(c.state.last, /上传 1，下载 0/);
  await plugin.automatic();
  assert.match(c.state.last, /上传 0，下载 0/);
  assert.equal((await c.channel.list()).length, 2);
  assert.equal(noteOf(c), "during maintenance");
  assert.deepEqual(c.errors, []);
  plugin.onunload();
  daily.fn();
  assert(!plugin.running);
});
test("soak: a simulated week of foreground minutes with offline, sleep and network outages", async (t) => {
  let now = Date.now();
  class VirtualDate extends Date {
    constructor(...args) {
      super(...(args.length ? args : [now]));
    }
    static now() {
      return now;
    }
  }
  const timers = new Map();
  let seq = 0;
  const c = await fixture(
    {
      setTimeout(fn, ms) {
        timers.set(++seq, { fn, ms });
        return seq;
      },
      clearTimeout(id) {
        timers.delete(id);
      },
    },
    { clock: VirtualDate },
  );
  await c.establish();
  const { plugin, api, v, nav, doc, events } = c;
  const send = api.send;
  let reads = 0,
    edits = 0,
    offline = 0,
    failed = 0;
  const read = v.readBinary;
  v.readBinary = async (f) => {
    reads++;
    return read(f);
  };
  const snapshots = [];
  for (let minute = 1; minute <= 10080; minute++) {
    now += 60000;
    const cycle = minute % 1440;
    doc.hidden = cycle >= 60 && cycle < 180;
    nav.onLine = !(cycle >= 500 && cycle < 560);
    if (cycle === 180) events.visibilitychange();
    if (cycle === 560) events.online();
    if (cycle === 510 || cycle === 800) {
      edits++;
      await editNote(c, "save" + edits);
      for (let i = 0; i < 100; i++) events.modify();
    }
    const outage = cycle >= 795 && cycle < 805;
    api.send = outage ? async () => ({ status: 503 }) : send;
    api.calls.length = 0;
    c.periodic.fn();
    while (plugin.running)
      await new Promise((resolve) => setImmediate(resolve));
    if (doc.hidden || !nav.onLine) {
      offline++;
      assert.equal(api.calls.length, 0);
    } else if (outage) {
      failed++;
      assert(plugin.retrySeconds > 0);
    } else {
      assert.equal(plugin.retrySeconds, 0);
      assert.equal(c.state.cache.length, edits + 1);
      assert(!c.state.pending);
    }
    assert(!plugin.running && timers.size <= 1);
    if (!cycle) {
      assert.equal((await c.channel.list()).length, edits + 1);
      assert.equal((await entries(v)).length, 0);
      global.gc?.();
      snapshots.push(Math.round(process.memoryUsage().heapUsed / 1024));
    }
  }
  assert.equal(offline, 1260);
  assert.equal(failed, 70);
  assert.equal(c.errors.length, 7);
  assert.equal(edits, 14);
  assert(reads > 400 && reads < 900);
  assert.equal(
    [...api.nodes.keys()].filter((p) => p.endsWith("/Test.md")).length,
    15,
  );
  plugin.onunload();
  assert.equal(timers.size, 0);
  t.diagnostic(
    JSON.stringify({ offline, failed, edits, reads, heapKiB: snapshots }),
  );
});
test("soak: repeated read timeouts stay bounded until late success or rejection", async () => {
  const clock = retryClock();
  let expire;
  const c = await fixture(
    {
      setTimeout(fn, ms) {
        if (ms === 60000) expire = fn;
        return 1;
      },
      clearTimeout() {},
    },
    { clock },
  );
  await c.establish();
  const original = c.api.send,
    pending = [];
  c.api.send = () =>
    new Promise((resolve, reject) => pending.push({ resolve, reject }));
  async function tryRead() {
    clock.advance(60000);
    expire = undefined;
    const pass = c.plugin.automatic();
    await new Promise((r) => setImmediate(r));
    if (c.plugin.running) expire();
    await pass;
  }
  await tryRead();
  assert.match(c.plugin.readIssue, /网盘读取超时/);
  for (let i = 1; i < 120; i++) await tryRead();
  assert.equal(c.plugin.readIssue, "");
  assert.equal(pending.length, 3);
  assert.match(c.plugin.autoStatus(c.id), /仍未返回/);
  assert(c.errors.length <= 2);
  pending[0].reject(Error("late"));
  await new Promise((r) => setImmediate(r));
  await tryRead();
  assert.equal(pending.length, 4);
  c.api.send = original;
  for (const p of pending.slice(1))
    p.resolve({ status: 200, json: { uk: 22 } });
  await new Promise((r) => setImmediate(r));
  assert.equal(c.state.auto, true);
  const before = c.api.calls.length;
  clock.advance(59999);
  await c.plugin.automatic();
  assert.equal(c.api.calls.length, before);
  clock.advance(1);
  await c.plugin.automatic();
  assert(c.api.calls.length > before);
  assert.match(c.state.last, /上传 0，下载 0/);
  assert.equal(c.plugin.retrySeconds, 0);
  c.plugin.onunload();
});
test("soak: duplicate persistent errors do not flood notices, status clears on recovery", async () => {
  const c = await fixture();
  await c.establish();
  const read = c.v.adapter.read;
  c.v.adapter.read = async () => "bad";
  for (let i = 0; i < 60; i++) await c.plugin.automatic();
  assert.equal(c.errors.length, 1);
  assert.match(c.plugin.autoStatus(c.id), /核对已启用/);
  c.v.adapter.read = read;
  await c.plugin.automatic();
  assert.doesNotMatch(c.plugin.autoStatus(c.id), /核对已启用/);
  c.v.adapter.read = async () => "bad";
  await c.plugin.automatic();
  assert.equal(c.errors.length, 2);
  c.plugin.onunload();
});
test("stalled automatic download releases the lock; late reply cannot replay over edits", async () => {
  const clock = retryClock();
  let timeout;
  const ctx = await fixture(
    {
      setTimeout(fn, ms) {
        if (ms === 60000) timeout = fn;
        return 1;
      },
      clearTimeout() {
        timeout = undefined;
      },
    },
    { clock },
  );
  await ctx.establish();
  const { api, v, plugin, channel } = ctx;
  const path = "Test.md",
    noop = () => {};
  await apply(
    await scan(vault({ [path]: "remote" }), channel, ctx.state, noop),
    noop,
  );
  const send = api.send,
    base = ctx.state.base;
  let finish;
  api.send = (req) => {
    if (new URL(req.url).searchParams.get("path")?.endsWith("/Test.md"))
      return new Promise((resolve) => {
        finish = () => resolve(send(req));
      });
    return send(req);
  };
  const pending = plugin.automatic();
  for (let n = 0; !finish && n < 100; n++)
    await new Promise((r) => setTimeout(r, 3));
  assert(finish && plugin.running);
  assert.equal(typeof timeout, "function");
  timeout();
  await pending;
  assert.equal(plugin.running, false);
  assert.match(ctx.errors.at(-1), /超时/);
  assert.deepEqual(ctx.state.base, base);
  assert.deepEqual(v.getFileByPath(path).data, utf8("a").buffer);
  api.send = send;
  clock.advance(10000);
  await plugin.automatic();
  assert.match(ctx.state.last, /下载 1/);
  await v.process(v.getFileByPath(path), () => "edited");
  finish();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(v.getFileByPath(path).data, utf8("edited").buffer);
  assert.equal((await entries(v)).length, 1);
  plugin.onunload();
});
test("automatic sync blocks a second active plugin or unreadable plugin list before credentials and network", async () => {
  const c = await fixture();
  await c.establish();
  await editNote(c, "held");
  const before = c.api.calls.length;
  const local = JSON.stringify([...c.local]);
  const read = c.v.adapter.read,
    secret = c.plugin.app.secretStorage.getSecret;
  let reads = 0;
  c.plugin.app.secretStorage.getSecret = (key) => {
    reads++;
    return secret(key);
  };
  for (const raw of [
    JSON.stringify([release.id, privateId]),
    JSON.stringify(["baidu-vault-sync", release.id]),
    "{}",
    "invalid",
  ]) {
    c.v.adapter.read = async () => raw;
    await c.plugin.automatic();
    assert.match(c.errors.at(-1), /Penvoryn 已暂停/);
    assert.equal(JSON.stringify([...c.local]), local);
    assert.equal(noteOf(c), "held");
  }
  assert.equal(reads, 0);
  assert.equal(c.api.calls.length, before);
  c.v.adapter.read = read;
  await c.plugin.automatic();
  assert(c.api.calls.length > before);
  assert.match(c.state.last, /上传 1，下载 0/);
  await c.plugin.automatic();
  assert.equal((await c.channel.list()).length, 2);
  c.plugin.onunload();
});
test("automatic throttle respects edit storms, foreground and a fresh scan after cooldown", async () => {
  const ctx = await fixture();
  await ctx.establish();
  const send = ctx.api.send;
  let n = 0;
  ctx.api.send = async () =>
    ++n === 1
      ? {
          status: 429,
          get json() {
            throw Error("HTML");
          },
        }
      : { status: 200, json: { errno: 31034 } };
  await ctx.plugin.automatic();
  assert.match(ctx.errors[0], /1 分钟/);
  ctx.events.modify();
  ctx.events.visibilitychange();
  assert(ctx.timer.ms > 55000);
  await ctx.plugin.automatic();
  assert.equal(n, 1);
  ctx.plugin.cooldownUntil = 0;
  await ctx.plugin.automatic();
  assert(ctx.timer.ms > 115000);
  assert.match(ctx.errors[1], /2 分钟/);
  ctx.api.send = send;
  ctx.plugin.cooldownUntil = 0;
  await ctx.plugin.automatic();
  assert.equal(ctx.plugin.backoff, 0);
  assert.match(ctx.state.last, /上传 0/);
  ctx.plugin.onunload();
});
for (const reason of ["写入预算", "未提交上传"])
  test(
    "mixed plan: downloads continue under " +
      reason +
      " without repeated alerts",
    async () => {
      const pc = await fixture();
      await pc.establish();
      const phone = await fixture(undefined, { api: pc.api, id: pc.id });
      await phone.establish();
      const file = pc.v.getFileByPath("Test.md");
      await pc.v.process(file, () =>
        reason === "写入预算" ? "x".repeat(1048576) : "local",
      );
      pc.events.modify(file);
      const load = pc.plugin.app.loadLocalStorage;
      if (reason === "写入预算") {
        pc.plugin.app.loadLocalStorage = (k) =>
          k.includes("retention") ? { cloud: 1 } : load(k);
      } else {
        const files = Array.from({ length: 16 }, (_, i) => ({
          path: i + ".md",
          size: 4194304,
          number: i + 1,
          hash: "a".repeat(64),
        }));
        pc.state.drafts = [
          await require("./fake.cjs").residue.draft(
            pc.state,
            uuid(),
            Date.now(),
            files,
          ),
        ];
      }
      phone.state.controlled = false;
      await phone.v.createBinary("remote.md", utf8("peer").buffer);
      await phone.plugin.automatic();
      const count = pc.api.uploads.length;
      await pc.plugin.automatic();
      assert.equal(
        new TextDecoder().decode(pc.v.getFileByPath("remote.md")?.data),
        "peer",
      );
      assert.match(pc.state.last, /上传 0，下载 1，待处理 1/);
      assert.match(pc.plugin.transfer, /上传 0，下载 1/);
      await pc.plugin.automatic();
      assert.equal(pc.api.uploads.length, count);
      assert.equal(pc.errors.length, 1);
      assert.match(pc.errors[0], new RegExp(reason));
      assert.match(pc.plugin.problem, new RegExp(reason));
      assert.equal(pc.state.drafts?.length ?? 0, reason === "写入预算" ? 0 : 1);
      pc.plugin.app.loadLocalStorage = load;
      pc.state.drafts = [];
      await pc.plugin.automatic();
      assert.match(pc.state.last, /上传 1，下载 0，待处理 0/);
      assert.equal(pc.plugin.problem, "");
      await pc.plugin.automatic();
      assert.equal((await pc.channel.list()).length, 3);
      pc.plugin.onunload();
      phone.plugin.onunload();
    },
  );
test("controlled and oversized files are not silently mistaken for completed transfers", async () => {
  const ctx = await fixture();
  await ctx.establish();
  await ctx.v.createBinary("新.md", utf8("new").buffer);
  await ctx.v.createBinary("大.md", new ArrayBuffer(4194305));
  const count = ctx.api.uploads.length;
  await ctx.plugin.automatic();
  await ctx.plugin.automatic();
  assert.equal(ctx.api.uploads.length, count);
  assert.equal(ctx.errors.length, 1);
  assert.match(ctx.errors[0], /待手动确认 1 项.*超过 4 MiB/);
  ctx.plugin.onunload();
});
test("bundled foreground scheduler: first-run gate, modify, focus, offline, pause and unload", async () => {
  const ctx = await fixture();
  const { api, plugin, periodic, v, events, doc, nav, errors } = ctx;
  const start = api.calls.length;
  assert.equal(ctx.timer.ms, 2000);
  assert.equal(periodic.ms, 60000);
  await plugin.automatic();
  assert.equal(api.calls.length, start);
  await ctx.establish();
  const f = v.getFileByPath("Test.md");
  f.data = utf8("b").buffer;
  events.modify();
  assert.equal(ctx.timer.ms, 3000);
  await ctx.fireTimer();
  assert.deepEqual(errors, []);
  assert.match(ctx.state.last, /上传 1/);
  events.visibilitychange();
  assert.equal(ctx.timer.ms, 1500);
  const before = api.calls.length;
  doc.hidden = true;
  await plugin.automatic();
  doc.hidden = false;
  nav.onLine = false;
  await plugin.automatic();
  nav.onLine = true;
  ctx.state.auto = false;
  await plugin.automatic();
  plugin.onunload();
  ctx.state.auto = true;
  await plugin.automatic();
  assert.equal(api.calls.length, before);
});

test("network hint: reconnect while center is open defers work until close", async () => {
  const c = await fixture();
  await c.establish();
  const before = c.api.calls.length;
  c.plugin.center();
  const seen = [];
  c.plugin.active.refreshNetwork = () => seen.push(c.nav.onLine);
  c.nav.onLine = false;
  c.events.offline();
  c.nav.onLine = true;
  c.events.online();
  c.events.visibilitychange();
  assert.deepEqual(seen, [false, true, true]);
  assert.equal(c.api.calls.length, before);
  c.plugin.active.close();
  assert.equal(c.timer.ms, 10000);
  await c.fireTimer();
  assert.ok(c.api.calls.length > before);
  c.plugin.onunload();
});

async function changedImage(clock) {
  const c = await fixture(undefined, { clock });
  const path = "Sample/preview.svg";
  const img = { src: "app://local/image.svg?old" };
  let current = path;
  c.v.getResourcePath = () => "app://local/image.svg?new";
  c.state.attachments = true;
  await c.v.createFolder("Sample");
  const svg = (s) => utf8("<svg>" + s.padEnd(202) + "</svg>").buffer;
  await c.v.createBinary(path, svg("fixture-old-1"));
  await c.establish();
  await c.plugin.automatic();
  c.plugin.app.workspace.getActiveViewOfType = () => ({
    file: { path: current },
    getViewType: () => "image",
    contentEl: { querySelector: () => img },
  });
  const pc = vault({ "Test.md": "a", [path]: svg("fixture-new-2") });
  await apply(await scan(pc, c.channel, c.state, () => {}), () => {});
  return { c, img, path, leave: () => (current = "Other.svg") };
}
for (const signal of [
  "offline event",
  "offline poll",
  "failed read",
  "online during read",
  "offline during read",
  "failed read cooldown",
  "conflicting peer",
  "idle recovery",
]) {
  test("reconnect fingerprint: " + signal, async () => {
    const clock = retryClock();
    const c = await fixture(undefined, { clock });
    await c.establish();
    await c.fireTimer();
    const { api, v, channel, nav, events, plugin } = c;
    const tick = async () => {
      clock.advance(c.periodic.ms);
      c.periodic.fn();
      while (plugin.running) await new Promise((ok) => setImmediate(ok));
    };
    const file = v.getFileByPath("Test.md"),
      stat = { ...file.stat };
    const read = v.readBinary;
    let reads = 0;
    v.readBinary = async (f) => {
      reads++;
      return read(f);
    };
    await tick();
    assert.equal(reads, 0);
    api.calls.length = 0;
    if (signal.startsWith("failed read")) {
      const send = api.send;
      api.send = async () => {
        throw Error("no network");
      };
      await tick();
      api.send = send;
      assert(plugin.retrySeconds > 0);
      if (signal === "failed read cooldown") {
        const deadline = plugin.cooldownUntil;
        for (let i = 0; i < 20; i++) events.online();
        await plugin.automatic();
        assert.equal(plugin.cooldownUntil, deadline);
        assert.equal(reads, 0);
        assert.equal(api.calls.length, 0);
      }
    } else if (signal.endsWith("during read")) {
      events.modify(file);
      v.readBinary = async (f) => {
        const bytes = await read(f);
        v.readBinary = async (f) => {
          reads++;
          return read(f);
        };
        if (signal === "online during read") events.online();
        else {
          nav.onLine = false;
          events.offline();
        }
        return bytes;
      };
      await tick();
      reads = 0;
    } else {
      nav.onLine = false;
      if (signal === "offline poll") await tick();
      else events.offline();
      assert.equal(api.calls.length, 0);
    }
    if (signal !== "idle recovery") await v.process(file, () => "b");
    assert.deepEqual(file.stat, stat);
    const conflict = signal === "conflicting peer";
    if (conflict) {
      const peer = vault({ "Test.md": "z" });
      await apply(await scan(peer, channel, c.state, () => {}), () => {});
    }
    // No modify/online event for the new edit. A cached hash must not
    // suppress a local change when the first scan can run.
    nav.onLine = true;
    await tick();
    assert.ok(reads > 0, "first scan after reconnect must read the file");
    assert.equal(noteOf(c), signal === "idle recovery" ? "a" : "b");
    assert.match(
      c.state.last,
      conflict
        ? /待处理 1/
        : signal === "idle recovery"
          ? /上传 0，下载 0/
          : /上传 1，下载 0/,
    );
    const indices = await channel.list();
    assert.equal(indices.length, signal === "idle recovery" ? 1 : 2);
    const plan = await scan(v, channel, c.state, () => {});
    assert.equal(plan.rows[0].kind, conflict ? "冲突" : "一致");
    assert.equal(
      new TextDecoder().decode(
        await readVersion(channel, plan.rows[0].heads[0]),
      ),
      conflict ? "z" : noteOf(c),
    );
    reads = 0;
    await tick();
    assert.deepEqual(await channel.list(), indices);
    if (signal === "idle recovery") assert.equal(reads, 0);
    plugin.onunload();
  });
}
test("missed online event: periodic scan downloads an equal-size SVG and refreshes only its active preview", async () => {
  const { c, img, path } = await changedImage();
  const uploads = c.api.uploads.length;
  c.nav.onLine = false;
  c.periodic.fn();
  assert.equal(c.plugin.running, false);
  c.nav.onLine = true;
  assert.equal(c.periodic.ms, 60000);
  c.periodic.fn();
  for (let i = 0; i < 100 && c.plugin.running; i++)
    await new Promise((r) => setTimeout(r, 3));
  assert.equal(c.plugin.running, false);
  assert.match(c.state.last, /下载 1/);
  const data = c.v.getFileByPath(path).data;
  assert.equal(data.byteLength, 213);
  assert.match(new TextDecoder().decode(data), /fixture-new-2/);
  assert.match(img.src, /^data:image\/svg\+xml;base64,/);
  assert.deepEqual(
    Buffer.from(img.src.split(",")[1], "base64"),
    Buffer.from(data),
  );
  await c.plugin.automatic();
  assert.match(c.state.last, /下载 0/);
  assert.match(c.plugin.autoStatus(c.id), /下载 1/);
  assert.equal(c.plugin.autoStatus(uuid()), "");
  assert.equal(c.api.uploads.length, uploads);
  assert.equal((await entries(c.v)).length, 1);
  c.plugin.onunload();
});
test("already synced: a stale Android preview is repaired on an idle pass without another transfer", async () => {
  const { c, img, path } = await changedImage();
  const ws = c.plugin.app.workspace;
  const getView = ws.getActiveViewOfType;
  ws.getActiveViewOfType = () => null;
  await c.plugin.automatic();
  assert.match(c.state.last, /下载 1/);
  const uploads = c.api.uploads.length;
  const old = "http://localhost/_capacitor_file_/storage/Sample/preview.svg";
  c.v.getResourcePath = () => old + "?v=2";
  img.src = old + "?v=1";
  ws.getActiveViewOfType = getView;
  await c.plugin.automatic();
  assert.match(c.state.last, /下载 0/);
  assert.match(img.src, /^data:image\/svg\+xml;base64,/);
  assert.deepEqual(
    Buffer.from(img.src.split(",")[1], "base64"),
    Buffer.from(c.v.getFileByPath(path).data),
  );
  assert.equal(c.api.uploads.length, uploads);
  assert.equal((await entries(c.v)).length, 1);
  c.plugin.onunload();
});
test("offline image open uses verified bytes without another request, and ignores local edits and external sources", async () => {
  const { c, img, path } = await changedImage();
  await c.plugin.automatic();
  const calls = c.api.calls.length;
  const file = c.v.getFileByPath(path);
  c.nav.onLine = false;
  const original = "app://local/image.svg?cached";
  img.src = original;
  c.events["file-open"](file);
  c.timer.fn();
  for (let i = 0; i < 50 && img.src === original; i++)
    await new Promise((r) => setTimeout(r, 3));
  assert.deepEqual(
    Buffer.from(img.src.split(",")[1], "base64"),
    Buffer.from(file.data),
  );
  const external = "https://example.invalid/unrelated.svg";
  img.src = external;
  await c.plugin.preview.refresh(c.plugin.app);
  assert.equal(img.src, external);
  img.src = original;
  c.state.exclude = "Sample";
  await c.plugin.preview.refresh(c.plugin.app);
  assert.equal(img.src, original);
  c.state.exclude = "sAmPle\\";
  await c.plugin.preview.refresh(c.plugin.app);
  assert.equal(img.src, original);
  c.state.exclude = "";
  new Uint8Array(file.data)[6] ^= 1;
  await c.plugin.preview.refresh(c.plugin.app);
  assert.equal(img.src, original);
  assert.equal(c.api.calls.length, calls);
  c.plugin.onunload();
});
async function conflictingImage() {
  const { c, img, path } = await changedImage();
  img.complete = true;
  img.naturalWidth = 240;
  await c.plugin.preview.refresh(c.plugin.app);
  const old = img.src;
  assert.match(old, /^data:/);
  const file = c.v.getFileByPath(path);
  new Uint8Array(file.data).set(utf8("fixture-alt-3"), 5);
  return { c, img, path, file, old };
}
test("conflicting image: local change invalidates the old loaded status", async () => {
  const { c, path } = await conflictingImage();
  c.events.modify(Object.assign(new c.host.TFile(), { path }));
  assert.doesNotMatch(c.plugin.autoStatus(c.id), /已从本机校验并加载/);
  c.plugin.onunload();
});
test("conflicting image: preview local bytes without choosing a winner or re-uploading", async () => {
  const { c, img, path, file } = await conflictingImage();
  const uploads = c.api.uploads.length,
    base = c.state.base;
  await c.plugin.automatic();
  assert.match(c.state.last, /上传 0，下载 0，待处理 1/);
  assert.deepEqual(
    Buffer.from(img.src.split(",")[1], "base64"),
    Buffer.from(file.data),
  );
  assert.match(c.plugin.autoStatus(c.id), /本机版本.*冲突/);
  const src = img.src;
  Object.defineProperty(img, "src", {
    get: () => src,
    set: () => assert.fail("unnecessary render"),
  });
  await c.plugin.automatic();
  assert.deepEqual(
    [...c.state.base].map((x) => x.join(":")),
    [...base].map((x) => x.join(":")),
  );
  assert.equal(c.api.uploads.length, uploads);
  assert.equal((await entries(c.v)).length, 0);
  assert.equal(
    (await scan(c.v, c.channel, c.state, () => {})).rows.find(
      (r) => r.path === path,
    ).kind,
    "冲突",
  );
  c.plugin.onunload();
});
test("conflicting image: a second edit during recheck must not be marked verified", async () => {
  const { c, img, path, old, file } = await conflictingImage();
  const read = c.v.readBinary;
  let reads = 0;
  c.v.readBinary = async (f) => {
    if (f.path === path && ++reads === 2) new Uint8Array(file.data)[6] ^= 1;
    return read(f);
  };
  await c.plugin.automatic();
  assert.equal(reads, 2);
  assert.equal(img.src, old);
  assert.doesNotMatch(
    c.plugin.autoStatus(c.id),
    /已从本机校验并加载|正在显示本机版本/,
  );
  c.plugin.onunload();
});
test("conflicting image: invalidation during a local recheck cancels a stale read", async () => {
  const { c, img, path, old } = await conflictingImage();
  const read = c.v.readBinary;
  let reads = 0;
  c.v.readBinary = async (f) => {
    const snapshot = (await read(f)).slice(0);
    if (f.path === path && ++reads === 2) {
      new Uint8Array(f.data)[6] ^= 1;
      c.events.modify(Object.assign(new c.host.TFile(), { path }));
    }
    return snapshot;
  };
  await c.plugin.automatic();
  assert.equal(reads, 2);
  assert.equal(img.src, old);
  assert.equal(c.plugin.autoStatus(c.id), "");
  c.plugin.onunload();
});
test("conflicting image: choosing cloud restores verified status and protects the local draft", async () => {
  const { c, img, path, file } = await conflictingImage();
  const original = file.data.slice(0);
  await c.plugin.automatic();
  img.complete = true;
  img.naturalWidth = 240;
  const plan = await scan(c.v, c.channel, c.state, () => {});
  const cloud = plan.rows.find((r) => r.path === path).heads[0];
  const next = await apply(plan, () => {}, new Map([[path, cloud.id]]));
  c.plugin.app.saveLocalStorage("baidu-vault-sync-binding-v1", next);
  await c.plugin.automatic();
  assert.match(c.plugin.autoStatus(c.id), /已从本机校验并加载/);
  assert.doesNotMatch(c.plugin.autoStatus(c.id), /冲突/);
  assert.match(
    Buffer.from(img.src.split(",")[1], "base64").toString(),
    /fixture-new-2/,
  );
  const items = await entries(c.v);
  assert.equal(items.length, 1);
  assert(items[0].protected);
  assert.deepEqual((await readHistory(c.v, items[0])).data, original);
  c.plugin.onunload();
});
for (const mode of [
  "empty",
  "occupied",
  "other leaf",
  "hidden",
  "open failed",
  "unchanged view",
]) {
  test("image tab after verified replacement: " + mode, async () => {
    const { c, path } = await changedImage();
    let opened = 0;
    const leaf = {
      view: c.plugin.app.workspace.getActiveViewOfType(),
      openFile: async (f, options) => {
        opened++;
        if (mode === "open failed") throw Error("viewer unavailable");
        leaf.file = f;
        leaf.active = options?.active;
      },
    };
    leaf.view.file = c.v.getFileByPath(path);
    let recent = leaf;
    c.plugin.app.workspace.getMostRecentLeaf = () => recent;
    const create = c.v.createBinary;
    c.v.createBinary = async (p, data) => {
      const result = await create(p, data);
      if (p === path) {
        if (mode !== "unchanged view")
          leaf.view = {
            getViewType: () => (mode === "occupied" ? "markdown" : "empty"),
          };
        if (mode === "other leaf") recent = {};
        if (mode === "hidden") c.doc.hidden = true;
      }
      return result;
    };
    await c.plugin.automatic();
    assert.equal(opened, ["empty", "open failed"].includes(mode) ? 1 : 0);
    if (mode === "empty") {
      assert.equal(leaf.file, c.v.getFileByPath(path));
      assert.equal(leaf.active, false);
    }
    if (mode !== "hidden") assert.match(c.state.last, /下载 1/);
    assert.match(
      new TextDecoder().decode(c.v.getFileByPath(path).data),
      /fixture-new-2/,
    );
    c.plugin.onunload();
  });
}
test("a late local read cannot repaint after switching images", async () => {
  const { c, img, leave } = await changedImage();
  const original = img.src;
  const read = c.v.readBinary;
  c.v.readBinary = async (f) => {
    leave();
    return read(f);
  };
  await c.plugin.preview.refresh(c.plugin.app);
  assert.equal(img.src, original);
  c.plugin.onunload();
});
test("successive same-size updates repaint the same element only when content changes", async () => {
  const { c, img, path } = await changedImage();
  await c.plugin.automatic();
  let src = img.src,
    writes = 0;
  Object.defineProperty(img, "src", {
    get: () => src,
    set: (value) => {
      src = value;
      writes++;
    },
  });
  await c.plugin.automatic();
  assert.equal(writes, 0);
  const data = c.v.getFileByPath(path).data.slice(0);
  new Uint8Array(data).set(utf8("fixture-alt-4"), 5);
  const pc = vault({ "Test.md": "a", [path]: data });
  await apply(await scan(pc, c.channel, c.state, () => {}), () => {});
  await c.plugin.automatic();
  assert.equal(writes, 1);
  assert.deepEqual(
    Buffer.from(img.src.split(",")[1], "base64"),
    Buffer.from(data),
  );
  c.plugin.onunload();
});
test("file menu focus: only the most recent matching image view may be refreshed", async () => {
  const { c, img, path } = await changedImage();
  const ws = c.plugin.app.workspace;
  const view = Object.assign(new c.host.FileView(), ws.getActiveViewOfType());
  ws.getActiveViewOfType = () => null;
  ws.getMostRecentLeaf = () => ({ view });
  ws.getActiveFile = () => ({ path: "unrelated.svg" });
  await c.plugin.automatic();
  assert.match(img.src, /^app:/);
  ws.getActiveFile = () => ({ path });
  await c.plugin.automatic();
  img.complete = true;
  img.naturalWidth = 240;
  assert.match(c.plugin.autoStatus(c.id), /当前图片已从本机校验并加载/);
  c.plugin.onunload();
});
test("online before network is usable: retry a read, not the old write, and do not change a different view", async () => {
  const { c, img, leave } = await changedImage(retryClock());
  const send = c.api.send;
  c.api.send = async () => {
    throw Error("private");
  };
  c.events.online();
  assert.equal(c.timer.ms, 2000);
  await c.fireTimer();
  assert.equal(c.timer?.ms, 10000);
  assert.doesNotMatch(c.plugin.autoStatus(c.id), /private/);
  assert.match(c.plugin.readIssue, /网络请求未完成/);
  await c.fireTimer();
  assert.equal(c.timer.ms, 20000);
  c.api.send = send;
  leave();
  await c.fireTimer();
  assert.match(c.state.last, /下载 1/);
  assert.equal(img.src, "app://local/image.svg?old");
  assert.equal(c.plugin.readIssue, "");
  c.plugin.onunload();
});

if (process.env.QINGZHU_REAL_TIMERS === "1")
  test(
    "read backoff: wall-clock reconnect and repeated edits use one retry",
    { timeout: 35000 },
    async (t) => {
      const timers = new Set();
      const c = await fixture({
        setTimeout(fn, ms) {
          const timer = setTimeout(() => {
            timers.delete(timer);
            fn();
          }, ms);
          timers.add(timer);
          return timer;
        },
        clearTimeout(timer) {
          clearTimeout(timer);
          timers.delete(timer);
        },
      });
      t.after(() => {
        c.plugin.onunload();
        for (const timer of timers) clearTimeout(timer);
      });
      await c.establish();
      const send = c.api.send;
      const calls = [];
      c.api.send = async (req) => {
        calls.push(Date.now());
        if (calls.length === 1) return { status: 503 };
        return send(req);
      };
      await c.plugin.automatic();
      const earliest = c.plugin.cooldownUntil;
      for (let i = 0; i < 4; i++) {
        await new Promise((r) => setTimeout(r, 500));
        await editNote(c, "offline-" + i);
        c.events.online();
        c.events.visibilitychange();
        c.periodic.fn();
        assert.equal(calls.length, 1);
        assert.equal(timers.size, 1);
      }
      while (calls.length < 2 || c.plugin.running)
        await new Promise((resolve) => setTimeout(resolve, 100));
      assert(calls[1] >= earliest);
      assert.equal(timers.size, 0);
      assert.match(c.state.last, /上传 1，下载 0/);
      assert.equal((await c.channel.list()).length, 2);
      assert.equal(noteOf(c), "offline-3");
      t.diagnostic("retry gap ms: " + (calls[1] - calls[0]));
    },
  );
test("read backoff: periodic and foreground events cannot accelerate a failed scan", async () => {
  const clock = retryClock();
  const c = await fixture(undefined, { clock });
  await c.establish();
  const send = c.api.send;
  let calls = 0;
  c.api.send = async () => {
    calls++;
    c.events.modify();
    return { status: 503 };
  };
  for (const [i, ms] of [10000, 20000, 40000, 60000].entries()) {
    await c.plugin.automatic();
    assert.equal(calls, i + 1);
    assert.equal(c.timer.ms, ms);
    clock.advance(1000);
    await editNote(c, "latest-" + i);
    c.events.online();
    c.events.visibilitychange();
    assert.equal(c.timer.ms, ms - 1000);
    c.periodic.fn();
    assert(!c.plugin.running);
    assert.equal(calls, i + 1);
    if (i < 3) clock.advance(ms - 1000);
  }
  c.api.send = send;
  await c.fireTimer();
  assert.match(c.state.last, /上传 1，下载 0/);
  assert.equal(c.plugin.retrySeconds, 0);
  assert.equal(c.timer, undefined);
  const other = await fixture(undefined, { api: c.api, id: c.id });
  await other.v.trash(other.v.getFileByPath("Test.md"));
  await other.establish();
  assert.equal(noteOf(other), "latest-3");
  assert.equal((await c.channel.list()).length, 2);
  other.plugin.onunload();
  c.plugin.onunload();
});
test("read backoff: alternating throttle and gateway failures recover from sleep once", async () => {
  const clock = retryClock();
  const c = await fixture(undefined, { clock });
  await c.establish();
  const send = c.api.send;
  const faults = [429, 503, 429, 504];
  let calls = 0;
  c.api.send = async () => ({ status: faults[calls++] });
  for (const [i, wait] of [60000, 10000, 120000, 20000].entries()) {
    await c.plugin.automatic();
    assert.equal(calls, i + 1);
    assert.equal(c.timer.ms, wait);
    c.doc.hidden = true;
    clock.advance(wait - 1);
    c.doc.hidden = false;
    c.events.visibilitychange();
    c.periodic.fn();
    assert(!c.plugin.running);
    assert.equal(calls, i + 1);
    clock.advance(1);
  }
  c.api.send = send;
  c.nav.onLine = false;
  await editNote(c, "saved offline");
  await c.fireTimer();
  assert.equal((await c.channel.list()).length, 1);
  c.nav.onLine = true;
  c.events.online();
  await c.fireTimer();
  assert.match(c.state.last, /上传 1，下载 0/);
  assert.equal(c.plugin.cooldownUntil, 0);
  assert.equal(c.plugin.retrySeconds, 0);
  assert.equal(c.plugin.backoff, 0);
  await c.plugin.automatic();
  assert.match(c.state.last, /上传 0，下载 0/);
  assert.equal((await c.channel.list()).length, 2);
  c.plugin.onunload();
});
test("temporary read errors back off; a periodic success consumes the pending retry", async () => {
  const clock = retryClock();
  const { c, img } = await changedImage(clock);
  c.v.getResourcePath = () => img.src;
  const send = c.api.send;
  c.api.send = async () => ({ status: 503 });
  c.events.online();
  for (const ms of [10000, 20000, 40000, 60000, 60000]) {
    await c.fireTimer();
    assert.equal(c.timer.ms, ms);
    assert.match(c.plugin.readIssue, /网盘响应异常/);
  }
  assert.equal(c.errors.length, 1);
  c.api.send = send;
  clock.advance(60000);
  await c.plugin.automatic();
  assert.equal(c.timer, undefined);
  assert.equal(c.plugin.retrySeconds, 0);
  assert.match(img.src, /^data:image\/svg\+xml;base64,/);
  assert.equal(c.plugin.readIssue, "");
  assert.doesNotMatch(c.plugin.autoStatus(c.id), /失败/);
  c.plugin.onunload();
});
test("POST transport failure does not schedule a rapid replay", async () => {
  const c = await fixture();
  await c.establish();
  await c.v.process(c.v.getFileByPath("Test.md"), () => "edited");
  const send = c.api.send;
  let writes = 0;
  c.api.send = async (req) => {
    if (req.method !== "POST") return send(req);
    writes++;
    throw Error("private");
  };
  await c.fireTimer();
  assert.equal(writes, 1);
  assert.equal(c.timer, undefined);
  assert.equal(c.plugin.retrySeconds, 0);
  c.plugin.onunload();
});
test("resume after a hidden edit: preserve both versions when the PC changed the same note", async () => {
  const ctx = await fixture();
  const { api, id, v, doc, events, plugin } = ctx;
  const noop = () => {};
  const path = "Test.md";
  await ctx.establish();
  const baseline = structuredClone(ctx.state.base);
  const pcId = uuid();
  const pc = vault();
  const channel = await new Drive(new Http(api.send, noop), {
    id: pcId,
    access: "fake-access",
    name: "n",
    root: api.root,
  }).channel(id);
  let pcState = await apply(
    await scan(pc, channel, bind(id, pcId, "automation"), noop),
    noop,
  );
  await v.process(v.getFileByPath(path), () => "phone");
  events.modify();
  const before = api.calls.length;
  doc.hidden = true;
  events.visibilitychange();
  await ctx.fireTimer();
  ctx.periodic.fn();
  assert.equal(api.calls.length, before);
  await pc.process(pc.getFileByPath(path), () => "desktop");
  pcState = await apply(await scan(pc, channel, pcState, noop, true), noop);
  assert.match(pcState.last, /上传 1/);
  const uploads = api.uploads.length;
  doc.hidden = false;
  events.visibilitychange();
  assert.equal(ctx.timer.ms, 1500);
  await ctx.fireTimer();
  assert.match(ctx.state.last, /上传 0，下载 0，待处理 1/);
  await plugin.automatic();
  // The bundled plugin creates its arrays in a separate VM realm.
  assert.deepEqual(structuredClone(ctx.state.base), baseline);
  assert.equal(api.uploads.length, uploads);
  assert.equal(ctx.errors.length, 1);
  assert.match(ctx.errors[0], /冲突或删除待确认 1 项/);
  const plan = await scan(v, ctx.channel, ctx.state, noop);
  assert.equal(plan.rows[0].kind, "冲突");
  const read = (file) => new TextDecoder().decode(file.data);
  assert.equal(read(v.getFileByPath(path)), "phone");
  const choice = new Map([[path, plan.rows[0].heads[0].id]]);
  const resolved = await apply(plan, noop, choice);
  assert.equal(read(v.getFileByPath(path)), "desktop");
  const [saved] = await entries(v);
  assert(saved.protected);
  assert.equal(read(await readHistory(v, saved)), "phone");
  assert.equal(
    (await scan(v, ctx.channel, resolved, noop)).rows[0].kind,
    "一致",
  );
  plugin.onunload();
});
for (const tick of [false, true]) {
  test(`center defers burst edits until close, periodic tick: ${tick}`, async () => {
    const ctx = await fixture();
    const { plugin, v, events, api, channel } = ctx;
    await ctx.establish();
    await ctx.fireTimer();
    const before = api.calls.length;
    const file = v.getFileByPath("Test.md");
    plugin.center();
    const center = plugin.active;
    const initialTimer = ctx.timer;
    for (const suffix of ["一", "二", "三"]) {
      await v.process(file, (text) => text + suffix);
      events.modify();
    }
    if (tick) ctx.periodic.fn();
    assert.equal(api.calls.length, before);
    assert.equal(ctx.timer, initialTimer);
    center.close();
    assert.notEqual(ctx.timer, initialTimer);
    assert.equal(ctx.timer.ms, 10000);
    await ctx.fireTimer();
    assert.match(ctx.state.last, /上传 1，下载 0，待处理 0/);
    const count = api.uploads.length;
    await plugin.automatic();
    assert.equal(api.uploads.length, count);
    const { versions } = await fileVersions(
      v,
      channel,
      ctx.state,
      file.path,
      () => {},
    );
    assert.equal(versions.length, 2);
    const latest = versions.find((item) => item.size === file.stat.size);
    assert(latest);
    assert.equal(
      new TextDecoder().decode(await readVersion(channel, latest)),
      "a一二三",
    );
    assert.deepEqual(ctx.errors, []);
    plugin.onunload();
  });
}

for (const early of [false, true]) {
  test(
    "reopen during retry: final edit only, controlled file stays local, early close=" +
      early,
    async () => {
      const clock = retryClock();
      const c = await fixture(undefined, { clock });
      await c.establish();
      const peer = await fixture(undefined, { api: c.api, id: c.id });
      await peer.establish();
      const send = c.api.send;
      let failures = 0;
      c.api.send = async () => {
        failures++;
        return { status: 503 };
      };
      await c.plugin.automatic();
      await c.fireTimer();
      assert.equal(c.timer.ms, 20000);
      assert.match(c.plugin.readIssue, /网盘响应异常/);
      c.plugin.center();
      c.doc.hidden = true;
      c.nav.onLine = false;
      c.events.offline();
      await editNote(c, "draft-A");
      await c.v.createBinary("unapproved.md", utf8("hold").buffer);
      c.events.create(c.v.getFileByPath("unapproved.md"));
      c.nav.onLine = true;
      c.doc.hidden = false;
      c.events.online();
      c.events.visibilitychange();
      await editNote(c, "draft-B");
      if (!early) await c.fireTimer();
      c.periodic.fn();
      assert.equal(failures, 2);
      c.plugin.active.close();
      assert.equal(c.timer.ms, early ? 20000 : 10000);
      c.api.send = send;
      if (early) await c.fireTimer();
      else {
        clock.advance(10000);
        c.periodic.fn();
        while (c.plugin.running) await new Promise((r) => setImmediate(r));
      }
      assert.equal(c.plugin.readIssue, "");
      assert.equal(c.timer, undefined);
      assert.match(c.state.last, /上传 1，下载 0，待处理 1/);
      const writes = c.api.uploads.length;
      await c.plugin.automatic();
      await peer.plugin.automatic();
      assert.equal(noteOf(peer), "draft-B");
      assert(!peer.v.getFileByPath("unapproved.md"));
      assert(c.v.getFileByPath("unapproved.md"));
      assert.equal(c.api.uploads.length, writes);
      assert.equal((await c.channel.list()).length, 2);
      c.plugin.onunload();
      peer.plugin.onunload();
    },
  );
}

const kit0819 =
  process.env.QINGZHU_CHECK_0819 === "1" ? packaged("0.8.19") : undefined;
async function controlledPair() {
  const pc = await fixture();
  await pc.establish();
  const phone = await fixture(undefined, {
    api: pc.api,
    id: pc.id,
    kit: kit0819,
    mobile: true,
  });
  await phone.establish();
  return { pc, phone };
}

test("controlled phone: a pending new path cannot stall edits to an existing note", async () => {
  const { pc, phone } = await controlledPair();
  const path = "手机待确认.md";
  const draft = await phone.v.createBinary(path, utf8("local only").buffer);
  phone.events.create(draft);
  await editNote(phone, "from phone");
  await phone.fireTimer();
  assert.match(phone.state.last, /上传 1，下载 0，待处理 1/);
  assert.match(phone.errors.join(" "), /新文件待手动确认 1 项/);
  await pc.plugin.automatic();
  assert.equal(noteOf(pc), "from phone");
  assert(!pc.v.getFileByPath(path));
  await editNote(pc, "PC reply");
  await pc.fireTimer();
  await phone.plugin.automatic();
  assert.equal(noteOf(phone), "PC reply");
  assert.match(phone.state.last, /上传 0，下载 1，待处理 1/);
  assert.equal(
    new TextDecoder().decode(phone.v.getFileByPath(path).data),
    "local only",
  );
  await phone.plugin.automatic();
  assert.equal(phone.errors.length, 1);
  assert.equal((await pc.channel.list()).length, 3);
  assert(![...pc.api.nodes.keys()].some((name) => name.includes(path)));
  pc.plugin.onunload();
  phone.plugin.onunload();
});

test("controlled phone: only the approved final name syncs and later edits are automatic", async () => {
  const { pc, phone } = await controlledPair();
  const temp = "未命名.md";
  const path = "手机待确认.md";
  const draft = await phone.v.createBinary(temp, utf8("HOLD-819").buffer);
  phone.events.create(draft);
  await phone.fireTimer();
  assert.match(phone.state.last, /上传 0，下载 0，待处理 1/);
  await phone.v.rename(draft, path);
  phone.events.rename(draft, temp);
  await phone.fireTimer();
  assert.match(phone.state.last, /上传 0，下载 0，待处理 1/);
  assert.equal((await pc.channel.list()).length, 1);

  await phone.establish();
  await pc.plugin.automatic();
  const received = () =>
    new TextDecoder().decode(pc.v.getFileByPath(path).data);
  assert.equal(received(), "HOLD-819");
  assert.equal((await pc.channel.list()).length, 2);
  await phone.v.process(draft, (text) => text + "\nAUTO-819");
  phone.events.modify(draft);
  await phone.fireTimer();
  assert.match(phone.state.last, /上传 1，下载 0，待处理 0/);
  await pc.plugin.automatic();
  assert.equal(received(), "HOLD-819\nAUTO-819");
  await phone.plugin.automatic();
  await pc.plugin.automatic();
  assert(!pc.v.getFileByPath(temp));
  assert.equal((await pc.channel.list()).length, 3);
  pc.plugin.onunload();
  phone.plugin.onunload();
});

for (const mode of ["retry", "restart", "peer edit"]) {
  test("late same-stat save: automatic " + mode, async () => {
    const pc = await fixture();
    await pc.establish();
    const remote = { api: pc.api, id: pc.id };
    let c = await fixture(undefined, remote);
    await c.establish();
    const { v, api, channel } = c;
    const original = await channel.list();
    const send = api.send;
    await editNote(c, "draft");
    const file = v.getFileByPath("Test.md");
    const stat = { ...file.stat };
    api.send = async (req) => {
      const result = await send(req);
      if (
        new URL(req.url).searchParams.get("method") === "create" &&
        new URLSearchParams(req.body).get("path")?.endsWith("/Test.md")
      ) {
        api.send = send;
        await v.process(file, () => "final");
      }
      return result;
    };
    await c.fireTimer();
    assert.equal(noteOf(c), "final");
    assert.deepEqual(file.stat, stat);
    assert.deepEqual(await channel.list(), original);
    assert.equal(c.state.base[0][1], original[0]);
    const pending = c.state.pending.rev;
    assert.equal(c.timer.ms, 10000);
    await pc.plugin.automatic();
    assert.equal(noteOf(pc), "a");
    if (mode === "restart") {
      c.plugin.onunload();
      c = await fixture(undefined, { ...remote, restart: c });
    }
    const conflict = mode === "peer edit";
    if (conflict) {
      await editNote(pc, "other");
      await pc.fireTimer();
    }
    await c.fireTimer();
    assert.match(c.state.last, conflict ? /待处理 1/ : /上传 1/);
    assert.equal(c.state.pending, undefined);
    assert.equal(c.state.drafts.length, 1);
    assert.equal(c.state.drafts[0].rev, pending);
    assert.ok(c.state.drafts[0].retired);
    await pc.plugin.automatic();
    await c.plugin.automatic();
    assert.equal(noteOf(c), "final");
    assert.equal(noteOf(pc), conflict ? "other" : "final");
    assert.equal((await channel.list()).length, 2);
    assert.equal(c.state.drafts.length, 1);
    pc.plugin.onunload();
    c.plugin.onunload();
  });
}
test("late change: rescan after a save with no modify event and no stale upload", async () => {
  const ctx = await fixture();
  await ctx.establish();
  const { plugin, v, api } = ctx;
  const original = v.readBinary;
  v.readBinary = async (file) => {
    const data = await original(file);
    v.readBinary = original;
    await v.process(file, () => "changed without event");
    return data;
  };
  api.calls.length = 0;
  await plugin.automatic();
  assert(!api.calls.some((c) => c.method === "POST"));
  assert.equal(ctx.timer.ms, 10000);
  await ctx.fireTimer();
  assert.match(ctx.state.last, /上传 1/);
  assert.deepEqual(ctx.errors, []);
  plugin.onunload();
});

test("edits during a pass queue one follow-up; idle pass reads one list and no bodies", async () => {
  const ctx = await fixture();
  await ctx.establish();
  const { plugin, v, api, events } = ctx;
  const original = v.readBinary;
  let once = true;
  v.readBinary = async (file) => {
    const snapshot = await original(file);
    if (once) {
      once = false;
      await v.process(file, () => "during");
      events.modify();
      events.modify();
    }
    return snapshot;
  };
  await plugin.automatic();
  assert.equal(ctx.timer.ms, 10000);
  await ctx.fireTimer();
  assert.match(ctx.state.last, /上传 1/);
  api.calls.length = 0;
  await plugin.automatic();
  assert.equal(
    api.calls.filter(
      (c) => c.url.includes("incremental-v1") && c.url.includes("method=list"),
    ).length,
    1,
  );
  const downloads = api.calls
    .filter((c) => new URL(c.url).pathname === "/download")
    .map((c) => new URL(c.url).searchParams.get("path"));
  assert.deepEqual(downloads, [
    api.root + "/vaults/" + ctx.id + "/system/v1/vault.json",
  ]);
  assert(!api.calls.some((c) => c.method === "POST"));
  assert.deepEqual(ctx.errors, []);
  plugin.onunload();
});
