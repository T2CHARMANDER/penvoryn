const { test } = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { readFileSync } = require("node:fs");
const manifest = require("../manifest.json");
const built = readFileSync("./dist/" + manifest.id + "/main.js", "utf8");
function launch({
  mobile = false,
  available = true,
  supported = true,
  kit,
} = {}) {
  const dialogs = new Set();
  const actions = new Map();
  const dropdowns = new Map();
  const primary = new Set();
  const commands = new Map(),
    events = new Map(),
    timers = [];
  let scheduled;
  const display = [];
  const buttons = new Map();
  // Keep the modal's feedback timer separate from the plugin's scheduler.
  let timerId = 0;
  const feedback = new Map();
  const modalWindow = {
    navigator: {},
    setTimeout(fn, ms) {
      feedback.set(++timerId, { fn, ms });
      return timerId;
    },
    clearTimeout(id) {
      feedback.delete(id);
    },
    feedback,
  };
  const fields = [],
    links = [];
  const element = () => ({
    win: modalWindow,
    empty() {
      display.length = 0;
    },
    addClass() {},
    setText(value) {
      display.push(value);
      this.text = value;
    },
    querySelectorAll: () => [],
    remove() {},
    createDiv(opts) {
      if (opts?.text) display.push(opts.text);
      return element();
    },
    setAttribute(name, value) {
      if (name === "role" && value === "status") modalWindow.status = this;
      if (name === "data-copied") this.copied = value;
    },
    createEl(tag, opts) {
      display.push(opts.text);
      const el = element();
      if (tag === "input") {
        el.value = opts.value ?? "";
        fields.push({ opts, el });
      }
      if (tag === "a") links.push({ opts, el });
      if (tag === "button") {
        el.opts = opts;
        buttons.set(opts.attr?.["aria-label"] ?? opts.text, el);
      }
      return el;
    },
  });
  const host = {
    setIcon(el, value) {
      el.icon = value;
    },
    setTooltip(el, value) {
      el.tooltip = value;
    },
    TFile: class {
      constructor(path) {
        this.path = path;
      }
    },
    Platform: { isMobile: mobile, isDesktopApp: !mobile },
    requireApiVersion(min) {
      assert.equal(min, manifest.minAppVersion);
      return supported;
    },
    Plugin: class {
      registerEvent() {}
      addCommand(command) {
        commands.set(command.id, command);
      }
      addSettingTab(tab) {
        this.tab = tab;
      }
    },
    PluginSettingTab: class {
      constructor(app) {
        this.app = app;
        this.containerEl = element();
      }
    },
    Setting: class {
      addDropdown(cb) {
        const field = this.label;
        const input = { options: [] };
        dropdowns.set(field, input);
        cb({
          addOption(value, label) {
            input.options.push([value, label]);
            display.push(label);
            return this;
          },
          setValue(value) {
            input.value = value;
            return this;
          },
          onChange(fn) {
            input.change = fn;
            if (field === "方向" || field === "移动数据同步")
              actions.set(field, fn);
          },
        });
        return this;
      }
      addText(cb) {
        const field = this.label;
        cb({
          setValue(value) {
            display.push(value);
            return this;
          },
          onChange(fn) {
            actions.set(field, fn);
          },
        });
        return this;
      }
      addToggle(cb) {
        const label = this.label;
        cb({
          setValue() {
            return this;
          },
          onChange(fn) {
            actions.set(label, fn);
          },
        });
        return this;
      }
      addTextArea(cb) {
        cb({
          setValue() {
            return this;
          },
          onChange(fn) {
            actions.set("editExclusions", fn);
          },
        });
        return this;
      }
      setName(label) {
        this.label = label;
        return this;
      }
      setDesc(desc) {
        display.push(desc);
        return this;
      }
      addButton(cb) {
        cb(this);
        return this;
      }
      setButtonText(text) {
        this.name = text;
        return this;
      }
      setCta() {
        primary.add(this.name);
        return this;
      }
      onClick(cb) {
        actions.set(this.name, cb);
        return this;
      }
    },
    Modal: class {
      constructor(app) {
        this.app = app;
        this.contentEl = element();
      }
      open() {
        dialogs.add(this);
        this.ready = this.onOpen();
      }
      close() {
        dialogs.delete(this);
        this.onClose();
      }
      setTitle(title) {
        this.title = title;
      }
    },
  };
  const bundle = { exports: {} };
  const clock = { offset: 0 };
  const nav = { onLine: true };
  const { indexedDB, entries: journal } = require("./rotation-fake.cjs")();
  vm.runInNewContext(kit?.code ?? built, {
    indexedDB,
    Date: class extends Date {
      static now() {
        return Date.now() + clock.offset;
      }
    },
    document: { hidden: false },
    activeDocument: { hidden: false },
    navigator: nav,
    URLSearchParams,
    window: {
      document: { hidden: false },
      indexedDB,
      get require() {
        return host.desktopRequire;
      },
      setTimeout(fn, ms) {
        scheduled = fn;
        timers.push(ms);
        return timers.length;
      },
      clearTimeout() {
        scheduled = undefined;
      },
    },
    TextEncoder,
    TextDecoder,
    crypto,
    Uint8Array,
    ArrayBuffer,
    DataView,
    URL,
    module: bundle,
    require(name) {
      assert.equal(name, "obsidian");
      return host;
    },
  });
  const plugin = new bundle.exports.default();
  const forbidden = () => {
    throw Error("unexpected credentials access");
  };
  plugin.app = {
    workspace: {
      layoutReady: true,
      on: (event, cb) => events.set(event, cb),
      getActiveFile: () => null,
    },
    loadLocalStorage: () => null,
    get secretStorage() {
      if (!supported) forbidden();
      return available
        ? { getSecret: forbidden, setSecret: forbidden }
        : undefined;
    },
    vault: {
      configDir: ".obsidian",
      getFiles: () => [],
      getName: () => "demo",
    },
  };
  plugin.manifest = kit?.manifest ?? manifest;
  plugin.onload();
  return {
    plugin,
    journal,
    dialogs,
    nav,
    buttons,
    modalWindow,
    display,
    fields,
    links,
    actions,
    dropdowns,
    primary,
    commands,
    events,
    host,
    timers,
    async fireTimer() {
      assert(scheduled);
      scheduled();
      for (let i = 0; i < 100 && plugin.running; i++)
        await new Promise((resolve) => setTimeout(resolve, 5));
      assert(!plugin.running);
    },
    clock,
  };
}
test("bundled mobile menu: files only, offline preview, explicit rollback then queued sync on close", async () => {
  const { vault, archive, entries, utf8 } = require("./fake.cjs");
  const { plugin, dialogs, actions, display, commands, events, host, timers } =
    launch({ mobile: true, available: false });
  const path = "Project/Note.md";
  const v = vault({ [path]: "now" });
  v.getName = () => "demo";
  plugin.app.vault = v;
  await archive(v, path, utf8("old").buffer, false, () => {});
  let click;
  const menu = {
    addItem(cb) {
      cb({
        setTitle(title) {
          assert.match(title, /版本历史/);
          return this;
        },
        setIcon() {
          return this;
        },
        onClick(fn) {
          click = fn;
        },
      });
    },
  };
  events.get("file-menu")(menu, { path: "Project" });
  assert(!click);
  assert(!commands.has("file-history"));
  const file = new host.TFile(path);
  events.get("file-menu")(menu, file);
  click();
  await plugin.active?.ready;
  assert(display.includes(path));
  assert(!actions.has("查看云端版本"));
  await actions.get("查看本机版本")();
  assert(display.some((line) => line?.includes("普通 · 记录占用 ")));
  await actions.get("查看")();
  assert(display.some((line) => line?.includes("正文 3 B")));
  assert(display.includes("old") && display.includes("now"));
  assert(!actions.has("恢复副本"));
  await actions.get("恢复此版本")();
  const current = () => new TextDecoder().decode(v.entries.get(path).data);
  assert.equal(current(), "now");
  await actions.get("确认恢复")();
  assert.equal(current(), "old", display.join(" | "));
  assert((await entries(v)).some((e) => e.protected));
  assert.deepEqual(timers, []);
  [...dialogs][0].close();
  assert.deepEqual(timers, [10000]);
  assert.equal(dialogs.size, 0);
  click();
  await plugin.active?.ready;
  assert.equal(dialogs.size, 1);
  plugin.onunload();
});
test("mobile old folders: collect only after confirmation, restore missing note to original location only", async () => {
  const { plugin, commands, actions, display } = launch({
    mobile: true,
    available: false,
  });
  const { vault, uuid, archive, utf8, legacy } = require("./fake.cjs");
  const v = (plugin.app.vault = vault());
  v.getName = () => "demo";
  const old = ["BVS-History-" + uuid(), "BVS-Restore-" + uuid()];
  for (const n of old) await v.createFolder(n);
  await archive(v, "missing.md", utf8("saved").buffer, false, () => {});
  commands.get("sync-center").callback();
  await plugin.active?.ready;
  const click = async (label) => {
    const run = actions.get(label);
    assert(run, label + " " + display.join("|"));
    actions.clear();
    await run();
  };
  await click("历史管理");
  await click("整理旧目录");
  assert.deepEqual(await legacy(v, false), old);
  await click("确认全部收纳");
  assert.deepEqual(await legacy(v, true), old);
  await click("历史管理");
  await click("浏览");
  await click("查看");
  assert(!actions.has("恢复副本"));
  await click("恢复此版本");
  assert(!v.getFileByPath("missing.md"));
  await click("确认恢复");
  assert.deepEqual(v.getFileByPath("missing.md").data, utf8("saved").buffer);
  assert.deepEqual(await legacy(v, false), []);
  plugin.onunload();
});
for (const mobile of [false, true])
  for (const occupied of [false, true])
    test(
      "bundled: offline protected deleted draft, mobile=" +
        mobile +
        " occupied=" +
        occupied,
      async () => {
        const {
          vault,
          archive,
          utf8,
          entries,
          inventory,
        } = require("./fake.cjs");
        const { plugin, commands, actions, display } = launch({
          mobile,
          available: false,
        });
        const v = (plugin.app.vault = vault());
        v.getName = () => "demo";
        const path = "草稿.md";
        const draft = utf8("未上传的离线修改").buffer;
        const newer = utf8("另存的新内容").buffer;
        await archive(v, path, draft, true, () => {});
        commands.get("sync-center").callback();
        await plugin.active?.ready;
        const click = async (label) => {
          const fn = actions.get(label);
          assert(fn, label + " " + display.join("|"));
          actions.clear();
          await fn();
        };
        await click("历史管理");
        await click("浏览");
        assert(display.some((s) => s?.includes("保护 · " + path)));
        await click("查看");
        assert(display.includes("未上传的离线修改"));
        assert(!actions.has("删除版本"));
        await click("恢复此版本");
        assert(!v.getFileByPath(path));
        if (occupied) await v.createBinary(path, newer);
        await click("确认恢复");
        assert(
          display.some((s) =>
            s?.includes(occupied ? "原文件已移动或被替换" : "已恢复 " + path),
          ),
          display.join("|"),
        );
        assert.deepEqual(v.getFileByPath(path).data, occupied ? newer : draft);
        assert.deepEqual(
          inventory(v).accepted.map((f) => f.path),
          [path],
        );
        assert.equal((await entries(v)).length, 1);
        plugin.onunload();
      },
    );
test("settings have no separate stats; inventory still respects custom config", () => {
  const { plugin, display, actions } = launch();
  let calls = 0;
  const files = [
    "笔记.MD",
    "图.png",
    "Settings/plugins/backup/data.json",
    "settings/options.json",
    ".obsidian/a.json",
    "a/.other/cache",
    "settings-2/n.md",
  ];
  plugin.app.vault = {
    configDir: "Settings",
    getFiles() {
      calls++;
      return files.map((path) => ({ path, stat: { size: 400 } }));
    },
  };
  plugin.tab.display();
  assert.equal(calls, 0);
  assert.deepEqual([...actions.keys()], ["打开同步中心"]);
  const { inventory } = require("./fake.cjs");
  const { accepted, summary } = inventory(plugin.app.vault);
  assert.equal(accepted.length, 3);
  assert.equal(summary.excluded, 4);
  assert.equal(summary.bytes, 1200);
  assert(!display.join(" ").includes("笔记.MD"));
});
test("rejects both sides of collisions, unsafe segments, bad sizes and directory aliases", () => {
  const { plugin, display, actions } = launch();
  const paths = [
    "/x",
    "C:\\a",
    "../b",
    "a/./b",
    "a//b",
    "nul.md",
    "x. ",
    "a:1",
    "notes/x",
    "Notes/y",
    "E\u0301.md",
    "é.MD",
    "A.md",
    "a.md",
    "bad\0name",
    "dup",
    "dup",
    "f",
    "F/b",
    "trailing.",
    "only.md",
  ];
  plugin.app.vault.getFiles = () => [
    ...paths.map((path) => ({ path, stat: { size: 1 } })),
    { path: "bad", stat: { size: -1 } },
  ];
  const { accepted, summary } = require("./fake.cjs").inventory(
    plugin.app.vault,
  );
  assert.deepEqual(
    accepted.map((f) => f.path),
    ["only.md"],
  );
  assert.equal(summary.review, 21);
});
test("failed or invalid inventory blocks sync without leaking raw errors", async () => {
  const { plugin, click, dialogs, display } = await connected();
  [...dialogs][0].connect = async () => ({
    channel: async (id) => ({ id, device: id, list: async () => [] }),
  });
  plugin.app.vault.getFiles = () => {
    throw Error("sensitive");
  };
  await click("查看同步差异");
  assert.match(display.join(" "), /操作未完成/);
  assert.doesNotMatch(display.join(" "), /sensitive/);
  const { scan, bind, uuid, vault } = require("./fake.cjs");
  const id = uuid();
  await assert.rejects(
    scan(
      vault({ "a.md": "x", "A.md": "y" }),
      { id, device: id, list: async () => [] },
      bind(id, id, "demo"),
      () => {},
    ),
    /2 项路径/,
  );
});
for (const mobile of [false, true])
  test(
    "Penvoryn setup: private fields and offline instructions, mobile=" + mobile,
    async () => {
      const { plugin, commands, display, actions, fields, links, host } =
        launch({ mobile });
      const saved = new Map();
      plugin.app.loadLocalStorage = (k) => saved.get(k) ?? null;
      plugin.app.saveLocalStorage = (k, value) => saved.set(k, value);
      let writes = 0,
        requests = 0;
      host.requestUrl = async () => {
        requests++;
        throw Error();
      };
      Object.defineProperty(plugin.app, "secretStorage", {
        value: {
          getSecret: () => null,
          setSecret: () => {
            writes++;
          },
        },
      });
      plugin.app.vault = require("./fake.cjs").vault();
      plugin.app.vault.getName = () => "demo";
      commands.get("sync-center").callback();
      await plugin.active?.ready;
      assert.match(plugin.active.title, /Penvoryn/);
      await actions.get("开始连接")();
      const guide = display.join(" ");
      for (const hint of [
        "AppKey",
        "SecretKey",
        "AppID",
        "/apps/",
        "设备码",
        "检查授权",
      ])
        assert(guide.includes(hint), hint);
      assert.equal(links.length, 1);
      assert.equal(
        links[0].opts.href,
        "https://pan.baidu.com/union/console/applist",
      );
      assert.equal(links[0].el.rel, "noopener noreferrer");
      assert.equal(fields.length, 3);
      for (const { opts, el } of fields) {
        assert(!opts.value && !el.value);
        assert.equal(el.autocomplete, "off");
      }
      assert.equal(fields[1].opts.type, "password");
      await actions.get("确认测试库并获取授权码")();
      assert.match(display.join(" "), /请填写 App Key/);
      assert.equal(requests + writes, 0);
      assert.deepEqual([...saved.keys()], ["baidu-vault-sync-instance-v1"]);
      plugin.onunload();
    },
  );
