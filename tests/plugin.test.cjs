const { test } = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { readFileSync } = require("node:fs");
const manifest = require("../manifest.json");
const built = readFileSync("./dist/" + manifest.id + "/main.js", "utf8");
async function launch({
  mobile = false,
  available = true,
  supported = true,
  existing,
  kit,
  api = require("./fake.cjs").fake(),
  data = {},
  appState = require("./core-host.cjs").storage(),
  saved = new Map(),
} = {}) {
  const dialogs = new Set();
  const actions = new Map();
  const dropdowns = new Map();
  const toggles = new Map();
  const rowClasses = new Map();
  const primary = new Set();
  const commands = new Map(),
    events = new Map(),
    intervals = [],
    timers = [];
  const scheduled = new Map();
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
    dataset: {},
    style: {
      setProperty(k, v) {
        this[k] = v;
      },
    },
    isConnected: true,
    empty() {},
    addClass() {},
    classes: new Set(),
    toggleClass(name, active) {
      if (active) this.classes.add(name);
      else this.classes.delete(name);
    },
    setText(value) {
      display.push(value);
      this.text = value;
    },
    querySelectorAll: () => [],
    addEventListener(k, cb) {
      this["on" + k] = cb;
    },
    removeEventListener(k, cb) {
      if (this["on" + k] === cb) this["on" + k] = undefined;
    },
    remove() {
      this.isConnected = false;
    },
    createSpan(opts) {
      return this.createEl("span", opts);
    },
    createDiv(opts) {
      if (opts?.text) display.push(opts.text);
      const child = element();
      child.parentElement = this;
      child.className = opts?.cls;
      return child;
    },
    setAttribute(name, value) {
      this[name] = value;
      if (name === "role" && value === "status") modalWindow.status = this;
      if (name === "data-copied") this.copied = value;
    },
    createEl(tag, opts) {
      if (opts?.text) display.push(opts.text);
      const el = element();
      el.parentElement = this;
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
    Notice: class {
      constructor(text) {
        display.push(text);
      }
    },
    setIcon(el, value) {
      el.icon = value;
    },
    setTooltip(el, value) {
      el.tooltip = value;
    },
    MarkdownView: class {
      addAction(icon, name, fn) {
        this.action = element();
        this.action.click = fn;
        return this.action;
      }
      getViewData() {
        return this.text;
      }
      async save() {
        if (this.fail) throw Error("save failed");
        if (this.file) await v.process(this.file, () => this.text);
      }
    },
    FileView: class {},
    requestUrl: (p) => api.send(p),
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
      registerInterval() {}
      register() {}
      registerDomEvent(el, name, fn) {
        el[name] = fn;
      }
      addStatusBarItem() {
        return (this.status = element());
      }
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
    ButtonComponent: class {
      constructor(parent) {
        const b = (this.buttonEl = element());
        b.parentElement = parent;
        parent.action = b;
        b.addEventListener = (event, fn) => (b["on" + event] = fn);
        b.getBoundingClientRect = () => ({
          left: 10,
          top: 20,
          right: 100,
          bottom: 80,
        });
      }
      setClass(c) {
        this.buttonEl.className = c;
        return this;
      }
      setButtonText(text) {
        buttons.set(text, this.buttonEl);
        this.name = text;
        return this;
      }
      setCta() {
        primary.add(this.name);
        return this;
      }
      onClick(fn) {
        actions.set(this.name, fn);
        return this;
      }
    },
    Setting: class {
      setClass(name) {
        this.rowClass = name;
        return this;
      }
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
            if (field) actions.set(field, fn);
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
          toggleEl: element(),
          setDisabled(value) {
            this.disabled = value;
            return this;
          },
          setValue(value) {
            this.value = value;
            return this;
          },
          onChange(fn) {
            toggles.set(label, this);
            actions.set(label, async (value) => {
              if (this.disabled) return;
              this.value = value;
              await fn(value);
            });
            return this;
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
        display.push(label);
        rowClasses.set(label, this.rowClass);
        this.label = label;
        return this;
      }
      setDesc(desc) {
        display.push(desc);
        return this;
      }
      addButton(cb) {
        this.buttonEl = Object.assign(element(), {
          addEventListener(event, fn) {
            this["on" + event] = fn;
          },
          getBoundingClientRect() {
            return { left: 10, top: 20, right: 100, bottom: 80 };
          },
        });
        cb(this);
        return this;
      }
      setButtonText(text) {
        buttons.set(text, this.buttonEl);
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
    Scope: class {
      constructor(parent) {
        this.parent = parent;
      }
      register(_, key, fn) {
        this[key] ??= fn;
      }
    },
    Modal: class {
      constructor(app) {
        this.app = app;
        this.containerEl = element();
        this.scope = new host.Scope();
        this.scope.register([], "Escape", () => this.close());
        this.modalEl = element();
        this.titleEl = element();
        this.contentEl = element();
        this.contentEl.empty = () => {
          display.length = 0;
          for (const el of buttons.values()) el.isConnected = false;
          actions.clear();
          buttons.clear();
          toggles.clear();
          rowClasses.clear();
          dropdowns.clear();
          primary.clear();
        };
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
        if (this.titleEl.action) {
          this.titleEl.action.isConnected = false;
          this.titleEl.action = undefined;
        }
        this.title = title;
      }
    },
  };
  const bundle = { exports: {} };
  const clock = { offset: 0 };
  const nav = { onLine: true };
  const dom = {
    document: { hidden: false },
    get require() {
      return host.desktopRequire;
    },
  };
  vm.runInNewContext(kit?.code ?? built, {
    Date: class extends Date {
      static now() {
        return Date.now() + clock.offset;
      }
    },
    document: { hidden: false },
    activeDocument: { hidden: false },
    navigator: nav,
    URLSearchParams,
    window: Object.assign(dom, {
      setInterval(fn, ms) {
        intervals.push({ fn, ms });
        return intervals.length;
      },
      setTimeout(fn, ms) {
        if (ms === 1) {
          setImmediate(fn);
          return -1;
        }
        if (ms === 120) {
          queueMicrotask(fn);
          return -1;
        }
        timers.push(ms);
        scheduled.set(timers.length, fn);
        return timers.length;
      },
      clearTimeout(id) {
        scheduled.delete(id);
      },
    }),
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
  const v = existing ?? require("./fake.cjs").vault(data),
    view = new host.MarkdownView();
  v.getName = () => "Demo";
  v.on = (event, cb) => events.set(event, cb);
  v.read = async (f) => new TextDecoder().decode(f.data);
  plugin.app = {
    ...appState,
    fileManager: {
      trashFile: async (f) => {
        await v.trash(f);
      },
    },
    workspace: {
      layoutReady: true,
      getLeavesOfType: () => [{ view }],
      getActiveViewOfType: () => null,
      onLayoutReady(fn) {
        fn();
      },
      on: (event, cb) => events.set(event, cb),
      getActiveFile: () => null,
    },

    get secretStorage() {
      if (!supported) forbidden();
      return available
        ? {
            getSecret: (k) => saved.get(k) ?? "",
            setSecret: (k, v) => saved.set(k, v),
          }
        : undefined;
    },
    vault: v,
  };
  plugin.manifest = kit?.manifest ?? manifest;
  await plugin.onload();
  return {
    plugin,
    v,
    view,
    api,
    appState,
    saved,
    dialogs,
    nav,
    dom,
    buttons,
    modalWindow,
    display,
    fields,
    links,
    actions,
    dropdowns,
    toggles,
    rowClasses,
    primary,
    commands,
    events,
    host,
    timers,
    intervals,
    async fireTimer() {
      const id = Array.from(scheduled.keys()).at(-1);
      const fn = scheduled.get(id);
      assert(fn, "expected a live timer");
      scheduled.delete(id);
      fn();
      for (let i = 0; i < 100 && plugin.busy; i++)
        await new Promise((resolve) => setTimeout(resolve, 5));
      assert(!plugin.busy);
    },
    clock,
  };
}

for (const mobile of [false, true]) {
  test(
    "plugin activation: fresh enable before host saves list " + mobile,
    async () => {
      const v = require("./fake.cjs").vault();
      const normal = v.adapter.read;
      let reads = 0;
      v.adapter.read = async () => {
        reads++;
        throw Error("not persisted yet");
      };
      const h = await launch({ mobile, existing: v });
      assert.equal(reads, 0);
      assert(h.plugin.service?.loaded && !h.plugin.service.s);
      assert.deepEqual(h.display, []);
      assert.equal(h.appState.values.size, 1);
      h.plugin.center();
      await h.plugin.active.ready;
      assert.equal(reads, 1);
      assert(!h.actions.has("开始连接"));
      assert.equal(h.appState.values.size, 1);
      assert.equal(h.saved.size, 0);
      h.plugin.active.close();
      v.adapter.read = normal;
      await login(h);
      assert(h.actions.has("加入远程库"));
      h.plugin.onunload();
    },
  );
  test(
    "plugin activation: no actions until the enabled list is valid " + mobile,
    async () => {
      const h = await launch({ mobile });
      const normal = h.v.adapter.read;
      for (const value of [
        "{",
        "{}",
        "[2]",
        "[]",
        '["other"]',
        JSON.stringify([manifest.id, "baidu-vault-sync"]),
        JSON.stringify(["qingzhu-netdisk-private-7c41d8", manifest.id]),
      ]) {
        h.v.adapter.read = async () => value;
        h.plugin.center();
        await h.plugin.active.ready;
        assert(!h.actions.has("开始连接"));
        assert.equal(h.appState.values.size, 1);
        assert.equal(h.api.uploads.length, 0);
        h.plugin.active.close();
      }
      h.v.adapter.read = normal;
      h.plugin.center();
      await h.plugin.active.ready;
      assert(h.actions.has("开始连接"));
      h.v.adapter.read = async () => "[]";
      await h.actions.get("开始连接")();
      assert(!h.actions.has("获取授权码"));
      assert.equal(h.saved.size, 0);
      h.plugin.onunload();
    },
  );
  test(
    "plugin activation: bound restore never accepts a competing writer " +
      mobile,
    async () => {
      const prev = await autoClient();
      prev.plugin.onunload();
      const { v, appState, saved, api } = prev;
      const before = structuredClone(appState.values);
      const orig = v.adapter.read;
      for (const ids of [
        null,
        "{",
        '["baidu-vault-sync"]',
        '["qingzhu-netdisk-private-7c41d8"]',
      ]) {
        v.adapter.read = async () => {
          if (ids === null) throw Error("unreadable");
          return ids;
        };
        const h = await launch({ mobile, existing: v, appState, saved, api });
        assert(!h.plugin.service);
        assert.equal(h.intervals.length, 0);
        assert.equal(h.timers.length, 0);
        assert.deepEqual(appState.values, before);
        h.plugin.onunload();
      }
      v.adapter.read = async () => "[]";
      const enabled = await launch({
        mobile,
        existing: v,
        appState,
        saved,
        api,
      });
      assert(enabled.plugin.service?.loaded);
      assert.deepEqual(appState.values, before);
      v.adapter.read = orig;
      enabled.plugin.center();
      await enabled.plugin.active.ready;
      assert(enabled.actions.has("查看同步差异"));
      enabled.plugin.onunload();
    },
  );
  test(
    "plugin activation: changed list stops an automatic task before any request " +
      mobile,
    async () => {
      const h = await launch({ mobile, data: { "existing.md": "original" } });
      await attach(h);
      await rules(h, [
        ["新文件上传前确认", false],
        ["前台自动同步", true],
      ]);
      h.plugin.active.close();
      const { plugin, v } = h;
      const calls = [];
      h.api.send = async () => {
        calls.push(true);
        throw Error("unexpected request");
      };
      v.adapter.read = async () => "[]";
      const before = plugin.service.s.last;
      await v.process(v.entries.get("existing.md"), () => "changed");
      h.events.get("modify")(v.entries.get("existing.md"));
      await h.fireTimer();
      assert.equal(calls.length, 0);
      assert(plugin.service.s.pause);
      assert.deepEqual(plugin.service.s.last, before);
      plugin.onunload();
    },
  );
  test(
    "plugin activation: changed binding during a read never restores a stale vault " +
      mobile,
    async () => {
      const prev = await autoClient();
      const { v, appState, api, saved } = prev;
      prev.plugin.onunload();
      const read = v.adapter.read;
      v.adapter.read = async (path) => {
        appState.saveLocalStorage("baidu-vault-sync-binding-v1", null);
        return read(path);
      };
      const next = await launch({ mobile, existing: v, appState, saved, api });
      assert(!next.plugin.service);
      assert.equal(next.intervals.length, 0);
      assert.equal(next.timers.length, 0);
      assert.equal(
        appState.loadLocalStorage("baidu-vault-sync-binding-v1"),
        null,
      );
      next.plugin.onunload();
    },
  );
}

test("stale open editor cannot overwrite an external edit", async () => {
  const h = await autoClient(false),
    f = h.v.entries.get("a.md");
  h.view.file = f;
  h.view.data = h.view.text = "test-me";
  await h.v.process(f, () => "new text outside editor");
  const n = h.api.uploads.length;
  await h.plugin.quick();
  assert.equal(await h.v.read(f), "new text outside editor");
  assert.equal(h.api.uploads.length, n);
  h.plugin.onunload();
});
for (const mobile of [false, true]) {
  test(
    "center navigation: one back, close, stale actions and no replay " + mobile,
    async () => {
      const h = await launch({ mobile });
      await attach(h);
      const center = h.plugin.active;
      const s = h.plugin.service.s;
      const calls = h.api.calls.length;
      assert(!h.buttons.has("返回上一级"));
      await h.actions.get("管理连接")();
      const old = h.buttons.get("返回上一级");
      assert.equal(old.icon, "arrow-left");
      assert(!h.actions.has("返回首页"));
      await h.actions.get("解除绑定")();
      const stale = h.actions.get("确认解绑");
      await old.onclick();
      assert.equal(center.title, "解除绑定");
      center.onHistoryBack();
      assert.equal(center.title, "管理连接");
      await stale();
      assert.equal(h.plugin.service.s, s);
      assert.equal(center.title, "管理连接");
      await h.actions.get("断开")();
      assert(center.scope.parent);
      center.scope.Escape({ repeat: true });
      center.scope.Escape({ isComposing: true });
      assert.equal(center.title, "确认断开");
      assert.equal(center.scope.Escape({}), false);
      assert.equal(center.title, "管理连接");
      center.onHistoryBack();
      assert(h.buttons.has("同步") && !h.buttons.has("返回上一级"));
      await h.actions.get("历史与恢复")();
      await h.actions.get("查看本机")();
      await h.actions.get("调整")();
      await h.buttons.get("返回上一级").onclick();
      assert.equal(center.title, "本机历史");
      center.onHistoryBack();
      assert.equal(center.title, "历史与恢复");
      center.onHistoryBack();
      assert(h.actions.has("管理连接"));
      assert.equal(h.api.calls.length, calls);
      center.onHistoryBack();
      assert(!h.plugin.active);
      h.plugin.onunload();
    },
  );
  test(
    "center navigation: offline back from restore keeps the selected item without retrying " +
      mobile,
    async () => {
      const h = await launch({
        mobile,
        data: { "a.md": "first", "b.md": "saved" },
      });
      await attach(h);
      await rules(h, [["新文件上传前确认", false]]);
      await manualSync(h);
      const f = h.v.entries.get("b.md");
      await h.v.process(f, () => "later");
      const center = h.plugin.active;
      for (const k of ["历史与恢复", "查看文件", "筛选", "筛选"])
        await h.actions.get(k)();
      h.dropdowns.get("选择").change("b.md");
      center.contentEl.scrollTop = 123;
      for (const k of ["查看", "查看云端版本", "对照", "核对恢复"])
        await h.actions.get(k)();
      assert.equal(center.title, "确认恢复");
      const stale = h.actions.get("确认恢复此版本");
      const calls = h.api.calls.length;
      h.nav.onLine = false;
      for (const title of ["版本对照", "云端版本", "版本历史", "选择文件"]) {
        center.onHistoryBack();
        assert.equal(center.title, title);
      }
      assert.equal(center.contentEl.scrollTop, 123);
      assert.equal(h.dropdowns.get("选择").value, "b.md");
      center.onHistoryBack();
      assert.equal(center.title, "历史与恢复");
      await stale();
      assert.equal(h.api.calls.length, calls);
      assert.equal(await h.v.read(f), "later");
      assert.equal(h.plugin.service.ledger.held.size, 0);
      center.close();
      assert(!h.plugin.active);
      h.plugin.onunload();
    },
  );
  test(
    "center navigation: unsaved rules survive back and close " + mobile,
    async () => {
      const h = await launch({ mobile });
      await attach(h);
      const view = h.plugin.active,
        previous = h.plugin.service.s;
      await h.actions.get("传输规则")();
      h.actions.get("editExclusions")("test/folder");
      view.onHistoryBack();
      assert.equal(view.title, "传输规则");
      const stale = h.buttons.get("放弃修改");
      h.buttons.get("继续编辑").onclick();
      stale.onclick();
      assert.equal(view.title, "传输规则");
      await h.actions.get("保存规则")();
      assert.equal(view.title, "核对新规则");
      view.close();
      assert.equal(h.plugin.active, view);
      view.onHistoryBack();
      assert.equal(view.title, "核对新规则");
      view.onHistoryBack();
      assert.equal(view.title, "传输规则");
      await h.buttons.get("返回上一级").onclick();
      h.buttons.get("放弃修改").onclick();
      assert(h.actions.has("传输规则"));
      assert.equal(h.plugin.service.s, previous);
      await h.actions.get("传输规则")();
      h.actions.get("editExclusions")("test/folder");
      view.close();
      h.buttons.get("放弃修改").onclick();
      assert(!h.plugin.active);
      assert.equal(h.plugin.service.s, previous);
      h.plugin.onunload();
    },
  );
}

test("editor changes while download is in progress, preserve both copies", async () => {
  const h = await autoClient(false);
  await h.plugin.quick();
  const other = await launch({ api: h.api });
  await attach(other, false);
  await manualSync(other);
  other.plugin.active.close();
  const f = other.v.entries.get("a.md");
  other.view.file = f;
  other.view.data = other.view.text = "test-me";
  await h.v.process(h.v.entries.get("a.md"), () => "remote");
  await h.plugin.quick();
  const send = h.api.send;
  let changed = false;
  h.api.send = async (req) => {
    const result = await send(req);
    if (
      req.url.includes("/download") &&
      decodeURIComponent(req.url).includes("/objects/")
    ) {
      other.view.text = "typing";
      changed = true;
    }
    return result;
  };
  await other.plugin.quick();
  assert(changed);
  assert.equal(other.view.text, "typing");
  assert.equal(await other.v.read(f), "test-me");
  assert.equal(other.plugin.service.s.recent.pending, 1);
  h.plugin.onunload();
  other.plugin.onunload();
});
test("empty remote listing cannot wipe local content or rewrite the remote", async () => {
  const h = await autoClient(false);
  await h.plugin.quick();
  const n = h.api.uploads.length,
    send = h.api.send;
  h.api.send = async (req) =>
    decodeURIComponent(req.url).includes("/journal&")
      ? { status: 200, json: { errno: 0, list: [] } }
      : send(req);
  await h.plugin.quick();
  assert(h.v.entries.has("a.md"));
  assert.equal(h.api.uploads.length, n);
  assert(h.plugin.service.s.recent.failed);
  h.plugin.onunload();
});
test("quota exhaustion stops additions, preserves the source and mode", async () => {
  const h = await autoClient();
  h.api.quota.used = h.api.quota.total;
  const n = h.api.uploads.length;
  await h.fireTimer();
  const s = h.plugin.service.s;
  assert.equal(s.mode, "sync");
  assert.equal(s.autoSync, true);
  assert(s.pause);
  assert.equal(s.recent.up, 0);
  assert.equal(h.api.uploads.length, n);
  assert.equal(await h.v.read(h.v.entries.get("a.md")), "test-me");
  h.plugin.onunload();
});
test("corrupt or missing local ledger prevents outgoing writes on restart", async () => {
  const h = await autoClient();
  await h.fireTimer();
  const c = h.plugin.service;
  const path = ".bvs-history-v1/ledger-" + c.s.ledger + ".json";
  assert(h.v.entries.has(path));
  h.plugin.onunload();
  const n = h.api.uploads.length;
  h.v.entries.get(path).data = new ArrayBuffer(0);
  const b = await launch({
    api: h.api,
    appState: h.appState,
    existing: h.v,
    saved: h.saved,
  });
  assert(b.plugin.service.loadingError);
  await b.fireTimer();
  assert.equal(h.api.uploads.length, n);
  await b.v.createBinary("extra.md", new TextEncoder().encode("hold").buffer);
  b.plugin.center();
  await b.plugin.active.ready;
  await b.actions.get("检查本机记录")();
  assert(b.plugin.service.loadingError);
  assert.equal(h.api.uploads.length, n);
  await b.actions.get("确认重建")();
  assert(!b.plugin.service.loadingError);
  assert(b.v.entries.has(path));
  assert.equal(b.v.entries.get(path).data.byteLength, 0);
  assert(!b.plugin.service.s.ready);
  assert(b.plugin.service.ledger.held.has("extra.md"));
  assert(b.plugin.service.ledger.base.has("a.md"));
  assert.equal(h.api.uploads.length, n);
  b.plugin.onunload();
});

for (const mobile of [false, true]) {
  for (const oneWay of [false, true]) {
    test(
      "retry feedback: updated editor needs recheck, not network " +
        mobile +
        "/" +
        oneWay,
      async () => {
        const h = await launch({ mobile, data: { "a.md": "before" } });
        await attach(h);
        await rules(h, [
          ...(oneWay
            ? [
                ["传输模式", "oneway"],
                ["自动上传", true],
              ]
            : [["前台自动同步", true]]),
          ["新文件上传前确认", false],
        ]);
        const c = h.plugin.service,
          f = h.v.entries.get("a.md");
        h.plugin.active.close();
        h.view.file = f;
        h.view.data = h.view.text = "before";
        const read = h.v.read;
        let once = true;
        h.v.read = async (file) => {
          const value = await read(file);
          if (file === f && once) {
            once = false;
            h.view.text = "newer";
          }
          return value;
        };
        const icon = mobile ? h.view.action : h.plugin.status;
        await h.fireTimer();
        assert.equal(once, false);
        assert(c.retryAt > Date.now() + h.clock.offset);
        assert.equal(icon.dataset.status, "存在修改");
        assert.equal(icon["aria-disabled"], "true");
        assert.equal(c.s.recent.failed, 0);
        assert.equal(c.s.pause, "");
        assert.equal(journalPaths(h).length, 1);
        assert(!h.display.some((v) => v.includes("正在等待重新核对")));
        h.nav.onLine = false;
        assert.equal(c.display(), "等待网络");
        h.nav.onLine = true;
        await h.v.process(f, () => "newer");
        h.view.data = "newer";
        h.clock.offset += 20000;
        await h.fireTimer();
        assert.equal(c.s.last.up, 1);
        assert.equal(icon.dataset.status, "已完成");
        assert.equal(await h.v.read(f), "newer");
        assert.equal(journalPaths(h).length, 2);
        h.plugin.onunload();
      },
    );
  }
}

test("one fenced writer wins, losing automatic peer keeps its draft for conflict review", async () => {
  const desktop = await autoClient();
  await desktop.fireTimer();
  const api = desktop.api,
    mobile = await launch({ mobile: true, api });
  await attach(mobile, false);
  await manualSync(mobile);
  mobile.plugin.active.close();
  const send = api.send,
    c = desktop.plugin.service,
    b = mobile.plugin.service;
  try {
    for (const [h, text] of [
      [desktop, "desktop"],
      [mobile, "mobile"],
    ]) {
      assert.equal(await h.v.read(h.v.entries.get("a.md")), "test-me");
      await h.v.process(h.v.entries.get("a.md"), () => text);
      h.events.get("modify")(h.v.entries.get("a.md"));
    }
    let paused = false;
    api.send = async (req) => {
      if (
        !paused &&
        typeof req.body === "string" &&
        new URLSearchParams(req.body).get("path")?.includes("/sequence/") &&
        new URL(req.url).searchParams.get("method") === "precreate"
      ) {
        paused = true;
        await b.run("sync", "manual", () => {}, b.check);
      }
      return send(req);
    };
    await assert.rejects(
      c.run("sync", "automatic", () => {}, c.check),
      /其他设备刚刚提交/,
    );
    assert(paused);
    assert(!c.s.pending && !c.s.pause && !c.s.retryJournal && !c.s.inFlight);
    assert(c.s.autoSync);
    const { plan } = await c.inspect("sync", () => {}, c.check);
    const row = plan.rows.find((r) => r.path === "a.md");
    assert.equal(row.kind, "conflict");
    assert.equal(row.heads.length, 1);
    assert.equal(
      await desktop.v.read(desktop.v.entries.get("a.md")),
      "desktop",
    );
    assert.equal(await mobile.v.read(mobile.v.entries.get("a.md")), "mobile");
    assert.equal(journalPaths(desktop).length, 3);
  } finally {
    api.send = send;
    mobile.plugin.onunload();
    desktop.plugin.onunload();
  }
});

async function oneWayClient(
  mobile = false,
  data = { "a.md": "one" },
  more = [],
) {
  const h = await launch({ data, mobile });
  await attach(h);
  await rules(h, [
    ["传输模式", "oneway"],
    ["自动上传", true],
    ["新文件上传前确认", false],
    ...more,
  ]);
  h.plugin.active.close();
  return h;
}
async function editNote(h, path, text) {
  const file = h.v.entries.get(path);
  await h.v.process(file, () => text);
  h.events.get("modify")(file);
}
for (const mobile of [false, true]) {
  test(
    "one-way open, trailing edits, no idle work, offline and reopen: " + mobile,
    async () => {
      const h = await oneWayClient(mobile);
      const c = h.plugin.service;
      await h.fireTimer();
      assert.equal(c.s.last.up, 1);
      assert.equal(journalPaths(h).length, 2);
      const count = h.api.calls.length;
      const before = h.timers.length;
      h.clock.offset += 10 * 86400000;
      await h.plugin.tick();
      h.plugin.center();
      await h.plugin.active.ready;
      h.plugin.active.close();
      assert.equal(h.timers.length, before);
      assert.equal(h.api.calls.length, count);
      await editNote(h, "a.md", "two");
      assert(h.timers.at(-1) > 59000 && h.timers.at(-1) <= 60000);
      h.clock.offset += 40000;
      await editNote(h, "a.md", "six");
      h.clock.offset += 30000;
      await h.fireTimer();
      await h.plugin.tick();
      assert.equal(h.api.calls.length, count);
      h.clock.offset += 30001;
      await h.fireTimer();
      assert.equal(journalPaths(h).length, 3);
      assert.equal(c.s.last.up, 1);
      const first = c.ledger.base.get("a.md").hash;
      await editNote(h, "a.md", "ten");
      h.nav.onLine = false;
      h.clock.offset += 60001;
      await h.fireTimer();
      assert.equal(journalPaths(h).length, 3);
      h.nav.onLine = true;
      h.dom.online();
      await h.fireTimer();
      assert.equal(journalPaths(h).length, 4);
      assert.notEqual(c.ledger.base.get("a.md").hash, first);
      await editNote(h, "a.md", "new");
      h.plugin.onunload();
      const b = await launch({
        mobile,
        api: h.api,
        existing: h.v,
        appState: h.appState,
        saved: h.saved,
      });
      await b.fireTimer();
      assert.equal(journalPaths(h).length, 5);
      const n = b.api.calls.length;
      b.clock.offset += 14 * 86400000;
      await b.plugin.tick();
      assert.equal(b.api.calls.length, n);
      b.plugin.onunload();
    },
  );
  for (const sync of [true, false])
    test(
      "100 aligned files: equal-size/equal-time edit rereads only edited path " +
        sync +
        "/" +
        mobile,
      async () => {
        const h = await launch({
          mobile,
          data: Object.fromEntries(
            Array.from({ length: 100 }, (_, i) => ["note" + i + ".md", "abc"]),
          ),
        });
        await attach(h);
        await rules(h, [
          ["新文件上传前确认", false],
          ...(sync
            ? [["前台自动同步", true]]
            : [
                ["传输模式", "oneway"],
                ["自动上传", true],
              ]),
        ]);
        h.plugin.active.close();
        await h.fireTimer();
        assert.equal(h.plugin.service.s.last.up, 100);
        const set = new Set();
        const read = h.v.readBinary;
        h.v.readBinary = async (f) => {
          set.add(f.path);
          return read(f);
        };
        await editNote(h, "note22.md", "XYZ");
        h.clock.offset += 60001;
        await h.fireTimer();
        assert.deepEqual([...set], ["note22.md"]);
        assert.equal(h.plugin.service.s.last.up, 1);
        assert.equal(journalPaths(h).length, 3);
        h.plugin.onunload();
      },
    );
}
for (const limited of [true, false])
  test(
    "deferred attachment never causes autonomous polling: " + limited,
    async () => {
      const h = await oneWayClient(
        true,
        {
          "a.md": "one",
          "file.pdf": limited ? new ArrayBuffer(16 * 1024 ** 2 + 1) : "sample",
        },
        [
          ["上传附件", true],
          ["下载附件", true],
          ["非 Wi-Fi 网络", limited ? "all" : "notes"],
        ],
      );
      h.nav.connection = { type: "cellular" };
      await h.fireTimer();
      const c = h.plugin.service;
      assert.equal(c.s.last.up, 1);
      assert.equal(c.s.recent.deferred, 1);
      const n = h.api.calls.length;
      for (let i = 0; i < 6; i++) {
        h.clock.offset += 60000;
        await h.plugin.tick();
      }
      assert.equal(h.api.calls.length, n);
      await editNote(h, "a.md", "two");
      h.clock.offset += 60001;
      await h.fireTimer();
      assert.equal(journalPaths(h).length, 3);
      assert.equal(c.s.recent.deferred, 1);
      h.nav.connection.type = "wifi";
      h.dom.online();
      if (!limited) await h.fireTimer();
      assert.equal(journalPaths(h).length, limited ? 3 : 4);
      assert.equal(c.ledger.base.has("file.pdf"), !limited);
      const count = h.api.calls.length;
      await h.plugin.tick();
      assert.equal(h.api.calls.length, count);
      h.plugin.onunload();
    },
  );

test("retry feedback: a rate limit is not an offline device, including on restart", async () => {
  const a = await autoClient(),
    original = a.api.send;
  a.api.send = async () => ({ status: 429, json: {} });
  await a.fireTimer();
  assert.equal(a.plugin.status.dataset.status, "等待重试");
  assert.equal(a.plugin.status["aria-disabled"], "true");
  assert(a.plugin.service.s.recent.failed);
  a.plugin.onunload();
  const b = await launch({
    api: a.api,
    appState: a.appState,
    existing: a.v,
    saved: a.saved,
  });
  assert.equal(b.plugin.service.display(), "等待重试");
  b.nav.onLine = false;
  assert.equal(b.plugin.service.display(), "等待网络");
  b.nav.onLine = true;
  b.api.send = original;
  b.clock.offset += 80000;
  await b.fireTimer();
  assert.equal(b.plugin.status.dataset.status, "已完成");
  assert.equal(journalPaths(b).length, 2);
  b.plugin.onunload();
});
for (const cancel of [false, true])
  test(
    "remote restore picker stays cancellable until listing ends " + cancel,
    async () => {
      const h = await launch();
      await attach(h);
      const original = h.plugin.service.s.id,
        writes = h.api.uploads.length;
      await h.actions.get("历史与恢复")();
      await h.actions.get("选择来源")();
      const send = h.api.send;
      let during;
      h.api.send = async (req) => {
        if (new URL(req.url).searchParams.get("dir")?.endsWith("/checkpoint")) {
          h.plugin.active.onHistoryBack();
          during = [h.plugin.active.title, h.display.at(-1)];
          if (cancel) h.buttons.get("停止并关闭").onclick();
        }
        return send(req);
      };
      await h.actions.get("按远程库找回")();
      assert.deepEqual(during, ["找回其他资料", "正在查找恢复点"]);
      assert.equal(h.api.uploads.length, writes);
      assert.equal(h.plugin.service.s.id, original);
      if (cancel) assert(!h.plugin.active);
      else assert.equal(h.plugin.active.title, "选择恢复来源");
      h.plugin.onunload();
    },
  );

test("retry feedback: automatic edit followed by an authorization failure still alerts", async () => {
  const h = await autoClient(),
    c = h.plugin.service;
  const f = h.v.entries.get("a.md");
  h.view.file = f;
  h.view.text = h.view.data = "test-me";
  const read = h.v.read;
  h.v.read = async (file) => {
    const data = await read(file);
    h.view.text = "editing";
    return data;
  };
  await h.fireTimer();
  assert(c.s.recent.recheck);
  h.v.read = read;
  h.view.file = undefined;
  h.clock.offset += 20000;
  h.api.send = async () => ({ status: 200, json: { errno: 110 } });
  await h.fireTimer();
  assert.equal(h.plugin.status.dataset.status, "异常暂停");
  assert(c.s.autoSync && !c.s.recent.recheck && c.s.recent.failed === 1);
  assert(h.display.some((v) => v.includes("授权无效")));
  assert.equal(journalPaths(h).length, 1);
  h.plugin.onunload();
});

for (const mobile of [false, true])
  test("deferred alone is neither pending nor complete " + mobile, async () => {
    const h = await launch({ mobile });
    await attach(h);
    const c = h.plugin.service;
    h.plugin.active.close();
    await h.plugin.quick();
    c.s.recent.deferred = 1;
    h.plugin.refresh();
    assert.equal(
      (mobile ? h.view.action : h.plugin.status).dataset.status,
      "部分暂缓",
    );
    h.plugin.center();
    await h.plugin.active.ready;
    assert(h.display.some((l) => l.includes("当前状态：部分暂缓")));
    c.s.recent.pending = 1;
    assert.equal(c.display(), "待处理");
    c.s.recent.pending = 0;
    c.dirty = true;
    assert.equal(c.display(), "存在修改");
    h.nav.onLine = false;
    assert.equal(c.display(), "等待网络");
    c.s.pause = "protected";
    assert.equal(c.display(), "异常暂停");
    h.plugin.onunload();
  });
test("retry feedback: pending files and uncertain writes outrank connectivity", async () => {
  const h = await autoClient(),
    c = h.plugin.service;
  h.nav.onLine = false;
  assert.equal(c.display(), "等待网络");
  c.s.recent.pending = 1;
  assert.equal(c.display(), "待处理");
  c.s.recent.pending = 0;
  c.s.inFlight = "automatic";
  assert.equal(c.display(), "待处理");
  c.s.pause = "review";
  assert.equal(c.display(), "异常暂停");
  h.plugin.onunload();
});

async function autoClient(automatic = true) {
  const h = await launch({ data: { "a.md": "test-me" } });
  await attach(h);
  await rules(h, [
    ["新文件上传前确认", false],
    ["前台自动同步", automatic],
  ]);
  h.plugin.active.close();
  return h;
}
const journalPaths = (h) =>
  [...h.api.nodes.keys()].filter((name) => name.includes("/journal/"));
for (const landed of [true, false])
  test(
    "automatic journal network failure, confirmed on server: " + landed,
    async () => {
      const h = await autoClient();
      const c = h.plugin.service;
      const send = h.api.send;
      let path;
      h.api.send = async (req) => {
        const p =
          typeof req.body === "string"
            ? new URLSearchParams(req.body).get("path")
            : "";
        if (
          !path &&
          p?.includes("/journal/") &&
          new URL(req.url).searchParams.get("method") === "create"
        ) {
          path = p;
          if (landed) await send(req);
          throw Error("dropped");
        }
        return send(req);
      };
      await h.fireTimer();
      assert(path);
      assert(c.s.pending);
      assert.equal(c.s.pause, "");
      assert(c.retryAt > Date.now());
      assert.equal(c.s.autoSync, true);
      assert.equal(journalPaths(h).length, landed ? 2 : 1);
      h.clock.offset += 100000;
      await h.fireTimer();
      assert.equal(c.s.pending, undefined);
      assert.equal(c.s.pause, "");
      assert.equal(c.s.inFlight, undefined);
      assert(journalPaths(h).includes(path));
      assert.equal(journalPaths(h).length, 2);
      assert(c.ledger.base.get("a.md"));
      await h.plugin.tick();
      assert.equal(journalPaths(h).length, 2);
      h.plugin.onunload();
    },
  );
test("rate limit backs off; expired account pauses but automatic preference persists", async () => {
  const h = await autoClient(),
    c = h.plugin.service;
  h.api.send = async () => ({ status: 429, json: {} });
  await h.fireTimer();
  const at = c.retryAt;
  assert(at >= Date.now() + 58000);
  h.clock.offset += 80000;
  await h.fireTimer();
  assert(c.retryAt >= Date.now() + 198000);
  h.clock.offset += 240000;
  h.api.send = async () => ({ status: 200, json: { errno: 110 } });
  await h.fireTimer();
  assert(c.s.pause);
  assert(c.s.autoSync);
  assert.equal(h.plugin.status["aria-disabled"], "true");
  h.plugin.onunload();
});

test("manual unknown receipt: no automatic retry after restart or network return", async () => {
  const h = await autoClient(false),
    send = h.api.send;
  let lost = false;
  h.api.send = async (req) => {
    const value = await send(req),
      p =
        typeof req.body === "string" &&
        new URLSearchParams(req.body).get("path");
    if (
      !lost &&
      p &&
      p.includes("/journal/") &&
      req.url.includes("method=create")
    ) {
      lost = true;
      throw Error("lost");
    }
    return value;
  };
  await h.plugin.quick();
  assert(lost && h.plugin.service.s.pending && h.plugin.service.s.pause);
  const n = h.api.calls.length;
  h.plugin.onunload();
  const b = await launch({
    api: h.api,
    appState: h.appState,
    saved: h.saved,
    existing: h.v,
  });
  await b.fireTimer();
  assert.equal(h.api.calls.length, n);
  b.plugin.center();
  await b.plugin.active.ready;
  await b.actions.get("重新核验")();
  assert(!b.plugin.service.s.pending);
  assert(!b.plugin.service.s.ready);
  await b.actions.get("核对传输范围")();
  await b.actions.get("确认范围")();
  await manualSync(b);
  assert.equal(journalPaths(h).length, 2);
  b.plugin.onunload();
});
test("moving into an excluded folder cannot delete original remotely", async () => {
  const h = await autoClient(false);
  await h.plugin.quick();
  const f = h.v.entries.get("a.md");
  await h.v.rename(f, ".hidden/a.md");
  h.events.get("rename")(f, "a.md");
  await h.plugin.quick();
  assert.equal(journalPaths(h).length, 2);
  assert.equal(h.plugin.service.s.recent.removed, 0);
  assert.equal(h.plugin.service.s.recent.pending, 1);
  h.plugin.onunload();
});

async function login(h) {
  const { plugin, actions, fields, buttons, modalWindow } = h;
  plugin.center();
  await plugin.active.ready;
  await actions.get("开始连接")();
  ["fake-key", "fake-secret", "/apps/测试"].forEach(
    (value, i) => (fields[i].el.value = value),
  );
  await actions.get("获取授权码")();
  const copy = buttons.get("复制授权码");
  assert(copy);
  assert.equal(copy.icon, "copy");
  let code;
  modalWindow.navigator.clipboard = {
    writeText: async (value) => {
      code = value;
    },
  };
  await copy.onclick();
  assert.equal(copy.icon, "check");
  assert.equal(code, "ABCD");
  await actions.get("检查授权")();
  assert(actions.has("创建远程库"));
}
for (const mobile of [true, false]) {
  test(
    "remote discovery never opens unrelated vaults or drops a failed selection " +
      mobile,
    async () => {
      const first = await autoClient(false);
      await first.plugin.quick();
      const { api } = first;
      const id = first.plugin.service.s.id;
      const other = await launch({ api });
      await attach(other);
      const otherId = other.plugin.service.s.id;
      const join = await launch({ api, mobile });
      await login(join);
      const send = api.send,
        reads = [];
      let blocked = true;
      api.send = async (req) => {
        const q = new URL(req.url).searchParams;
        const dir = q.get("dir") || q.get("path");
        if (dir && dir.includes("/unified-vaults-v2/")) {
          reads.push(dir);
          if (blocked && dir.includes("/" + id + "/"))
            return { status: 200, json: { errno: 31034 } };
        }
        return send(req);
      };
      const n = api.uploads.length;
      await join.actions.get("加入远程库")();
      const choices = join.dropdowns.get("选择");
      assert.equal(choices.options.length, 2);
      assert.equal(reads.length, 0);
      choices.change(id);
      await join.actions.get("核对远程库")();
      assert(!join.plugin.service.s && !join.actions.has("确认加入"));
      assert(join.display.some((x) => x.includes("31034")));
      assert.equal(join.plugin.active.title, "加入远程库");
      blocked = false;
      await join.actions.get("核对远程库")();
      assert(join.actions.has("确认加入"));
      assert(reads.length > 0 && !reads.some((x) => x.includes(otherId)));
      await join.actions.get("确认加入")();
      assert.equal(join.plugin.service.s.id, id);
      assert(!join.plugin.service.s.ready);
      assert.equal(api.uploads.length, n);
      for (const h of [first, other, join]) h.plugin.onunload();
    },
  );
}
for (const mobile of [false, true]) {
  test(
    "remote discovery names are optional metadata, not permission to bind " +
      mobile,
    async () => {
      const first = await autoClient(false);
      await first.plugin.quick();
      const { api } = first,
        id = first.plugin.service.s.id;
      const other = await launch({ api });
      await attach(other);
      const peer = other.plugin.service.s.id;
      const join = await launch({ api, mobile });
      await login(join);
      await join.actions.get("加入远程库")();
      const send = api.send,
        reads = [];
      let broken = true;
      api.send = async (req) => {
        const q = new URL(req.url).searchParams;
        const file = q.get("dir") || q.get("path");
        if (file) {
          reads.push(file);
          if (broken && file.includes("/" + peer + "/journal"))
            return { status: 200, json: { errno: 31034 } };
        }
        return send(req);
      };
      join.dropdowns.get("选择").change(id);
      await join.actions.get("读取库名")();
      assert(join.display.some((x) => x.includes("1 个库未能读取名称")));
      const opts = () => new Map(join.dropdowns.get("选择").options);
      assert.equal(opts().get(id), id.slice(0, 8) + " · Demo");
      assert(opts().get(peer).includes("待核对"));
      broken = false;
      await join.actions.get("读取库名")();
      assert.equal(opts().get(peer), peer.slice(0, 8) + " · Demo");
      assert.equal(join.dropdowns.get("选择").value, id);
      assert(reads.length && reads.every((x) => x.includes("/journal")));
      assert(!join.actions.has("确认加入") && !join.actions.has("读取库名"));
      const page = [...api.nodes.keys()].find((k) =>
        k.includes("/" + id + "/pages/"),
      );
      assert(page);
      const record = api.nodes.get(page);
      api.nodes.delete(page);
      await join.actions.get("核对远程库")();
      assert(join.display.some((x) => x.includes("索引缺页")));
      assert(!join.actions.has("确认加入") && !join.plugin.service.s);
      api.nodes.set(page, record);
      await join.actions.get("核对远程库")();
      assert(join.actions.has("确认加入"));
      first.plugin.center();
      await first.plugin.active.ready;
      await first.actions.get("管理连接")();
      await first.actions.get("修改名称")();
      first.fields.at(-1).el.value = "新库名";
      await first.actions.get("保存名称")();
      assert.equal(first.plugin.service.s.name, "新库名");
      await join.actions.get("确认加入")();
      assert(!join.plugin.service.s);
      assert(join.display.some((x) => x.includes("其他设备刚刚提交")));
      join.plugin.active.onHistoryBack();
      await join.actions.get("核对远程库")();
      assert(join.display.some((x) => x.includes("新库名")));
      join.plugin.active.onHistoryBack();
      assert.equal(opts().get(id), "新库名");
      assert.equal(join.dropdowns.get("选择").value, id);
      for (const h of [join, other, first]) h.plugin.onunload();
    },
  );
}
test("remote discovery: cancel during the first read stops the queue and cannot join", async () => {
  for (const label of ["核对远程库", "读取库名"]) {
    const first = await autoClient(false);
    await first.plugin.quick();
    const { api } = first;
    const join = await launch({ api, mobile: true });
    await login(join);
    await join.actions.get("加入远程库")();
    const send = api.send,
      n = api.uploads.length;
    let stopped = false;
    api.send = async (req) => {
      const q = new URL(req.url).searchParams;
      if (q.get("path")?.includes("/journal/") && !stopped) {
        stopped = join.display.some((x) => x.includes("核对远程提交 1 / "));
        join.buttons.get("停止并关闭").onclick();
      }
      return send(req);
    };
    await join.actions.get(label)();
    assert(stopped);
    assert.equal(join.dialogs.size, 0);
    assert(!join.plugin.service.s);
    assert.equal(n, api.uploads.length);
    for (const h of [join, first]) h.plugin.onunload();
  }
});
async function attach(h, create = true) {
  const { plugin, actions } = h;
  await login(h);
  if (create) {
    await actions.get("创建远程库")();
    await actions.get("确认创建")();
  } else {
    await actions.get("加入远程库")();
    await actions.get("核对远程库")();
    await actions.get("确认加入")();
  }
  assert(plugin.service.s);
  assert.equal(plugin.service.s.ready, false);
  await actions.get("核对传输范围")();
  await actions.get("确认范围")();
  assert(plugin.service.s.ready);
}
async function manualSync(h) {
  assert(!h.actions.has("立即同步"));
  h.plugin.active.close();
  await h.plugin.quick();
  h.plugin.center();
  await h.plugin.active.ready;
}
async function rules(h, values) {
  const choice = values.find(([k]) => k === "传输模式");
  if (choice)
    await h.buttons.get(choice[1] === "oneway" ? "单向传输" : "同步").onclick();
  const ordinary = values.filter(
    ([k]) => !["传输模式", "前台自动同步", "自动上传"].includes(k),
  );
  if (ordinary.length) {
    await h.actions.get("传输规则")();
    for (const [k, val] of ordinary) await h.actions.get(k)(val);
    await h.actions.get("保存规则")();
    if (h.actions.has("确认保存")) await h.actions.get("确认保存")();
  }
  for (const [k, val] of values)
    if (k === "前台自动同步" || k === "自动上传") {
      if (h.toggles.get(k).value !== val) await h.actions.get(k)(val);
    }
  if (h.actions.has("确认并启用自动上传")) {
    assert(!h.plugin.service.s.autoUpload && !h.plugin.service.s.ready);
    await h.actions.get("确认并启用自动上传")();
    assert(h.plugin.service.s.ready && h.plugin.service.s.autoUpload);
  } else if (!h.plugin.service.s.ready) {
    await h.actions.get("核对传输范围")();
    await h.actions.get("确认范围")();
  } else {
    if (h.plugin.service.s.mode === "sync")
      assert(values.every(([k]) => k === "前台自动同步"));
    assert(!h.plugin.service.s.review);
  }
}
for (const mobile of [false, true]) {
  test(
    "unbound status reflects connection, never an inferred task " + mobile,
    async () => {
      const icon = (h) => (mobile ? h.view.action : h.plugin.status);
      const check = (h) => {
        const el = icon(h);
        assert.equal(el["aria-disabled"], "true");
        assert.equal(el.dataset.status, "未连接");
        assert.equal(el["aria-label"], "Penvoryn · 未连接");
        assert.equal(el.tooltip, el["aria-label"]);
      };
      const h = await launch({ mobile });
      const count = h.api.calls.length;
      check(h);
      h.plugin.center();
      await h.plugin.active.ready;
      await h.buttons.get("单向传输").onclick();
      h.plugin.active.close();
      check(h);
      h.plugin.onunload();
      const b = await launch({
        mobile,
        appState: h.appState,
        saved: h.saved,
        api: h.api,
      });
      try {
        check(b);
        await b.plugin.quick();
        assert.equal(b.api.calls.length, count);
        assert(!b.plugin.active);
        await attach(b);
        b.plugin.active.close();
        assert.equal(b.plugin.service.s.mode, "oneway");
        assert.equal(icon(b)["aria-disabled"], "false");
        assert.match(icon(b).tooltip, /手动单向传输.*选择上传或下载/);
      } finally {
        b.plugin.onunload();
      }
    },
  );
  test(
    "unique mode before login and through first bind; no mode inside rules or account " +
      mobile,
    async () => {
      const h = await launch({ mobile });
      h.plugin.center();
      await h.plugin.active.ready;
      assert.equal(h.display[0], "传输模式");
      assert.equal(h.buttons.get("同步")["aria-pressed"], "true");
      const count = h.api.calls.length;
      await h.buttons.get("单向传输").onclick();
      assert.equal(h.buttons.get("单向传输")["aria-pressed"], "true");
      assert.equal(h.api.calls.length, count);
      assert.equal(h.toggles.size, 0);
      h.plugin.onunload();
      const b = await launch({
        mobile,
        appState: h.appState,
        saved: h.saved,
        api: h.api,
      });
      await login(b);
      assert.equal(b.buttons.get("单向传输")["aria-pressed"], "true");
      await b.actions.get("创建远程库")();
      assert(!b.dropdowns.has("工作模式") && !b.buttons.has("单向传输"));
      await b.actions.get("确认创建")();
      assert.equal(b.plugin.service.s.mode, "oneway");
      assert(!b.toggles.get("自动上传").value);
      assert(!b.actions.has("前台自动同步"));
      assert(!b.actions.has("下载至本机"));
      await b.actions.get("核对传输范围")();
      await b.actions.get("确认范围")();
      assert(b.actions.has("上传至云端") && b.actions.has("下载至本机"));
      assert(!b.actions.has("查看同步差异"));
      await b.actions.get("传输规则")();
      assert(!b.buttons.has("同步") && !b.dropdowns.has("工作模式"));
      assert.deepEqual(
        [...b.toggles.keys()],
        [
          "新文件上传前确认",
          "上传附件",
          "下载附件",
          ...(mobile ? [] : ["完整性核对设备"]),
        ],
      );
      assert.equal(b.dropdowns.has("非 Wi-Fi 网络"), mobile);
      await b.buttons.get("返回上一级").onclick();
      await b.actions.get("管理连接")();
      assert(
        !b.buttons.has("同步") &&
          !b.actions.has("切换工作模式") &&
          !b.dropdowns.has("工作模式"),
      );
      b.plugin.onunload();
    },
  );
  test(
    "native toggle + matching action, event upload and stale callbacks: " +
      mobile,
    async () => {
      const h = await launch({ mobile });
      await attach(h);
      const c = h.plugin.service;
      const id = c.s.id;
      const at = h.api.calls.length;
      const oldSync = h.actions.get("前台自动同步");
      const stale = h.actions.get("查看同步差异");
      assert(!h.toggles.has("自动上传"));
      await Promise.all([h.buttons.get("单向传输").onclick(), oldSync(true)]);
      await stale();
      assert.equal(c.s.mode, "oneway");
      assert.equal(c.s.autoSync, false);
      assert.equal(c.s.id, id);
      assert(!c.s.ready && !c.s.autoUpload);
      assert(!h.dropdowns.has("上传间隔"));
      assert(!h.actions.has("查看同步差异"));
      await h.actions.get("自动上传")(true);
      assert(!c.s.ready && !c.s.autoUpload);
      assert(!h.dropdowns.has("上传间隔") && !h.actions.has("保存定时"));
      assert(!h.fields.some((f) => f.el.type === "time"));
      assert(h.api.calls.length > at);
      assert.equal(journalPaths(h).length, 1);
      await h.actions.get("确认并启用自动上传")();
      assert(c.s.autoUpload);
      assert(
        c.s.ready && h.actions.has("上传至云端") && h.actions.has("下载至本机"),
      );
      const after = h.api.calls.length;
      await h.buttons.get("同步").onclick();
      assert(!c.s.ready && c.s.autoUpload && !c.s.autoSync);
      assert(!h.dropdowns.has("上传间隔") && !h.toggles.has("自动上传"));
      await h.buttons.get("单向传输").onclick();
      assert(h.toggles.get("自动上传").value);
      assert(!h.dropdowns.has("上传间隔"));
      await h.actions.get("自动上传")(false);
      assert(!c.s.autoUpload && !h.dropdowns.has("上传间隔"));
      assert.equal(h.api.calls.length, after);
      h.plugin.onunload();
    },
  );
  test(
    "paused task and failed local save do not authorize the wrong mode: " +
      mobile,
    async () => {
      const h = await launch({ mobile });
      await attach(h);
      const c = h.plugin.service;
      const save = c.save;
      c.save = async () => {
        throw Error("disk");
      };
      await h.actions.get("前台自动同步")(true);
      assert(!h.toggles.get("前台自动同步").value && !c.s.autoSync);
      c.save = save;
      h.plugin.active.close();
      c.s.pause = "review";
      h.plugin.center();
      await h.plugin.active.ready;
      assert(
        h.buttons.get("单向传输").disabled &&
          h.toggles.get("前台自动同步").disabled,
      );
      await h.buttons.get("单向传输").onclick();
      assert(c.s.mode === "sync" && h.actions.has("重新核验"));
      h.plugin.onunload();
    },
  );
  test(
    "settings: unchanged rules and automation toggles retain confirmed scope " +
      mobile,
    async () => {
      const h = await launch({
        mobile,
        data: { "new.md": "not yet approved" },
      });
      await attach(h);
      const s = h.plugin.service.s;
      const count = h.api.calls.length;
      await h.actions.get("传输规则")();
      await h.actions.get("保存规则")();
      assert.equal(h.plugin.service.s, s);
      assert(h.display.includes("规则没有变化。"));
      assert.equal(h.api.calls.length, count);
      await h.actions.get("前台自动同步")(true);
      const generation = h.plugin.service.s.generation;
      assert(h.plugin.service.s.ready && h.plugin.service.s.autoSync);
      assert.equal(generation, s.generation);
      assert(!h.actions.has("核对传输范围"));
      assert(h.actions.has("查看同步差异"));
      assert.equal(h.api.calls.length, count);
      await h.actions.get("前台自动同步")(false);
      assert(h.plugin.service.s.ready && !h.plugin.service.s.autoSync);
      assert.equal(h.plugin.service.s.generation, generation);
      assert(!h.actions.has("立即同步"));
      await h.actions.get("前台自动同步")(true);
      assert(h.plugin.service.s.ready && h.plugin.service.s.autoSync);
      assert.equal(h.plugin.service.s.generation, generation);
      assert.equal(h.api.calls.length, count);
      assert(!h.actions.has("核对传输范围"));
      assert(h.actions.has("查看同步差异"));
      h.plugin.active.close();
      await h.fireTimer();
      assert.equal(h.plugin.service.s.recent.pending, 1);
      assert.equal(objectWrites(h).length, 0);
      assert.equal(journalPaths(h).length, 1);
      h.plugin.onunload();
    },
  );
  test(
    "same release: login, copy, manual save, changed button and auto-only state " +
      mobile,
    async () => {
      const h = await launch({ mobile, data: { "a.md": "initial" } });
      await attach(h);
      const { plugin, api, view } = h;
      const c = plugin.service;
      await rules(h, [["新文件上传前确认", false]]);
      plugin.active.close();
      const icon = mobile ? view.action : plugin.status;
      assert.equal(icon["aria-disabled"], "false");
      view.file = h.v.entries.get("a.md");
      view.text = "edited";
      const initial = api.uploads.length;
      view.fail = true;
      await plugin.quick();
      assert.equal(api.uploads.length, initial);
      view.fail = false;
      await Promise.all([plugin.quick(), plugin.quick()]);
      assert.equal(c.s.last?.up, 1);
      assert.equal(
        c.ledger.base.get("a.md")?.hash,
        require("node:crypto")
          .createHash("sha256")
          .update("edited")
          .digest("hex"),
      );
      const total = api.uploads.length;
      await plugin.quick();
      assert.equal(api.uploads.length, total);
      assert.equal(c.s.last.up, 1);
      assert.equal(c.s.recent.up, 0);
      plugin.center();
      await plugin.active.ready;
      await rules(h, [["前台自动同步", true]]);
      plugin.active.close();
      assert.equal(icon["aria-disabled"], "true");
      view.text = "auto";
      await plugin.quick();
      assert.equal(api.uploads.length, total);
      await h.fireTimer();
      assert.equal(c.s.last.origin, "automatic");
      assert.equal(c.s.last.up, 1);
      plugin.onunload();
    },
  );
}
for (const failure of ["cellular", "unknown", "offline", "after-save"])
  test(
    "network admission: no invented manual task for " + failure,
    async () => {
      const mobile = failure !== "offline";
      const h = await launch({ mobile, data: { "a.md": "before" } });
      h.nav.connection = { type: "wifi" };
      await attach(h);
      await rules(h, [
        ...(mobile ? [["非 Wi-Fi 网络", "wifi"]] : []),
        ["新文件上传前确认", false],
      ]);
      h.plugin.active.close();
      await h.plugin.quick();
      const c = h.plugin.service;
      assert.equal(c.s.last.up, 1);
      h.view.file = h.v.entries.get("a.md");
      h.view.text = "local edit";
      const before = JSON.stringify(c.s);
      const count = h.api.calls.length;
      if (failure === "after-save") {
        const save = h.view.save.bind(h.view);
        h.view.save = async () => {
          await save();
          h.nav.connection.type = "cellular";
        };
      } else if (failure === "offline") h.nav.onLine = false;
      else h.nav.connection.type = failure;
      await h.plugin.quick();
      assert.equal(await h.v.read(h.view.file), "local edit");
      assert.equal(h.api.calls.length, count);
      assert.equal(c.display(), "等待网络");
      assert.equal(JSON.stringify(c.s), before);
      assert(!c.running && !c.loadingError && !c.s.manualResume);
      assert.equal(journalPaths(h).length, 2);
      h.nav.onLine = true;
      h.nav.connection.type = "wifi";
      h.dom.online();
      await h.fireTimer();
      assert.equal(h.api.calls.length, count);
      await h.plugin.quick();
      assert.equal(journalPaths(h).length, 3);
      assert.equal(c.s.last.up, 1);
      h.plugin.onunload();
    },
  );

for (const policy of ["notes", "wifi"])
  for (const task of ["upload", "download"])
    test(
      "network admission: reject stale " + task + " scope " + policy,
      async () => {
        const h = await launch({
          mobile: true,
          data: { "a.md": "a", "b.png": "b" },
        });
        h.nav.connection = { type: "wifi" };
        await attach(h);
        await rules(h, [
          ["传输模式", "oneway"],
          ["上传附件", true],
          ["下载附件", true],
          ["非 Wi-Fi 网络", policy],
          ["新文件上传前确认", false],
        ]);
        const c = h.plugin.service;
        const { plan } = await c.inspect(task, () => {}, c.check);
        assert(!plan.notesOnly);
        const state = JSON.stringify(c.s);
        const count = h.api.calls.length;
        h.nav.connection.type = "cellular";
        await assert.rejects(
          c.run(task, "manual", () => {}, c.check, plan),
          /网络已变化|仅 Wi-Fi/,
        );
        assert.equal(count, h.api.calls.length);
        assert.equal(JSON.stringify(c.s), state);
        assert.equal(c.ledger.base.size, 0);
        assert.equal(journalPaths(h).length, 1);
        assert(!c.running && !c.s.manualResume);
        if (policy === "notes") {
          const reduced = await c.inspect(task, () => {}, c.check);
          assert(reduced.plan.notesOnly);
          const calls = h.api.calls.length;
          h.nav.connection.type = "wifi";
          await assert.rejects(
            c.run(task, "manual", () => {}, c.check, reduced.plan),
            /网络已变化/,
          );
          assert.equal(h.api.calls.length, calls);
          assert.equal(JSON.stringify(c.s), state);
        }
        h.plugin.onunload();
      },
    );

for (const mode of ["wifi", "notes"]) {
  test(
    "network admission: live policy after saving controls deferred upload " +
      mode,
    async () => {
      const h = await launch({
        mobile: true,
        data: { "a.md": "before", "b.png": "image" },
      });
      h.nav.connection = { type: "wifi" };
      await attach(h);
      await rules(h, [
        ["传输模式", "oneway"],
        ["自动上传", true],
        ["非 Wi-Fi 网络", mode],
        ["上传附件", true],
        ["新文件上传前确认", false],
      ]);
      h.plugin.active.close();
      const c = h.plugin.service;
      const before = h.api.calls.length,
        recent = c.s.recent;
      h.view.file = h.v.entries.get("a.md");
      h.view.text = "saved";
      const save = h.view.save.bind(h.view);
      h.view.save = async () => {
        await save();
        h.nav.connection.type = "cellular";
      };
      await h.fireTimer();
      assert(!c.s.pause && !c.s.manualResume && !c.s.pending);
      if (mode === "wifi") {
        assert.equal(h.api.calls.length, before);
        assert.equal(c.display(), "等待网络");
        assert.equal(c.s.recent, recent);
      } else {
        assert.equal(c.s.last.up, 1);
        assert.equal(c.s.recent.deferred, 1);
        assert(!c.ledger.base.has("b.png"));
      }
      const n = h.api.calls.length;
      h.clock.offset += 61000;
      await h.plugin.tick();
      assert.equal(h.api.calls.length, n);
      h.nav.connection.type = "wifi";
      h.dom.online();
      await h.fireTimer();
      assert.equal(c.ledger.base.size, 2);
      assert.equal(c.s.recent.failed, 0);
      assert.equal(c.s.last.up, mode === "wifi" ? 2 : 1);
      assert.equal(journalPaths(h).length, mode === "wifi" ? 2 : 3);
      h.plugin.onunload();
    },
  );
}

test("network admission: real save failure keeps manual ownership with automatic sync enabled", async () => {
  const h = await autoClient(true);
  const c = h.plugin.service;
  h.view.file = h.v.entries.get("a.md");
  h.view.text = "not saved";
  h.view.fail = true;
  const n = h.api.calls.length;
  await assert.rejects(
    c.run("sync", "manual", () => {}, c.check),
    /save failed/,
  );
  assert.equal(c.s.manualResume, "sync");
  assert.equal(c.s.recent.failed, 1);
  h.view.fail = false;
  await h.fireTimer();
  assert.equal(h.api.calls.length, n);
  assert.equal(journalPaths(h).length, 1);
  await c.run("sync", "manual", () => {}, c.check);
  assert.equal(journalPaths(h).length, 2);
  assert(!c.s.manualResume);
  h.plugin.onunload();
});

test("network admission: genuine manual failure survives a blocked retry and restart", async () => {
  const h = await launch({ mobile: true, data: { "a.md": "first" } });
  h.nav.connection = { type: "wifi" };
  await attach(h);
  await rules(h, [
    ["非 Wi-Fi 网络", "wifi"],
    ["新文件上传前确认", false],
  ]);
  h.plugin.active.close();
  const send = h.api.send;
  h.api.send = async (req) => {
    const result = await send(req);
    h.nav.connection.type = "cellular";
    return result;
  };
  const c = h.plugin.service;
  await h.plugin.quick();
  assert.equal(c.s.manualResume, "sync");
  assert.equal(c.display(), "待处理");
  const before = JSON.stringify(c.s);
  const n = h.api.calls.length;
  h.api.send = send;
  h.clock.offset += 10000;
  await h.plugin.quick();
  assert.equal(JSON.stringify(c.s), before);
  assert.equal(h.api.calls.length, n);
  h.plugin.onunload();
  const b = await launch({
    mobile: true,
    existing: h.v,
    api: h.api,
    appState: h.appState,
    saved: h.saved,
  });
  b.nav.connection = { type: "wifi" };
  b.dom.online();
  await b.fireTimer();
  assert.equal(h.api.calls.length, n);
  assert.equal(b.plugin.service.s.manualResume, "sync");
  assert.equal(journalPaths(b).length, 1);
  await b.plugin.quick();
  assert.equal(journalPaths(b).length, 2);
  assert(!b.plugin.service.s.manualResume);
  b.plugin.onunload();
});

test("two packaged clients, switch to one-way, network policy, download, auto upload, no reverse transfer", async () => {
  const desktop = await launch({ data: { "a.md": "alpha", "a.svg": "svg" } });
  await attach(desktop);
  await rules(desktop, [
    ["上传附件", true],
    ["下载附件", true],
    ["新文件上传前确认", false],
  ]);
  if (desktop.plugin.service.s.confirmNew)
    await rules(desktop, [["新文件上传前确认", false]]);
  await manualSync(desktop);
  assert.equal(desktop.plugin.service.s.last.up, 2);
  const h = await launch({ mobile: true, api: desktop.api });
  await attach(h, false);
  h.nav.connection = { type: "cellular" };
  const id = h.plugin.service.s.id,
    n = h.api.uploads.length;
  await rules(h, [
    ["传输模式", "oneway"],
    ["下载附件", true],
    ["非 Wi-Fi 网络", "notes"],
  ]);
  assert.equal(h.plugin.service.s.id, id);
  assert.equal(h.api.uploads.length, n);
  h.plugin.active.close();
  await h.plugin.quick();
  await h.plugin.active.ready;
  await h.actions.get("下载至本机")();
  await h.actions.get("确认下载")();
  assert.equal(h.api.uploads.length, n);
  assert(h.v.entries.has("a.md"));
  assert(!h.v.entries.has("a.svg"));
  h.nav.connection.type = "wifi";
  await h.actions.get("下载至本机")();
  await h.actions.get("确认下载")();
  assert(h.v.entries.has("a.svg"));
  await rules(h, [["自动上传", true]]);
  h.plugin.active.close();
  assert(h.plugin.service.s.autoUpload);
  await h.fireTimer();
  assert.equal(h.api.uploads.length, n);
  h.plugin.onunload();
  desktop.plugin.onunload();
});
test("unlanded manual confirmation stays manual even with automatic preference, changes isolated per path", async () => {
  const h = await autoClient(true),
    c = h.plugin.service,
    send = h.api.send;
  let drop = true;
  h.api.send = async (req) => {
    const path =
      typeof req.body === "string"
        ? new URLSearchParams(req.body).get("path")
        : "";
    if (
      drop &&
      path?.includes("/journal/") &&
      new URL(req.url).searchParams.get("method") === "create"
    ) {
      drop = false;
      throw Error("lost");
    }
    return send(req);
  };
  await assert.rejects(c.run("sync", "manual", () => {}, c.check));
  assert(c.s.pending);
  assert.equal(c.s.pending.origin, "manual");
  await c.recheck(c.check);
  assert(c.s.retryJournal);
  const { plan, store } = await c.inspect("sync", () => {}, c.check);
  await c.approve(plan, store);
  const n = h.api.uploads.length;
  h.plugin.wakeSoon();
  await h.fireTimer();
  assert.equal(h.api.uploads.length, n);
  assert.equal(journalPaths(h).length, 1);
  await h.v.process(h.v.entries.get("a.md"), () => "newer");
  await assert.rejects(c.run("sync", "manual", () => {}, c.check));
  const review = await c.inspectRetry(c.check);
  assert.equal(review.count, 1);
  await review.isolate();
  assert(!c.s.ready && !c.s.retryJournal);
  assert(c.ledger.held.has("a.md"));
  const latest = await c.inspect("sync", () => {}, c.check);
  await c.approve(latest.plan, latest.store);
  await h.plugin.tick();
  assert.equal(journalPaths(h).length, 1);
  assert.equal(c.s.recent.pending, 1);
  assert.equal(await h.v.read(h.v.entries.get("a.md")), "newer");
  h.plugin.onunload();
});

test("remote keep decisions are version scoped and bulk removal is isolated", async () => {
  const first = await launch({ data: { "a.md": "a", "b.md": "b" } });
  await attach(first);
  await rules(first, [["新文件上传前确认", false]]);
  await manualSync(first);
  const h = await launch({ api: first.api });
  await attach(h, false);
  await rules(h, [["传输模式", "oneway"]]);
  const c = h.plugin.service;
  const { plan } = await c.inspect("upload", () => {}, c.check);
  const keep = new Set(["a.md", "b.md"]);
  const n = h.api.uploads.length;
  await c.keepRemote(plan, keep, true, () => {}, c.check);
  assert.equal(c.ledger.kept.size, 2);
  assert.equal(h.api.uploads.length, n);
  await h.actions.get("历史与恢复")();
  await h.actions.get("检查空间")();
  await h.actions.get("查看云端保留")();
  assert(h.actions.has("管理已保留"));
  await first.v.process(first.v.entries.get("a.md"), () => "updated");
  await manualSync(first);
  await assert.rejects(c.keepRemote(plan, keep, false, () => {}, c.check));
  const p = await c.inspect("upload", () => {}, c.check);
  await c.run("upload", "manual", () => {}, c.check, p.plan);
  assert.equal(c.ledger.kept.size, 1);
  assert.equal(c.s.recent.skipped, 2);
  await c.keepRemote(p.plan, keep, false, () => {}, c.check);
  assert.equal(c.ledger.kept.size, 0);
  const pull = await c.inspect("download", () => {}, c.check);
  await c.run("download", "manual", () => {}, c.check, pull.plan);
  for (const path of keep) await h.v.trash(h.v.entries.get(path));
  await h.v.createBinary(
    "unrelated.md",
    new TextEncoder().encode("unrelated").buffer,
  );
  const preview = await c.inspect("upload", () => {}, c.check);
  const count = journalPaths(h).length;
  await c.run(
    "upload",
    "manual",
    () => {},
    c.check,
    preview.plan,
    false,
    new Map([...keep].map((path) => [path, { decision: "remove" }])),
  );
  assert.equal(c.s.last.removed, 2);
  assert.equal(c.s.last.up, 0);
  assert.equal(journalPaths(h).length, count + 1);
  const last = await c.inspect("upload", () => {}, c.check);
  assert(!last.plan.index.heads.has("unrelated.md"));
  for (const p of keep)
    assert.equal(last.plan.index.heads.get(p)[0].content, null);
  first.plugin.onunload();
  h.plugin.onunload();
});
test("time-only changes, same-named vault and restart never create a duplicate revision", async () => {
  const h = await autoClient(false),
    c = h.plugin.service;
  await h.plugin.quick();
  const initial = journalPaths(h),
    id = c.s.id;
  h.v.getName = () => "Different local title";
  for (let i = 0; i < 5; i++) {
    h.v.entries.get("a.md").stat.mtime += 100;
    await h.plugin.quick();
    assert.equal(c.s.id, id);
    assert.deepEqual(journalPaths(h), initial);
  }
  h.plugin.onunload();
  const restart = await launch({
    api: h.api,
    appState: h.appState,
    existing: h.v,
    saved: h.saved,
  });
  await restart.plugin.quick();
  assert.equal(restart.plugin.service.s.id, id);
  assert.deepEqual(journalPaths(h), initial);
  restart.plugin.onunload();
});
test("crash after remote commit, before local status is persisted, no duplicate on restart", async () => {
  const h = await autoClient(),
    c = h.plugin.service,
    send = h.api.send;
  let stop = false;
  h.api.send = async (req) => {
    const v = await send(req);
    const path =
      typeof req.body === "string"
        ? new URLSearchParams(req.body).get("path")
        : "";
    if (
      !stop &&
      path?.includes("/journal/") &&
      req.url.includes("method=create")
    ) {
      stop = true;
      h.plugin.onunload();
    }
    return v;
  };
  await h.fireTimer();
  assert(stop);
  assert(c.off);
  assert.equal(journalPaths(h).length, 2);
  const other = await launch({
    api: h.api,
    existing: h.v,
    appState: h.appState,
    saved: h.saved,
  });
  assert(other.plugin.service.s.pending);
  await other.fireTimer();
  assert.equal(journalPaths(h).length, 2);
  assert(other.plugin.service.ledger.base.has("a.md"));
  assert(!other.plugin.service.s.pending);
  other.plugin.onunload();
});
test("close during asynchronous remote read releases the UI; late result cannot write", async () => {
  const h = await autoClient(false),
    send = h.api.send;
  let unblock, announced;
  const blocked = new Promise((r) => (unblock = r)),
    observed = new Promise((r) => (announced = r));
  h.api.send = async (req) => {
    if (req.url.includes("method=list")) {
      announced();
      await blocked;
    }
    return send(req);
  };
  h.plugin.center();
  await h.plugin.active.ready;
  const n = h.api.uploads.length,
    opening = h.actions.get("查看同步差异")();
  await observed;
  h.plugin.active.close();
  await opening;
  assert(!h.plugin.active);
  unblock();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(h.api.uploads.length, n);
  await h.plugin.quick();
  assert.equal(h.plugin.service.s.last.up, 1);
  h.plugin.onunload();
});
test("token invalidated mid-upload, user files unchanged, no unconfirmed journal", async () => {
  const h = await autoClient(),
    send = h.api.send;
  let stop = false;
  h.api.send = async (req) => {
    const path =
      typeof req.body === "string"
        ? new URLSearchParams(req.body).get("path")
        : "";
    if (path?.includes("/pages/") && req.url.includes("precreate")) {
      stop = true;
      return { status: 200, json: { errno: 110 } };
    }
    return send(req);
  };
  await h.fireTimer();
  assert(stop);
  const c = h.plugin.service;
  assert(c.s.pause);
  assert(c.s.autoSync);
  assert.equal(c.s.recent.up, 0);
  assert.equal(journalPaths(h).length, 1);
  assert.equal(await h.v.read(h.v.entries.get("a.md")), "test-me");
  h.api.send = send;
  await c.recheck(c.check);
  assert(!c.s.ready);
  assert(c.s.autoSync);
  const review = await c.inspect("sync", () => {}, c.check);
  await c.approve(review.plan, review.store);
  await h.plugin.tick();
  assert.equal(journalPaths(h).length, 2);
  h.plugin.onunload();
});
test("manual stop before journal persists across review, restart and timers", async () => {
  const a = await autoClient(true),
    c = a.plugin.service,
    send = a.api.send;
  a.api.send = async (req) => {
    const path =
      typeof req.body === "string"
        ? new URLSearchParams(req.body).get("path")
        : "";
    if (path?.includes("/pages/") && req.url.includes("precreate"))
      throw Error("lost");
    return send(req);
  };
  await assert.rejects(c.run("sync", "manual", () => {}, c.check));
  assert(c.s.pause && c.s.manualResume === "sync" && !c.s.pending);
  a.api.send = send;
  await c.recheck(c.check);
  const { plan, store } = await c.inspect("sync", () => {}, c.check);
  await c.approve(plan, store);
  a.plugin.onunload();
  const b = await launch({
    api: a.api,
    appState: a.appState,
    saved: a.saved,
    existing: a.v,
  });
  assert.equal(b.plugin.service.s.manualResume, "sync");
  await b.fireTimer();
  assert.equal(journalPaths(a).length, 1);
  b.plugin.center();
  await b.plugin.active.ready;
  assert(b.actions.has("结束上次任务"));
  await b.actions.get("结束上次任务")();
  b.plugin.active.close();
  await b.fireTimer();
  assert.equal(journalPaths(a).length, 2);
  b.plugin.onunload();
});
for (const landed of [true, false])
  test(
    "same remote after restart and lost creation acknowledgement " + landed,
    async () => {
      const h = await launch();
      await login(h);
      await h.actions.get("创建远程库")();
      let root;
      const send = h.api.send;
      h.api.send = async (req) => {
        const p =
          typeof req.body === "string" &&
          new URLSearchParams(req.body).get("path");
        if (
          !root &&
          p &&
          p.includes("/journal/") &&
          req.url.includes("method=create")
        ) {
          root = p;
          if (landed) await send(req);
          throw Error("lost");
        }
        return send(req);
      };
      await h.actions.get("确认创建")();
      assert(root);
      assert(!h.plugin.service.s);
      h.plugin.onunload();
      h.api.send = send;
      const b = await launch({
        api: h.api,
        appState: h.appState,
        saved: h.saved,
        existing: h.v,
      });
      b.plugin.center();
      await b.plugin.active.ready;
      assert(b.actions.has("核对记录"));
      await b.actions.get("创建远程库")();
      await b.actions.get("确认创建")();
      assert(b.plugin.service.s);
      assert(!b.plugin.service.s.ready);
      assert.deepEqual(journalPaths(h), [root]);
      assert.equal(
        b.appState.loadLocalStorage("penvoryn-unified-candidate"),
        null,
      );
      b.plugin.onunload();
    },
  );
test("damage to ledger after startup blocks automatic upload before sending data", async () => {
  const h = await autoClient(),
    c = h.plugin.service;
  await h.fireTimer();
  const count = h.api.uploads.length;
  const path = ".bvs-history-v1/ledger-" + c.s.ledger + ".json";
  h.v.entries.get(path).data = new ArrayBuffer(0);
  await h.v.process(h.v.entries.get("a.md"), () => "edited");
  c.fingerprints.invalidate();
  h.plugin.wakeSoon();
  await h.fireTimer();
  assert(c.s.pause);
  assert.equal(h.api.uploads.length, count);
  assert.equal(await h.v.read(h.v.entries.get("a.md")), "edited");
  h.plugin.onunload();
});
test("switching vault is distinct from mode, rename and unlink; old tasks cannot cross the boundary", async () => {
  const h = await launch({ data: { "a.md": "alpha" } });
  await attach(h);
  await rules(h, [
    ["新文件上传前确认", false],
    ["前台自动同步", true],
  ]);
  h.plugin.active.close();
  await h.fireTimer();
  const c = h.plugin.service;
  const id = c.s.id,
    device = c.s.device;
  const other = await launch({ api: h.api, data: { "a.md": "bravo" } });
  await attach(other);
  await rules(other, [["新文件上传前确认", false]]);
  await manualSync(other);
  const two = other.plugin.service.s.id;
  assert.notEqual(two, id);
  h.plugin.center();
  await h.plugin.active.ready;
  const go = async (to) => {
    const count = h.api.uploads.length;
    await h.actions.get("管理连接")();
    assert(!h.actions.has("切换工作模式"));
    assert(h.actions.has("解除绑定"));
    await h.actions.get("选择其他库")();
    assert.equal(h.dropdowns.get("选择").value, to);
    await h.actions.get("核对远程库")();
    assert(!h.dropdowns.has("工作模式") && !h.buttons.has("单向传输"));
    await h.actions.get("确认切换远程库")();
    assert.equal(c.s.id, to);
    assert(!c.s.ready);
    assert.equal(c.s.device, device);
    await h.actions.get("核对传输范围")();
    await h.actions.get("确认范围")();
    assert(c.s.ready);
    assert.equal(h.api.uploads.length, count);
  };
  await go(two);
  assert(!c.s.autoSync);
  assert.equal(c.s.recent.pending, 1);
  await h.v.process(h.v.entries.get("a.md"), () => "bravo");
  await go(id);
  assert(c.s.autoSync);
  assert(c.s.confirmNew);
  assert(c.ledger.held.has("a.md"));
  const n = h.api.uploads.length;
  h.plugin.active.close();
  await h.fireTimer();
  assert.equal(h.api.uploads.length, n);
  assert.equal(await h.v.read(h.v.entries.get("a.md")), "bravo");
  assert.equal(c.s.recent.pending, 1);
  h.plugin.center();
  await h.plugin.active.ready;
  await h.actions.get("管理连接")();
  await h.actions.get("解除绑定")();
  await h.actions.get("确认解绑")();
  assert(!c.s);
  assert(c.account().load());
  await h.actions.get("管理连接")();
  await h.actions.get("断开")();
  await h.actions.get("确认断开")();
  assert(!c.account().load());
  assert.equal(h.api.uploads.length, n);
  other.plugin.onunload();
  h.plugin.onunload();
});
for (const action of ["rename", "delete", "recreate", "renameThenEdit"]) {
  test("packaged sync uses explicit local intent: " + action, async () => {
    const h = await autoClient(),
      c = h.plugin.service;
    await h.fireTimer();
    const f = h.v.entries.get("a.md");
    if (action.startsWith("rename")) {
      await h.v.rename(f, "b.md");
      h.events.get("rename")(f, "a.md");
      if (action === "renameThenEdit") await h.v.process(f, () => "updated");
    } else {
      await h.v.trash(f);
      h.events.get("delete")(f);
      if (action === "recreate") {
        await h.v.createBinary("a.md", new TextEncoder().encode("new").buffer);
        h.events.get("create")(h.v.entries.get("a.md"));
      }
    }
    await h.fireTimer();
    const removed = action === "rename" || action === "delete";
    assert.equal(c.s.recent.removed, +removed);
    assert.equal(c.s.recent.pending, +!removed);
    assert.equal(c.ledger.base.get("a.md").hash === null, removed);
    assert.equal(c.s.recent.up, +action.startsWith("rename"));
    const n = journalPaths(h).length;
    h.plugin.wakeSoon();
    await h.fireTimer();
    assert.equal(journalPaths(h).length, n);
    assert.equal(c.s.recent.removed, 0);
    h.plugin.onunload();
  });
}
test("expired account while resolving an automatic receipt blocks timers, no preference change", async () => {
  const h = await autoClient();
  const c = h.plugin.service;
  const send = h.api.send;
  h.api.send = async (req) => {
    const p =
      typeof req.body === "string"
        ? new URLSearchParams(req.body).get("path")
        : "";
    if (
      p?.includes("/journal/") &&
      new URL(req.url).searchParams.get("method") === "create"
    )
      throw Error("test");
    return send(req);
  };
  await h.fireTimer();
  assert(c.s.pending);
  let calls = 0;
  h.api.send = async () => {
    calls++;
    return { status: 200, json: { errno: 110 } };
  };
  h.clock.offset += 100000;
  await h.fireTimer();
  assert(c.s.pause);
  assert(c.s.autoSync);
  const n = calls;
  h.clock.offset += 100000;
  await h.plugin.tick();
  assert.equal(calls, n);
  assert(c.s.pending);
  h.plugin.onunload();
});
test("copy uses icon only, tolerates denied access, clears feedback and rejects expired code", async () => {
  const h = await launch({ data: {} }),
    { plugin, actions, fields, buttons, modalWindow: w } = h;
  plugin.center();
  await plugin.active.ready;
  await actions.get("开始连接")();
  ["fake-key", "fake-secret", "/apps/测试"].forEach(
    (value, i) => (fields[i].el.value = value),
  );
  await actions.get("获取授权码")();
  const copy = buttons.get("复制授权码");
  assert.equal(copy.icon, "copy");
  let n = 0;
  w.navigator.clipboard = {
    writeText: async () => {
      n++;
      throw Error("denied");
    },
  };
  await copy.onclick();
  assert.equal(n, 1);
  assert.match(w.status.text, /复制失败/);
  assert.equal(w.status.role, "status");
  assert.notEqual(w.status.copied, "true");
  assert.equal(copy.disabled, false);
  w.navigator.clipboard = {
    writeText: async (code) => {
      n++;
      assert.equal(code, "ABCD");
    },
  };
  await copy.onclick();
  assert.equal(n, 2);
  assert.equal(copy.icon, "check");
  assert.equal(w.status.copied, "true");
  assert.equal(w.status.text, "已复制授权码。");
  assert.equal(w.feedback.size, 1);
  const t = [...w.feedback.values()][0];
  assert.equal(t.ms, 1600);
  t.fn();
  assert.equal(copy.icon, "copy");
  assert.equal(w.status.text, "");
  assert.equal(w.status.copied, "false");
  h.clock.offset += 86400000;
  await copy.onclick();
  assert.equal(n, 2);
  assert.match(w.status.text, /已过期/);
  assert.notEqual(w.status.copied, "true");
  h.plugin.active.close();
  await copy.onclick();
  assert.equal(n, 2);
  h.plugin.onunload();
});
test("packaged empty vault, cloud objects never contain credentials, keys or hidden configuration", async () => {
  const h = await launch({ mobile: true });
  await attach(h);
  await rules(h, [
    ["上传附件", true],
    ["新文件上传前确认", false],
  ]);
  const c = h.plugin.service;
  h.plugin.active.close();
  await h.plugin.quick();
  assert.equal(c.s.recent.up, 0);
  assert.equal(c.s.recent.down, 0);
  assert.equal(c.s.recent.removed, 0);
  assert.equal(c.s.recent.failed, 0);
  assert.equal(journalPaths(h).length, 1);
  for (const p of [
    "config/auth.md",
    ".obsidian/prefs.json",
    "key.pem",
    "backup.key",
    "notes/.hidden.md",
    "BVS-History-test/page.md",
    "public.md",
  ]) {
    await h.v.createBinary(
      p,
      new TextEncoder().encode(
        p === "public.md" ? "sample-only" : "NEVER-IN-PAYLOAD",
      ).buffer,
    );
  }
  await h.plugin.quick();
  assert.equal(c.s.recent.up, 1);
  assert.deepEqual([...c.ledger.base.keys()], ["public.md"]);
  let visible = false;
  for (const [path, row] of h.api.nodes) {
    const str = path + (row.data ? Buffer.from(row.data).toString("utf8") : "");
    if (str.includes("sample-only")) visible = true;
    assert(
      !/fake-secret|fake-key|fake-access|NEVER-IN-PAYLOAD|refresh_token|config\/auth|backup\.key/.test(
        str,
      ),
    );
  }
  assert(visible);
  h.plugin.onunload();
});
for (const leave of [false, true])
  test(
    "mobile staged image update keeps only an unchanged active tab; moved away " +
      leave,
    async () => {
      const pc = await launch({ data: { "screen.png": "before" } });
      await attach(pc);
      await rules(pc, [
        ["上传附件", true],
        ["下载附件", true],
        ["新文件上传前确认", false],
      ]);
      await manualSync(pc);
      const phone = await launch({ api: pc.api, mobile: true });
      await attach(phone, false);
      await rules(phone, [["下载附件", true]]);
      await manualSync(phone);
      const key = "screen.png",
        f = phone.v.entries.get(key);
      assert(f);
      const w = phone.plugin.app.workspace;
      let opened = 0,
        reserved = 0;
      const leaf = {
        view: { getViewType: () => "image", file: f },
        getViewState: () => ({ type: "image" }),
        setViewState: async (s) => {
          assert.equal(s.type, "empty");
          assert.equal(s.active, false);
          reserved++;
          leaf.view = { getViewType: () => "empty" };
        },
        openFile: async (item, o) => {
          assert.equal(o.active, false);
          assert.equal(item.path, key);
          assert.equal(item, phone.v.entries.get(key));
          opened++;
        },
      };
      w.getMostRecentLeaf = () => leaf;
      w.getActiveFile = () => leaf.view.file ?? null;
      const rename = phone.v.adapter.rename;
      phone.v.adapter.rename = async (...args) => {
        if (leave) leaf.view = { getViewType: () => "markdown" };
        return rename(...args);
      };
      await pc.v.process(pc.v.entries.get(key), () => "updated");
      await manualSync(pc);
      await manualSync(phone);
      assert.equal(await phone.v.read(phone.v.entries.get(key)), "updated");
      assert.equal(reserved, 1);
      assert.equal(opened, leave ? 0 : 1);
      assert.equal(phone.plugin.service.s.last.down, 1);
      pc.plugin.onunload();
      phone.plugin.onunload();
    },
  );
for (const mobile of [false, true])
  test(
    "dialog layout follows the rendered page, mobile=" + mobile,
    async () => {
      const h = await launch({ mobile });
      await attach(h);
      const { classes } = h.plugin.active.modalEl;
      const checkPage = (back, footer) => {
        assert.equal(classes.has("penvoryn-with-back"), back);
        assert.equal(h.buttons.has("返回上一级"), back);
        assert.equal(classes.has("penvoryn-with-footer"), footer);
        for (const [name, cls] of h.rowClasses)
          assert.equal(
            cls === "penvoryn-toggle-row",
            h.toggles.has(name),
            name,
          );
      };
      checkPage(false, false);
      assert(h.toggles.has("前台自动同步"));
      await h.actions.get("传输规则")();
      checkPage(true, mobile);
      assert(h.toggles.has("新文件上传前确认"));
      assert.equal(h.rowClasses.get("排除路径（可留空）"), "penvoryn-path-row");
      await h.buttons.get("返回上一级").onclick();
      checkPage(false, false);
      await h.actions.get("管理连接")();
      checkPage(true, false);
      await h.buttons.get("返回上一级").onclick();
      checkPage(false, false);
      h.plugin.onunload();
    },
  );

test("mobile rule tap survives IME resizing, never saves on swipe or before review", async () => {
  const h = await launch({ mobile: true });
  await attach(h);
  await h.actions.get("传输规则")();
  const form = h.plugin.active;
  const first = h.buttons.get("保存规则");
  const staleBeforeRedraw = h.actions.get("保存规则");
  await h.buttons.get("返回上一级").onclick();
  await h.actions.get("传输规则")();
  assert(!first.isConnected);
  assert(h.buttons.get("保存规则") !== first);
  await staleBeforeRedraw();
  assert.equal(form.title, "传输规则");
  const exclusion = "Long-example/".repeat(8) + "subfolder";
  h.actions.get("editExclusions")(exclusion);
  const initial = h.api.uploads.length;
  const button = h.buttons.get("保存规则");
  assert(button.parentElement.parentElement === form.modalEl);
  assert(!form.titleEl.action);
  const stale = h.actions.get("保存规则");
  assert.equal(button.parentElement.className, "penvoryn-rule-footer");
  const query = form.contentEl.querySelector;
  let fieldPosition;
  form.contentEl.querySelector = () => ({
    tagName: "TEXTAREA",
    scrollIntoView(options) {
      fieldPosition = options.block;
    },
  });
  form.revealField();
  assert.equal(fieldPosition, "end");
  form.contentEl.querySelector = query;
  const p = { identifier: 3, clientX: 15, clientY: 50 };
  let intercepted = 0;
  const release = (end = p, touches = []) =>
    button.ontouchend({
      cancelable: true,
      changedTouches: [end],
      touches,
      preventDefault() {
        intercepted++;
      },
    });
  const press = () => button.ontouchstart({ touches: [p] });
  press();
  button.ontouchcancel();
  release();
  press();
  button.ontouchmove({ touches: [{ ...p, clientY: 95 }] });
  release();
  press();
  release({ ...p, clientX: 9 });
  press();
  release({ ...p, identifier: 4 });
  press();
  release(p, [p]);
  press();
  release({ ...p, clientX: 75 });
  assert.equal(intercepted, 0);
  assert.equal(form.title, "传输规则");
  press();
  release();
  await new Promise((r) => setImmediate(r));
  assert.equal(intercepted, 1);
  assert.equal(form.title, "核对新规则");
  assert(!form.modalEl.classes.has("penvoryn-with-footer"));
  assert(!form.titleEl.action);
  assert(!button.isConnected);
  assert(!button.parentElement.isConnected);
  await stale();
  assert.equal(form.title, "核对新规则");
  assert(h.display.some((line) => line.includes(exclusion)));
  assert.equal(h.plugin.service.s.exclude, "");
  await h.buttons.get("返回上一级").onclick();
  assert.equal(form.title, "传输规则");
  assert(form.modalEl.classes.has("penvoryn-with-footer"));
  await h.actions.get("保存规则")();
  assert.equal(form.title, "核对新规则");
  assert(h.display.some((line) => line.includes(exclusion)));
  assert.equal(h.plugin.service.s.exclude, "");
  assert.equal(h.api.uploads.length, initial);
  h.plugin.onunload();
});
for (const state of [
  "editor cache",
  "save returned",
  "later typing",
  "new file",
  "external writer",
]) {
  test("immediate note click during host save: " + state, async () => {
    const h = await autoClient(false),
      f = h.v.entries.get("a.md");
    const draft = "last line just entered",
      other = "not the same edit";
    h.view.file = f;
    h.view.text = draft;
    h.view.data = state === "save returned" ? "test-me" : draft;
    let saves = 0;
    h.view.save = async () => {
      saves++;
      h.view.data = draft;
    };
    let n = 0;
    const original = h.v.read;
    h.v.read = async (file) => {
      if (file === f && ++n === 3) {
        if (state === "later typing") h.view.text = "another edit";
        if (state === "new file") h.view.file = undefined;
        await h.v.process(f, () =>
          state === "external writer" ? other : draft,
        );
      }
      return original(file);
    };
    const before = journalPaths(h).length;
    await Promise.all([h.plugin.quick(), h.plugin.quick()]);
    assert.equal(saves, state === "save returned" ? 1 : 0);
    const accept = state === "editor cache" || state === "save returned";
    assert.equal(journalPaths(h).length, before + Number(accept));
    if (accept) {
      assert.equal(h.plugin.service.s.last.up, 1);
      assert.equal(
        h.plugin.service.ledger.base.get("a.md").hash,
        require("node:crypto").createHash("sha256").update(draft).digest("hex"),
      );
    } else assert.equal(h.plugin.service.s.last, undefined);
    assert.equal(
      await original(f),
      state === "external writer" ? other : draft,
    );
    h.plugin.onunload();
  });
}
for (const stopped of [true, false])
  test(
    "stop and timeout have distinct causes and hold native read slots: " +
      stopped,
    async () => {
      const h = await autoClient(false),
        c = h.plugin.service;
      const api = c.account().http;
      const finish = [];
      h.api.send = () => new Promise((resolve) => finish.push(resolve));
      const get = () => api.download(new URL("https://pan.baidu.com/example"));
      for (let i = 0; i < 3; i++) {
        const request = get();
        assert.equal(h.timers.at(-1), 60000);
        if (stopped) c.stopReads();
        else await h.fireTimer();
        await assert.rejects(request, (e) =>
          stopped
            ? /已停止/.test(e.message) && !/超时|网络|重试/.test(e.message)
            : /超时/.test(e.message) && !/等待下次|自动/.test(e.message),
        );
      }
      await assert.rejects(get(), /3 个/);
      assert.equal(finish.length, 3);
      finish.forEach((done) => done({ status: 200 }));
      await new Promise((resolve) => setImmediate(resolve));
      h.api.send = async () => ({ status: 200 });
      assert.equal((await get()).status, 200);
      h.plugin.onunload();
    },
  );
test("manual cancellation is not a failure, does not detach a write and does not replay", async () => {
  const h = await autoClient(true),
    c = h.plugin.service;
  const before = journalPaths(h).length,
    send = h.api.send;
  let finish;
  h.api.send = (req) => {
    if (new URL(req.url).searchParams.get("method") === "list") {
      return new Promise((resolve) => {
        finish = () => resolve(send(req));
      });
    }
    return send(req);
  };
  const first = c.run("sync", "manual", () => {}, c.check);
  for (let i = 0; i < 50 && !finish; i++)
    await new Promise((resolve) => setImmediate(resolve));
  assert(finish);
  c.stopReads();
  await assert.rejects(first, /已停止/);
  assert.equal(c.s.recent.failed, 0);
  assert.equal(c.s.manualResume, "sync");
  assert.equal(c.retryAt, 0);
  finish();
  await new Promise((resolve) => setImmediate(resolve));
  h.api.send = send;
  await h.plugin.tick();
  assert.equal(journalPaths(h).length, before);
  let release,
    completed = false;
  h.api.send = () =>
    new Promise(
      (resolve) =>
        (release = () => resolve({ status: 200, json: { done: true } })),
    );
  const write = c
    .account()
    .http.call("https://pan.baidu.com/example", {}, "test")
    .then(() => (completed = true));
  c.stopReads();
  await new Promise((resolve) => setImmediate(resolve));
  assert(!completed);
  release();
  await write;
  assert(completed);
  h.plugin.onunload();
});
for (const code of [429, 31034])
  test(
    "quota rate limit " +
      code +
      " keeps automation and backs off before writing",
    async () => {
      const h = await autoClient(),
        c = h.plugin.service,
        send = h.api.send;
      h.api.send = (req) =>
        new URL(req.url).pathname === "/api/quota"
          ? Promise.resolve({
              status: code === 429 ? 429 : 200,
              json: { errno: code },
            })
          : send(req);
      const before = journalPaths(h).length,
        now = Date.now();
      await h.fireTimer();
      assert(c.retryAt >= now + 60000);
      assert(!c.s.pause && c.s.autoSync && c.s.recent.failed === 1);
      assert.equal(journalPaths(h).length, before);
      h.plugin.onunload();
    },
  );

test("review never offers deletion of a protected restore against a remote tombstone", async () => {
  const h = await launch({ data: { "a.md": "personal" } });
  await attach(h);
  await h.actions.get("查看同步差异")();
  await h.actions.get("确认本轮新文件")();
  const b = await launch({ api: h.api });
  await attach(b, false);
  await manualSync(b);
  const f = h.v.entries.get("a.md");
  await h.v.trash(f);
  h.events.get("delete")(f);
  await manualSync(h);
  assert.equal(h.plugin.service.s.last.removed, 1);
  b.plugin.service.ledger.held.add("a.md");
  await b.actions.get("查看同步差异")();
  assert(b.display.some((line) => line.includes("已保护，待选择 · a.md")));
  await b.actions.get("处理差异")();
  await b.actions.get("核对选择")();
  assert(b.actions.has("确认上传本机"));
  assert(!b.actions.has("确认移除"));
  assert(b.actions.has("查看版本"));
  b.plugin.onunload();
  h.plugin.onunload();
});

test("restart reuses only fresh, checksum-backed manifest records, never trusts vanished or replaced pages", async () => {
  const h = await autoClient(false);
  for (let i = 0; i < 30; i++) {
    await h.v.process(h.v.entries.get("a.md"), () => "entry-internal-" + i);
    await h.plugin.quick();
  }
  assert.equal(journalPaths(h).length, 31);
  h.plugin.onunload();
  const boot = async () => {
    const y = await launch({
      api: h.api,
      existing: h.v,
      appState: h.appState,
      saved: h.saved,
    });
    h.api.calls.length = 0;
    await y.plugin.quick();
    const urls = h.api.calls.map((r) => new URL(r.url));
    assert(urls.some((u) => u.searchParams.get("dir")?.endsWith("/journal")));
    assert(urls.some((u) => u.searchParams.get("dir")?.endsWith("/pages")));
    const downloads = urls.filter((u) => u.pathname === "/download").length;
    return { y, downloads };
  };
  const { y, downloads } = await boot();
  assert.equal(downloads, 0);
  assert.equal(y.plugin.service.s.recent.unchanged, 1);
  assert(
    !JSON.stringify(
      y.plugin.service.cache.snapshot(y.plugin.service.s.id),
    ).includes("attribute:"),
  );
  const cache = y.plugin.service.cache.snapshot(y.plugin.service.s.id);
  assert(cache.length >= 61);
  assert(!JSON.stringify(cache).includes("entry-internal-"));
  assert(!JSON.stringify(cache).includes("fake-access"));
  y.plugin.onunload();
  const [path, part] = [...h.api.nodes].find(([k]) => k.includes("/pages/"));
  const existing = part.data;
  part.data = new ArrayBuffer(part.size);
  const broken = await boot();
  assert(broken.downloads > 0);
  assert(broken.y.plugin.service.s.recent.failed);
  assert.equal(journalPaths(h).length, 31);
  assert.equal(
    new TextDecoder().decode(h.v.entries.get("a.md").data),
    "entry-internal-29",
  );
  broken.y.plugin.onunload();
  part.data = existing;
  h.api.nodes.delete(path);
  const missing = await boot();
  assert(missing.y.plugin.service.s.recent.failed);
  assert.equal(journalPaths(h).length, 31);
  missing.y.plugin.onunload();
});

for (const mobile of [false, true])
  test(
    "automatic receipt review shows checking without enabling actions: " +
      mobile,
    async () => {
      const h = await launch({ mobile, data: { "a.md": "pending" } });
      await attach(h);
      await rules(h, [
        ["新文件上传前确认", false],
        ["前台自动同步", true],
      ]);
      h.plugin.active.close();
      const c = h.plugin.service,
        send = h.api.send,
        icon = mobile ? h.view.action : h.plugin.status;
      h.api.send = async (req) => {
        const url = new URL(req.url);
        if (
          url.searchParams.get("method") === "create" &&
          typeof req.body === "string" &&
          new URLSearchParams(req.body).get("path")?.includes("/journal/")
        ) {
          await send(req);
          throw Error("ack dropped");
        }
        return send(req);
      };
      await h.fireTimer();
      assert(c.s.pending);
      const states = [];
      h.api.send = async (req) => {
        if (
          new URL(req.url).searchParams.get("dir")?.endsWith("/journal") &&
          c.s.pending
        )
          states.push([icon.dataset.status, icon["aria-disabled"]]);
        return send(req);
      };
      h.clock.offset += 100000;
      await h.fireTimer();
      assert(states.length >= 1);
      assert.deepEqual(states[0], ["正在检查", "true"]);
      assert.equal(icon.dataset.status, "已完成");
      assert.equal(journalPaths(h).length, 2);
      assert.equal(c.running, false);
      h.plugin.onunload();
    },
  );

for (const landed of [true, false])
  test(
    "receipt review re-lists before reusing unchanged indexes, never skips the pending commit: " +
      landed,
    async () => {
      const h = await autoClient(false),
        c = h.plugin.service;
      for (let i = 0; i < 30; i++) {
        await h.v.process(h.v.entries.get("a.md"), () => "receipt-" + i);
        await h.plugin.quick();
      }
      const old = journalPaths(h);
      assert.equal(old.length, 31);
      const send = h.api.send;
      let path;
      h.api.send = async (req) => {
        const file =
          typeof req.body === "string"
            ? new URLSearchParams(req.body).get("path")
            : "";
        if (
          file?.includes("/journal/") &&
          new URL(req.url).searchParams.get("method") === "create"
        ) {
          path = file;
          if (landed) await send(req);
          throw Error("lost");
        }
        return send(req);
      };
      await h.v.process(h.v.entries.get("a.md"), () => "latest");
      await assert.rejects(c.run("sync", "manual", () => {}, c.check));
      assert(path && c.s.pending);
      h.api.send = send;
      const writes = h.api.uploads.length;
      h.api.calls.length = 0;
      await c.recheck(c.check);
      const calls = h.api.calls.map((r) => new URL(r.url));
      for (const dir of ["/journal", "/pages"])
        assert(calls.some((u) => u.searchParams.get("dir")?.endsWith(dir)));
      const reads = calls
        .filter((u) => u.pathname === "/download")
        .map((u) => u.searchParams.get("path"));
      if (landed) assert(reads.includes(path));
      assert(!reads.some((x) => old.includes(x)));
      assert(reads.length <= 3);
      assert.equal(c.s.pending, undefined);
      assert.equal(!!c.s.retryJournal, !landed);
      assert(!c.s.ready);
      if (!landed) {
        h.api.calls.length = 0;
        const review = await c.inspectRetry(c.check);
        assert.equal(review.count, 1);
        assert.equal(
          h.api.calls.filter((r) => new URL(r.url).pathname === "/download")
            .length,
          1,
        );
        await review.isolate();
        assert(c.ledger.held.has("a.md"));
      }
      assert.equal(h.api.uploads.length, writes);
      h.plugin.onunload();
    },
  );

test("legacy: two delayed journal rows survive competing desktop/mobile edits, recheck and restart without replay", async () => {
  const desktop = await launch({ data: { "a.md": "test-me" } });
  const host = require("./core-host.cjs");
  const legacy = host.load(["protocol", "core", "baidu/drive", "baidu/auth"]);
  const cloud = new legacy.Drive(new legacy.Http(desktop.api.send, () => {}), {
    root: desktop.api.root,
    id: legacy.uuid(),
    access: "fake-access",
    name: "Test",
  });
  const old = await cloud.prepare(legacy.uuid());
  delete old.fence;
  await legacy.publish(
    old,
    undefined,
    cloud.id,
    [],
    host.guard(),
    undefined,
    "Test",
  );
  await attach(desktop, false);
  await rules(desktop, [["新文件上传前确认", false]]);
  desktop.plugin.active.close();
  await desktop.plugin.quick();
  const api = desktop.api,
    mobile = await launch({ mobile: true, api });
  await attach(mobile, false);
  await manualSync(mobile);
  mobile.plugin.active.close();
  const original = journalPaths(desktop);
  assert.equal(original.length, 2);
  const send = api.send;
  api.send = async (req) => {
    const reply = await send(req);
    if (new URL(req.url).searchParams.get("dir")?.endsWith("/journal"))
      reply.json.list = reply.json.list.filter((r) =>
        original.includes(r.path),
      );
    return reply;
  };
  const clients = [
    [desktop, "desktop"],
    [mobile, "mobile"],
  ];
  const drafts = new Set();
  for (const [h, draft] of clients) {
    const c = h.plugin.service;
    assert.equal(await h.v.read(h.v.entries.get("a.md")), "test-me");
    await h.v.process(h.v.entries.get("a.md"), () => draft);
    await assert.rejects(
      c.run("sync", "manual", () => {}, c.check),
      /未能核实云端提交/,
    );
    assert(c.s.pause && c.s.pending);
    drafts.add(c.s.pending.id);
    await c.recheck(c.check);
    assert(c.s.retryJournal && !c.s.ready);
    h.plugin.onunload();
  }
  assert.equal(drafts.size, 2);
  assert.equal(journalPaths(desktop).length, 4);
  api.send = send;
  const writes = api.uploads.length;
  const active = [];
  for (const [h, draft] of clients) {
    const restored = await launch({
      mobile: h === mobile,
      api,
      existing: h.v,
      saved: h.saved,
      appState: h.appState,
    });
    const c = restored.plugin.service;
    assert(c.s.retryJournal && !c.s.ready);
    await c.inspectRetry(c.check);
    assert(!c.s.retryJournal && !c.s.pending && !c.s.ready);
    assert.equal(c.s.recent.pending, 1);
    const { plan, store } = await c.inspect("sync", () => {}, c.check);
    assert.equal(plan.index.ids.size, 4);
    const row = plan.rows.find((r) => r.path === "a.md");
    assert.equal(row.kind, "conflict");
    assert.deepEqual(new Set(row.heads.map((x) => x.commit)), drafts);
    await c.approve(plan, store);
    await restored.plugin.quick();
    assert.equal(c.s.recent.pending, 1);
    assert.equal(await h.v.read(h.v.entries.get("a.md")), draft);
    assert.equal(api.uploads.length, writes);
    active.push(restored);
  }
  const resolve = async (c, decision) => {
    const { plan } = await c.inspect("sync", () => {}, c.check);
    const row = plan.rows.find((r) => r.path === "a.md");
    assert.equal(row.kind, "conflict");
    const version = decision === "remote" ? row.heads[0].version : undefined;
    await c.run(
      "sync",
      "manual",
      () => {},
      c.check,
      plan,
      false,
      new Map([["a.md", { decision, version }]]),
    );
  };
  await resolve(active[0].plugin.service, "local");
  await resolve(active[1].plugin.service, "remote");
  for (const [h] of clients)
    assert.equal(await h.v.read(h.v.entries.get("a.md")), "desktop");
  for (const h of active) {
    await h.plugin.quick();
    assert.equal(h.plugin.service.s.recent.pending, 0);
    h.plugin.onunload();
  }
  assert.equal(journalPaths(desktop).length, 5);
});

for (const scenario of ["missing", "replaced", "no-hint", "receipt"]) {
  test(
    "receipt review refuses an invalid index or receipt: " + scenario,
    async () => {
      const h = await autoClient(false),
        c = h.plugin.service;
      await h.plugin.quick();
      const [oldPath, old] = [...h.api.nodes].find(([p]) =>
        p.includes("/pages/"),
      );
      await h.v.process(h.v.entries.get("a.md"), () => "late");
      const send = h.api.send;
      let path;
      h.api.send = async (req) => {
        const p =
          typeof req.body === "string"
            ? new URLSearchParams(req.body).get("path")
            : "";
        if (
          !path &&
          p?.includes("/journal/") &&
          new URL(req.url).searchParams.get("method") === "create"
        ) {
          path = p;
          await send(req);
          throw Error("dropped");
        }
        return send(req);
      };
      await assert.rejects(c.run("sync", "manual", () => {}, c.check));
      assert(path && c.s.pending);
      const receipt = c.s.pending.id,
        before = h.api.uploads.length;
      h.api.send = send;
      if (scenario === "missing") h.api.nodes.delete(oldPath);
      if (scenario === "replaced") old.data = new ArrayBuffer(old.size);
      if (scenario === "no-hint") {
        h.api.missingHint = true;
        await c.inspect("sync", () => {}, c.check);
        old.data = new ArrayBuffer(old.size);
      }
      if (scenario === "receipt") {
        await c.inspect("sync", () => {}, c.check);
        h.api.send = async (req) => {
          const u = new URL(req.url);
          if (
            u.pathname === "/download" &&
            u.searchParams.get("path") === path
          ) {
            return {
              status: 200,
              arrayBuffer: new ArrayBuffer(h.api.nodes.get(path).size),
            };
          }
          return send(req);
        };
      }
      await assert.rejects(c.recheck(c.check));
      assert.equal(c.running, false);
      assert.equal(c.s.pending.id, receipt);
      assert.equal(h.api.uploads.length, before);
      assert.equal(await h.v.read(h.v.entries.get("a.md")), "late");
      h.plugin.onunload();
    },
  );
}

test("absent directory hints never authorize persistent cache reuse", async () => {
  const h = await autoClient(false);
  h.api.missingHint = true;
  await h.plugin.quick();
  const c = h.plugin.service;
  assert.equal(c.s.last.up, 1);
  // Only the initial empty root predates the removal of provider hints.
  assert.equal(c.cache.snapshot(c.s.id).length, 1);
  h.plugin.onunload();
  const other = await launch({
    api: h.api,
    existing: h.v,
    appState: h.appState,
    saved: h.saved,
  });
  h.api.calls.length = 0;
  await other.plugin.quick();
  assert.equal(other.plugin.service.s.recent.unchanged, 1);
  assert.equal(
    h.api.calls.filter((req) => new URL(req.url).pathname === "/download")
      .length,
    3,
  );
  other.plugin.onunload();
});
test("mobile Android keyboard overlays a constant viewport: resize tracks focused input and removes listeners", async () => {
  const h = await launch({ mobile: true });
  await attach(h);
  h.plugin.active.close();
  const w = h.modalWindow;
  let notify,
    watched,
    disconnected = 0,
    resizer,
    raised = 0;
  w.ResizeObserver = class {
    constructor(fn) {
      notify = fn;
    }
    observe(node) {
      watched = node;
    }
    disconnect() {
      disconnected++;
    }
  };
  w.visualViewport = {
    height: 890,
    addEventListener(kind, cb) {
      if (kind === "resize") resizer = cb;
    },
    removeEventListener(kind, cb) {
      if (kind === "resize" && cb === resizer) resizer = undefined;
    },
  };
  h.plugin.center();
  const c = h.plugin.active;
  await c.ready;
  assert(watched === c.contentEl);
  const f = {
    scrollIntoView(opts) {
      assert.equal(opts.block, "nearest");
      raised++;
    },
  };
  c.contentEl.querySelector = () => f;
  notify();
  assert.equal(raised, 1);
  w.visualViewport.height = 400;
  resizer();
  assert.equal(c.modalEl.style["--penvoryn-height"], "400px");
  notify();
  assert.equal(raised, 2);
  c.close();
  assert.equal(disconnected, 1);
  assert.equal(c.contentEl.onfocusin, undefined);
  assert.equal(resizer, undefined);
  notify();
  assert.equal(raised, 2);
  const css = readFileSync("./dist/" + manifest.id + "/styles.css", "utf8");
  assert(css.includes("--keyboard-height"));
  assert.doesNotMatch(
    css,
    /\.modal-container\.penvoryn-layer\s*\{[^}]*padding[^;]*--keyboard-height/,
  );
  assert(!css.includes("penvoryn-rule-action"));
  assert.doesNotMatch(css, /:has\s*\(|clip-path\s*:/i);
  assert.match(
    css,
    /\.penvoryn-copy-status:empty,\s*\.penvoryn-center \.penvoryn-copy-status\[data-copied="true"\]\s*\{[^}]*opacity:\s*0;[^}]*pointer-events:\s*none;/,
  );
  assert.match(
    css,
    /\.penvoryn-dialog\.modal\s*\{[^}]*align-self:\s*center;[^}]*height:\s*var\(--penvoryn-size\)/,
  );
  assert.match(
    css,
    /\.penvoryn-dialog \.penvoryn-rule-footer\s*\{[^}]*flex:\s*none/,
  );
  assert.match(
    css,
    /\.is-mobile \.modal-container\.penvoryn-layer\s*\{[^}]*background:\s*var\(--background-secondary\)/,
  );
  assert.match(
    css,
    /\.modal-title button\.penvoryn-back\s*\{[^}]*height:\s*44px/,
  );
  assert.match(
    css,
    /\.penvoryn-dialog\.modal \.modal-header\s*\{[^}]*flex-shrink:\s*0/,
  );
  // The mobile dropdown fills its row. A non-wrapping toggle row clips its label.
  assert.doesNotMatch(css, /penvoryn-schedule/);
  assert(!css.includes("~ .setting-item textarea"));
  h.plugin.onunload();
});

for (const mobile of [false, true]) {
  for (const oneWay of [true, false]) {
    test(
      "transfer feedback matches the active download, not a stale range check: " +
        mobile +
        "/" +
        oneWay,
      async () => {
        const src = await autoClient(false);
        await src.plugin.quick();
        const h = await launch({ mobile, api: src.api });
        await attach(h, false);
        if (oneWay) {
          await rules(h, [["传输模式", "oneway"]]);
          await h.actions.get("下载至本机")();
        }
        const icon = mobile ? h.view.action : h.plugin.status;
        const send = h.api.send;
        const calls = [];
        const writes = h.api.uploads.length;
        h.api.send = async (req) => {
          const u = new URL(req.url);
          if (
            u.pathname === "/download" &&
            u.searchParams.get("path")?.includes("/objects/")
          )
            calls.push([
              h.display.at(-1),
              icon.dataset.status,
              icon["aria-disabled"],
            ]);
          return send(req);
        };
        if (!oneWay) await h.actions.get("查看同步差异")();
        await h.actions.get(oneWay ? "确认下载" : "确认同步")();
        assert.deepEqual(calls, [
          ["正在下载", oneWay ? "正在下载" : "正在同步", "true"],
        ]);
        assert.equal(h.api.uploads.length, writes);
        assert.equal(h.plugin.service.s.last.down, 1);
        assert.equal(await h.v.read(h.v.entries.get("a.md")), "test-me");
        assert.equal(icon.dataset.status, "已完成");
        calls.length = 0;
        if (oneWay) await h.actions.get("下载至本机")();
        else await manualSync(h);
        assert.deepEqual(calls, []);
        assert.equal(h.plugin.service.s.last.down, 1);
        assert.equal(h.api.uploads.length, writes);
        src.plugin.onunload();
        h.plugin.onunload();
      },
    );
  }
}

for (const mobile of [false, true]) {
  test(
    "live status follows the icon during external edits without refreshing settings " +
      mobile,
    async () => {
      const h = await launch({ mobile, data: { "a.md": "original" } });
      await attach(h);
      await rules(h, [["新文件上传前确认", false]]);
      await manualSync(h);
      const c = h.plugin.service;
      const icon = mobile ? h.view.action : h.plugin.status;
      const at = c.s.last.at,
        calls = h.api.calls.length;
      assert.equal(icon.dataset.status, "已完成");
      await h.v.process(h.v.entries.get("a.md"), () => "later");
      h.events.get("modify")(h.v.entries.get("a.md"));
      assert.equal(icon.dataset.status, "存在修改");
      assert(h.display.includes("当前状态：存在修改"));
      h.nav.onLine = false;
      h.plugin.refresh();
      assert.match(h.display.at(-1), /设备离线/);
      h.nav.onLine = true;
      h.plugin.refresh();
      assert.equal(h.display.at(-1), "当前状态：存在修改");
      assert.equal(c.s.last.at, at);
      assert.equal(h.api.calls.length, calls);
      await h.actions.get("传输规则")();
      const draft = h.toggles.get("上传附件");
      assert(draft);
      const before = h.display.slice();
      h.nav.onLine = false;
      h.plugin.refresh();
      assert.deepEqual(h.display, before);
      assert.equal(h.toggles.get("上传附件"), draft);
      assert.equal(h.api.calls.length, calls);
      h.plugin.onunload();
    },
  );
  test(
    "center feedback: restored versions are visible before another check " +
      mobile,
    async () => {
      const h = await launch({ mobile, data: { "a.md": "first" } });
      await attach(h);
      await rules(h, [["新文件上传前确认", false]]);
      await manualSync(h);
      const c = h.plugin.service,
        f = h.v.entries.get("a.md");
      await h.v.trash(f);
      h.events.get("delete")(f);
      await manualSync(h);
      assert.equal(c.s.last.removed, 1);
      const last = c.s.last.at;
      h.plugin.active.close();
      h.plugin.center({ history: "a.md" });
      await h.plugin.active.ready;
      await h.actions.get("查看云端版本")();
      await h.actions.get("对照")();
      await h.actions.get("核对恢复")();
      await h.actions.get("确认恢复此版本")();
      assert.equal(await h.v.read(h.v.entries.get("a.md")), "first");
      assert(c.ledger.held.has("a.md"));
      const icon = mobile ? h.view.action : h.plugin.status;
      assert.equal(icon.dataset.status, "待处理");
      assert(
        h.display.some(
          (line) =>
            line.includes("当前状态：待处理") && line.includes("已保护 1"),
        ),
      );
      assert(
        h.display.some(
          (line) => line.startsWith("最近检查") && line.includes("待处理 0"),
        ),
      );
      assert(!h.display.some((line) => line.startsWith("待处理 0")));
      await manualSync(h);
      assert.equal(journalPaths(h).length, 3);
      assert.equal(c.s.last.at, last);
      assert(c.s.recent.pending === 1 && c.s.recent.up === 0);
      assert(
        h.display.some(
          (line) => line.startsWith("最近检查") && line.includes("待处理 1"),
        ),
      );
      assert(
        h.display.some(
          (line) => line.startsWith("最近传输") && line.includes("移除 1"),
        ),
      );
      h.plugin.onunload();
    },
  );

  test(
    "center feedback: do not repeat counts, retain real transfer after empty check " +
      mobile,
    async () => {
      const h = await launch({ mobile, data: { "a.md": "first" } });
      await attach(h);
      await rules(h, [["新文件上传前确认", false]]);
      await manualSync(h);
      const c = h.plugin.service;
      assert.equal(
        h.display.filter((line) => line.includes("上传 1")).length,
        1,
      );
      assert.equal(
        h.display.filter((line) => line.includes("待处理 0")).length,
        1,
      );
      const at = c.s.last.at;
      h.clock.offset += 10000;
      await manualSync(h);
      assert.equal(c.s.last.at, at);
      assert(c.s.checked > at);
      assert(
        h.display.some(
          (line) => line.startsWith("最近检查") && line.includes("一致 1"),
        ),
      );
      assert(
        h.display.some(
          (line) => line.startsWith("最近传输") && line.includes("上传 1"),
        ),
      );
      assert.equal(
        h.display.filter((line) => line.includes("待处理 0")).length,
        1,
      );
      h.plugin.onunload();
    },
  );

  for (const choice of [
    "wait",
    "close",
    "reopen",
    "history",
    "failure",
    "unload",
  ]) {
    test(
      "center feedback: observing an active task never cancels or repeats it " +
        mobile +
        " " +
        choice,
      async () => {
        const h = await launch({ mobile, data: { "a.md": "first" } });
        await attach(h);
        const auto = choice !== "history";
        await rules(h, [
          ["新文件上传前确认", false],
          ["前台自动同步", auto],
        ]);
        const { plugin, api } = h;
        plugin.active.close();
        const original = api.send;
        let release;
        const wait = new Promise((resolve) => {
          release = resolve;
        });
        let paused = false;
        api.send = async (req) => {
          if (
            !paused &&
            new URL(req.url).searchParams.get("method") === "list"
          ) {
            paused = true;
            await wait;
            if (choice === "failure") return { status: 429, json: {} };
          }
          return original(req);
        };
        const running = auto ? h.fireTimer() : plugin.quick();
        for (let i = 0; i < 100 && !paused; i++)
          await new Promise((r) => setImmediate(r));
        assert(paused && plugin.busy);
        const count = api.calls.length;
        h.actions.clear();
        if (choice === "history") {
          let open;
          const item = {
            setTitle: () => item,
            setIcon: () => item,
            onClick: (cb) => (open = cb),
          };
          h.events.get("file-menu")(
            { addItem: (add) => add(item) },
            new h.host.TFile("a.md"),
          );
          open();
        } else plugin.center();
        let view = plugin.active;
        try {
          assert(view);
          assert(h.display.some((line) => line.includes("正在检查")));
          assert(h.display.some((line) => line.includes("传输规则（只读）")));
          assert(h.buttons.get("同步").disabled);
          assert(!h.actions.has("传输规则"));
          assert(!h.actions.has("立即同步"));
          plugin.center();
          assert.equal(h.dialogs.size, 1);
          await plugin.quick();
          assert.equal(api.calls.length, count);
          if (choice === "close") view.close();
          if (choice === "reopen") {
            for (let j = 0; j < 3; j++) {
              view.close();
              await view.ready;
              assert(!plugin.active);
              assert(plugin.busy);
              plugin.center();
              assert.notEqual(plugin.active, view);
              view = plugin.active;
              assert.equal(h.dialogs.size, 1);
              assert.equal(api.calls.length, count);
            }
          }
          if (choice === "unload") plugin.onunload();
        } finally {
          release();
          await running;
        }
        await view.ready;
        if (choice === "unload") {
          assert.equal(h.dialogs.size, 0);
          assert.equal(journalPaths(h).length, 1);
          assert(!h.actions.has("传输规则"));
          return;
        }
        if (choice === "close") {
          assert(!plugin.active);
          assert(!h.actions.has("传输规则"));
          assert.equal(h.dialogs.size, 0);
        } else {
          assert.equal(h.dialogs.size, 1);
          assert.equal(plugin.active, view);
          if (choice === "history") {
            // Opening the observer now resolves immediately. The requested
            // history view follows asynchronously when the task releases it.
            for (let i = 0; i < 100 && view.title !== "版本历史"; i++)
              await new Promise((resolve) => setImmediate(resolve));
            assert.equal(view.title, "版本历史");
            view.onHistoryBack();
          }
          assert(h.actions.has("传输规则"));
          if (choice === "failure")
            assert(h.display.some((line) => line.includes("等待重试")));
          view.close();
        }
        assert.equal(journalPaths(h).length, choice === "failure" ? 1 : 2);
        assert.equal(plugin.service.s.autoSync, auto);
        assert(!plugin.service.s.pause);
        plugin.onunload();
      },
    );
  }
}

for (const mobile of [false, true]) {
  test(
    "center navigation: direction shortcut is consumed once " + mobile,
    async () => {
      const h = await launch({ mobile });
      await attach(h);
      await rules(h, [["传输模式", "oneway"]]);
      const p = h.plugin;
      p.active.close();
      await p.quick();
      const view = p.active;
      await view.ready;
      assert.equal(view.title, "单向传输");
      view.onHistoryBack();
      const title = view.title,
        count = journalPaths(h).length;
      assert(h.actions.has("传输规则"));
      await h.buttons.get("同步").onclick();
      await h.buttons.get("单向传输").onclick();
      await h.actions.get("自动上传")(true);
      assert(!p.service.s.autoUpload);
      await h.actions.get("确认并启用自动上传")();
      await h.fireTimer();
      assert.equal(view.title, title);
      assert(h.actions.has("传输规则"));
      assert(!h.buttons.has("返回上一级"));
      assert(h.toggles.get("自动上传").value);
      assert.equal(journalPaths(h).length, count);
      view.onHistoryBack();
      assert(!p.active);
      p.onunload();
    },
  );
  test(
    "center navigation: keep actual toggle until scope is approved " + mobile,
    async () => {
      const h = await launch({ mobile });
      await attach(h);
      await h.buttons.get("单向传输").onclick();
      const toggle = h.toggles.get("自动上传");
      const preview = h.actions.get("自动上传")(true);
      const pending = toggle.value;
      await preview;
      assert.equal(pending, false);
      assert(h.actions.has("确认并启用自动上传"));
      h.plugin.active.onHistoryBack();
      assert(!h.toggles.get("自动上传").value);
      assert(!h.plugin.service.s.ready);
      assert.equal(journalPaths(h).length, 1);
      h.plugin.onunload();
    },
  );
}
test("center navigation: recovery point hint belongs to an actionable upload", async () => {
  const h = await launch({ data: { "a.md": "first" } });
  await attach(h);
  await rules(h, [
    ["传输模式", "oneway"],
    ["上传附件", true],
    ["下载附件", true],
    ["完整性核对设备", true],
    ["新文件上传前确认", false],
  ]);
  const hint = () => h.display.some((line) => line.includes("当日恢复点"));
  await h.buttons.get("同步").onclick();
  await h.buttons.get("单向传输").onclick();
  await h.actions.get("核对传输范围")();
  assert(!hint());
  await h.actions.get("确认范围")();
  await h.actions.get("上传至云端")();
  assert(hint());
  await h.actions.get("确认上传")();
  await h.actions.get("上传至云端")();
  assert(!hint());
  assert(!h.actions.has("确认上传"));
  h.plugin.onunload();
});

test("one-way: no periodic upload hook, even while a change is waiting", async () => {
  const h = await oneWayClient();
  await h.fireTimer();
  let calls = 0;
  const tick = h.plugin.tick.bind(h.plugin);
  h.plugin.tick = async () => {
    calls++;
    await tick();
  };
  await editNote(h, "a.md", "two");
  h.clock.offset += 60001;
  for (const i of h.intervals) if (i.ms <= 60000) i.fn();
  assert.equal(calls, 0);
  await h.fireTimer();
  assert.equal(calls, 1);
  assert.equal(journalPaths(h).length, 3);
  h.plugin.onunload();
});

test("a newer edit during one-way upload is still checked after the first finishes", async () => {
  const h = await oneWayClient();
  const c = h.plugin.service;
  const run = c.run.bind(c);
  let once = true;
  c.run = async (...args) => {
    const result = await run(...args);
    if (once) {
      once = false;
      await editNote(h, "a.md", "newer");
      h.clock.offset += 60001;
      // Simulate the edit's timer expiring before the older worker releases.
      h.plugin.timer = undefined;
      await h.plugin.tick();
    }
    return result;
  };
  await h.fireTimer();
  assert.equal(journalPaths(h).length, 2);
  await h.fireTimer();
  assert.equal(journalPaths(h).length, 3);
  assert.equal(
    c.ledger.base.get("a.md").hash,
    require("node:crypto").createHash("sha256").update("newer").digest("hex"),
  );
  assert(!h.plugin.uploadRequest);
  h.plugin.onunload();
});

test("one-way: adding 10 notes reads only the batch, unrelated paths do not re-arm upload", async () => {
  const h = await oneWayClient(
    false,
    Object.fromEntries(
      Array.from({ length: 100 }, (_, i) => ["n" + i + ".md", "abc"]),
    ),
  );
  await h.fireTimer();
  const seen = new Set();
  const read = h.v.readBinary;
  h.v.readBinary = async (f) => {
    seen.add(f.path);
    return read(f);
  };
  const before = h.timers.length;
  for (const path of ["ignore.bin", ".obsidian/data.md", ".hidden.md"])
    h.events.get("modify")({ path });
  assert.equal(h.timers.length, before);
  const added = [];
  for (let i = 0; i < 10; i++) {
    const path = "new" + i + ".md";
    added.push(path);
    await h.v.createBinary(path, new TextEncoder().encode(path).buffer);
    h.events.get("create")(h.v.entries.get(path));
    h.clock.offset += 3000;
  }
  h.clock.offset += 60001;
  await h.fireTimer();
  assert.deepEqual([...seen].sort(), added);
  assert.equal(h.plugin.service.s.last.up, 10);
  assert.equal(journalPaths(h).length, 3);
  h.plugin.onunload();
});

for (const variant of [
  "approved",
  "off",
  "paused",
  "review",
  "manual",
  "bad-ledger",
])
  test(
    "upgrade discards old one-way timing without bypassing safeguards: " +
      variant,
    async () => {
      const h = await oneWayClient();
      h.plugin.onunload();
      const key = "baidu-vault-sync-binding-v1";
      const prior = h.appState.loadLocalStorage(key);
      const configured = {
        ...prior,
        minutes: 10080,
        hour: "22:00",
        due: Date.now() + 7 * 86400000,
      };
      if (variant === "off") configured.autoUpload = false;
      if (variant === "paused") configured.pause = "protected";
      if (variant === "review") {
        configured.ready = false;
        configured.review = "required";
      }
      if (variant === "manual") configured.manualResume = "download";
      if (variant === "bad-ledger") configured.ledger = "a".repeat(64);
      h.appState.saveLocalStorage(key, configured);
      const { api, appState, saved } = h;
      const b = await launch({ api, existing: h.v, appState, saved });
      const cleaned = appState.loadLocalStorage(key);
      if (variant === "bad-ledger") {
        assert(b.plugin.service.loadingError);
        assert.deepEqual(cleaned, configured);
      } else {
        const { minutes, hour, due, ...expected } = configured;
        assert.deepEqual(cleaned, expected);
      }
      if (b.plugin.timer !== undefined) await b.fireTimer();
      assert.equal(journalPaths(b).length, variant === "approved" ? 2 : 1);
      b.plugin.onunload();
    },
  );

test("an edit during the one-way opening scan delays publication until it actually settles", async () => {
  const h = await oneWayClient();
  const send = h.api.send;
  let edited = false;
  h.api.send = async (req) => {
    if (!edited) {
      edited = true;
      await editNote(h, "a.md", "first draft");
    }
    return send(req);
  };
  await h.fireTimer();
  assert(edited);
  assert.equal(journalPaths(h).length, 1);
  assert.equal(h.plugin.service.s.pause, "");
  assert(!h.plugin.service.s.recent.failed);
  await editNote(h, "a.md", "final draft");
  h.clock.offset += 59000;
  await h.fireTimer();
  assert.equal(journalPaths(h).length, 1);
  h.clock.offset += 1001;
  await h.fireTimer();
  assert.equal(journalPaths(h).length, 2);
  assert.equal(
    h.plugin.service.ledger.base.get("a.md").hash,
    require("node:crypto")
      .createHash("sha256")
      .update("final draft")
      .digest("hex"),
  );
  h.plugin.onunload();
});

for (const landed of [false, true])
  test(
    "one-way restart verifies the exact lost receipt without producing a second commit: " +
      landed,
    async () => {
      const h = await oneWayClient(true, { "a.md": "one", "b.md": "two" });
      const send = h.api.send;
      let path;
      h.api.send = async (req) => {
        const dest =
          typeof req.body === "string"
            ? new URLSearchParams(req.body).get("path")
            : "";
        if (
          !path &&
          dest?.includes("/journal/") &&
          new URL(req.url).searchParams.get("method") === "create"
        ) {
          path = dest;
          if (landed) await send(req);
          throw Error("connection lost");
        }
        return send(req);
      };
      await h.fireTimer();
      assert(path);
      assert.equal(h.plugin.service.s.pending.origin, "automatic");
      assert.equal(journalPaths(h).length, landed ? 2 : 1);
      h.plugin.onunload();
      const b = await launch({
        api: h.api,
        mobile: true,
        existing: h.v,
        appState: h.appState,
        saved: h.saved,
      });
      b.clock.offset += 60001;
      await b.fireTimer();
      const c = b.plugin.service;
      assert.equal(c.s.pause, "");
      assert(!c.s.pending && !c.s.inFlight && !c.s.retryJournal);
      assert.equal(c.ledger.base.size, 2);
      assert.equal(journalPaths(b).length, 2);
      assert(journalPaths(b).includes(path));
      b.plugin.onunload();
    },
  );
for (const mobile of [false, true]) {
  test(
    "built plugin: automatic one-way re-upload after expiration, fresh peer and no duplicates: " +
      mobile,
    async () => {
      const h = await oneWayClient(mobile);
      let peer;
      try {
        await h.fireTimer();
        const current = () =>
          [...h.api.nodes.keys()].filter((path) => path.endsWith(".bin"));
        assert.equal(current().length, 1);
        const [old] = current();
        for (const value of ["second", "latest"]) {
          await editNote(h, "a.md", value);
          h.clock.offset += 60001;
          await h.fireTimer();
        }
        assert.equal(journalPaths(h).length, 4);
        assert.equal(current().length, 3);
        const [first, second, last] = current();
        h.clock.offset += 40 * 86400000;
        h.api.offset = h.clock.offset;
        await editNote(h, "a.md", "one");
        h.clock.offset += 60001;
        await h.fireTimer();
        assert.equal(journalPaths(h).length, 6, h.plugin.service.lastIssue);
        assert.equal(h.plugin.service.s.last.up, 1);
        const deleted = h.api.calls
          .filter(
            (c) => new URL(c.url).searchParams.get("method") === "filemanager",
          )
          .flatMap((c) =>
            JSON.parse(new URLSearchParams(c.body).get("filelist")),
          );
        assert.deepEqual(
          deleted.sort(),
          [first, second].sort(),
          h.plugin.service.lastIssue,
        );
        assert(!current().includes(old));
        assert(!current().includes(second));
        assert(current().includes(last));
        assert.equal(current().length, 2);
        const writes = h.api.uploads.length;
        peer = await launch({ mobile: !mobile, api: h.api });
        peer.clock.offset = h.clock.offset;
        await attach(peer, false);
        await manualSync(peer);
        assert.equal(await peer.v.read(peer.v.entries.get("a.md")), "one");
        const result = peer.plugin.service.s.last;
        const checked = peer.plugin.service.s.checked;
        const reads = () =>
          h.api.calls.filter(
            (req) =>
              new URL(req.url).pathname === "/download" &&
              new URL(req.url).searchParams.get("path")?.endsWith(".bin"),
          ).length;
        const before = reads();
        assert(before > 0);
        peer.clock.offset += 60001;
        await manualSync(peer);
        assert(peer.plugin.service.s.checked > checked);
        assert.equal(reads(), before);
        assert.equal(peer.plugin.service.s.last.at, result.at);
        assert.equal(peer.plugin.service.s.last.up, 0);
        assert.equal(peer.plugin.service.s.last.down, 1);
        assert.equal(h.api.uploads.length, writes);
      } finally {
        peer?.plugin.onunload();
        h.plugin.onunload();
      }
    },
  );
}

test("one-way rate limit: respects backoff after a connectivity event, rechecks once", async () => {
  const h = await oneWayClient();
  const send = h.api.send;
  h.api.send = async () => ({ status: 429, json: {} });
  await h.fireTimer();
  assert(h.plugin.service.retryAt > Date.now());
  h.api.send = send;
  h.dom.online();
  assert(h.timers.at(-1) > 55000);
  h.clock.offset += 59000;
  await h.fireTimer();
  assert.equal(journalPaths(h).length, 1);
  assert(h.plugin.timer !== undefined);
  h.clock.offset += 1200;
  await h.fireTimer();
  assert.equal(journalPaths(h).length, 2);
  assert(!h.plugin.uploadRequest);
  h.plugin.onunload();
});

test("one-way full device: another edit the same day does not hash the vault for a second point", async () => {
  const h = await oneWayClient(
    false,
    Object.fromEntries(
      Array.from({ length: 100 }, (_, i) => ["n" + i + ".md", "abc"]),
    ),
    [
      ["上传附件", true],
      ["下载附件", true],
      ["完整性核对设备", true],
    ],
  );
  h.host.desktopRequire = require("./desktop-host.cjs")(h.v);
  // Fix the synthetic UTC day, including at midnight on the host.
  h.clock.offset += Date.UTC(2032, 4, 1, 12) - Date.now();
  await h.fireTimer();
  const c = h.plugin.service;
  assert.equal(c.ledger.checkpoints.size, 1, c.lastIssue);
  assert.equal(c.s.last.up, 100);
  const read = h.v.readBinary,
    seen = new Set();
  h.v.readBinary = async (f) => {
    seen.add(f.path);
    return read(f);
  };
  await editNote(h, "n0.md", "xyz");
  h.clock.offset += 60001;
  await h.fireTimer();
  assert.equal(c.ledger.checkpoints.size, 1);
  assert.deepEqual([...seen], ["n0.md"]);
  assert.equal(c.s.last.up, 1);
  h.plugin.onunload();
});

async function pointClient() {
  const h = await oneWayClient(false, { "proof.md": "initial" }, [
    ["上传附件", true],
    ["下载附件", true],
    ["完整性核对设备", true],
  ]);
  h.host.desktopRequire = require("./desktop-host.cjs")(h.v);
  h.clock.offset = Date.UTC(2032, 6, 1, 10) - Date.now();
  return h;
}
async function reopenPointClient(h, delta) {
  h.plugin.onunload();
  const b = await launch({
    api: h.api,
    appState: h.appState,
    existing: h.v,
    saved: h.saved,
  });
  b.host.desktopRequire = require("./desktop-host.cjs")(b.v);
  b.clock.offset = h.clock.offset + delta;
  await b.fireTimer();
  return b;
}
test("one-way empty open on a later day cannot backfill an older point", async () => {
  const h = await pointClient();
  await h.fireTimer();
  await editNote(h, "proof.md", "second");
  h.clock.offset += 63000;
  await h.fireTimer();
  assert.equal(h.plugin.service.ledger.checkpoints.size, 1);
  assert.equal(journalPaths(h).length, 3);
  const writes = h.api.uploads.length;
  const b = await reopenPointClient(h, 86400000);
  assert.equal(b.plugin.service.s.recent.up, 0);
  assert.equal(b.plugin.service.ledger.checkpoints.size, 1);
  assert.equal(b.api.uploads.length, writes);
  await editNote(b, "proof.md", "third");
  b.clock.offset += 63000;
  await b.fireTimer();
  assert.equal(b.plugin.service.ledger.checkpoints.size, 2);
  assert.equal(journalPaths(b).length, 4);
  b.plugin.onunload();
});

test("one-way interruption after journal commit verifies the same point once on restart", async () => {
  const h = await pointClient();
  const send = h.api.send;
  h.api.send = async (req) => {
    if (
      journalPaths(h).length > 1 &&
      new URL(req.url).searchParams.get("dir")?.endsWith("/checkpoint")
    )
      return { status: 429, json: {} };
    return send(req);
  };
  await h.fireTimer();
  assert.equal(journalPaths(h).length, 2);
  assert.equal(h.plugin.service.ledger.checkpoints.size, 0);
  assert(h.plugin.service.s.retryAt > Date.now() + h.clock.offset);
  h.api.send = send;
  const b = await reopenPointClient(h, 91000);
  assert.equal(journalPaths(b).length, 2);
  assert.equal(
    b.plugin.service.ledger.checkpoints.size,
    1,
    b.plugin.service.lastIssue,
  );
  assert.equal(b.plugin.service.s.recent.up, 0);
  const writes = b.api.uploads.length;
  const c = await reopenPointClient(b, 86400000);
  assert.equal(c.api.uploads.length, writes);
  c.plugin.onunload();
});

test("one-way: changing the approved scope cannot resume a half-checked recovery point", async () => {
  const h = await pointClient();
  const send = h.api.send;
  h.api.send = async (req) => {
    if (
      journalPaths(h).length > 1 &&
      new URL(req.url).searchParams.get("dir")?.endsWith("/checkpoint")
    )
      return { status: 429, json: {} };
    return send(req);
  };
  await h.fireTimer();
  const c = h.plugin.service;
  assert(c.s.pointCommit);
  h.api.send = send;
  h.clock.offset += 91000;
  h.plugin.center();
  await h.plugin.active.ready;
  await rules(h, [["新文件上传前确认", true]]);
  assert(!c.s.pointCommit);
  h.plugin.active.close();
  await h.fireTimer();
  assert.equal(c.ledger.checkpoints.size, 0);
  assert.equal(journalPaths(h).length, 2);
  assert.equal(c.s.recent.failed, 0);
  h.plugin.onunload();
});

for (const mobile of [false, true])
  test(
    "one-way: absent event and changed remote tip cannot hide same-size local conflict " +
      mobile,
    async () => {
      const h = await oneWayClient(mobile, { "a.md": "one", "b.md": "two" });
      await h.fireTimer();
      const other = await launch({ api: h.api, mobile: !mobile, data: {} });
      await attach(other, false);
      await manualSync(other);
      const f = h.v.entries.get("a.md");
      await h.v.process(f, () => "new");
      await other.v.process(other.v.entries.get("a.md"), () => "out");
      await manualSync(other);
      const before = journalPaths(other).length;
      await editNote(h, "b.md", "alt");
      h.clock.offset += 60001;
      await h.fireTimer();
      const c = h.plugin.service;
      assert.equal(c.s.recent.up, 1);
      assert.equal(c.s.recent.pending, 1);
      assert.equal(journalPaths(h).length, before + 1);
      assert.equal(await h.v.read(f), "new");
      assert.equal(await other.v.read(other.v.entries.get("a.md")), "out");
      const { plan } = await c.inspect("upload", () => {}, c.check);
      assert.equal(plan.rows.find((r) => r.path === "a.md").kind, "conflict");
      h.plugin.onunload();
      other.plugin.onunload();
    },
  );

for (const mobile of [false, true]) {
  test(
    "storage identifies expired objects without removing or resending anything: " +
      mobile,
    async () => {
      const h = await launch({ mobile, data: { "tracked.md": "old" } });
      try {
        await attach(h);
        await rules(h, [["新文件上传前确认", false]]);
        await manualSync(h);
        for (const text of ["middle", "current"]) {
          await h.v.process(h.v.entries.get("tracked.md"), () => text);
          await manualSync(h);
        }
        const count = h.api.uploads.length,
          paths = new Set(h.api.nodes.keys());
        const historyBefore = journalPaths(h).length;
        assert.equal(historyBefore, 4);
        h.clock.offset += 40 * 86400000;
        h.api.offset = h.clock.offset;
        await h.actions.get("历史与恢复")();
        await h.actions.get("检查空间")();
        assert.equal(h.plugin.active.title, "存储空间");
        assert.match(h.display.join(" "), /未关联 0 项.*超过保留期 2 项.*9 B/);
        assert.match(h.display.join(" "), /暂不删除/);
        assert(!h.actions.has("确认清理"));
        assert.equal(h.api.uploads.length, count);
        assert.deepEqual(new Set(h.api.nodes.keys()), paths);
        assert.equal(journalPaths(h).length, historyBefore);
        assert.equal(await h.v.read(h.v.entries.get("tracked.md")), "current");
      } finally {
        h.plugin.onunload();
      }
    },
  );
}

for (const mobile of [false, true])
  for (const landed of [false, true]) {
    test(
      "packaged automatic edit after a dropped block response: " +
        mobile +
        "/" +
        landed,
      async () => {
        const h = await launch({
          mobile,
          data: { "a.md": "alpha", "b.md": "beta" },
        });
        try {
          await attach(h);
          await rules(h, [
            ["新文件上传前确认", false],
            ["前台自动同步", true],
          ]);
          h.plugin.active.close();
          const send = h.api.send;
          let interrupted = false;
          h.api.send = async (req) => {
            const path =
              typeof req.body === "string"
                ? new URLSearchParams(req.body).get("path")
                : "";
            if (
              !interrupted &&
              path?.endsWith(".bin") &&
              new URL(req.url).searchParams.get("method") === "create"
            ) {
              interrupted = true;
              if (landed) await send(req);
              throw Error("dropped");
            }
            return send(req);
          };
          await h.fireTimer();
          assert(interrupted);
          assert.equal(journalPaths(h).length, 1);
          assert.equal(h.plugin.service.ledger.base.size, 0);
          await h.v.process(h.v.entries.get("b.md"), () => "new");
          h.clock.offset += 100000;
          await h.fireTimer();
          assert.equal(journalPaths(h).length, 2);
          const sizes = [...h.api.nodes.values()]
            .filter((x) => x.path.endsWith(".bin"))
            .map((x) => x.size);
          assert.deepEqual(sizes, landed ? [9, 3] : [8]);
          const other = await launch({ api: h.api, mobile: !mobile, data: {} });
          try {
            await attach(other, false);
            await manualSync(other);
            for (const [path, value] of [
              ["a.md", "alpha"],
              ["b.md", "new"],
            ])
              assert.equal(
                await other.v.read(other.v.entries.get(path)),
                value,
              );
            assert.equal(journalPaths(h).length, 2);
          } finally {
            other.plugin.onunload();
          }
        } finally {
          h.plugin.onunload();
        }
      },
    );
  }

function troubleReading(h, fault, max = 2) {
  const original = h.api.send;
  const state = { reads: 0 };
  h.api.send = async (req) => {
    const u = new URL(req.url);
    const result = await original(req);
    if (
      u.pathname !== "/download" ||
      !u.searchParams.get("path")?.includes("/objects/")
    )
      return result;
    if (++state.reads > max) return result;
    if (fault === "short")
      return { ...result, arrayBuffer: result.arrayBuffer.slice(0, -1) };
    if (fault === "corrupt") {
      const data = result.arrayBuffer.slice(0);
      new Uint8Array(data)[0] ^= 1;
      return { ...result, arrayBuffer: data };
    }
    return { ...result, status: fault };
  };
  return state;
}
const objectWrites = (h) =>
  h.api.uploads.filter((path) => path.includes("/objects/"));
async function interruptedUpload(mobile, data = { "a.md": "initial" }) {
  const h = await launch({ mobile, data });
  await attach(h);
  await rules(h, [
    ["传输模式", "oneway"],
    ["自动上传", true],
  ]);
  const fault = troubleReading(h, "short");
  await h.actions.get("上传至云端")();
  await h.actions.get("确认本轮新文件")();
  const s = h.plugin.service.s;
  assert.equal(fault.reads, 2);
  assert.equal(objectWrites(h).length, 1);
  assert(s.pause && s.manualResume === "upload" && s.inFlight === "manual");
  assert(s.ready && !s.pending && !s.last && s.recent.failed === 1);
  assert(s.upload.checking && s.upload.verified === 0);
  assert.equal(journalPaths(h).length, 1);
  h.plugin.active.close();
  return h;
}
function seedOtherWrites(h, count) {
  const root = objectWrites(h)[0].split("/objects/")[0] + "/objects/";
  const names = [];
  for (let i = 0; i < count; i++) {
    const data = new TextEncoder().encode("independent writer " + i);
    const id = require("node:crypto")
      .createHash("sha256")
      .update(data)
      .digest("hex");
    const dir = root + id.slice(0, 2);
    if (!h.api.nodes.has(dir)) h.api.add(dir);
    const name = dir + "/" + id + ".bin";
    h.api.add(name, data.buffer);
    names.push(name);
  }
  return names;
}

for (const mobile of [false, true]) {
  for (const kind of ["identical", "edited", "legacy"])
    test(
      "upload lifecycle: resume across restart and unrelated staging: " +
        kind +
        "/" +
        mobile,
      async () => {
        const h = await interruptedUpload(mobile);
        const foreign = seedOtherWrites(h, 257);
        h.plugin.onunload();
        const { api, appState, saved } = h;
        const key = "baidu-vault-sync-binding-v1";
        if (kind === "legacy") {
          const savedState = appState.loadLocalStorage(key);
          delete savedState.upload;
          savedState.maintenance = true;
          appState.saveLocalStorage(key, savedState);
        }
        const b = await launch({ api, appState, saved, existing: h.v, mobile });
        const count = api.uploads.length;
        if (kind === "edited") await editNote(b, "a.md", "new draft");
        b.clock.offset += 100000;
        if (b.plugin.timer !== undefined) await b.fireTimer();
        assert.equal(api.uploads.length, count);
        b.plugin.center();
        await b.plugin.active.ready;
        assert(!b.actions.has("核对传输范围") && !b.actions.has("重新核验"));
        if (kind !== "legacy")
          assert.match(b.display.join(" "), /待核验 .*尚未提交/);
        await b.actions.get("继续上传")();
        if (kind === "edited") {
          assert.equal(api.uploads.length, count);
          await b.actions.get("确认本轮新文件")();
        }
        const c = b.plugin.service;
        assert(
          !c.s.upload &&
            !c.s.attempt &&
            !c.s.manualResume &&
            !c.s.pending &&
            !c.s.pause,
        );
        assert(c.s.autoUpload && c.s.ready);
        assert.equal(c.s.last.up, 1);
        assert.equal(
          c.ledger.base.get("a.md").hash,
          require("node:crypto")
            .createHash("sha256")
            .update(kind === "edited" ? "new draft" : "initial")
            .digest("hex"),
        );
        assert.equal(objectWrites(b).length, kind === "edited" ? 2 : 1);
        assert.equal(journalPaths(b).length, 2);
        assert(foreign.every((k) => api.nodes.has(k)));
        b.plugin.onunload();
      },
    );
}

for (const mobile of [true, false]) {
  test(
    "upload lifecycle: unreadable is neither missing nor a completed request " +
      mobile,
    async () => {
      const data = Object.fromEntries(
        Array.from({ length: 16 }, (_, i) => ["n" + i + ".md", "seed"]),
      );
      const h = await oneWayClient(mobile, data);
      await h.fireTimer();
      const c = h.plugin.service;
      assert.equal(c.s.last.up, 16);
      const files = [...Object.keys(data)];
      for (const [i, path] of files.entries()) {
        await editNote(h, path, "new" + i);
        if (i < 13) h.v.entries.get(path).stat.size++;
      }
      h.clock.offset += 60001;
      await h.fireTimer();
      assert.equal(c.s.last.up, 3);
      assert.equal(c.s.recent.pending, 13);
      assert.equal(c.s.recent.removed, 0);
      const { plan } = await c.inspect("upload", () => {}, c.check);
      const pending = plan.rows.filter((r) => r.kind === "check");
      assert.equal(pending.length, 13);
      assert(pending.every((r) => r.unstable && !r.detail.includes("缺失")));
      for (const path of files.slice(0, 13)) h.v.entries.get(path).stat.size--;
      h.clock.offset += 10001;
      await h.fireTimer();
      assert.equal(c.s.last.up, 13);
      assert.equal(c.s.recent.pending, 0);
      assert(!h.plugin.uploadRequest && !c.s.pause);
      assert.equal(journalPaths(h).length, 4);
      h.plugin.onunload();
    },
  );
  test(
    "upload lifecycle: approved rule save + automatic enable, never authorize additions by default " +
      mobile,
    async () => {
      const h = await launch({ mobile, data: { "a.md": "draft" } });
      await attach(h);
      await h.buttons.get("单向传输").onclick();
      await h.actions.get("自动上传")(true);
      assert(h.actions.has("确认并启用自动上传"));
      h.plugin.active.onHistoryBack();
      assert(!h.plugin.service.s.ready && !h.plugin.service.s.autoUpload);
      await h.actions.get("自动上传")(true);
      await h.actions.get("确认并启用自动上传")();
      const generation = h.plugin.service.s.generation;
      await h.actions.get("自动上传")(false);
      await h.actions.get("自动上传")(true);
      assert.equal(h.plugin.service.s.generation, generation);
      assert(!h.actions.has("核对传输范围"));
      h.plugin.active.close();
      await h.fireTimer();
      assert.equal(h.plugin.service.s.recent.pending, 1);
      assert(!h.plugin.service.s.last);
      h.plugin.center();
      await h.plugin.active.ready;
      await h.actions.get("传输规则")();
      await h.actions.get("新文件上传前确认")(false);
      await h.actions.get("保存规则")();
      await h.actions.get("确认保存")();
      assert(
        h.plugin.service.s.ready &&
          h.plugin.service.s.autoUpload &&
          !h.plugin.service.s.confirmNew,
      );
      assert(!h.actions.has("核对传输范围"));
      h.plugin.active.close();
      await h.fireTimer();
      assert.equal(h.plugin.service.s.last.up, 1);
      h.plugin.onunload();
    },
  );
}

for (const mobile of [false, true]) {
  test(
    "direct 404 in automatic sync verifies the same write, no second upload " +
      mobile,
    async () => {
      const h = await launch({ mobile, data: { "a.md": "first" } });
      await attach(h);
      await rules(h, [
        ["新文件上传前确认", false],
        ["前台自动同步", true],
      ]);
      h.plugin.active.close();
      const c = h.plugin.service;
      const fault = troubleReading(h, 404, 1);
      await h.fireTimer();
      assert.equal(fault.reads, 2);
      assert.equal(objectWrites(h).length, 1);
      assert.equal(journalPaths(h).length, 2);
      assert.equal(c.s.last.up, 1);
      assert(!c.s.pause && !c.s.pending && !c.s.recent.failed);
      h.plugin.onunload();
    },
  );
  test(
    "direct 404 twice retains unverified upload without automatic replays " +
      mobile,
    async () => {
      const h = await oneWayClient(mobile);
      const c = h.plugin.service;
      const fault = troubleReading(h, 404);
      await h.fireTimer();
      assert.equal(fault.reads, 2);
      assert.equal(c.s.recent.failed, 1);
      assert(c.s.pause.includes("404") && !c.s.last && !c.s.pending);
      assert(!c.s.pause.includes("http") && !c.s.pause.includes("fake-access"));
      assert.equal(c.s.upload.verified, 0);
      assert.equal(c.ledger.base.size, 0);
      assert.equal(c.retryAt, 0);
      assert.equal(h.plugin.timer, undefined);
      const before = h.api.calls.length;
      h.clock.offset += 61000;
      h.dom.online();
      await h.fireTimer();
      assert.equal(h.api.calls.length, before);
      assert.equal(objectWrites(h).length, 1);
      assert.equal(journalPaths(h).length, 1);
      assert.equal(fault.reads, 2);
      h.plugin.onunload();
    },
  );
}
for (const mobile of [false, true])
  for (const misses of [1, 2])
    test(
      "empty metadata on automatic upload: " + mobile + " / " + misses,
      async () => {
        const h = await oneWayClient(mobile, { "a.md": "x".repeat(135) });
        const c = h.plugin.service,
          send = h.api.send,
          ids = [];
        h.api.send = async (req) => {
          const res = await send(req);
          const q = new URL(req.url).searchParams;
          if (
            q.get("method") === "filemetas" &&
            res.json.list[0].path.includes("/objects/")
          ) {
            ids.push(q.get("fsids"));
            if (ids.length <= misses)
              return { ...res, json: { errno: 0, list: [] } };
          }
          return res;
        };
        await h.fireTimer();
        assert.equal(ids.length, 2);
        assert.equal(new Set(ids).size, 1);
        assert.equal(objectWrites(h).length, 1);
        if (misses === 2) {
          assert.match(c.s.pause, /文件信息/);
          assert(!c.s.last && !c.s.pending);
          assert.equal(c.s.upload.checking, 135);
          assert.equal(c.s.upload.verified, 0);
          assert.equal(journalPaths(h).length, 1);
          const before = h.api.calls.length;
          h.clock.offset += 61000;
          h.dom.online();
          await h.fireTimer();
          assert.equal(h.api.calls.length, before);
          h.plugin.center();
          await h.plugin.active.ready;
          await h.actions.get("重新核验")();
          h.plugin.active.close();
          await h.fireTimer();
        }
        assert.equal(journalPaths(h).length, 2);
        assert.equal(c.s.last?.up, 1);
        assert(!c.s.pause && !c.s.pending && !c.s.upload);
        assert.equal(objectWrites(h).length, 1);
        h.plugin.onunload();
      },
    );

async function uncertainAuto(h) {
  const { api, plugin } = h;
  const send = api.send;
  let blocked = 0;
  api.send = async (req) => {
    const res = await send(req);
    if (
      new URL(req.url).searchParams.get("method") === "filemetas" &&
      res.json.list[0].path.includes("/journal/") &&
      journalPaths(h).length === 2 &&
      blocked < 2
    ) {
      blocked++;
      return { ...res, json: { errno: 0, list: [] } };
    }
    return res;
  };
  await h.fireTimer();
  api.send = send;
  const s = plugin.service.s;
  assert.equal(blocked, 2);
  assert(s.pause && !s.last && s.pending?.origin === "automatic");
  assert.equal(s.inFlight, "automatic");
  return s.pending.id;
}

for (const mobile of [false, true])
  for (const edit of [false, true])
    test(
      "recheck of a paused automatic journal retains the approved scope: " +
        mobile +
        "/" +
        edit,
      async () => {
        const a = await oneWayClient(mobile);
        const id = await uncertainAuto(a);
        const { api, saved, appState, v } = a;
        const gen = a.plugin.service.s.generation;
        const before = api.uploads.length;
        if (edit) await editNote(a, "a.md", "two");
        a.plugin.onunload();
        const h = await launch({ mobile, api, saved, appState, existing: v });
        const c = h.plugin.service;
        h.clock.offset += 65000;
        await h.fireTimer();
        assert.equal(c.s.pending.id, id);
        assert(c.s.pause && !c.s.last);
        h.plugin.center();
        await h.plugin.active.ready;
        await h.actions.get("重新核验")();
        assert.equal(api.uploads.length, before);
        assert(!c.s.pending && !c.s.pause && !c.s.inFlight && !c.s.upload);
        assert(c.ledger.seen.has(id));
        assert.equal(c.s.last.origin, "automatic");
        assert.equal(c.s.generation, gen);
        assert(c.s.ready && !c.s.review && c.s.autoUpload);
        assert(!h.actions.has("核对传输范围"));
        h.plugin.active.close();
        await h.fireTimer();
        assert.equal(journalPaths(h).length, edit ? 3 : 2);
        assert.equal(objectWrites(h).length, edit ? 2 : 1);
        assert.equal(
          c.ledger.base.get("a.md").hash,
          require("node:crypto")
            .createHash("sha256")
            .update(edit ? "two" : "one")
            .digest("hex"),
        );
        h.plugin.onunload();
      },
    );

test("recheck of a paused automatic journal keeps the matching point only once", async () => {
  const a = await pointClient();
  await uncertainAuto(a);
  const h = await reopenPointClient(a, 65000);
  const c = h.plugin.service;
  assert(c.s.pause && c.s.pending);
  assert.equal(c.ledger.checkpoints.size, 0);
  h.plugin.center();
  await h.plugin.active.ready;
  await h.actions.get("重新核验")();
  assert(c.s.pointCommit && c.s.ready);
  h.plugin.active.close();
  await h.fireTimer();
  assert.equal(c.ledger.checkpoints.size, 1);
  assert.equal(journalPaths(h).length, 2);
  const before = h.api.uploads.length;
  const b = await reopenPointClient(h, 86400000);
  assert.equal(b.api.uploads.length, before);
  b.plugin.onunload();
});

for (const obstacle of [
  "missing",
  "newer",
  "count",
  "owner",
  "disabled",
  "unapproved",
  "receipt",
  "manual",
])
  test(
    "recheck of a paused automatic journal cannot bypass " + obstacle,
    async () => {
      const h = await oneWayClient();
      const id = await uncertainAuto(h);
      const c = h.plugin.service,
        s = c.s;
      if (obstacle === "missing") {
        const key = journalPaths(h).find((p) => p.includes(id));
        assert(h.api.nodes.delete(key));
      } else if (obstacle === "newer") {
        const other = await launch({ api: h.api, mobile: true });
        await attach(other, false);
        await manualSync(other);
        await editNote(other, "a.md", "peer");
        await manualSync(other);
        assert.equal(journalPaths(h).length, 3);
        other.plugin.onunload();
      } else if (obstacle === "count") s.upload.items++;
      else if (obstacle === "owner") s.inFlight = "manual";
      else if (obstacle === "disabled") s.autoUpload = false;
      else if (obstacle === "unapproved") s.ready = false;
      else if (obstacle === "receipt") s.pending.receipt = undefined;
      else s.manualResume = "download";
      const before = h.api.uploads.length;
      await c.recheck(c.check);
      assert(!s.ready && s.review && !s.pointCommit);
      if (obstacle === "missing") assert(s.retryJournal && !s.last);
      if (obstacle === "newer") assert.equal(s.recent.pending, 1);
      if (obstacle === "manual") assert.equal(s.manualResume, "download");
      h.dom.online();
      if (h.plugin.timer !== undefined) await h.fireTimer();
      assert.equal(h.api.uploads.length, before);
      h.plugin.onunload();
    },
  );

for (const kind of ["direct 404", "empty metadata"])
  for (const failures of [1, 2])
    test(
      kind +
        " during manual journal verification keeps a single receipt: " +
        failures,
      async () => {
        const h = await launch({ mobile: true, data: { "first.md": "hello" } });
        await attach(h);
        await rules(h, [
          ["传输模式", "oneway"],
          ["自动上传", true],
        ]);
        await h.actions.get("上传至云端")();
        const { api, plugin } = h;
        const send = api.send;
        let blocked = 0;
        api.send = async (req) => {
          const res = await send(req);
          const u = new URL(req.url);
          if (
            (kind === "direct 404"
              ? u.pathname === "/download" &&
                u.searchParams.get("path")?.includes("/journal/")
              : u.searchParams.get("method") === "filemetas" &&
                res.json.list[0].path.includes("/journal/")) &&
            journalPaths(h).length === 2 &&
            blocked < failures
          ) {
            blocked++;
            return kind === "direct 404"
              ? { ...res, status: 404 }
              : { ...res, json: { errno: 0, list: [] } };
          }
          return res;
        };
        await h.actions.get("确认本轮新文件")();
        const c = plugin.service;
        assert.equal(blocked, failures);
        assert.equal(journalPaths(h).length, 2);
        assert.equal(objectWrites(h).length, 1);
        if (failures === 2) {
          assert(c.s.pending?.kind === "journal" && c.s.pause && !c.s.last);
          const receipt = c.s.pending.id;
          const writes = [...api.uploads];
          plugin.active.close();
          h.dom.online();
          await h.fireTimer();
          assert.equal(c.s.pending.id, receipt);
          plugin.center();
          await plugin.active.ready;
          await h.actions.get("重新核验")();
          assert.deepEqual(api.uploads, writes);
          assert(c.ledger.seen.has(receipt));
        }
        assert.equal(c.s.last?.up, 1);
        assert(
          !c.s.pending && !c.s.pause && !c.s.inFlight && !c.s.manualResume,
        );
        assert.equal(objectWrites(h).length, 1);
        assert.equal(journalPaths(h).length, 2);
        plugin.onunload();
      },
    );
for (const fault of ["short", 503, 500, 404, 403, 429, "corrupt"]) {
  test(
    "upload lifecycle: distinguish short reads, denial, backoff and corruption " +
      fault,
    async () => {
      const h = await oneWayClient(false, { "one.md": "abc" });
      const c = h.plugin.service;
      const interrupted = troubleReading(h, fault, 1);
      await h.fireTimer();
      assert.equal(objectWrites(h).length, 1);
      if (fault === "corrupt" || fault === 403) {
        assert.equal(interrupted.reads, 1);
        assert(c.s.pause && !c.s.last && !c.s.pending);
        assert.equal(journalPaths(h).length, 1);
        assert(!c.ledger.base.has("one.md"));
        assert.equal(c.retryAt, 0);
        assert(
          !c.s.pause.includes("http") && !c.s.pause.includes("fake-access"),
        );
      } else {
        if (fault === 429) {
          assert(!c.s.pause && c.retryAt > Date.now() + 50000 && !c.s.last);
          assert.equal(interrupted.reads, 1);
          h.clock.offset += 61000;
          await h.fireTimer();
        }
        assert.equal(interrupted.reads, 2);
        assert.equal(objectWrites(h).length, 1);
        assert.equal(journalPaths(h).length, 2);
        assert.equal(c.s.last.up, 1);
        assert(!c.s.pause && !c.s.upload);
      }
      h.plugin.onunload();
    },
  );
}
test("upload lifecycle: repeated short read is a bounded retry, not an accepted transfer", async () => {
  const h = await oneWayClient();
  const fault = troubleReading(h, "short", 2);
  const c = h.plugin.service;
  await h.fireTimer();
  assert.equal(fault.reads, 2);
  assert(!c.s.pause && !c.s.pending && !c.s.last && c.retryAt > Date.now());
  assert.equal(journalPaths(h).length, 1);
  assert.equal(c.s.upload.checking, 3);
  h.clock.offset += 11000;
  await h.fireTimer();
  assert.equal(fault.reads, 3);
  assert.equal(objectWrites(h).length, 1);
  assert.equal(journalPaths(h).length, 2);
  assert.equal(c.s.last.up, 1);
  assert(!c.s.upload && !c.s.pause);
  h.plugin.onunload();
});

for (const mobile of [false, true])
  test(
    "upload lifecycle: homepage is an observer, settings remain exclusive " +
      mobile,
    async () => {
      const h = await oneWayClient(mobile);
      const { plugin, api } = h;
      plugin.center();
      await plugin.active.ready;
      await h.actions.get("传输规则")();
      const before = api.calls.length;
      await h.fireTimer();
      assert.equal(api.calls.length, before);
      plugin.active.onHistoryBack();
      const stale = h.actions.get("上传至云端");
      let release,
        entered = false;
      const wait = new Promise((resolve) => {
        release = resolve;
      });
      const original = api.send;
      api.send = async (req) => {
        const u = new URL(req.url);
        if (
          !entered &&
          u.pathname === "/download" &&
          u.searchParams.get("path")?.includes("/objects/")
        ) {
          entered = true;
          await wait;
        }
        return original(req);
      };
      const running = h.fireTimer();
      try {
        for (let i = 0; i < 100 && !entered; i++)
          await new Promise((resolve) => setImmediate(resolve));
        assert(entered && plugin.busy && plugin.active);
        assert.match(h.display.join(" "), /核验数据块.*待核验/);
        assert(
          h.toggles.get("自动上传").disabled && h.buttons.get("同步").disabled,
        );
        await stale();
        plugin.active.close();
        assert(!plugin.active && plugin.busy);
        plugin.center();
        await plugin.active.ready;
        assert.match(h.display.join(" "), /待核验 .*尚未提交/);
        assert.equal(objectWrites(h).length, 1);
      } finally {
        release();
        await running;
      }
      assert.equal(journalPaths(h).length, 2);
      assert.equal(plugin.service.s.last.up, 1);
      assert(!plugin.uploadRequest);
      assert(h.actions.has("传输规则"));
      plugin.onunload();
    },
  );

for (const mobile of [false, true])
  test(
    "upload lifecycle: stagger hash audits after expiry and re-read after suspension " +
      mobile,
    async () => {
      const h = await oneWayClient(
        mobile,
        Object.fromEntries(
          Array.from({ length: 128 }, (_, i) => ["note" + i + ".md", "abc"]),
        ),
      );
      await h.fireTimer();
      const seen = new Set(),
        read = h.v.readBinary;
      h.v.readBinary = async (f) => {
        seen.add(f.path);
        return read(f);
      };
      const late = h.v.entries.get("note90.md");
      const time = late.stat.mtime;
      await h.v.process(late, () => "xyz");
      late.stat.mtime = time;
      h.clock.offset += 17 * 60000;
      const original = h.plugin.service.ledger.base.get("note90.md").hash;
      for (let i = 0; i < 16; i++) {
        seen.clear();
        await editNote(h, "note0.md", "new" + i);
        h.clock.offset += 60001;
        await h.fireTimer();
        assert(
          seen.has("note0.md") && seen.size <= 9,
          "unexpected body reads " + seen.size,
        );
        if (h.plugin.service.ledger.base.get("note90.md").hash !== original)
          break;
      }
      assert.notEqual(
        h.plugin.service.ledger.base.get("note90.md").hash,
        original,
      );
      h.dom.document.hidden = true;
      h.dom.document.visibilitychange();
      h.dom.document.hidden = false;
      h.dom.document.visibilitychange();
      seen.clear();
      await editNote(h, "note1.md", "new after wake");
      h.clock.offset += 60001;
      await h.fireTimer();
      assert.equal(seen.size, 128);
      assert.equal(h.plugin.service.s.last.up, 1);
      h.plugin.onunload();
    },
  );

async function packedInterruption(mobile) {
  const h = await launch({
    mobile,
    data: { "a.md": "alpha", "b.md": "bravo" },
  });
  await attach(h);
  await rules(h, [["传输模式", "oneway"]]);
  const { api } = h;
  const original = api.send;
  let hit = false;
  api.send = async (req) => {
    const u = new URL(req.url);
    if (
      u.searchParams.get("method") === "precreate" &&
      new URLSearchParams(req.body).get("path").includes("/pages/")
    ) {
      hit = true;
      throw Error("before index");
    }
    return original(req);
  };
  await h.actions.get("上传至云端")();
  await h.actions.get("确认本轮新文件")();
  const s = h.plugin.service.s;
  assert(hit && s.inFlight === "manual" && s.pause && !s.last && !s.pending);
  assert.equal(s.upload.blocks, 1);
  assert.equal(s.upload.verified, 10);
  assert.equal(journalPaths(h).length, 1);
  api.send = original;
  h.plugin.onunload();
  return h;
}
for (const variant of [
  "reuse",
  "missing",
  "corrupt hint",
  "different scope",
  "corrupt body",
])
  test("upload lifecycle: verified pack after restart " + variant, async () => {
    const h = await packedInterruption(false);
    const { api, appState, saved } = h;
    const slot = "penvoryn-upload-slices-v1";
    const hint = appState.loadLocalStorage(slot);
    assert(hint && hint[2].length <= 512 * 1024);
    assert(!/alpha|bravo|\.md|\/apps|fake-access/.test(JSON.stringify(hint)));
    const original = objectWrites(h)[0];
    if (variant === "missing") api.nodes.delete(original);
    if (variant === "corrupt hint")
      appState.saveLocalStorage(slot, [hint[0], hint[1], "[]"]);
    if (variant === "different scope")
      appState.saveLocalStorage(slot, ["f".repeat(64), hint[1], hint[2]]);
    if (variant === "corrupt body")
      new Uint8Array(api.nodes.get(original).data)[0] ^= 1;
    const b = await launch({
      mobile: false,
      api,
      appState,
      saved,
      existing: h.v,
    });
    await editNote(b, "b.md", "delta");
    b.plugin.center();
    await b.plugin.active.ready;
    await b.actions.get("继续上传")();
    assert.equal(objectWrites(b).length, 1);
    await b.actions.get("确认本轮新文件")();
    const c = b.plugin.service;
    if (variant === "corrupt body") {
      assert(c.s.pause && !c.s.last && !c.ledger.base.has("a.md"));
      assert.equal(journalPaths(b).length, 1);
    } else {
      assert.equal(c.s.last?.up, 2);
      assert.equal(journalPaths(b).length, 2);
      const actual = new TextDecoder().decode(
        api.nodes.get(objectWrites(b)[1]).data,
      );
      assert.equal(actual, variant === "reuse" ? "delta" : "alphadelta");
      assert(!appState.loadLocalStorage(slot));
      const peer = await launch({ mobile: true, api });
      await attach(peer, false);
      await manualSync(peer);
      assert.equal(await peer.v.read(peer.v.entries.get("a.md")), "alpha");
      assert.equal(await peer.v.read(peer.v.entries.get("b.md")), "delta");
      peer.plugin.onunload();
    }
    b.plugin.onunload();
  });

test("upload lifecycle: a receipt that does not fit must not claim the next slot", async () => {
  const h = await oneWayClient();
  const { api, plugin } = h,
    c = plugin.service;
  const saved = api.quota.total;
  api.quota.total = api.quota.used + 400;
  await h.fireTimer();
  assert.equal(objectWrites(h).length, 1);
  assert(!api.uploads.some((x) => x.includes("/sequence/")));
  assert.equal(journalPaths(h).length, 1);
  assert(c.s.pause.includes("空间") && !c.s.pending && !c.s.last);
  api.quota.total = saved;
  plugin.center();
  await plugin.active.ready;
  await h.actions.get("重新核验")();
  assert(c.s.ready && c.s.autoUpload && !c.s.pause);
  await h.fireTimer();
  assert.equal(objectWrites(h).length, 1);
  assert.equal(journalPaths(h).length, 2);
  plugin.onunload();
});
test("upload lifecycle: a staged object costs no additional storage when adopted", async () => {
  const h = await interruptedUpload(false, { "a.md": "f".repeat(256 * 1024) });
  h.api.quota.total = h.api.quota.used + 16384;
  h.plugin.center();
  await h.plugin.active.ready;
  await h.actions.get("继续上传")();
  assert.equal(h.plugin.service.s.last?.up, 1);
  assert.equal(objectWrites(h).length, 1);
  assert.equal(journalPaths(h).length, 2);
  h.plugin.onunload();
});

for (const landed of [true, false])
  test(
    "upload lifecycle: a manual lost journal response must be verified before reuse " +
      landed,
    async () => {
      const h = await launch({ data: { "a.md": "staged" } });
      await attach(h);
      await rules(h, [
        ["传输模式", "oneway"],
        ["自动上传", true],
      ]);
      const { api, appState, saved } = h;
      const send = api.send;
      api.send = async (req) => {
        if (
          new URL(req.url).searchParams.get("method") === "create" &&
          typeof req.body === "string" &&
          new URLSearchParams(req.body).get("path").includes("/journal/")
        ) {
          if (landed) await send(req);
          throw Error("missing response");
        }
        return send(req);
      };
      await h.actions.get("上传至云端")();
      await h.actions.get("确认本轮新文件")();
      assert(h.plugin.service.s.pending && !h.actions.has("继续上传"));
      assert(!h.actions.has("结束上次任务"));
      const before = api.uploads.length;
      h.plugin.onunload();
      api.send = send;
      const b = await launch({ api, appState, saved, existing: h.v });
      b.clock.offset += 100001;
      if (b.plugin.timer !== undefined) await b.fireTimer();
      b.plugin.center();
      await b.plugin.active.ready;
      assert(!b.actions.has("继续上传") && b.actions.has("重新核验"));
      await b.actions.get("重新核验")();
      assert.equal(api.uploads.length, before);
      const c = b.plugin.service;
      if (landed) {
        assert.equal(c.s.last?.up, 1);
        assert(!c.s.upload && !c.s.retryJournal);
        assert(
          c.s.ready &&
            !c.s.review &&
            !c.s.manualResume &&
            !c.s.inFlight &&
            c.s.autoUpload,
        );
        assert(!b.actions.has("核对传输范围"));
        assert.equal(journalPaths(b).length, 2);
      } else {
        assert(!c.s.last && c.s.retryJournal && !c.s.ready);
        assert(!b.actions.has("继续上传"));
        await b.actions.get("检查未决提交")();
        assert(b.actions.has("隔离原任务"));
        assert.equal(api.uploads.length, before);
      }
      assert.equal(objectWrites(b).length, 1);
      b.plugin.onunload();
    },
  );

test("upload lifecycle: unstable file retries are bounded and an edit rearms the request", async () => {
  const h = await oneWayClient();
  const f = h.v.entries.get("a.md");
  f.stat.size++;
  const c = h.plugin.service;
  for (const seconds of [10, 20, 40, 80, 0]) {
    await h.fireTimer();
    assert.equal(c.s.recent.pending, 1);
    assert(!c.s.last && !c.s.pause && !c.s.recent.removed);
    if (seconds) {
      assert(
        h.plugin.uploadRequest &&
          h.timers.at(-1) <= 1000 * seconds &&
          h.timers.at(-1) > 1000 * (seconds - 1),
      );
      h.clock.offset += seconds * 1000 + 1;
    }
  }
  assert(!h.plugin.uploadRequest && h.plugin.timer === undefined);
  assert.match(c.lastIssue, /下次修改/);
  f.stat.size--;
  await editNote(h, "a.md", "latest version");
  h.clock.offset += 60001;
  await h.fireTimer();
  assert.equal(c.s.last.up, 1);
  assert(!h.plugin.uploadRequest && !c.s.recent.pending);
  h.plugin.onunload();
});

test("upload lifecycle: a different device wins a path during interruption", async () => {
  const h = await interruptedUpload(false),
    peer = await launch({
      mobile: true,
      api: h.api,
      data: { "a.md": "independent version" },
    });
  await attach(peer, false);
  await peer.actions.get("查看同步差异")();
  await peer.actions.get("确认本轮新文件")();
  assert.equal(peer.plugin.service.s.last.up, 1);
  const initial = h.api.uploads.length;
  h.plugin.center();
  await h.plugin.active.ready;
  await h.actions.get("继续上传")();
  assert.equal(h.api.uploads.length, initial);
  const c = h.plugin.service;
  const { plan } = await c.inspect("upload", () => {}, c.check);
  assert.equal(plan.rows.find((x) => x.path === "a.md")?.kind, "conflict");
  assert.equal(h.api.uploads.length, initial);
  assert.equal(journalPaths(h).length, 2);
  assert.equal(await h.v.read(h.v.entries.get("a.md")), "initial");
  h.plugin.onunload();
  peer.plugin.onunload();
});

test("upload lifecycle: delayed quota reports cannot restore already reserved space", async () => {
  const h = await oneWayClient(false, {
    "a.md": "a".repeat(150000),
    "b.md": "b".repeat(150000),
  });
  h.api.quota.total = h.api.quota.used + 200000;
  h.plugin.timer = undefined;
  await h.plugin.tick();
  const c = h.plugin.service;
  assert.equal(objectWrites(h).length, 1);
  assert.equal(journalPaths(h).length, 1);
  assert(c.s.pause.includes("空间") && !c.s.pending && !c.s.last);
  h.plugin.onunload();
});

for (const mobile of [false, true])
  test(
    "upload lifecycle: input during a warm scan can inspect but never start another write " +
      mobile,
    async () => {
      const data = Object.fromEntries(
        Array.from({ length: 530 }, (_, i) => ["x" + i + ".md", "seed" + i]),
      );
      const h = await oneWayClient(mobile, data);
      const { plugin: p, dom } = h;
      const tick = async () => {
        p.timer = undefined;
        await p.tick();
      };
      await tick();
      assert.equal(p.service.s.last.up, 530);
      const phases = new Set();
      let count = 0;
      dom.scheduler = {
        async yield() {
          await new Promise((resolve) => setImmediate(resolve));
          if (!p.busy || !p.service.running) return;
          if (!p.active) {
            p.center();
            await p.active.ready;
          }
          phases.add(p.service.phase);
          if (
            h.toggles.get("自动上传").disabled &&
            !h.actions.has("上传至云端")
          )
            count++;
        },
      };
      await editNote(h, "x1.md", "one change");
      h.clock.offset += 60001;
      await tick();
      assert([...phases].some((k) => k.includes("核对文件 512 / 530")));
      assert([...phases].some((k) => k.includes("检查云端版本")));
      assert(count >= 2);
      assert(!p.service.s.pause && !p.busy);
      assert.equal(p.service.s.last.up, 1);
      assert.equal(journalPaths(h).length, 3);
      p.onunload();
    },
  );

test("upload lifecycle: ending an interrupted manual upload needs a successful check and never authorizes additions", async () => {
  const h = await interruptedUpload(true);
  const { plugin: p, api } = h,
    c = p.service;
  const count = api.uploads.length;
  p.center();
  await p.active.ready;
  assert(h.actions.has("结束上次任务") && h.actions.has("继续上传"));
  const send = api.send;
  api.send = async () => {
    throw Error("offline");
  };
  await h.actions.get("结束上次任务")();
  assert(c.s.manualResume && c.s.inFlight && c.s.pause && c.s.upload);
  api.send = send;
  await h.actions.get("结束上次任务")();
  assert(
    c.s.ready &&
      c.s.autoUpload &&
      c.s.confirmNew &&
      !c.s.upload &&
      !c.s.manualResume &&
      !c.s.pause &&
      !c.s.inFlight,
  );
  assert(!h.actions.has("继续上传"));
  await h.fireTimer();
  assert.equal(c.s.recent.pending, 1);
  assert.equal(api.uploads.length, count);
  assert.equal(await h.v.read(h.v.entries.get("a.md")), "initial");
  p.onunload();
});

for (const mobile of [false, true])
  test(
    "upload progress only belongs to the current verification pass " + mobile,
    async () => {
      const h = await packedInterruption(mobile);
      const { api, appState, saved } = h;
      const b = await launch({ mobile, api, appState, saved, existing: h.v });
      const p = b.plugin,
        c = p.service;
      p.center();
      await p.active.ready;
      const initial = p.active.savedProgress;
      assert(initial && !initial.hidden && !c.activeUpload);
      assert.equal(c.s.upload.verified, 10);
      const send = api.send;
      const samples = [];
      api.send = async (req) => {
        samples.push({
          hidden: initial.hidden,
          old: !!c.s.upload && !c.activeUpload,
          bytes: c.activeUpload?.verified,
          text: p.active.pending?.text,
        });
        return send(req);
      };
      await b.actions.get("继续上传")();
      assert(samples.length && samples.every((x) => x.hidden));
      assert(samples.some((x) => x.old && x.text === "核对上次上传"));
      assert(
        samples.filter((x) => x.old).every((x) => !x.text?.includes("已核验")),
      );
      assert(
        samples.some((x) => x.bytes === 10 && x.text?.includes("已核验 10 B")),
      );
      assert(!c.activeUpload && !c.s.upload && !p.active.savedProgress);
      assert.equal(c.s.last.up, 2);
      assert.equal(objectWrites(b).length, 1);
      assert.equal(journalPaths(b).length, 2);
      p.onunload();
    },
  );

test("upload lifecycle: verified small-file reuse is visible even on a second interruption", async () => {
  const h = await packedInterruption(true);
  const { api, appState, saved } = h;
  const b = await launch({ mobile: true, api, appState, saved, existing: h.v });
  const send = api.send;
  api.send = async (req) => {
    if (
      new URL(req.url).searchParams.get("method") === "precreate" &&
      new URLSearchParams(req.body).get("path").includes("/pages/")
    )
      throw Error("no metadata");
    return send(req);
  };
  b.plugin.center();
  await b.plugin.active.ready;
  await b.actions.get("继续上传")();
  const c = b.plugin.service;
  assert(c.s.pause && c.s.upload && !c.s.last);
  assert(!c.activeUpload);
  assert(
    b.plugin.active.savedProgress && !b.plugin.active.savedProgress.hidden,
  );
  assert.equal(c.s.upload.verified, 10);
  assert.match(b.display.join(" "), /已核验 10 B（含复用）.*尚未提交/);
  assert.equal(objectWrites(b).length, 1);
  api.send = send;
  await b.actions.get("继续上传")();
  assert.equal(c.s.last.up, 2);
  assert(!c.s.upload);
  assert.equal(objectWrites(b).length, 1);
  b.plugin.onunload();
});

for (const mobile of [false, true]) {
  for (const stage of ["objects", "journal"])
    test(
      "manual stop: active progress, restart, and exact receipt " +
        stage +
        "/" +
        mobile,
      async () => {
        const h = await launch({ mobile, data: { "a.md": "approved" } });
        await attach(h);
        await rules(h, [
          ["传输模式", "oneway"],
          ["自动上传", true],
        ]);
        await h.actions.get("上传至云端")();
        const { api, appState, saved } = h;
        const center = h.plugin.active;
        center.contentEl.scrollTop = 330;
        const send = api.send;
        let hit;
        api.send = async (req) => {
          const res = await send(req);
          const u = new URL(req.url);
          if (
            !hit &&
            u.pathname === "/download" &&
            u.searchParams.get("path")?.includes("/" + stage + "/") &&
            (stage !== "journal" || journalPaths(h).length === 2)
          ) {
            hit = [
              center.contentEl.scrollTop,
              center.pending?.parentElement?.parentElement === center.result,
            ];
            h.buttons.get("停止并关闭").onclick();
          }
          return res;
        };
        await h.actions.get("确认本轮新文件")();
        const c = h.plugin.service,
          s = c.s;
        assert.deepEqual(hit, [0, true]);
        assert(!h.plugin.active);
        assert(!s.last && !s.recent.failed && s.autoUpload);
        assert.equal(s.manualResume, "upload");
        assert.equal(s.inFlight, "manual");
        assert(!c.lastIssue);
        const unknown = stage === "journal";
        assert.equal(!!s.pending, unknown);
        assert.equal(!!s.pause, unknown);
        const state = unknown ? "异常暂停" : "待处理";
        assert.equal(c.display(), state);
        const writes = api.uploads.length;
        h.plugin.onunload();
        api.send = send;
        const b = await launch({ mobile, existing: h.v, appState, saved, api });
        b.clock.offset += 180000;
        if (b.plugin.timer !== undefined) await b.fireTimer();
        assert.equal(api.uploads.length, writes);
        assert.equal(b.plugin.service.display(), state);
        b.plugin.center();
        await b.plugin.active.ready;
        assert.equal(b.actions.has("继续上传"), !unknown);
        assert.equal(b.actions.has("重新核验"), unknown);
        await b.actions.get(unknown ? "重新核验" : "继续上传")();
        const next = b.plugin.service.s;
        assert(
          !next.pause && !next.manualResume && !next.pending && !next.inFlight,
        );
        assert.equal(next.last?.up, 1);
        assert.equal(objectWrites(b).length, 1);
        assert.equal(journalPaths(b).length, 2);
        if (unknown) assert.equal(api.uploads.length, writes);
        b.plugin.onunload();
      },
    );
}

for (const mobile of [false, true]) {
  for (const fault of ["none", "missing", "short", "checkpoint"]) {
    test(
      "incremental safety: protect the actual predecessor, not unrelated staging: " +
        fault +
        "/" +
        mobile,
      async () => {
        const h = await oneWayClient(mobile);
        await h.fireTimer();
        const c = h.plugin.service,
          { api } = h;
        assert.equal(journalPaths(h).length, 2);
        const original = objectWrites(h)[0];
        const affected = original.slice(0, original.lastIndexOf("/"));
        const unrelated = seedOtherWrites(h, 257);
        const hash = c.ledger.base.get("a.md").hash;
        const keysBefore = api.uploads.length;
        const previous = c.s.last;
        if (fault === "missing") api.nodes.delete(original);
        if (fault === "short") {
          const obj = api.nodes.get(original);
          obj.size = 1;
          obj.data = obj.data.slice(0, 1);
        }
        if (fault === "checkpoint") c.ledger.checkpoints.add("9".repeat(64));
        const count = api.calls.length;
        await editNote(h, "a.md", "new content");
        h.clock.offset += 60001;
        await h.fireTimer();
        const listed = api.calls
          .slice(count)
          .map((r) => new URL(r.url).searchParams.get("dir"))
          .filter(Boolean);
        assert(listed.includes(affected));
        const dirs = new Set(listed.filter((d) => d.includes("/objects/")));
        for (const d of dirs)
          assert(
            d === affected ||
              objectWrites(h).some((p) => p.startsWith(d + "/")),
          );
        assert(unrelated.every((key) => api.nodes.has(key)));
        assert(
          !api.calls
            .slice(count)
            .some((r) => new URL(r.url).searchParams.get("path") === original),
        );
        if (fault === "none") {
          assert(!c.s.pause && !c.s.pending && !c.s.inFlight);
          assert.equal(journalPaths(h).length, 3);
          assert.equal(c.s.last.up, 1);
          assert.notEqual(c.ledger.base.get("a.md").hash, hash);
          h.plugin.center();
          await h.plugin.active.ready;
          await h.actions.get("历史与恢复")();
          const from = api.calls.length;
          await h.actions.get("检查空间")();
          const audit = api.calls
            .slice(from)
            .map((r) => new URL(r.url).searchParams.get("dir"));
          assert(
            unrelated.every((k) =>
              audit.includes(k.slice(0, k.lastIndexOf("/"))),
            ),
          );
        } else {
          assert.match(c.s.pause, /原版本不完整|缺少已确认恢复点/);
          assert.equal(api.uploads.length, keysBefore);
          assert.equal(journalPaths(h).length, 2);
          assert.equal(c.s.recent.failed, 1);
          assert.equal(c.s.last, previous);
          assert.equal(c.ledger.base.get("a.md").hash, hash);
        }
        h.plugin.onunload();
      },
    );
  }
}