for (const changed of ["none", "binding", "session"]) {
  test(
    "community identity: first login rechecks local ownership before writing, change=" +
      changed,
    async () => {
      const { fake, vault, bind, uuid } = require("./fake.cjs");
      const { plugin, fields, host, actions, display } = launch({
        mobile: true,
      });
      const api = fake();
      const app = plugin.app;
      const saved = new Map();
      app.vault = vault();
      app.vault.getName = () => "demo";
      app.loadLocalStorage = (k) => saved.get(k) ?? null;
      app.saveLocalStorage = (k, v) => saved.set(k, v);
      let raw = null,
        writes = 0;
      Object.defineProperty(app, "secretStorage", {
        value: {
          getSecret: () => raw,
          setSecret: (k, v) => {
            writes++;
            raw = v;
          },
        },
      });
      host.requestUrl = async (req) => {
        const result = await api.send(req);
        if (req.url.includes("method=uinfo")) {
          if (changed === "binding")
            saved.set(uploadSlot, bind(uuid(), uuid(), "other"));
          if (changed === "session") raw = "unrecognized";
        }
        return result;
      };
      plugin.center();
      await plugin.active.ready;
      await actions.get("开始连接")();
      fields[0].el.value = "fake-key";
      fields[1].el.value = "fake-secret";
      fields[2].el.value = api.root;
      await actions.get("确认测试库并获取授权码")();
      assert(actions.has("检查授权"), display.join(" "));
      await actions.get("检查授权")();
      assert.equal(writes, changed === "none" ? 1 : 0, display.join(" "));
      if (changed === "none") assert.equal(JSON.parse(raw).owner, "11");
      if (changed === "session") assert.equal(raw, "unrecognized");
      if (changed === "binding")
        assert.equal(saved.get(uploadSlot).name, "other");
      plugin.onunload();
    },
  );
}
test("mobile home has no archive controls, even with old files present", async () => {
  assert.doesNotMatch(
    built,
    /bvs-backup-v1|旧版 ZIP|恢复旧备份|查看快照|legacyRestore/,
  );
  for (const available of [true, false]) {
    const { commands, actions, plugin, display } = launch({
      mobile: true,
      available,
    });
    if (available) {
      const storage = new Map();
      plugin.app.loadLocalStorage = (k) => storage.get(k) ?? null;
      plugin.app.saveLocalStorage = (k, value) => storage.set(k, value);
      Object.defineProperty(plugin.app, "secretStorage", {
        value: { getSecret: () => null, setSecret: () => assert.fail() },
      });
    }
    const v = require("./fake.cjs").vault({
      "BVS-Export-old/part-0001.zip": "keep",
    });
    v.getName = () => "test";
    plugin.app.vault = v;
    commands.get("sync-center").callback();
    await plugin.active?.ready;
    assert.deepEqual(
      [...actions.keys()],
      available ? ["开始连接", "历史管理"] : ["历史管理"],
    );
    assert.doesNotMatch(display.join(" "), /ZIP|旧备份|快照/);
    assert.equal(v.entries.size, 1);
    plugin.onunload();
  }
});
async function connected(broken = false, mobile = false, kit) {
  const { uuid, bind, vault } = require("./fake.cjs");
  const ui = launch({ mobile, kit });
  const id = uuid();
  const state = bind(id, id, "demo");
  state.auto = true;
  const storage = new Map([
    ["baidu-vault-sync-instance-v1", id],
    ["baidu-vault-sync-binding-v1", state],
  ]);
  const app = ui.plugin.app;
  app.vault = vault();
  if (kit)
    app.vault.adapter.read = async () => JSON.stringify([kit.manifest.id]);
  app.vault.getName = () => "demo";
  if (!mobile)
    ui.host.desktopRequire = require("./desktop-host.cjs")(app.vault);
  app.loadLocalStorage = (k) => storage.get(k) ?? null;
  app.saveLocalStorage = (k, v) => storage.set(k, v);
  let raw = broken
    ? "invalid"
    : JSON.stringify({
        id,
        root: "/apps/测试",
        access: "test",
        owner: "test",
        refresh: "test",
        expires: 10,
        key: "demo",
        secret: "demo",
      });
  Object.defineProperty(app, "secretStorage", {
    value: {
      getSecret: () => raw,
      setSecret: (_, v) => {
        raw = v;
      },
    },
  });
  ui.commands.get("sync-center").callback();
  await ui.plugin.active?.ready;
  const click = async (label) => {
    const fn = ui.actions.get(label);
    assert(fn, label + " missing: " + ui.display.join(" "));
    ui.actions.clear();
    await fn();
  };
  return { ...ui, id, click, storage, secret: () => raw };
}
const uploadSlot = "baidu-vault-sync-binding-v1";
async function authorizationPage(mobile) {
  const { fake } = require("./fake.cjs");
  const ui = await connected(false, mobile);
  const { plugin, storage, host, click, fields, buttons, modalWindow } = ui;
  plugin.active.close();
  const api = fake();
  host.requestUrl = api.send;
  storage.delete(uploadSlot);
  plugin.app.secretStorage.setSecret("", "");
  const copied = [];
  modalWindow.navigator.clipboard = {
    writeText: async (value) => copied.push(value),
  };
  plugin.center();
  await plugin.active.ready;
  await click("开始连接");
  fields[0].el.value = "fake-key";
  fields[1].el.value = "fake-secret";
  fields[2].el.value = api.root;
  await click("确认测试库并获取授权码");
  assert(ui.actions.has("检查授权"), "expected device code screen");
  const button = buttons.get("复制授权码");
  assert(button, "missing explicit copy button");
  assert.deepEqual(copied, []);
  return { ...ui, api, copied, button };
}
for (const mobile of [false, true]) {
  test(
    "device code: accessible icon and brief feedback, mobile=" + mobile,
    async () => {
      const { button, modalWindow, plugin, copied } =
        await authorizationPage(mobile);
      assert.equal(button.opts.type, "button");
      assert(!button.opts.text, "old visible copy label must not remain");
      assert.equal(button.opts.attr["aria-label"], "复制授权码");
      assert.match(button.opts.cls, /\bbvs-copy-code\b/);
      assert.equal(button.tooltip, "复制授权码");
      assert.equal(button.icon, "copy");
      const { feedback, status } = modalWindow;
      await button.onclick();
      assert.equal(button.icon, "check");
      assert.equal(status.text, "已复制授权码。");
      assert.equal(status.copied, "true");
      assert.equal(feedback.size, 1);
      const first = [...feedback.keys()][0];
      await button.onclick();
      assert.deepEqual(copied, ["ABCD", "ABCD"]);
      assert.equal(button.icon, "check");
      assert(!feedback.has(first));
      assert.equal(feedback.size, 1);
      const [[id, timer]] = feedback;
      assert.equal(timer.ms, 1600);
      feedback.delete(id);
      timer.fn();
      assert.equal(button.icon, "copy");
      assert.equal(status.copied, "false");
      assert.equal(status.text, "");
      assert.equal(feedback.size, 0);
      plugin.onunload();
    },
  );
  test(
    "device code: no stale check after failed retry or page exit, mobile=" +
      mobile,
    async () => {
      const { button, modalWindow, click, plugin } =
        await authorizationPage(mobile);
      const { feedback, navigator } = modalWindow;
      const clipboard = navigator.clipboard;
      await button.onclick();
      assert.equal(button.icon, "check");
      navigator.clipboard = undefined;
      await button.onclick();
      assert.equal(button.icon, "copy");
      assert.equal(feedback.size, 0);
      assert.match(modalWindow.status.text, /手动/);
      assert.equal(modalWindow.status.copied, "false");
      navigator.clipboard = clipboard;
      await button.onclick();
      assert.equal(feedback.size, 1);
      await click("返回首页");
      assert.equal(feedback.size, 0);
      plugin.onunload();
      const closing = await authorizationPage(mobile);
      await closing.button.onclick();
      assert.equal(closing.modalWindow.feedback.size, 1);
      closing.plugin.active.close();
      assert.equal(closing.modalWindow.feedback.size, 0);
      closing.plugin.onunload();
    },
  );
  test(
    "device code: reopening stays connected and unbound, mobile=" + mobile,
    async () => {
      const { click, plugin, actions, storage, api, copied, button } =
        await authorizationPage(mobile);
      const slot = "baidu-vault-sync-instance-v1";
      const instance = storage.get(slot);
      const secrets = new Map();
      plugin.app.secretStorage.getSecret = (key) => secrets.get(key) ?? null;
      plugin.app.secretStorage.setSecret = (key, value) =>
        secrets.set(key, value);
      await button.onclick();
      await click("检查授权");
      assert.equal(secrets.size, 1);
      const before = new Map(secrets);
      const calls = api.calls.length;
      plugin.active.close();
      actions.clear();
      plugin.center();
      await plugin.active.ready;
      assert(actions.has("管理连接") && !actions.has("开始连接"));
      assert(actions.has(mobile ? "加入远程库" : "选择同步模式"));
      assert.equal(storage.get(slot), instance);
      assert(!storage.has(uploadSlot));
      assert.deepEqual(secrets, before);
      assert.deepEqual(copied, ["ABCD"]);
      assert.equal(api.calls.length, calls);
      plugin.onunload();
    },
  );
  test("device code: explicit copy only, mobile=" + mobile, async () => {
    const { button, copied, plugin, display, api, secret, click } =
      await authorizationPage(mobile);
    const pending = button.onclick();
    // Clipboard access must start synchronously within the click gesture.
    assert.deepEqual(copied, ["ABCD"]);
    await pending;
    assert.match(display.join(" "), /已复制授权码/);
    assert.equal(api.calls.length, 1);
    assert.equal(secret(), "");
    await click("检查授权");
    assert.equal(JSON.parse(secret()).owner, "11");
    await button.onclick();
    assert.deepEqual(copied, ["ABCD"]);
    plugin.onunload();
  });
  test(
    "device code: rejected or missing clipboard and expiry, mobile=" + mobile,
    async () => {
      const { button, copied, plugin, display, modalWindow, clock, api } =
        await authorizationPage(mobile);
      const clipboard = modalWindow.navigator.clipboard;
      for (const value of [
        undefined,
        {
          writeText: async () => {
            throw Error("sensitive");
          },
        },
      ]) {
        modalWindow.navigator.clipboard = value;
        const offset = display.length;
        await button.onclick();
        assert.match(display.slice(offset).join(" "), /手动/);
        assert.doesNotMatch(display.join(" "), /sensitive|已复制授权码/);
      }
      modalWindow.navigator.clipboard = clipboard;
      clock.offset += 300000;
      await button.onclick();
      assert.match(display.join(" "), /过期/);
      assert.deepEqual(copied, []);
      assert.equal(api.calls.length, 1);
      plugin.onunload();
    },
  );
  test(
    "device code: no stale copies or late feedback, mobile=" + mobile,
    async () => {
      const { button, plugin, display, modalWindow, storage, click, copied } =
        await authorizationPage(mobile);
      storage.set(uploadSlot, { purpose: "upload" });
      await button.onclick();
      assert.deepEqual(copied, []);
      storage.delete(uploadSlot);
      let release;
      modalWindow.navigator.clipboard.writeText = (value) => {
        copied.push(value);
        return new Promise((resolve) => (release = resolve));
      };
      const pending = button.onclick();
      button.onclick();
      assert.deepEqual(copied, ["ABCD"]);
      await click("返回首页");
      const before = display.slice();
      release();
      await pending;
      assert.deepEqual(display, before);
      assert.equal(modalWindow.feedback.size, 0);
      modalWindow.navigator.clipboard.writeText = async (value) =>
        copied.push(value);
      await button.onclick();
      plugin.active.close();
      await button.onclick();
      assert.deepEqual(copied, ["ABCD"]);
      assert.deepEqual(display, []);
      plugin.onunload();
    },
  );
}
test("mobile network: exactly three device-local choices; policy alone keeps confirmed scope", async () => {
  const pc = await connected();
  await pc.click("同步设置");
  assert(!pc.dropdowns.has("移动数据同步"));
  pc.plugin.onunload();
  const { plugin, click, storage, actions, dropdowns } = await connected(
    false,
    true,
  );
  const state = () => storage.get(uploadSlot);
  Object.assign(state(), { ready: true, attachments: true });
  await click("同步设置");
  const field = () => dropdowns.get("移动数据同步");
  assert.deepEqual(field()?.options, [
    ["all", "不限制"],
    ["notes", "仅同步笔记"],
    ["wifi", "仅 Wi-Fi"],
  ]);
  assert.equal(field().value, "all");
  for (const value of ["wifi", "notes", "all"]) {
    actions.get("移动数据同步")(value);
    await click("保存规则");
    assert.equal(state().network ?? "all", value);
    assert(state().ready && state().auto && state().attachments);
    await click("同步设置");
    assert.equal(field().value, value);
  }
  actions.get("移动数据同步")("notes");
  actions.get("方向")("pull");
  await click("保存规则");
  assert(!state().ready);
  assert.equal(state().network, "notes");
  plugin.onunload();
});
// Use the packaged request path, not a replacement Center.connect: the network
// can change between preview, a token refresh and the next list or body call.
async function networkDialog(network, type, ready = true) {
  const { fake, Drive, Http, utf8 } = require("./fake.cjs");
  const ui = await connected(false, true);
  const { plugin, host, storage, nav, actions } = ui;
  plugin.active.close();
  actions.clear();
  const state = () => storage.get(uploadSlot);
  Object.assign(state(), { ready, network, attachments: true });
  nav.connection = { type, effectiveType: "4g" };
  const api = fake();
  const session = {
    ...JSON.parse(ui.secret()),
    owner: "11",
    access: "fake-access",
    secret: "fake-secret",
    refresh: "refresh",
    expires: Date.now() + 600000,
  };
  plugin.app.secretStorage.setSecret("", JSON.stringify(session));
  const drive = new Drive(new Http(api.send, () => {}), session);
  await drive.initialize("demo");
  await drive.channel(ui.id, true);
  api.calls.length = api.uploads.length = 0;
  host.requestUrl = (req) => api.send(req);
  await plugin.app.vault.createBinary("note.MD", utf8("short").buffer);
  await plugin.app.vault.createBinary("tiny.png", utf8("a").buffer);
  plugin.center();
  await plugin.active?.ready;
  return { ...ui, state, api };
}
test("mobile network: Wi-Fi only refuses manual scans on cellular and unknown transport, not local settings", async () => {
  for (const type of ["cellular", undefined]) {
    const { click, plugin, actions, display, api, state, nav } =
      await networkDialog("wifi", type);
    if (!type) delete nav.connection;
    const before = JSON.stringify(state());
    await click("查看同步差异");
    assert.equal(api.calls.length, 0);
    assert(!actions.has("确认同步"));
    assert.match(display.join(" "), /Wi-Fi/);
    assert.equal(JSON.stringify(state()), before);
    plugin.active.home();
    await click("同步设置");
    assert(actions.has("移动数据同步"));
    plugin.onunload();
  }
});
test("mobile network: first attachment approval cannot be granted from a notes-only preview", async () => {
  const { click, actions, display, plugin, state, api } = await networkDialog(
    "notes",
    "cellular",
    false,
  );
  await click("查看同步差异");
  assert.match(display.join(" "), /Wi-Fi/);
  assert(!actions.has("确认同步") && !actions.has("确认规则"));
  assert(state().attachments && !state().ready);
  assert.equal(api.uploads.length, 0);
  plugin.onunload();
});
test("mobile network: notes-only manual sync defers even tiny attachments without disabling them", async () => {
  const { click, display, plugin, nav, state, api } = await networkDialog(
    "notes",
    "cellular",
  );
  await click("查看同步差异");
  assert.match(display.join(" "), /上传 · note\.MD/);
  assert.match(display.join(" "), /待 Wi-Fi 比对：1 项/);
  assert.match(display.join(" "), /排除或超限 0/);
  assert.doesNotMatch(display.join(" "), /上传 · tiny\.png/);
  await click("确认同步");
  assert.equal(state().base.length, 1, display.join(" "));
  assert.equal(state().base[0][0], "note.MD");
  assert.match(state().last, /待 Wi-Fi 比对 1/);
  assert.equal(state().network, "notes");
  assert(state().ready && state().attachments);
  assert(!api.uploads.some((path) => path.endsWith("tiny.png")));
  nav.connection.type = "wifi";
  await click("查看同步差异");
  assert.match(display.join(" "), /上传 · tiny\.png/);
  await click("确认同步");
  assert.equal(state().base.length, 2, display.join(" "));
  assert.equal(
    api.uploads.filter((path) => path.endsWith("tiny.png")).length,
    1,
  );
  plugin.onunload();
});
for (const mode of ["notes", "wifi"])
  test(
    "mobile network: a Wi-Fi preview cannot be confirmed after switching to cellular: " +
      mode,
    async () => {
      const { click, display, plugin, nav, state, api } = await networkDialog(
        mode,
        "wifi",
      );
      await click("查看同步差异");
      assert.match(display.join(" "), /上传 · tiny\.png/);
      const before = JSON.stringify(state());
      const count = api.calls.length;
      nav.connection.type = "cellular";
      await click("确认同步");
      assert.equal(api.calls.length, count);
      assert.equal(JSON.stringify(state()), before);
      assert.match(display.join(" "), /Wi-Fi|网络/);
      plugin.onunload();
    },
  );
test("mobile manual: reject stale settings before reading the new configuration", async () => {
  const { click, plugin, state, display, api } = await networkDialog(
    "wifi",
    "wifi",
  );
  await click("查看同步差异");
  const before = JSON.stringify(state());
  const calls = api.calls.length;
  let reads = 0;
  plugin.app.vault.adapter.read = async () => {
    reads++;
    return "[]";
  };
  plugin.app.vault.configDir = "NewSettings";
  await click("确认同步");
  assert.equal(reads, 0);
  assert.equal(api.calls.length, calls);
  assert.equal(JSON.stringify(state()), before);
  assert.match(display.join(" "), /配置目录/);
  plugin.onunload();
});
test("mobile manual: configuration changes during precreate stop before body transfer", async () => {
  const { click, plugin, api, state, display } = await networkDialog(
    "wifi",
    "wifi",
  );
  await click("查看同步差异");
  const before = JSON.stringify(state().base);
  const send = api.send;
  let cut;
  api.send = async (req) => {
    const result = await send(req);
    if (
      cut === undefined &&
      new URL(req.url).searchParams.get("method") === "precreate"
    ) {
      cut = api.calls.length;
      plugin.app.vault.configDir = "PersonalSettings";
    }
    return result;
  };
  await click("确认同步");
  assert.ok(cut);
  assert.equal(api.calls.length, cut);
  assert.equal(JSON.stringify(state().base), before);
  assert.match(display.join(" "), /配置目录/);
  plugin.onunload();
});
test("mobile network: mixed upload interrupted before commit survives a cellular note download without duplicate uploads", async () => {
  const { click, plugin, nav, state, api, id, display } = await networkDialog(
    "notes",
    "wifi",
  );
  const { Drive, Http, uuid, scan, apply, bind, vault } = require("./fake.cjs");
  const send = api.send;
  let interruptedAt;
  api.send = async (req) => {
    const result = await send(req);
    const url = new URL(req.url);
    if (
      !interruptedAt &&
      url.pathname === "/download" &&
      url.searchParams.get("path")?.endsWith("/tiny.png")
    ) {
      interruptedAt = api.calls.length;
      nav.connection.type = "cellular";
    }
    return result;
  };
  const sync = async () => {
    await click("查看同步差异");
    await click("确认同步");
  };
  await sync();
  assert.equal(api.calls.length, interruptedAt, display.join(" "));
  const ticket = state().pending;
  assert(ticket && state().drafts[0].rev === ticket.rev);
  const peer = uuid();
  const drive = new Drive(new Http(send, () => {}), {
    id: peer,
    root: api.root,
    access: "fake-access",
    name: "pc",
  });
  const local = vault({ "incoming.md": "from PC" });
  const plan = await scan(
    local,
    await drive.channel(id),
    bind(id, peer, "demo"),
    () => {},
  );
  await apply(plan, () => {});
  const uploads = api.uploads.length;
  await sync();
  assert(plugin.app.vault.getFileByPath("incoming.md"), display.join(" "));
  assert.equal(api.uploads.length, uploads);
  assert.deepEqual(state().pending, ticket);
  assert.equal(state().drafts[0].retired, 0);
  nav.connection.type = "wifi";
  await sync();
  assert.equal(state().pending, undefined);
  assert.equal(state().drafts.length, 0);
  assert.equal(state().base.length, 3);
  assert.equal(
    api.uploads.length,
    uploads + 1,
    "only the previously missing index is uploaded",
  );
  plugin.onunload();
});
test("mobile network: attachment cloud history cannot bypass the policy; local history remains available", async () => {
  const { click, plugin, display, api, actions } = await networkDialog(
    "notes",
    "cellular",
  );
  const open = () => {
    actions.clear();
    plugin.active.fileMenu("tiny.png");
  };
  open();
  if (actions.has("查看云端版本")) await click("查看云端版本");
  assert.equal(api.calls.length, 0);
  open();
  await click("查看本机版本");
  assert(display.includes("没有本机历史。"));
  assert.equal(api.calls.length, 0);
  plugin.onunload();
});
test("mobile network: cloud cleanup cannot fetch attachment bodies on a restricted link", async () => {
  for (const mode of ["notes", "wifi"]) {
    const { click, plugin, api, display, actions } = await networkDialog(
      mode,
      "cellular",
    );
    await click("历史管理");
    assert(actions.has("查看过期版本"));
    await click("查看过期版本");
    assert.match(display.join(" "), /Wi-Fi/);
    assert.equal(api.calls.length, 0);
    plugin.onunload();
  }
});
test("mobile network: completed token rotation survives loss of Wi-Fi without issuing the next request", async () => {
  const { click, plugin, secret, api, nav, actions } = await networkDialog(
    "wifi",
    "wifi",
  );
  plugin.app.secretStorage.setSecret(
    "",
    JSON.stringify({ ...JSON.parse(secret()), expires: 1 }),
  );
  const send = api.send;
  api.send = async (req) => {
    const result = await send(req);
    if (new URL(req.url).pathname.endsWith("/token")) {
      result.json.refresh_token = "rotated";
      nav.connection.type = "cellular";
    }
    return result;
  };
  await click("查看同步差异");
  assert.equal(JSON.parse(secret()).refresh, "rotated");
  assert.equal(api.calls.length, 1);
  assert(!actions.has("确认同步"));
  plugin.onunload();
});
test("desktop archive: choice and recovery require desktop; existing sync never opts into upload", async () => {
  for (const mobile of [false, true]) {
    const { actions, storage, plugin, host } = await connected(false, mobile);
    const reset = () => {
      actions.clear();
      plugin.active.home();
    };
    for (const mode of ["both", "push", "pull"]) {
      storage.get(uploadSlot).mode = mode;
      reset();
      assert(actions.has("查看同步差异") && actions.has("同步设置"));
      assert.equal(actions.has("找回存档"), !mobile);
      for (const name of [
        "电脑存档",
        "选择上传模式",
        "选择同步模式",
        "创建远程库",
        "加入远程库",
        "立即上传",
        "确认上传",
      ])
        assert(!actions.has(name));
    }
    storage.delete(uploadSlot);
    reset();
    assert.equal(actions.has("找回存档"), !mobile);
    assert.equal(actions.has("选择上传模式"), !mobile);
    assert.equal(actions.has("选择同步模式"), !mobile);
    assert.equal(actions.has("创建远程库"), mobile);
    assert.equal(actions.has("加入远程库"), mobile);
    host.Platform.isDesktopApp = false;
    reset();
    assert(!actions.has("找回存档") && !actions.has("选择上传模式"));
    plugin.onunload();
  }
});
function modeHome(ui) {
  const { actions, primary } = ui;
  assert(actions.has("选择同步模式") && actions.has("选择上传模式"));
  assert.equal(primary.has("选择同步模式"), primary.has("选择上传模式"));
  assert(!actions.has("创建远程库") && !actions.has("加入远程库"));
}
async function unboundDesktop() {
  const ui = await connected();
  const { fake, Drive, Http } = require("./fake.cjs");
  const api = fake();
  const drive = new Drive(new Http(api.send, () => {}), {
    id: ui.id,
    root: api.root,
    access: "fake-access",
    name: "test",
  });
  ui.storage.delete(uploadSlot);
  ui.actions.clear();
  ui.plugin.active.home();
  let connects = 0;
  ui.plugin.active.connect = async () => {
    connects++;
    return drive;
  };
  return { ...ui, drive, api, connects: () => connects };
}
test("desktop mode picker: both paths are local until confirmation; returning preserves the choice screen", async () => {
  const ui = await unboundDesktop();
  const { click, actions, storage, secret, plugin, connects, api } = ui;
  const before = structuredClone(storage),
    auth = secret();
  const writes = [];
  plugin.app.saveLocalStorage = (...args) => writes.push(args);
  modeHome(ui);
  await click("选择同步模式");
  assert(actions.has("创建远程库") && actions.has("加入远程库"));
  assert(!actions.has("选择上传模式") && !actions.has("确认启用上传"));
  await click("返回首页");
  modeHome(ui);
  await click("选择上传模式");
  assert(actions.has("确认启用上传") && !actions.has("创建远程库"));
  await click("返回首页");
  modeHome(ui);
  await click("选择同步模式");
  await click("创建远程库");
  assert(actions.has("确认创建"));
  await click("返回首页");
  modeHome(ui);
  assert.deepEqual(writes, []);
  assert.deepEqual(storage, before);
  assert.equal(secret(), auth);
  assert.equal(connects(), 0);
  assert.equal(api.calls.length, 0);
  plugin.onunload();
});
for (const label of ["选择上传模式", "选择同步模式"])
  test(
    "desktop mode picker: stale entry cannot adopt a newer binding: " + label,
    async () => {
      const { bind, uuid } = require("./fake.cjs");
      const { id, storage, actions, click, plugin, connects, display } =
        await unboundDesktop();
      const replacement = bind(uuid(), id, "new");
      storage.set(uploadSlot, replacement);
      await click(label);
      assert(!actions.has("确认启用上传") && !actions.has("创建远程库"));
      assert.match(display.join(" "), /变化/);
      assert.equal(storage.get(uploadSlot), replacement);
      assert.equal(connects(), 0);
      plugin.onunload();
    },
  );
for (const create of [true, false])
  for (const changed of [false, true])
    test(
      "desktop mode picker: " +
        (create ? "create" : "join") +
        (changed
          ? " must not overwrite a concurrent binding"
          : " binds only on confirmation, auto off"),
      async () => {
        const { bind, uuid, Drive, Http } = require("./fake.cjs");
        const { id, storage, actions, click, plugin, drive, display, api } =
          await unboundDesktop();
        const remoteId = create ? id : uuid();
        if (!create) {
          const peer = new Drive(new Http(api.send, () => {}), {
            id: remoteId,
            root: api.root,
            access: "fake-access",
            name: "peer",
          });
          await peer.initialize("demo");
          await peer.channel(remoteId, true);
          api.calls.length = 0;
        }
        await click("选择同步模式");
        await click(create ? "创建远程库" : "加入远程库");
        if (!create) await click("核对远程库");
        assert(!storage.get(uploadSlot));
        const replacement = bind(uuid(), id, "new");
        const identity = drive.identity.bind(drive);
        if (changed)
          drive.identity = async (...args) => {
            const name = await identity(...args);
            storage.set(uploadSlot, replacement);
            return name;
          };
        await click(create ? "确认创建" : "确认加入");
        if (!create) assert(api.calls.every((r) => r.method === "GET"));
        if (changed) {
          assert.equal(storage.get(uploadSlot), replacement);
          assert(!actions.has("查看同步差异"));
        } else {
          assert.deepEqual(
            structuredClone(storage.get(uploadSlot)),
            bind(remoteId, id, "demo"),
            display.join(" "),
          );
          assert(actions.has("查看同步差异") && actions.has("同步设置"));
          assert(!actions.has("选择上传模式") && !actions.has("选择同步模式"));
        }
        plugin.onunload();
      },
    );
async function desktopArchive(kit) {
  const { fake, Drive, Http, utf8, uploadId } = require("./fake.cjs");
  const ui = await connected(false, false, kit),
    { plugin, id, storage, actions, click } = ui;
  const api = fake();
  api.allowArchive = true;
  const drive = new Drive(new Http(api.send, () => {}), {
    id,
    root: api.root,
    access: "fake-access",
    name: "test",
  });
  const v = plugin.app.vault;
  v.dirs.add("Private");
  v.dirs.add("Empty");
  for (const path of ["Note.md", "Private/draft.md", "picture.png"])
    await v.createBinary(path, utf8("test").buffer);
  const modal = plugin.active;
  let connects = 0;
  modal.connect = async () => {
    connects++;
    return drive;
  };
  storage.delete(uploadSlot);
  actions.clear();
  modal.home();
  await click("选择上传模式");
  assert(!storage.get(uploadSlot));
  await click("确认启用上传");
  assert.equal(connects, 0);
  assert.equal(api.calls.length, 0);
  const current = () => storage.get(uploadSlot);
  // Bindings saved in the VM have their own prototype.
  assert.deepEqual(structuredClone(current()), {
    v: 2,
    purpose: "upload",
    id: await uploadId(id),
    device: id,
    name: "demo",
    last: "",
  });
  assert(actions.has("立即上传") && actions.has("找回存档"));
  for (const label of [
    "查看同步差异",
    "同步设置",
    "选择同步模式",
    "选择上传模式",
    "创建远程库",
    "加入远程库",
    "电脑存档",
    "确认同步",
  ])
    assert(!actions.has(label));
  const review = async () => {
    await click("立即上传");
    await click("核对云端");
  };
  const publish = async () => {
    await review();
    await click("确认上传");
    assert.match(ui.display.join(" "), /上传完成/);
    assert.match(current().last, /^[a-f0-9]{64}$/);
  };
  return {
    ...ui,
    current,
    v,
    api,
    modal,
    drive,
    review,
    publish,
    connects: () => connects,
  };
}
if (process.env.QINGZHU_UPGRADE_REPLAY === "1")
  for (const oldVersion of [
    "0.8.35",
    "0.8.38",
    "0.8.39",
    "0.8.40",
    "0.8.41",
    "0.8.42",
  ])
    test(
      oldVersion +
        ": keep the desktop upload archive and latest point through upgrade and rollback",
      async () => {
        const { packaged } = require("./fake.cjs");
        const previous = packaged(oldVersion);
        const old = await desktopArchive(previous);
        await old.publish();
        const before = structuredClone(old.current());
        const original = old.secret();
        old.plugin.onunload();
        const open = async (kit) => {
          const ui = launch({ kit });
          ui.host.desktopRequire = old.host.desktopRequire;
          ui.plugin.app = old.plugin.app;
          old.v.adapter.read = async () => JSON.stringify([kit.manifest.id]);
          ui.plugin.center();
          await ui.plugin.active.ready;
          assert(ui.actions.has("立即上传"), ui.display.join(" "));
          assert(!ui.actions.has("查看同步差异"));
          assert.equal(old.secret(), original);
          ui.plugin.active.connect = async () => old.drive;
          return ui;
        };
        old.api.calls.length = 0;
        const next = await open(packaged(manifest.version));
        assert.deepEqual(structuredClone(old.current()), before);
        assert.equal(old.api.calls.length, 0);
        await old.v.process(
          old.v.getFileByPath("Note.md"),
          () => "after upgrade",
        );
        for (const step of ["立即上传", "核对云端", "确认上传"])
          await next.actions.get(step)();
        assert.match(next.display.join(" "), /上传完成/);
        const saved = structuredClone(old.current());
        assert.notEqual(saved.last, before.last);
        assert.deepEqual(saved, { ...before, last: saved.last });
        next.plugin.onunload();
        const rollback = await open(previous);
        assert.deepEqual(structuredClone(old.current()), saved);
        await rollback.actions.get("找回存档")();
        await rollback.actions.get("查看恢复点")();
        for (const point of [before, saved])
          assert(rollback.display.join(" ").includes(point.last.slice(0, 12)));
        rollback.plugin.onunload();
      },
    );
test("desktop archive: fresh unbound client can find and read a rolled upload using only the cloud", async () => {
  const { Drive, Http, utf8 } = require("./fake.cjs");
  const source = await desktopArchive();
  const { api } = source;
  const ids = [];
  for (let i = 0; i < 12; i++) {
    await source.v.process(
      source.v.getFileByPath("Note.md"),
      () => "draft-" + i,
    );
    await source.publish();
    ids.push(source.current().last.slice(0, 12));
  }
  source.plugin.onunload();
  const { id, plugin, actions, display, storage, journal, click } =
    await connected();
  assert.notEqual(source.id, id);
  storage.delete(uploadSlot);
  actions.clear();
  plugin.active.home();
  const v = plugin.app.vault;
  await v.createBinary("Note.md", utf8("local").buffer);
  const before = structuredClone(storage);
  assert.equal(journal.size, 0);
  api.calls.length = 0;
  plugin.active.connect = async () =>
    new Drive(new Http(api.send, () => {}), {
      id,
      root: api.root,
      access: "fake-access",
      name: "test",
    });
  await click("找回存档");
  await click("查看恢复点");
  const labels = display.join(" ");
  for (const [i, prefix] of ids.entries())
    assert.equal(labels.includes(prefix), i >= 2);
  await click("查看摘要");
  assert.match(display.join(" "), /当前 · demo/);
  assert.equal(v.entries.size, 1);
  await click("确认还原到新目录");
  assert.equal(v.entries.size, 4, display.join(" "));
  const restored = v.getFiles().find((f) => f.path.endsWith("/Note.md"));
  assert(restored.path.startsWith(".qingzhu-recovered-v1-" + ids.at(-1)));
  assert.equal(new TextDecoder().decode(restored.data), "draft-11");
  assert.equal(
    new TextDecoder().decode(v.getFileByPath("Note.md").data),
    "local",
  );
  assert(api.calls.length && api.calls.every((r) => r.method === "GET"));
  assert.deepEqual(structuredClone(storage), before);
  assert.equal(journal.size, 0);
  assert(!actions.has("立即上传") && !actions.has("查看同步差异"));
  plugin.onunload();
});
test("desktop archive: unbound recovery rejects a changed local or remote account after preview", async () => {
  const { utf8 } = require("./fake.cjs");
  const source = await desktopArchive();
  const { api } = source;
  await source.publish();
  source.plugin.onunload();
  const { plugin, host, storage, journal, click, actions, display, secret } =
    await connected();
  storage.delete(uploadSlot);
  const session = {
    ...JSON.parse(secret()),
    owner: "11",
    access: "fake-access",
    expires: Date.now() + 600000,
  };
  const v = plugin.app.vault;
  await v.createBinary("Note.md", utf8("local").buffer);
  const before = structuredClone(storage);
  plugin.app.secretStorage.getSecret = () => JSON.stringify(session);
  api.calls.length = 0;
  let changed = false;
  host.requestUrl = async (req) => {
    const response = await api.send(req);
    if (changed && new URL(req.url).searchParams.get("method") === "uinfo")
      return { status: 200, json: { uk: 22 } };
    return response;
  };
  for (const scenario of ["local", "remote", "original"]) {
    actions.clear();
    plugin.active.home();
    await click("找回存档");
    await click("查看恢复点");
    await click("查看摘要");
    const prior = api.calls.length;
    if (scenario === "local") session.owner = "22";
    changed = scenario === "remote";
    await click("确认还原到新目录");
    assert.deepEqual(structuredClone(storage), before);
    assert.equal(journal.size, 0);
    assert.equal(
      new TextDecoder().decode(v.getFileByPath("Note.md").data),
      "local",
    );
    if (scenario === "original") break;
    if (changed) {
      assert.match(display.join(" "), /百度账号已变化/);
      assert.equal(api.calls.length, prior + 1);
      assert.equal(
        new URL(api.calls.at(-1).url).searchParams.get("method"),
        "uinfo",
      );
    } else {
      assert.match(display.join(" "), /连接、用途或平台已变化/);
      assert.equal(api.calls.length, prior);
    }
    assert.equal(v.entries.size, 1);
    assert.equal(v.dirs.size, 0);
    session.owner = "11";
    changed = false;
  }
  assert.match(display.join(" "), /已还原到库内隐藏目录/);
  assert.equal(v.entries.size, 4);
  const copy = v.getFiles().find((f) => f.path.endsWith("/Note.md"));
  assert.equal(new TextDecoder().decode(copy.data), "test");
  assert(api.calls.length && api.calls.every((req) => req.method === "GET"));
  plugin.onunload();
});
test("desktop archive: lost reply during cleanup resumes via guarded journal without uploading edits", async () => {
  const {
    publish,
    v,
    review,
    modal,
    journal,
    actions,
    display,
    click,
    current,
    drive,
    api,
    plugin,
  } = await desktopArchive();
  const note = v.getFileByPath("Note.md");
  for (let i = 0; i < 10; i++) {
    await v.process(note, () => String(i));
    await publish();
  }
  const open = drive.archive.bind(drive);
  let interrupted = false;
  drive.archive = async (...args) => {
    const s = await open(...args);
    const retire = s.retire;
    if (retire)
      s.retire = async (...args) => {
        await retire(...args);
        if (args[0] === "block" && !interrupted) {
          interrupted = true;
          throw Error("lost reply");
        }
      };
    return s;
  };
  await v.process(note, () => "11");
  await review();
  assert.match(display.join(" "), /百度网盘当前可用/);
  assert.match(display.join(" "), /最早版本/);
  await click("确认上传");
  assert(interrupted);
  const logKey = current().id;
  assert(journal.get(logKey)?.head);
  const prior = api.uploads.length;
  await v.process(note, () => "edited after failure");
  modal.home();
  await review();
  assert(!actions.has("确认上传"));
  await click("核验并继续清理");
  assert.match(display.join(" "), /本轮未上传/);
  assert(!journal.has(logKey));
  assert.equal(api.uploads.length, prior);
  assert.equal([...api.nodes.values()].filter((n) => !n.isdir).length, 30);
  await publish();
  assert.equal([...api.nodes.values()].filter((n) => !n.isdir).length, 30);
  plugin.onunload();
});
test("desktop archive: explicit review, upload and restore isolated from sync", async () => {
  const { click, actions, display, plugin, current, v, api, connects } =
    await desktopArchive();
  const before = structuredClone(current());
  assert.match(display.join(" "), /未加密/);
  await click("立即上传");
  assert.equal(connects(), 0);
  assert.equal(api.calls.length, 0);
  assert.match(display.join(" "), /3 个文件.*12 B/);
  assert(!actions.has("确认上传"));
  assert(!actions.has("确认同步"));
  await click("核对云端");
  assert(
    api.calls.length > 0 && api.calls.every((req) => req.method === "GET"),
  );
  assert(!api.nodes.has(api.root + "/archives-v1"));
  assert.deepEqual(structuredClone(current()), before);
  await click("确认上传");
  assert.match(display.join(" "), /上传完成/);
  assert.match(current().last, /^[a-f0-9]{64}$/);
  assert.deepEqual(structuredClone(current()), {
    ...before,
    last: current().last,
  });
  assert(api.uploads.length > 0);
  assert(
    api.uploads.every((p) =>
      p.startsWith(api.root + "/archives-v1/" + current().id + "/"),
    ),
  );
  assert(!api.nodes.has(api.root + "/vaults"));
  const saved = structuredClone(current());
  const original = v.getFileByPath("Note.md");
  await v.process(original, () => "local edit");
  api.calls.length = 0;
  await click("查看云端存档");
  assert(!actions.has("确认还原到新目录"));
  await click("查看摘要");
  assert.match(display.join(" "), /3 个文件.*12 B/);
  assert.equal(v.entries.size, 3);
  assert.equal(v.dirs.size, 2);
  await click("确认还原到新目录");
  assert.match(display.join(" "), /已还原/);
  assert(api.calls.every((req) => req.method === "GET"));
  assert.equal(v.entries.size, 6);
  const dir = ".qingzhu-recovered-v1-" + saved.last.slice(0, 24);
  for (const file of ["Note.md", "Private/draft.md", "picture.png"])
    assert.equal(
      new TextDecoder().decode(v.getFileByPath(dir + "/" + file).data),
      "test",
    );
  assert(v.dirs.has(dir + "/Empty"));
  await click("查看云端存档");
  await click("查看摘要");
  await click("确认还原到新目录");
  assert.match(display.join(" "), /已存在|占用/);
  assert.match(display.join(" "), /本次未写入/);
  assert.doesNotMatch(display.join(" "), /还原中断|可能不完整/);
  assert.equal(v.entries.size, 6);
  assert.equal(new TextDecoder().decode(original.data), "local edit");
  assert.deepEqual(structuredClone(current()), saved);
  plugin.onunload();
});
for (const missing of [false, true])
  test(
    "desktop archive: missing or malformed history cannot promote old point, missing=" +
      missing,
    async () => {
      const {
        v,
        api,
        current,
        click,
        display,
        actions,
        plugin,
        publish,
        modal,
        review,
      } = await desktopArchive();
      await publish();
      const prefix = api.root + "/archives-v1/" + current().id + "/roots/";
      if (missing) {
        await v.process(v.getFileByPath("Note.md"), () => "newer");
        await publish();
        assert(api.nodes.delete(prefix + current().last + ".json"));
      } else api.add(prefix + "0".repeat(64) + ".json", new ArrayBuffer(0));
      const uploads = api.uploads.length;
      await click("查看云端存档");
      assert.match(display.join(" "), /无法确认最新版本/);
      assert(actions.has("查看摘要"));
      await click("查看摘要");
      assert(actions.has("确认还原到新目录"));
      modal.home();
      await review();
      assert(!actions.has("确认上传"));
      assert.equal(api.uploads.length, uploads);
      plugin.onunload();
    },
  );
test("desktop archive: source edited during final put is not reported as current", async () => {
  const { v, drive, current, click, display, plugin, review } =
    await desktopArchive();
  await review();
  const open = drive.archive.bind(drive);
  drive.archive = async (...args) => {
    const store = await open(...args);
    const put = store.put;
    store.put = async (...args) => {
      if (args[0] === "root")
        await v.process(v.getFileByPath("Note.md"), () => "edit");
      return put(...args);
    };
    return store;
  };
  await click("确认上传");
  assert.match(current().last, /^[a-f0-9]{64}$/);
  assert.match(display.join(" "), /最新修改可能未保存/);
  assert.doesNotMatch(display.join(" "), /上传完成/);
  plugin.onunload();
});
test("desktop archive: stopping upload explicitly returns to unbound without changing the remote", async () => {
  const ui = await desktopArchive();
  const { click, actions, publish, api, current, plugin, secret } = ui;
  await publish();
  const saved = structuredClone(current()),
    auth = secret(),
    calls = api.calls.length;
  await click("切换模式");
  assert.deepEqual(structuredClone(current()), saved);
  assert(!actions.has("创建远程库"));
  await click("确认停用上传");
  assert.equal(current(), null);
  assert.equal(secret(), auth);
  assert.equal(api.calls.length, calls);
  modeHome(ui);
  assert(actions.has("找回存档") && !actions.has("立即上传"));
  plugin.onunload();
});
test("desktop archive: identical saves reuse the existing version; a deletion needs fresh consent", async () => {
  const { click, actions, display, publish, review, api, current, v, plugin } =
    await desktopArchive();
  await publish();
  const previous = current().last;
  const keys = [...api.nodes.keys()];
  api.uploads.length = 0;
  await publish();
  assert.equal(current().last, previous);
  assert.equal(api.uploads.length, 0);
  assert.deepEqual([...api.nodes.keys()], keys);
  await v.trash(v.getFileByPath("picture.png"));
  await review();
  assert.match(display.join(" "), /picture\.png/);
  assert(!actions.has("确认上传"));
  await click("已核对变动");
  assert(actions.has("确认上传"));
  await click("返回首页");
  assert.equal(current().last, previous);
  await review();
  assert(!actions.has("确认上传"));
  assert.equal(api.uploads.length, 0);
  await click("已核对变动");
  await click("确认上传");
  assert.match(display.join(" "), /上传完成/);
  assert.notEqual(current().last, previous);
  for (const key of keys) assert(api.nodes.has(key));
  assert.equal(
    [...api.nodes.keys()].filter((p) => p.includes("/roots/")).length,
    2,
  );
  assert(!v.getFileByPath("picture.png"));
  assert(
    !api.calls.some(
      (req) => new URL(req.url).searchParams.get("method") === "filemanager",
    ),
  );
  plugin.onunload();
});
for (const step of ["确认停用上传", "确认上传"])
  test(
    "desktop archive: a stale action cannot change a new sync binding: " + step,
    async () => {
      const { click, review, storage, plugin, id, api, display } =
        await desktopArchive();
      if (step === "确认上传") await review();
      else await click("切换模式");
      const { bind, uuid } = require("./fake.cjs");
      const replacement = bind(uuid(), id, "new synchronization");
      const before = structuredClone(replacement);
      storage.set(uploadSlot, replacement);
      const calls = api.calls.length;
      await click(step);
      assert.match(display.join(" "), /变化/);
      assert.equal(api.calls.length, calls);
      assert.deepEqual(storage.get(uploadSlot), before);
      plugin.onunload();
    },
  );
test("desktop recovery: partial write warns, stays isolated and cannot be overwritten", async () => {
  const { click, publish, display, host, v, plugin, api, current } =
    await desktopArchive();
  await publish();
  const saved = structuredClone(current());
  const dir = ".qingzhu-recovered-v1-" + saved.last.slice(0, 24);
  const io = host.desktopRequire("fs").promises;
  const open = io.open;
  let closed = 0;
  io.open = async (...args) => {
    const handle = await open(...args);
    return {
      ...handle,
      async write(buffer, offset, length, position) {
        if (position) throw Error("synthetic write failure");
        return handle.write(buffer, offset, Math.min(length, 2), position);
      },
      async close() {
        closed++;
        await handle.close();
      },
    };
  };
  const restore = async () => {
    await click("查看云端存档");
    await click("查看摘要");
    await click("确认还原到新目录");
  };
  api.calls.length = 0;
  await restore();
  assert.equal(closed, 1);
  assert.match(display.join(" "), /还原中断.*可能不完整/);
  assert(display.join(" ").includes(dir));
  assert.doesNotMatch(display.join(" "), /已还原|synthetic write failure/);
  const fragments = () =>
    [...v.entries.values()].filter((f) => f.path.startsWith(dir + "/"));
  assert.equal(fragments().length, 1);
  const [fragment] = fragments();
  assert.equal(new TextDecoder().decode(fragment.data), "te");
  io.open = open;
  await click("立即上传");
  assert.match(display.join(" "), /3 个文件.*12 B/);
  await click("返回首页");
  await restore();
  assert.match(display.join(" "), /已存在.*本次未写入/);
  assert.equal(fragments().length, 1);
  assert.equal(fragments()[0], fragment);
  assert.equal(new TextDecoder().decode(fragment.data), "te");
  assert.deepEqual(structuredClone(current()), saved);
  assert(api.calls.every((req) => req.method === "GET"));
  plugin.onunload();
});
test("desktop recovery refuses ambiguous platform and cannot fall back to overwriting writes", async () => {
  const { host, click, publish, display, v, plugin } = await desktopArchive();
  await publish();
  await click("查看云端存档");
  await click("查看摘要");
  host.Platform.isMobile = true;
  await click("确认还原到新目录");
  assert.match(display.join(" "), /变化/);
  assert.equal(v.entries.size, 3);
  plugin.onunload();
});
test("desktop recovery: reject preview when the filter has unapplied edits", async () => {
  const { click, actions, display, v, plugin, publish } =
    await desktopArchive();
  await publish();
  await click("查看云端存档");
  await click("查看摘要");
  await click("选择部分恢复");
  await click("选中此项");
  actions.get("筛选路径")("Private/");
  await click("预览选中内容");
  assert.match(display.join(" "), /请先点击筛选/);
  assert(!actions.has("确认恢复所选"));
  assert.equal(v.entries.size, 3);
  plugin.onunload();
});
test("desktop archive: manual recovery of just one nested note never replaces an original", async () => {
  const { click, actions, display, v, plugin, publish, current, api } =
    await desktopArchive();
  await publish();
  const saved = structuredClone(current());
  await v.process(v.getFileByPath("Private/draft.md"), () => "newer");
  api.calls.length = 0;
  await click("查看云端存档");
  await click("查看摘要");
  await click("选择部分恢复");
  actions.get("筛选路径")("Private/draft.md");
  await click("筛选");
  await click("选中此项");
  await click("预览选中内容");
  assert.match(display.join(" "), /Private\/draft\.md/);
  assert.match(display.join(" "), /1 个文件.*4 B.*同名 1/);
  assert.equal(v.entries.size, 3);
  await click("确认恢复所选");
  assert.equal(v.entries.size, 4, display.join(" "));
  const f = [...v.entries.values()].find((f) =>
    f.path.endsWith("/Private/draft.md"),
  );
  assert(f && f.path.startsWith(".qingzhu-recovered-v1-part-"));
  assert.equal(new TextDecoder().decode(f.data), "test");
  assert.equal(
    new TextDecoder().decode(v.getFileByPath("Private/draft.md").data),
    "newer",
  );
  assert(api.calls.every((req) => req.method === "GET"));
  assert.deepEqual(structuredClone(current()), saved);
  plugin.onunload();
});
test("desktop archive: only oversized files and empty remote list never write", async () => {
  const { click, actions, display, v, api, plugin } = await desktopArchive();
  delete v.adapter.getBasePath;
  for (const file of v.getFiles()) file.stat.size = 100 * 1024 * 1024 + 1;
  await click("立即上传");
  assert(!actions.has("确认上传") && !actions.has("核对云端"));
  assert(!actions.has("仅本次跳过超限文件"));
  assert.match(display.join(" "), /100(?:\.0)? MiB/);
  assert.equal(api.calls.length, 0);
  await click("返回首页");
  await click("查看云端存档");
  assert(!actions.has("查看摘要") && !actions.has("确认还原到新目录"));
  assert(
    api.calls.length > 0 && api.calls.every((req) => req.method === "GET"),
  );
  assert(!api.nodes.has(api.root + "/archives-v1"));
  plugin.onunload();
});
async function desktopArchiveOversize(count = 1) {
  const ui = await desktopArchive();
  const { v, current, plugin, api, connects } = ui;
  delete v.adapter.getBasePath;
  const before = structuredClone(current());
  const reads = [],
    writes = [];
  const originalSave = plugin.app.saveLocalStorage;
  plugin.app.saveLocalStorage = (key, data) => {
    writes.push(key);
    originalSave(key, data);
  };
  const read = v.readBinary,
    readPath = v.adapter.readBinary;
  v.readBinary = async (f) => {
    reads.push(f.path);
    return read(f);
  };
  v.adapter.readBinary = async (path) => {
    reads.push(path);
    return readPath(path);
  };
  v.dirs.add("资料");
  for (let i = 0; i < count; i++) {
    const f = await v.createBinary(
      "资料/影片 " + i + ".mp4",
      new ArrayBuffer(4),
    );
    f.stat.size = 137 * 1024 * 1024;
  }
  const unchanged = () => {
    assert.deepEqual(writes, []);
    assert.deepEqual(structuredClone(current()), before);
  };
  const localOnly = () => {
    unchanged();
    assert.deepEqual(reads, []);
    assert.equal(connects(), 0);
    assert.deepEqual(api.calls, []);
    assert(!api.nodes.has(api.root + "/archives-v1"));
  };
  return { ...ui, reads, unchanged, localOnly };
}
for (const count of [1, 100, 101])
  test(
    "desktop archive: oversize list blocks every upload without reading bodies: " +
      count,
    async () => {
      const { click, actions, display, plugin, localOnly } =
        await desktopArchiveOversize(count);
      await click("立即上传");
      assert(
        !actions.has("仅本次跳过超限文件") &&
          !actions.has("确认上传") &&
          !actions.has("核对云端"),
      );
      const text = display.join(" ");
      for (let i = 0; i < Math.min(count, 100); i++)
        assert(text.includes("资料/影片 " + i + ".mp4"), text);
      assert.match(text, /137(?:\.0)? MiB/);
      localOnly();
      plugin.onunload();
    },
  );
test("desktop archive: collision mixed with oversized files blocks without writing", async () => {
  const { click, actions, v, plugin, localOnly } =
    await desktopArchiveOversize();
  await v.createBinary("note.md", new ArrayBuffer(4));
  await click("立即上传");
  assert(
    !actions.has("仅本次跳过超限文件") &&
      !actions.has("核对云端") &&
      !actions.has("确认上传"),
  );
  localOnly();
  plugin.onunload();
});
for (const change of ["rename", "now oversized"])
  for (const step of ["核对云端", "确认上传"])
    test(
      "desktop archive: reject stale local preview: " +
        change +
        " before " +
        step,
      async () => {
        const { click, v, api, display, plugin, current } =
          await desktopArchive();
        const before = structuredClone(current());
        await click("立即上传");
        if (step === "确认上传") await click("核对云端");
        const file = v.getFileByPath("picture.png");
        if (change === "rename") await v.rename(file, "renamed.png");
        else file.stat.size = 137 * 1024 * 1024;
        const reads = [],
          read = v.readBinary;
        v.readBinary = async (f) => {
          reads.push(f.path);
          return read(f);
        };
        await click(step);
        assert.match(display.join(" "), /变化|重新预检|不一致/);
        assert.deepEqual(reads, []);
        assert(api.calls.every((req) => req.method === "GET"));
        assert(!api.nodes.has(api.root + "/archives-v1"));
        assert.deepEqual(structuredClone(current()), before);
        plugin.onunload();
      },
    );
test("desktop archive: an attachment exceeding the limit mid-upload invalidates the entire commit", async () => {
  const { click, v, plugin, api, drive, display, review, current } =
    await desktopArchive();
  const file = v.getFileByPath("picture.png");
  const open = drive.archive.bind(drive);
  drive.archive = async (...args) => {
    const store = await open(...args),
      put = store.put;
    store.put = async (...params) => {
      const result = await put(...params);
      file.stat.size = 137 * 1024 * 1024;
      return result;
    };
    return store;
  };
  await review();
  await click("确认上传");
  assert(api.uploads.length > 0);
  assert(!api.uploads.some((p) => p.includes("/roots/")));
  assert(!display.join(" ").includes("上传完成"));
  assert.equal(current().last, "");
  plugin.onunload();
});
for (const change of [
  "binding during list",
  "account before slice",
  "instance before create",
]) {
  test("desktop archive: each network request rechecks " + change, async () => {
    const {
      click,
      review,
      plugin,
      api,
      modal,
      host,
      storage,
      secret,
      display,
    } = await desktopArchive();
    const session = {
      ...JSON.parse(secret()),
      owner: "11",
      access: "fake-access",
      expires: Date.now() + 600000,
    };
    plugin.app.secretStorage.getSecret = () => JSON.stringify(session);
    // Exercise the bundled connection path rather than injecting a Drive.
    delete modal.connect;
    let interruptedAt;
    host.requestUrl = async (req) => {
      const q = new URL(req.url).searchParams;
      const res = await api.send(req);
      if (interruptedAt === undefined) {
        if (
          change === "binding during list" &&
          q.get("dir") === api.root + "/archives-v1"
        )
          storage.delete(uploadSlot);
        else if (
          change === "account before slice" &&
          q.get("method") === "precreate"
        )
          session.owner = "22";
        else if (
          change === "instance before create" &&
          q.get("method") === "upload"
        )
          storage.set(
            "baidu-vault-sync-instance-v1",
            require("./fake.cjs").uuid(),
          );
        else return res;
        interruptedAt = api.calls.length;
      }
      return res;
    };
    await modal.onOpen();
    await review();
    await click("确认上传");
    assert(interruptedAt, display.join(" "));
    assert.equal(api.calls.length, interruptedAt);
    assert.match(display.join(" "), /变化|不匹配|停止/);
    assert(!display.join(" ").includes("上传完成"));
    assert(![...api.nodes.values()].some((f) => f.data));
    plugin.onunload();
  });
}
for (const change of ["mkdir", "write", "second file"]) {
  test(
    "desktop archive: changed authority immediately before local " + change,
    async () => {
      const { click, publish, plugin, storage, v, display } =
        await desktopArchive();
      await publish();
      await click("查看云端存档");
      await click("查看摘要");
      const exists = v.adapter.exists;
      let attempts = 0;
      v.adapter.exists = async (path) => {
        const value = await exists(path);
        if (!path.startsWith(".qingzhu-recovered-v1-")) return value;
        if (change === "mkdir" || /\.(md|png)$/.test(path)) {
          attempts++;
          // Root directory: initial check, recheck before creating, final exists.
          if (
            attempts ===
            (change === "mkdir" ? 3 : change === "second file" ? 2 : 1)
          )
            storage.delete(uploadSlot);
        }
        return value;
      };
      await click("确认还原到新目录");
      assert(!storage.has(uploadSlot));
      assert.equal(v.entries.size, change === "second file" ? 4 : 3);
      if (change === "mkdir") assert.equal(v.dirs.size, 2);
      if (change === "mkdir")
        assert.doesNotMatch(display.join(" "), /还原中断/);
      else assert.match(display.join(" "), /还原中断/);
      assert.match(display.join(" "), /变化|不匹配|停止/);
      plugin.onunload();
    },
  );
}
for (const during of [false, true])
  test(
    "desktop archive: changed binding blocks restore, during read=" + during,
    async () => {
      const {
        click,
        current,
        v,
        api,
        display,
        plugin,
        publish,
        drive,
        storage,
      } = await desktopArchive();
      await publish();
      await click("查看云端存档");
      await click("查看摘要");
      const before = api.calls.length;
      const change = () =>
        storage.set(uploadSlot, {
          ...current(),
          id: require("./fake.cjs").uuid(),
        });
      if (!during) change();
      else {
        const open = drive.archive.bind(drive);
        drive.archive = async (...args) => {
          const store = await open(...args),
            get = store.get;
          store.get = async (...params) => {
            const body = await get(...params);
            change();
            return body;
          };
          return store;
        };
      }
      await click("确认还原到新目录");
      assert.match(display.join(" "), /变化|不匹配/);
      if (!during) assert.equal(api.calls.length, before);
      assert.equal(v.dirs.size, 2);
      assert.equal(v.entries.size, 3);
      plugin.onunload();
    },
  );
for (const mode of ["push", "pull", "unbound"])
  test(
    "desktop archive: independent read-only recovery of legacy v1 storage from " +
      mode,
    async () => {
      const { fake, Drive, Http, utf8, saveArchive } = require("./fake.cjs");
      const { plugin, id, storage, click, actions } = await connected();
      const modal = plugin.active;
      const api = fake();
      api.allowArchive = true;
      const drive = new Drive(new Http(api.send, () => {}), {
        id,
        root: api.root,
        access: "fake-access",
        name: "test",
      });
      await drive.initialize("demo");
      // Seed the legacy layout in the fake provider, not via a production writer.
      const dir = api.root + "/archives-v1/" + id;
      for (const path of [
        api.root + "/archives-v1",
        dir,
        dir + "/roots",
        dir + "/blocks",
      ])
        api.add(path);
      await saveArchive(
        () => [
          { path: "old.md", size: 3, read: async () => utf8("old").buffer },
        ],
        {
          async put(kind, key, data) {
            const root = kind === "root";
            const folder = root
              ? dir + "/roots"
              : dir + "/blocks/" + key.slice(0, 2);
            if (!api.nodes.has(folder)) api.add(folder);
            api.add(folder + "/" + key + (root ? ".json" : ".bin"), data);
            return true;
          },
        },
        id,
        () => {},
        1024,
      );
      if (mode === "unbound") storage.delete(uploadSlot);
      else storage.get(uploadSlot).mode = mode;
      const before = structuredClone(storage.get(uploadSlot));
      actions.clear();
      modal.home();
      modal.connect = async () => drive;
      api.calls.length = 0;
      assert(!actions.has("电脑存档") && !actions.has("立即上传"));
      await click("找回存档");
      await click("查看恢复点");
      assert(!actions.has("确认还原到新目录"));
      await click("查看摘要");
      assert.equal(plugin.app.vault.entries.size, 0);
      await click("确认还原到新目录");
      assert.equal(plugin.app.vault.entries.size, 1);
      const [f] = plugin.app.vault.getFiles();
      assert.equal(new TextDecoder().decode(f.data), "old");
      assert(
        api.calls.length > 0 && api.calls.every((req) => req.method === "GET"),
      );
      assert.deepEqual(structuredClone(storage.get(uploadSlot)), before);
      plugin.onunload();
    },
  );
test("desktop archive: closing while connecting releases the lock without writing", async () => {
  const { click, actions, plugin, modal, drive, api } = await desktopArchive();
  await click("立即上传");
  let resolve,
    connects = 0;
  modal.connect = async () => {
    connects++;
    return new Promise((done) => {
      resolve = done;
    });
  };
  const review = actions.get("核对云端");
  const pending = review();
  await tick();
  await review();
  assert.equal(connects, 1);
  modal.close();
  assert.equal(plugin.active, modal);
  resolve(drive);
  await pending;
  assert.equal(api.calls.length, 0);
  assert.equal(plugin.active, undefined);
  plugin.onunload();
});
for (const change of [
  "mode",
  "binding",
  "device",
  "during connect",
  "platform",
])
  test(
    "desktop archive: stale preview stops before creating cloud directories: " +
      change,
    async () => {
      const {
        click,
        storage,
        current,
        api,
        plugin,
        display,
        modal,
        drive,
        host,
        id,
      } = await desktopArchive();
      const { uuid, bind } = require("./fake.cjs");
      await click("立即上传");
      if (change === "mode")
        storage.set(uploadSlot, bind(uuid(), id, "changed"));
      if (change === "platform") host.Platform.isDesktopApp = false;
      if (change === "binding")
        storage.set(uploadSlot, { ...current(), id: uuid() });
      if (change === "device") modal.connect = async () => ({ id: uuid() });
      if (change === "during connect")
        modal.connect = async () => {
          storage.set(uploadSlot, { ...current(), name: "changed" });
          return drive;
        };
      await click("核对云端");
      assert.match(display.join(" "), /变化|不匹配|电脑|停止|切换/);
      assert(!api.nodes.has(api.root + "/archives-v1"));
      assert.equal(api.calls.length, 0);
      plugin.onunload();
    },
  );
for (const mobile of [false, true]) {
  test(
    "network hint: changes in place only for ready automation, mobile=" +
      mobile,
    async () => {
      const { dialogs, nav, display, storage, click, actions } =
        await connected(false, mobile);
      const state = storage.get("baidu-vault-sync-binding-v1");
      const modal = [...dialogs][0];
      assert.doesNotMatch(display.join(" "), /自动检查条件/);
      state.ready = true;
      modal.home();
      assert.match(display.join(" "), /自动检查条件.*关闭同步中心/);
      nav.onLine = false;
      modal.refreshNetwork();
      assert.match(display.at(-1), /设备离线/);
      nav.onLine = true;
      modal.refreshNetwork();
      assert.match(display.at(-1), /自动检查条件/);
      await click("同步设置");
      const save = actions.get("保存规则");
      actions.get("editExclusions")("draft");
      const before = [...display];
      nav.onLine = false;
      modal.refreshNetwork();
      assert.deepEqual(display, before);
      assert.equal(actions.get("保存规则"), save);
      state.auto = false;
      modal.home();
      assert.doesNotMatch(display.join(" "), /自动检查条件|设备离线/);
      state.auto = true;
      state.exclude = "../invalid";
      modal.home();
      assert.match(display.join(" "), /同步已阻止/);
      assert.doesNotMatch(display.join(" "), /自动检查条件|设备离线/);
      state.exclude = "";
      modal.home();
      assert.match(display.join(" "), /设备离线/);
      modal.close();
      modal.refreshNetwork();
      assert.deepEqual(display, []);
    },
  );
}
for (const mobile of [true, false]) {
  for (const status of [0, 503, 429]) {
    test(
      "read status: online flag, mobile=" + mobile + ", HTTP=" + status,
      async () => {
        const ui = await stalledHistory(mobile);
        const { dialogs, storage, plugin, nav, display, host } = ui;
        [...dialogs][0].close();
        storage.get("baidu-vault-sync-binding-v1").ready = true;
        let calls = 0;
        host.requestUrl = async () => {
          calls++;
          if (!status) throw Error("private-url");
          return { status };
        };
        assert.equal(nav.onLine, true);
        await plugin.automatic();
        plugin.center();
        await plugin.active?.ready;
        const modal = [...dialogs][0];
        const text = display.join(" ");
        assert.equal(calls, 1);
        assert.doesNotMatch(text, /private-url|设备离线/);
        if (status === 429) {
          assert.match(text, /请求过于频繁/);
          assert.doesNotMatch(text, /网络请求未完成|网盘响应异常/);
        } else {
          const reason = status ? /网盘响应异常/ : /网络请求未完成/;
          assert.match(text, reason);
          assert.match(text, /上次自动检查.*关闭同步中心.*重试/);
          assert.doesNotMatch(text, /自动检查条件/);
          nav.onLine = false;
          modal.refreshNetwork();
          assert.match(display.at(-1), /设备离线/);
          nav.onLine = true;
          modal.refreshNetwork();
          assert.match(display.at(-1), reason);
          assert.equal(calls, 1);
          storage.get("baidu-vault-sync-binding-v1").id =
            require("./fake.cjs").uuid();
          modal.home();
          assert.doesNotMatch(
            display.join(" "),
            /上次自动检查|网盘响应异常|网络请求未完成/,
          );
          assert.match(display.join(" "), /自动检查条件/);
        }
        plugin.onunload();
      },
    );
  }
}
async function stalledHistory(mobile, refresh = false) {
  const ui = await connected(false, mobile);
  const { dialogs, plugin, host } = ui;
  [...dialogs][0].close();
  const session = { ...JSON.parse(ui.secret()), owner: "11" };
  if (!refresh) session.expires = Date.now() + 600000;
  plugin.app.secretStorage.getSecret = () => JSON.stringify(session);
  const calls = [];
  let finish;
  const response = new Promise((resolve) => (finish = resolve));
  host.requestUrl = (req) => {
    calls.push(new URL(req.url).pathname);
    return response;
  };
  const notices = [];
  host.Notice = class {
    constructor(message) {
      notices.push(message);
    }
  };
  plugin.center("Note.md");
  await plugin.active?.ready;
  return { ...ui, calls, notices, finish };
}
const tick = () => new Promise((resolve) => setImmediate(resolve));
for (const mobile of [false, true])
  test(
    "soak: cancelled dialogs share pending reads with automation, mobile=" +
      mobile,
    async () => {
      const ui = await stalledHistory(mobile);
      const { plugin, dialogs, calls, display, click } = ui;
      for (let i = 0; i < 8; i++) {
        const p = click("查看云端版本");
        await tick();
        [...dialogs][0].close();
        await p;
        plugin.center("Note.md");
        await plugin.active?.ready;
      }
      assert.equal(calls.length, 3);
      await click("查看云端版本");
      assert.match(display.join(" "), /仍未返回/);
      [...dialogs][0].close();
      ui.storage.get("baidu-vault-sync-binding-v1").ready = true;
      await plugin.automatic();
      assert.equal(calls.length, 3);
      plugin.center("Note.md");
      await plugin.active?.ready;
      await click("查看本机版本");
      assert(display.includes("没有本机历史。"));
      ui.finish({ status: 200, json: { uk: 11 } });
      await tick();
      assert.equal(calls.length, 3);
      plugin.onunload();
    },
  );
for (const mobile of [false, true]) {
  test(
    "cancel stalled history, reopen offline and ignore late response: mobile=" +
      mobile,
    async () => {
      const ui = await stalledHistory(mobile);
      const { plugin, dialogs, calls, display, click } = ui;
      const pending = click("查看云端版本");
      await tick();
      assert.deepEqual(calls, ["/rest/2.0/xpan/nas"]);
      [...dialogs][0].close();
      await tick();
      plugin.center("Note.md");
      await plugin.active?.ready;
      assert.equal(dialogs.size, 1, "closed query still blocks local history");
      await click("查看本机版本");
      assert(display.includes("没有本机历史。"));
      const before = display.slice();
      ui.finish({ status: 200, json: { uk: 11 } });
      await pending;
      await tick();
      assert.deepEqual(display, before);
      assert.equal(calls.length, 1);
      assert.equal(plugin.active, [...dialogs][0]);
      plugin.onunload();
    },
  );
}
test("cancel stalled history during refresh keeps the lock and explains the wait", async () => {
  const ui = await stalledHistory(true, true);
  const pending = ui.click("查看云端版本");
  await tick();
  assert.deepEqual(ui.calls, ["/oauth/2.0/token"]);
  const original = ui.secret();
  [...ui.dialogs][0].close();
  await tick();
  ui.plugin.center();
  await ui.plugin.active?.ready;
  assert.equal(ui.dialogs.size, 0);
  assert.match(ui.notices.join(""), /稍后/);
  ui.finish({ status: 200, json: {} });
  await pending;
  assert.equal(ui.secret(), original);
  ui.plugin.center();
  await ui.plugin.active?.ready;
  assert.equal(ui.dialogs.size, 1);
  ui.plugin.onunload();
});
test("cancel stalled history: a pending upload must settle before the next task", async () => {
  const ui = await stalledHistory(false);
  const modal = [...ui.dialogs][0];
  const http = modal.account.http;
  const pending = modal.run(() =>
    http.call(
      "https://pan.baidu.com/rest/2.0/xpan/file",
      { method: "precreate" },
      "size=4",
    ),
  );
  await tick();
  assert.equal(ui.calls.length, 1);
  modal.close();
  await tick();
  ui.plugin.center();
  await ui.plugin.active?.ready;
  assert.equal(ui.dialogs.size, 0);
  assert.equal(ui.plugin.active, modal);
  ui.finish({ status: 200, json: {} });
  await pending;
  ui.plugin.center();
  await ui.plugin.active?.ready;
  assert.equal(ui.dialogs.size, 1);
  ui.plugin.onunload();
});
for (const mobile of [false, true]) {
  test(
    "community identity: refuse old ID before credentials or manual actions, mobile=" +
      mobile,
    async () => {
      const { plugin, actions, click, storage, secret, display } =
        await connected(false, mobile);
      const before = structuredClone(storage);
      const previous = secret();
      const { vault, secretStorage } = plugin.app;
      const valid = vault.adapter.read;
      vault.adapter.read = async () =>
        JSON.stringify([manifest.id, "qingzhu-netdisk-private-7c41d8"]);
      await click("管理连接");
      assert.match(display.join(" "), /Penvoryn 已暂停.*旧版/);
      assert(!actions.has("断开"));
      plugin.active.close();
      actions.clear();
      display.length = 0;
      const read = secretStorage.getSecret;
      let reads = 0;
      secretStorage.getSecret = (k) => {
        reads++;
        return read(k);
      };
      plugin.center();
      await plugin.active.ready;
      assert.match(display.join(" "), /Penvoryn 已暂停.*旧版/);
      assert.equal(actions.size, 0);
      assert.equal(reads, 0);
      assert.equal(secret(), previous);
      assert.deepEqual(structuredClone(storage), before);
      plugin.active.close();
      vault.adapter.read = valid;
      plugin.center();
      await plugin.active.ready;
      assert(actions.has("查看同步差异"));
      assert(reads > 0);
      assert.deepEqual(structuredClone(storage), before);
      plugin.onunload();
    },
  );
}
test("community identity: closing during the enabled-list check never allocates credentials", async () => {
  const { plugin, storage, actions } = await connected();
  plugin.active.close();
  actions.clear();
  storage.clear();
  let finish;
  plugin.app.vault.adapter.read = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  plugin.center();
  const modal = plugin.active;
  modal.close();
  finish(JSON.stringify([manifest.id]));
  await modal.ready;
  assert.equal(actions.size, 0);
  assert.equal(storage.size, 0);
  plugin.onunload();
});
for (const upload of [false, true]) {
  test(
    "community identity: preserve mode, never rekey a bound vault, upload=" +
      upload,
    async () => {
      const ui = upload ? await desktopArchive() : await connected();
      if (upload) await ui.publish();
      const { plugin, actions, storage, secret, display } = ui;
      const previous = secret();
      const before = structuredClone(storage);
      const reopen = async () => {
        plugin.active.close();
        actions.clear();
        plugin.center();
        await plugin.active.ready;
      };
      await reopen();
      assert.equal(actions.has("立即上传"), upload);
      assert.equal(actions.has("查看同步差异"), !upload);
      assert.deepEqual(structuredClone(storage), before);
      const secrets = plugin.app.secretStorage;
      const read = secrets.getSecret;
      secrets.getSecret = () => null;
      await reopen();
      assert.match(display.join(" "), /原绑定仍在/);
      assert(
        !actions.has("开始连接") &&
          !actions.has("查看同步差异") &&
          !actions.has("立即上传"),
      );
      assert.deepEqual(structuredClone(storage), before);
      secrets.getSecret = read;
      const instanceKey = "baidu-vault-sync-instance-v1";
      storage.delete(instanceKey);
      before.delete(instanceKey);
      await reopen();
      assert.match(display.join(" "), /找不到原授权标识/);
      assert(
        !actions.has("开始连接") &&
          !actions.has("查看同步差异") &&
          !actions.has("立即上传"),
      );
      assert.equal(actions.has("历史管理"), !upload);
      assert.deepEqual(structuredClone(storage), before);
      assert.equal(secret(), previous);
      plugin.onunload();
    },
  );
}
test("community identity: disabled public install is ignored; enabled legacy ID stops manual actions", async () => {
  assert.equal(manifest.id, "penvoryn");
  assert.equal(manifest.name, "Penvoryn Personal Sync for Baidu Netdisk");
  const { click, dialogs, plugin, display, storage, id } = await connected(
    false,
    true,
  );
  const state = storage.get("baidu-vault-sync-binding-v1");
  assert.equal(state.id, id);
  let calls = 0;
  [...dialogs][0].connect = async () => {
    calls++;
    throw Error();
  };
  plugin.app.vault.adapter.read = async () =>
    JSON.stringify(["baidu-vault-sync", manifest.id]);
  await click("查看同步差异");
  assert.match(display.join(""), /Penvoryn 已暂停.*Baidu Vault Sync/);
  assert.equal(calls, 0);
  assert.equal(storage.get("baidu-vault-sync-binding-v1"), state);
});
test("connected home omits backup; unbinding and broken-session recovery stay separate", async () => {
  const ui = await connected();
  const { click, actions, secret, storage } = ui;
  assert(
    !actions.has("断开") &&
      !actions.has("解除绑定") &&
      !actions.has("查看云端"),
  );
  assert(!actions.has("恢复旧备份") && actions.has("历史管理"));
  await click("管理连接");
  await click("解除绑定");
  assert(storage.get("baidu-vault-sync-binding-v1"));
  await click("确认解绑");
  assert(secret());
  modeHome(ui);
  const broken = await connected(true);
  await broken.click("管理连接");
  await broken.click("断开");
  assert(broken.secret());
  await broken.click("确认断开");
  assert(!broken.secret() && broken.actions.has("开始连接"));
});
test("mobile create, rename and join by name, including missed remote rename and invalid vault", async () => {
  const { fake, Drive, Http, uuid } = require("./fake.cjs");
  const { click, display, dialogs, id, storage, actions } = await connected(
    false,
    true,
  );
  const api = fake();
  const drive = new Drive(new Http(api.send, () => {}), {
    id,
    root: api.root,
    access: "fake-access",
    name: "demo",
  });
  [...dialogs][0].connect = async () => drive;
  const state = () => storage.get("baidu-vault-sync-binding-v1");
  const detach = async () => {
    await click("管理连接");
    await click("解除绑定");
    await click("确认解绑");
  };
  await detach();
  await click("创建远程库");
  assert(display.includes("demo"));
  actions.get("远程库名称")("自行命名");
  await click("确认创建");
  assert.equal(state().name, "自行命名");
  await click("管理连接");
  await click("修改库名");
  actions.get("远程库名称")("我的资料");
  await click("保存名称");
  assert.equal(state().name, "我的资料");
  await detach();
  api.add(api.root + "/vaults/" + uuid());
  await click("加入远程库");
  assert(display.some((item) => item?.endsWith("我的资料")));
  assert(!display.join("").includes(id));
  assert.match(display.join(""), /部分库/);
  await click("核对远程库");
  await click("确认加入");
  assert.equal(state().id, id);
  await drive.rename(id, "我的资料", "跨端新名");
  await click("查看同步差异");
  assert.equal(state().name, "跨端新名");
  await click("返回首页");
  await detach();
  await click("加入远程库");
  await click("核对远程库");
  await drive.rename(id, "跨端新名", "并发");
  await click("确认加入");
  assert(!state());
  assert.match(display.join(""), /库名已变更/);
});
for (const mobile of [true, false])
  test(
    "scope: scrolled errors are visible and pending saves lock text, mobile=" +
      mobile,
    async () => {
      const { click, actions, storage, dialogs } = await connected(
        false,
        mobile,
      );
      const binding = () => storage.get("baidu-vault-sync-binding-v1");
      binding().ready = true;
      binding().exclude = "Private";
      await click("同步设置");
      const panel = [...dialogs][0].contentEl;
      panel.scrollTop = 600;
      const textarea = { disabled: false };
      const inactive = { disabled: true };
      panel.querySelectorAll = (selectors) =>
        selectors.includes("textarea") ? [textarea, inactive] : [inactive];
      const edit = actions.get("editExclusions");
      const save = actions.get("保存规则");
      edit("Private\n../test");
      const saving = save();
      const locked = textarea.disabled;
      await saving;
      assert.deepEqual(
        [locked, textarea.disabled, inactive.disabled, panel.scrollTop],
        [true, false, true, 0],
      );
      assert.equal(binding().exclude, "Private");
      assert(binding().ready && binding().auto);
      edit("Private\nlocal");
      await save();
      assert.equal(binding().exclude, "Private\nlocal");
      assert(!binding().ready);
    },
  );
for (const mobile of [true, false])
  test(
    "scope: reject a bad line without replacing previous rules, mobile=" +
      mobile,
    async () => {
      const { click, actions, storage, display } = await connected(
        false,
        mobile,
      );
      const s = () => storage.get("baidu-vault-sync-binding-v1");
      s().ready = true;
      s().exclude = "Private";
      await click("同步设置");
      actions.get("editExclusions")("Private\n../secret");
      await click("保存规则");
      assert.match(display.join(" "), /排除路径第 2 行/);
      assert.equal(s().exclude, "Private");
      assert(s().ready);
    },
  );
for (const mobile of [true, false])
  test(
    "scope: correct legacy rules, show matches and block stale confirmation, mobile=" +
      mobile,
    async () => {
      const { fake, Drive, Http, utf8 } = require("./fake.cjs");
      const { click, id, storage, plugin, dialogs, actions, display } =
        await connected(false, mobile);
      const key = "baidu-vault-sync-binding-v1";
      const api = fake(),
        drive = new Drive(new Http(api.send, () => {}), {
          id,
          root: api.root,
          access: "fake-access",
          name: "demo",
        });
      await drive.initialize("demo");
      await drive.channel(id, true);
      storage.get(key).exclude = "../bad";
      storage.get(key).ready = true;
      [...dialogs][0].close();
      plugin.center();
      await plugin.active?.ready;
      assert.match(display.join(" "), /排除路径第 1 行/);
      [...dialogs][0].connect = async () => drive;
      await click("同步设置");
      actions.get("editExclusions")("Private\\日志\nlater");
      await click("保存规则");
      assert(!storage.get(key).ready);
      await plugin.app.vault.createBinary(
        "private/日志/test.md",
        utf8("secret").buffer,
      );
      await plugin.app.vault.createBinary(
        "private/日志2/test.md",
        utf8("public").buffer,
      );
      await click("查看同步差异");
      assert.match(display.join(" "), /按路径排除：1 项/);
      assert.match(display.join(" "), /排除路径第 2 行未匹配/);
      assert.match(display.join(" "), /上传 · private\/日志2\/test.md/);
      const count = api.uploads.length;
      storage.set(key, { ...storage.get(key), exclude: "private" });
      await click("确认同步");
      assert.match(display.join(" "), /规则已变化/);
      assert.equal(api.uploads.length, count);
    },
  );
test("saving unchanged rules keeps automatic sync armed; edits require confirmation", async () => {
  const { click, actions, storage } = await connected();
  const state = () => storage.get("baidu-vault-sync-binding-v1");
  state().ready = true;
  await click("同步设置");
  await click("保存规则");
  assert(state().ready && state().auto);
  await click("同步设置");
  actions.get("editExclusions")("Private");
  await click("保存规则");
  assert(!state().ready && state().exclude === "Private");
});
for (const mobile of [false, true]) {
  test(
    "bad binding keeps offline history accessible: mobile=" + mobile,
    async () => {
      const { archive, utf8 } = require("./fake.cjs");
      const ui = await connected(false, mobile);
      const { dialogs, actions, display, plugin, click, storage } = ui;
      [...dialogs][0].close();
      actions.clear();
      const s = storage.get("baidu-vault-sync-binding-v1");
      s.v = 99;
      const v = plugin.app.vault;
      await archive(v, "Note.md", utf8("recover").buffer, true, () => {});
      plugin.center();
      await plugin.active?.ready;
      assert.match(display.join(" "), /绑定损坏/);
      assert(!actions.has("查看同步差异"));
      await click("历史管理");
      assert(!actions.has("查看过期版本"));
      await click("浏览");
      await click("查看");
      assert.match(display.join(" "), /recover/);
      assert(!actions.has("删除版本"));
      assert.equal(storage.get("baidu-vault-sync-binding-v1").v, 99);
      assert(!v.getFileByPath("Note.md"));
      plugin.onunload();
    },
  );

  test(
    "blocked auto: explicit resume in settings after quota is freed: mobile=" +
      mobile,
    async () => {
      const { fake, Drive, Http, utf8 } = require("./fake.cjs");
      const ui = await connected(false, mobile);
      const { plugin, storage, dialogs, host, actions, display, click } = ui;
      const api = fake();
      const state = () => storage.get("baidu-vault-sync-binding-v1");
      const session = {
        ...JSON.parse(ui.secret()),
        access: "fake-access",
        owner: "11",
        expires: Date.now() + 600000,
      };
      const messages = [];
      host.Notice = class {
        constructor(msg) {
          messages.push(msg);
        }
      };
      plugin.app.secretStorage.getSecret = () => JSON.stringify(session);
      const drive = new Drive(new Http(api.send, () => {}), session);
      await drive.initialize("demo");
      await drive.channel(ui.id, true);
      [...dialogs][0].connect = async () => drive;
      const v = plugin.app.vault;
      const f = await v.createBinary("Note.md", utf8("first").buffer);
      await click("查看同步差异");
      await click("确认同步");
      [...dialogs][0].close();
      await v.process(f, () => "second");
      host.requestUrl = async () => ({ status: 200, json: { errno: 31190 } });
      await plugin.automatic();
      assert.equal(messages.length, 1);
      assert(!state().auto && state().ready);
      plugin.center();
      await plugin.active?.ready;
      assert.match(display.join(" "), /自动同步已暂停.*空间不足.*重新启用/);
      await click("同步设置");
      actions.get("启用前台自动同步")(true);
      await click("保存规则");
      assert.doesNotMatch(display.join(" "), /自动同步已暂停/);
      assert(state().auto && state().ready);
      host.requestUrl = api.send;
      [...dialogs][0].close();
      await ui.fireTimer();
      assert.match(state().last, /上传 1/);
      assert.equal(state().cache.length, 2);
      plugin.onunload();
    },
  );
}

for (const mobile of [false, true]) {
  test(
    "controlled retry: bundled center requires fresh confirmation, mobile=" +
      mobile,
    async () => {
      const { fake, Drive, Http, utf8 } = require("./fake.cjs");
      const ui = await connected(false, mobile);
      const { click, storage, id, dialogs, plugin, host } = ui;
      const state = () => storage.get("baidu-vault-sync-binding-v1");
      const session = {
        ...JSON.parse(ui.secret()),
        access: "fake-access",
        owner: "11",
        expires: Date.now() + 600000,
      };
      plugin.app.secretStorage.getSecret = () => JSON.stringify(session);
      const api = fake();
      host.requestUrl = api.send;
      host.Notice = class {};
      const drive = new Drive(new Http(api.send, () => {}), session);
      await drive.initialize("demo");
      const c = await drive.channel(id, true);
      drive.channel = async () => c;
      const confirm = async () => {
        [...dialogs][0].connect = async () => drive;
        await click("查看同步差异");
        await click("确认同步");
      };
      await plugin.app.vault.createBinary("base.md", utf8("base").buffer);
      await confirm();
      assert(state().ready && state().auto && state().controlled);
      const file = await plugin.app.vault.createBinary(
        "手机待确认.md",
        utf8("hold-819").buffer,
      );
      const commit = c.commit;
      c.commit = async () => {
        throw Error("interrupted");
      };
      await confirm();
      c.commit = commit;
      const rev = state().pending.rev;
      [...dialogs][0].close();
      const before = api.uploads.length;
      for (let i = 0; i < 3; i++) await plugin.automatic();
      assert.match(state().last, /上传 0，下载 0，待处理 1/);
      assert.equal(api.uploads.length, before);
      assert.equal((await c.list()).length, 1);
      assert.equal(state().pending?.rev, rev);
      plugin.center();
      await plugin.active?.ready;
      await confirm();
      assert.equal(api.uploads.length, before + 1);
      assert.equal(state().pending, undefined);
      assert.equal(state().drafts.length, 0);
      [...dialogs][0].close();
      await plugin.app.vault.process(file, (s) => s + "\nfixture-after\n");
      await plugin.automatic();
      assert.match(state().last, /上传 1，下载 0，待处理 0/);
      await plugin.automatic();
      assert.equal((await c.list()).length, 3);
      plugin.onunload();
    },
  );
}
test("mobile: enabling auto alone schedules the existing edit on close, once", async () => {
  const { fake, Drive, Http, utf8 } = require("./fake.cjs");
  const ui = await connected(false, true);
  const { click, storage, id, dialogs, plugin, actions, timers, display } = ui;
  const state = () => storage.get("baidu-vault-sync-binding-v1");
  state().auto = false;
  const api = fake();
  ui.host.requestUrl = api.send;
  ui.host.Notice = class {
    constructor(msg) {
      assert.fail(msg);
    }
  };
  const session = {
    ...JSON.parse(ui.secret()),
    access: "fake-access",
    owner: "11",
    expires: Date.now() + 600000,
  };
  plugin.app.secretStorage.getSecret = () => JSON.stringify(session);
  const drive = new Drive(new Http(api.send, () => {}), session);
  [...dialogs][0].connect = async () => drive;
  await drive.initialize("demo");
  await drive.channel(id, true);
  const v = plugin.app.vault;
  const f = await v.createBinary("Note.md", utf8("desktop").buffer);
  await click("查看同步差异");
  await click("确认同步");
  assert(state().ready && !state().auto);
  await v.process(f, (text) => text + " mobile");
  const before = api.uploads.length;
  await click("同步设置");
  actions.get("启用前台自动同步")(true);
  await click("保存规则");
  assert(state().auto && state().ready, display.join(" "));
  assert.deepEqual(timers, []);
  assert.equal(api.uploads.length, before);
  [...dialogs][0].close();
  assert.equal(timers.length, 1);
  await ui.fireTimer();
  assert.match(state().last, /上传 1/);
  const after = api.uploads.length;
  assert(after > before);
  await plugin.automatic();
  assert.equal(api.uploads.length, after);
  assert.match(state().last, /上传 0，下载 0，待处理 0/);
});
test("mobile: old pending rules and scope edits cannot silently arm auto", async () => {
  for (const [key, value] of [
    ["方向", "pull"],
    ["包含附件和其他文件", true],
    ["受控上传", false],
    ["editExclusions", "Secret"],
    [null, null],
  ]) {
    const { click, storage, actions, dialogs, timers, display } =
      await connected(false, true);
    const state = () => storage.get("baidu-vault-sync-binding-v1");
    state().ready = !!key;
    state().auto = false;
    await click("同步设置");
    if (key) actions.get(key)(value);
    actions.get("启用前台自动同步")(true);
    await click("保存规则");
    assert(state().auto && !state().ready);
    assert.match(display.join(" "), /自动同步待确认/);
    [...dialogs][0].close();
    assert.deepEqual(timers, []);
  }
});
test("mobile: pending 0.8.2 edit waits for confirmation, then disabling auto cancels the follow-up", async () => {
  const { fake, Drive, Http, utf8 } = require("./fake.cjs");
  const { click, storage, id, dialogs, plugin, actions, timers, display } =
    await connected(false, true);
  const state = () => storage.get("baidu-vault-sync-binding-v1");
  const api = fake();
  const drive = new Drive(new Http(api.send, () => {}), {
    id,
    root: api.root,
    access: "fake-access",
    name: "A",
  });
  const dialog = [...dialogs][0];
  dialog.connect = async () => drive;
  await drive.initialize("demo");
  await drive.channel(id, true);
  const v = plugin.app.vault;
  const f = await v.createBinary("Note.md", utf8("desktop").buffer);
  await click("查看同步差异");
  await click("确认同步");
  await v.process(f, (s) => s + " phone");
  state().ready = false;
  const before = api.uploads.length;
  dialog.close();
  timers.length = 0;
  await plugin.automatic();
  plugin.center();
  await plugin.active?.ready;
  [...dialogs][0].connect = async () => drive;
  assert.match(display.join(" "), /自动同步待确认/);
  await click("查看同步差异");
  assert.match(display.join(" "), /上传 1 · 下载 0/);
  assert.equal(api.uploads.length, before);
  await click("确认同步");
  assert(state().ready && state().auto);
  assert.match(state().last, /上传 1/);
  assert(api.uploads.length > before);
  await click("同步设置");
  actions.get("启用前台自动同步")(false);
  await click("保存规则");
  assert(state().ready && !state().auto);
  [...dialogs][0].close();
  const calls = api.calls.length;
  await plugin.automatic();
  assert.equal(api.calls.length, calls);
  assert.deepEqual(timers, []);
});
for (const outcome of ["cancel", "missing", "success"]) {
  test(
    "reviewed deletion uses only host preferences after protecting the local file: " +
      outcome,
    async () => {
      const {
        fake,
        Drive,
        Http,
        utf8,
        localVersions,
        readHistory,
      } = require("./fake.cjs");
      const pc = await connected();
      const mobile = await connected(false, true);
      const api = fake();
      for (const ui of [pc, mobile]) {
        const drive = new Drive(new Http(api.send, () => {}), {
          root: api.root,
          id: ui.id,
          access: "fake-access",
          name: "demo",
        });
        ui.storage.get(uploadSlot).id = pc.id;
        if (ui === pc) {
          await drive.initialize("demo");
          await drive.channel(pc.id, true);
        }
        ui.plugin.active.connect = async () => drive;
      }
      const path = "remove.md";
      await pc.plugin.app.vault.createBinary(path, utf8("keep me").buffer);
      for (const ui of [pc, mobile]) {
        await ui.click("查看同步差异");
        await ui.click("确认同步");
      }
      const app = mobile.plugin.app;
      const v = app.vault;
      const file = v.getFileByPath(path);
      assert(file);
      pc.plugin.app.vault.entries.delete(path);
      await pc.click("查看同步差异");
      pc.dropdowns.get("本地删除 · " + path).change("delete");
      await pc.click("确认同步");
      const before = structuredClone(mobile.storage.get(uploadSlot).base);
      let calls = 0;
      if (outcome !== "missing")
        app.fileManager = {
          async trashFile(target) {
            ++calls;
            assert.equal(target, file);
            const [history] = await localVersions(v, path);
            assert(history?.protected);
            assert.deepEqual((await readHistory(v, history)).data, file.data);
            if (outcome === "cancel") return false;
            v.entries.delete(target.path);
            return true;
          },
        };
      await mobile.click("查看同步差异");
      const choice = mobile.dropdowns.get("远程删除 · " + path);
      assert(choice, mobile.display.join(" "));
      assert.equal(calls, 0);
      choice.change(
        choice.options.find(([, label]) => label.includes("本机删除偏好"))[0],
      );
      await mobile.click("确认同步");
      assert.equal(calls, outcome === "missing" ? 0 : 1);
      assert.equal(
        !!v.getFileByPath(path),
        outcome !== "success",
        mobile.display.join(" "),
      );
      if (outcome !== "success")
        assert.deepEqual(
          structuredClone(mobile.storage.get(uploadSlot).base),
          before,
        );
      else
        assert.notDeepEqual(
          structuredClone(mobile.storage.get(uploadSlot).base),
          before,
        );
      pc.plugin.onunload();
      mobile.plugin.onunload();
    },
  );
}
test("first confirmation, idle diff, upload, history, delete and old path in bundled center", async () => {
  const { fake, Drive, Http, utf8 } = require("./fake.cjs");
  const { click, dialogs, actions, display, plugin, id, storage } =
    await connected();
  const api = fake();
  const drive = new Drive(new Http(api.send, () => {}), {
    id,
    root: api.root,
    access: "fake-access",
    name: "A",
  });
  await drive.initialize("demo");
  await drive.channel(id, true);
  [...dialogs][0].connect = async () => drive;
  await click("查看同步差异");
  await click("确认规则");
  assert(storage.get("baidu-vault-sync-binding-v1").ready);
  await click("查看同步差异");
  assert.deepEqual([...actions.keys()], ["返回首页"]);
  await click("返回首页");
  const v = plugin.app.vault;
  await v.createBinary("note.md", utf8("test").buffer);
  await click("查看同步差异");
  await click("确认同步");
  assert.equal(
    display.filter((x) => x?.includes("上传 1")).length,
    1,
    display.join(" "),
  );
  await click("查看同步差异");
  assert.deepEqual([...actions.keys()], ["返回首页"]);
  await click("返回首页");
  storage.get("baidu-vault-sync-binding-v1").base = [];
  await click("查看同步差异");
  await click("更新记录");
  v.entries.delete("note.md");
  await click("查看同步差异");
  assert(actions.has("确认同步"));
  await click("查看历史");
  assert(display.includes("note.md") && actions.has("查看云端版本"));
});
test("mobile: two same-size SVG revisions, offline local preview, cancel and protected rollback", async () => {
  const {
    fake,
    Drive,
    Http,
    utf8,
    uuid,
    entries,
    readHistory,
    inventory,
  } = require("./fake.cjs");
  const { click, dialogs, actions, display, plugin, id, storage } =
    await connected(false, true);
  const api = fake(),
    noop = () => {};
  const make = (device) =>
    new Drive(new Http(api.send, noop), {
      root: api.root,
      id: device,
      access: "fake-access",
      name: "demo",
    });
  const drive = make(id);
  await drive.initialize("demo");
  await drive.channel(id, true);
  const sender = await connected(false, false);
  const state = "baidu-vault-sync-binding-v1";
  sender.storage.get(state).id = id;
  for (const ui of [storage, sender.storage]) ui.get(state).attachments = true;
  const pc = make(sender.id);
  [...sender.dialogs][0].connect = async () => pc;
  const center = [...dialogs][0];
  center.connect = async () => drive;
  const v = plugin.app.vault,
    from = sender.plugin.app.vault;
  const path = "Sample/image.svg";
  const svg = (color) =>
    utf8(
      '<svg xmlns="http://www.w3.org/2000/svg"><rect fill="#' +
        color +
        '"/></svg>',
    ).buffer;
  const old = svg("25435e"),
    updated = svg("087756");
  assert.equal(old.byteLength, updated.byteLength);
  const file = await from.createBinary(path, old);
  const opened = [];
  const leaf = {
    view: { getViewType: () => "empty" },
    openFile: async (f, options) => {
      opened.push([f, options.active]);
      leaf.view = { file: f, getViewType: () => "image" };
    },
  };
  plugin.app.workspace.getMostRecentLeaf = () => leaf;
  const rename = v.adapter.rename;
  v.adapter.rename = async (p, dest) => {
    await rename(p, dest);
    if (p === path) leaf.view = { getViewType: () => "empty" };
  };
  for (const data of [old, updated]) {
    file.data = data;
    await sender.click("查看同步差异");
    await sender.click("确认同步");
    await click("查看同步差异");
    await click("确认同步");
    assert.deepEqual(v.entries.get(path).data, data);
    if (data === old)
      leaf.view = { file: v.getFileByPath(path), getViewType: () => "image" };
    else assert.deepEqual(opened, [[v.getFileByPath(path), false]]);
  }
  assert.equal((await entries(v)).length, 1);
  const requests = api.calls.length;
  center.connect = () => assert.fail("offline preview must not connect");
  center.fileMenu(path);
  for (const confirm of [false, true]) {
    await click("查看本机版本");
    await click("查看");
    assert(display.some((s) => s?.includes("本机 · ")));
    assert(actions.has("恢复此版本"));
    await click("恢复此版本");
    assert.deepEqual(v.entries.get(path).data, updated);
    await click(confirm ? "确认恢复" : "取消");
    assert.deepEqual(v.entries.get(path).data, confirm ? old : updated);
    assert.equal(opened.length, confirm ? 2 : 1);
    assert.equal(leaf.view.file, v.getFileByPath(path));
  }
  const copies = await entries(v);
  assert.equal(copies.length, 2);
  for (const e of copies)
    assert.deepEqual(
      (await readHistory(v, e)).data,
      e.protected ? updated : old,
    );
  assert.equal(copies.filter((e) => e.protected).length, 1);
  assert.deepEqual(
    inventory(v).accepted.map((f) => f.path),
    [path],
  );
  assert.equal(api.calls.length, requests);
});
for (const mobile of [false, true])
  test(
    "review isolation: paging resets consent, mobile=" + mobile,
    async () => {
      const { fake, Http, Drive, utf8 } = require("./fake.cjs");
      const { click, actions, dialogs, display, clock, plugin, id, storage } =
        await connected(false, mobile);
      const api = fake(),
        drive = new Drive(new Http(api.send, () => {}), {
          id,
          root: api.root,
          access: "fake-access",
          name: "demo",
        });
      await drive.initialize("demo");
      const c = await drive.channel(id, true);
      drive.channel = async () => c;
      [...dialogs][0].connect = async () => drive;
      const v = plugin.app.vault;
      for (let i = 0; i < 21; i++)
        await v.createBinary(i + ".md", utf8("note").buffer);
      const sync = async () => {
        await click("查看同步差异");
        await click("确认同步");
      };
      const commit = c.commit;
      c.commit = async () => {
        throw Error("interrupted");
      };
      await sync();
      c.commit = commit;
      await v.process(v.getFileByPath("0.md"), () => "final");
      await sync();
      const state = () => storage.get("baidu-vault-sync-binding-v1");
      const d = state().drafts[0];
      const path = [...api.nodes.keys()].find((p) =>
        p.endsWith(d.rev + "/0.md"),
      );
      api.nodes.get(path).data = utf8("swap").buffer;
      const deletes = () =>
        api.calls.filter((r) => r.url.includes("filemanager")).length;
      const open = async () => {
        await click("历史管理");
        await click("核对未提交上传");
      };
      clock.offset = 2 * 86400000;
      await open();
      assert.match(display.join(" "), /本批跳过 1 项.*本批 19 项/);
      const consent = "已暂停其他设备并备份所需的未提交稿";
      actions.get(consent)(true);
      await click("查看下一批");
      assert.match(display.join(" "), /本批 1 项/);
      assert(!actions.has("查看下一批"));
      await actions.get("确认清理未提交上传")();
      assert(display.includes("请先确认备份和设备状态。"));
      assert.equal(deletes(), 0);
      actions.get(consent)(true);
      await click("确认清理未提交上传");
      assert.equal(deletes(), 1);
      assert.equal(state().drafts[0].files.length, 20);
      assert(api.nodes.has(path));
      await open();
      assert(!actions.has("查看下一批"));
      assert.match(display.join(" "), /本批跳过 1 项.*本批 19 项/);
    },
  );
for (const mobile of [false, true])
  test("abandoned upload preview and consent, mobile=" + mobile, async () => {
    const { fake, Http, Drive, utf8 } = require("./fake.cjs");
    const { click, actions, dialogs, display, clock, plugin, id, storage } =
      await connected(false, mobile);
    const api = fake(),
      drive = new Drive(new Http(api.send, () => {}), {
        id,
        root: api.root,
        access: "fake-access",
        name: "demo",
      });
    await drive.initialize("demo");
    const c = await drive.channel(id, true);
    drive.channel = async () => c;
    [...dialogs][0].connect = async () => drive;
    const v = plugin.app.vault;
    const f = await v.createBinary("draft.md", utf8("base").buffer);
    const sync = async () => {
      await click("查看同步差异");
      await click("确认同步");
    };
    await sync();
    const commit = c.commit;
    c.commit = async () => {
      throw Error("disconnect");
    };
    await v.process(f, () => "draft");
    await sync();
    c.commit = commit;
    await v.process(f, () => "latest");
    await sync();
    const preview = async () => {
      await click("历史管理");
      await click("核对未提交上传");
    };
    const count = () =>
      api.calls.filter((c) => c.url.includes("filemanager")).length;
    await preview();
    assert(!actions.has("确认清理未提交上传"));
    await click("返回首页");
    clock.offset = 2 * 86400000;
    await preview();
    assert(display.some((s) => s?.includes("draft.md")));
    await actions.get("确认清理未提交上传")();
    assert(display.includes("请先确认备份和设备状态。"));
    await click("返回首页");
    await preview();
    assert.equal(count(), 0);
    actions.get("已暂停其他设备并备份所需的未提交稿")(true);
    await click("确认清理未提交上传");
    assert.equal(count(), 1, display.join("|"));
    assert.equal(storage.get("baidu-vault-sync-binding-v1").drafts.length, 0);
    assert.equal(new TextDecoder().decode(f.data), "latest");
    await click("历史管理");
    assert(!actions.has("核对未提交上传"));
  });
test("bundled mobile history: preview alone cannot delete, confirmation applies to one preview only", async () => {
  const { fake, Http, Drive, utf8 } = require("./fake.cjs");
  const { click, actions, dialogs, display, clock, plugin, id } =
    await connected(false, true);
  const api = fake(),
    drive = new Drive(new Http(api.send, () => {}), {
      root: api.root,
      id,
      access: "fake-access",
      name: "demo",
    });
  await drive.initialize("demo");
  await drive.channel(id, true);
  [...dialogs][0].connect = async () => drive;
  const v = plugin.app.vault;
  const file = await v.createBinary("test.md", utf8("one").buffer);
  for (const value of ["one", "two", "three"]) {
    await v.process(file, () => value);
    await click("查看同步差异");
    await click("确认同步");
  }
  clock.offset = 31 * 86400000;
  const enter = async () => {
    await click("历史管理");
    await click("查看过期版本");
  };
  const count = () =>
    api.calls.filter((c) => c.url.includes("filemanager")).length;
  await enter();
  assert(display.some((s) => s?.includes("test.md")));
  await actions.get("确认清理云端旧版")();
  assert(display.includes("请先确认设备状态。"));
  assert.equal(count(), 0);
  const secrets = plugin.app.secretStorage;
  const before = secrets.getSecret();
  for (const field of ["root", "owner", "binding"]) {
    await click("返回首页");
    await enter();
    actions.get("我已确认所有设备同步完毕并保留所需备份")(true);
    const key = "baidu-vault-sync-binding-v1";
    const state = plugin.app.loadLocalStorage(key);
    if (field === "binding")
      plugin.app.saveLocalStorage(key, { ...state, auto: !state.auto });
    else
      secrets.setSecret(
        "",
        JSON.stringify({
          ...JSON.parse(before),
          [field]: field === "root" ? "/apps/新库" : "different",
        }),
      );
    await actions.get("确认清理云端旧版")();
    assert.equal(count(), 0, field);
    assert(
      display.some((x) => x?.includes("状态已变化")),
      display.join("|"),
    );
    secrets.setSecret("", before);
    plugin.app.saveLocalStorage(key, state);
  }
  await click("返回首页");
  await enter();
  actions.get("我已确认所有设备同步完毕并保留所需备份")(true);
  await click("确认清理云端旧版");
  assert.equal(count(), 1, display.join("|"));
  await enter();
  assert(!actions.has("确认清理云端旧版"));
  assert(display.includes("没有符合条件的旧正文。"));
});
test("center defers a scheduled check and coalesces pending triggers on close", async () => {
  const { plugin, dialogs, commands, timers } = launch({ available: false });
  commands.get("sync-center").callback();
  await plugin.automatic();
  plugin.schedule();
  assert.deepEqual(timers, []);
  [...dialogs][0].close();
  assert.deepEqual(timers, [10000]);
  plugin.onunload();
});
test("settings search and classic settings share a single button without authorizing or opening on indexing", () => {
  const { plugin, host, commands, dialogs, actions } = launch();
  const tab = plugin.tab;
  const defs = tab.getSettingDefinitions();
  assert.equal(defs.length, 1);
  assert(
    defs[0].aliases.includes("百度网盘") &&
      defs[0].aliases.includes("打开同步中心"),
  );
  assert.equal(dialogs.size, 0);
  assert.equal(actions.size, 0);
  defs[0].render(new host.Setting(tab.containerEl));
  assert.deepEqual([...actions.keys()], ["打开同步中心"]);
  actions.get("打开同步中心")();
  commands.get("sync-center").callback();
  assert.equal(dialogs.size, 1);
  plugin.active.close();
  actions.clear();
  tab.display();
  assert.deepEqual([...actions.keys()], ["打开同步中心"]);
  assert.equal(dialogs.size, 0);
  plugin.onunload();
});
test("one dialog survives repeated open, closes on unload, command can reopen", () => {
  const { plugin, dialogs, commands } = launch();
  assert.deepEqual([...commands.keys()].sort(), ["sync-center"]);
  const open = commands.get("sync-center").callback;
  open();
  open();
  assert.equal(dialogs.size, 1);
  [...dialogs][0].close();
  open();
  assert.equal(dialogs.size, 1);
  plugin.onunload();
  assert.equal(dialogs.size, 0);
});
for (const flags of [
  { mobile: true },
  { available: false },
  { supported: false },
]) {
  test(
    "status respects API availability without accessing secrets " +
      JSON.stringify(flags),
    () => {
      const { plugin, display } = launch(flags);
      plugin.tab.display();
      const count = display.length;
      plugin.tab.display();
      assert.equal(display.length, count);
      assert.doesNotMatch(display.join(" "), /移动端|桌面端|接口可用/);
      assert.equal(display.join(" ").includes("凭证存储不可用"), !flags.mobile);
      plugin.onunload();
    },
  );
}
