import {
  App,
  Plugin,
  PluginSettingTab,
  Setting,
  TFile,
  requireApiVersion,
  Notice,
  Platform,
  MarkdownView,
  setIcon,
  setTooltip,
} from "obsidian";
import { brand, checkExclusive } from "./identity";
import { Controller, changedPlan, reason, type Display } from "./controller";
import { Center, type CenterEntry } from "./ui/center";
import { eligible, automated } from "./state";
import { Changed } from "./local";
import { mobileLink, networkScope } from "./mobile-network";

class SyncSettings extends PluginSettingTab {
  constructor(
    app: App,
    private sync: PenvorynPlugin,
  ) {
    super(app, sync);
  }
  private centerRow() {
    const { name, version, minAppVersion } = this.sync.manifest;
    const desc =
      "请勿同时启用旧版或 Baidu Vault Sync。管理同步、单向传输与历史恢复。";
    return {
      name: name + " v" + version,
      desc,
      aliases: ["打开控制中心", "百度网盘", "传输规则", "上传", "恢复", "Sync"],
      render: (setting: Setting) => {
        if (
          !requireApiVersion(minAppVersion) ||
          typeof this.app.secretStorage?.getSecret !== "function" ||
          typeof this.app.secretStorage?.setSecret !== "function"
        )
          setting.setDesc(
            "凭证存储不可用。请检查 Obsidian 版本，至少需要 " +
              minAppVersion +
              "。" +
              desc,
          );
        setting.addButton((b) =>
          b
            .setButtonText("打开控制中心")
            .setCta()
            .onClick(() => this.sync.center()),
        );
      },
    };
  }
  getSettingDefinitions() {
    return [this.centerRow()];
  }
  // Obsidian before 1.13 only calls display().
  display() {
    this.containerEl.empty();
    const row = this.centerRow();
    row.render(
      new Setting(this.containerEl).setName(row.name).setDesc(row.desc),
    );
  }
}

const icons: Record<Display, string> = {
  未连接: "cloud-off",
  正在检查: "scan",
  正在上传: "upload-cloud",
  正在下载: "download-cloud",
  正在同步: "refresh-cw",
  已完成: "circle-check",
  待处理: "circle-alert",
  部分暂缓: "clock-3",
  存在修改: "circle-dot",
  异常暂停: "triangle-alert",
  等待网络: "wifi-off",
  等待重试: "clock",
  就绪: "refresh-cw",
};
export default class PenvorynPlugin extends Plugin {
  private service?: Controller;
  private active?: Center;
  private off = false;
  private desktop?: HTMLElement;
  private mobile = new Map<MarkdownView, HTMLElement>();
  private timer?: number;
  private warmUntil = 0;
  private firstEvent = 0;
  private busy = false;
  private alert = "";
  private problem = "";
  private enabled() {
    const c = this.service,
      s = c?.s;
    return !!(
      c &&
      s &&
      c.loaded &&
      !c.loadingError &&
      s.ready &&
      !s.pause &&
      !s.review &&
      !s.pending &&
      !s.inFlight &&
      !s.old &&
      !automated(s) &&
      !c.running &&
      !this.active &&
      !this.busy &&
      !this.off
    );
  }
  private refresh = () => {
    if (this.off) return;
    const c = this.service,
      s = c?.s;
    const status = this.problem ? "异常暂停" : (c?.display() ?? "未连接"),
      enabled = this.enabled();
    const action = s?.mode === "oneway" ? "单向传输" : "同步";
    const label =
      brand +
      " · " +
      (s ? (automated(s) ? "自动" : "手动") + action + " · " : "") +
      status +
      (enabled
        ? s?.mode === "sync"
          ? "，点击立即同步"
          : "，点击选择上传或下载"
        : "");
    for (const el of [this.desktop, ...this.mobile.values()]) {
      if (!el) continue;
      const icon = icons[status];
      if (el.dataset.status !== status) setIcon(el, icon);
      el.dataset.status = status;
      el.setAttribute("aria-label", label);
      el.setAttribute("aria-disabled", String(!enabled));
      el.setAttribute("role", enabled ? "button" : "status");
      el.tabIndex = enabled ? 0 : -1;
      if (el.dataset.hint !== label) {
        setTooltip(el, label);
        el.dataset.hint = label;
      }
    }
    this.active?.observeTask(
      this.busy || !!c?.running,
      c?.running ? status : "正在检查",
    );
  };
  private attach() {
    if (!Platform.isMobile || this.off) return;
    const views = this.app.workspace
      .getLeavesOfType("markdown")
      .map((leaf) => leaf.view)
      .filter((v): v is MarkdownView => v instanceof MarkdownView);
    for (const [v, el] of this.mobile)
      if (!views.includes(v) || !el.isConnected) {
        el.remove();
        this.mobile.delete(v);
      }
    for (const v of views)
      if (!this.mobile.has(v)) {
        const el = v.addAction("refresh-cw", brand, () => void this.quick());
        el.addClass("penvoryn-action");
        this.mobile.set(v, el);
      }
    this.refresh();
  }
  private async quick() {
    if (!this.enabled()) return;
    const c = this.service!;
    if (c.s?.mode === "oneway") {
      this.center("directions");
      return;
    }
    this.busy = true;
    this.refresh();
    try {
      const { stats } = await c.run("sync", "manual", () => c.check(), c.check);
      new Notice(
        brand +
          " · 上传 " +
          stats.up +
          "，下载 " +
          stats.down +
          "，移除 " +
          stats.removed +
          (stats.pending
            ? "，待处理 " + stats.pending + "，请打开控制中心"
            : "") +
          (stats.deferred ? "，暂缓 " + stats.deferred : ""),
      );
    } catch (e) {
      new Notice(reason(e));
    } finally {
      this.busy = false;
      this.refresh();
    }
  }
  // Only a live, approved scope can own an upload request. No dates or
  // unfinished timers survive a close, a scope change or a device switch.
  private uploadScope?: string;
  private uploadRequest?: {
    quietUntil: number;
    wifi?: boolean;
    retries?: number;
  };
  private armUpload(edit = false) {
    const s = this.service?.s;
    if (
      !s ||
      s.mode !== "oneway" ||
      !s.autoUpload ||
      !s.ready ||
      s.old ||
      s.review
    ) {
      this.uploadScope = undefined;
      this.uploadRequest = undefined;
      return;
    }
    if (edit || this.uploadScope !== s.generation) {
      this.uploadScope = s.generation;
      this.uploadRequest = { quietUntil: edit ? Date.now() + 60000 : 0 };
    }
  }
  private wakeSoon = (ms = 3000) => {
    if (this.off) return;
    const now = Date.now();
    const oneWay = this.service?.s?.mode === "oneway";
    if (oneWay && !this.uploadRequest) {
      window.clearTimeout(this.timer);
      this.timer = undefined;
      this.firstEvent = 0;
      return;
    }
    this.warmUntil = now + 120000;
    this.firstEvent ||= now;
    window.clearTimeout(this.timer);
    const delay = oneWay
      ? Math.max(
          ms,
          (this.uploadRequest?.quietUntil ?? 0) - now,
          (this.service?.retryAt ?? 0) - now,
        )
      : Math.min(ms, Math.max(0, 15000 - (now - this.firstEvent)));
    this.timer = window.setTimeout(() => {
      this.timer = undefined;
      this.firstEvent = 0;
      void this.tick();
    }, delay);
  };
  private async tick() {
    const c = this.service,
      s = c?.s,
      now = Date.now();
    const upload = this.uploadRequest;
    if (
      c &&
      s?.mode === "oneway" &&
      upload &&
      Math.max(upload.quietUntil, c.retryAt) > now &&
      !this.off &&
      this.timer === undefined
    ) {
      this.wakeSoon(0);
      return;
    }
    if (
      this.off ||
      !c ||
      !s ||
      !c.loaded ||
      c.loadingError ||
      (this.active && !(s.mode === "oneway" && this.active.canObserve)) ||
      this.busy ||
      c.running ||
      this.timer !== undefined ||
      window.document.hidden ||
      !navigator.onLine ||
      networkScope(s.network) === "blocked" ||
      (s.mode === "oneway" &&
        (!upload ||
          this.uploadScope !== s.generation ||
          (upload.wifi && networkScope(s.network) !== "all"))) ||
      (!eligible(s) &&
        !(
          automated(s) &&
          s.ready &&
          !s.pause &&
          !s.review &&
          (s.inFlight === "automatic" || s.pending?.origin === "automatic")
        )) ||
      c.retryAt > now
    )
      return;
    this.busy = true;
    try {
      this.active?.observeUpload();
      if (s.pending || s.inFlight) {
        await checkExclusive(this.app.vault);
        await c.recheck(c.check, true);
        if (!eligible(s)) return;
      }
      // A later edit supersedes a scan, not a durable receipt. Once a commit
      // may have reached the provider, finish verifying it before the next edit.
      let publishing = false;
      const valid = () => {
        c.check();
        if (s.mode !== "oneway") return;
        publishing ||= !!s.pending;
        if (!publishing && upload !== this.uploadRequest) throw new Changed();
      };
      const { stats, unstable, notesOnly } = await c.run(
        s.mode === "sync" ? "sync" : "upload",
        "automatic",
        valid,
        valid,
      );
      if (s.mode === "oneway" && upload === this.uploadRequest) {
        const retries = upload?.retries ?? 0;
        if (unstable && retries < 4) {
          const delay = 10000 * 2 ** retries;
          this.uploadRequest = {
            quietUntil: Date.now() + delay,
            retries: retries + 1,
          };
          c.lastIssue += " " + delay / 1000 + " 秒后复查。";
        } else {
          if (unstable)
            c.lastIssue += " 文件仍不稳定，将在下次修改或打开库时复查。";
          this.uploadRequest =
            notesOnly && stats.deferred
              ? { quietUntil: 0, wifi: true }
              : undefined;
        }
      }
      this.alert = "";
    } catch (e) {
      const message = reason(e);
      c.receiptFailure(s, e);
      const retryingEdit =
        changedPlan(e) && s.recent?.recheck && !s.pause && !c.loadingError;
      if (
        !this.off &&
        !window.document.hidden &&
        !retryingEdit &&
        this.alert !== message
      ) {
        this.alert = message;
        new Notice(brand + " · " + message);
      }
      if (c.retryAt > now)
        this.wakeSoon(Math.min(15000, c.retryAt - Date.now()));
    } finally {
      this.busy = false;
      this.refresh();
      if (
        (!this.active || this.active.canObserve) &&
        this.uploadRequest &&
        upload !== this.uploadRequest &&
        !this.uploadRequest.wifi &&
        this.timer === undefined
      )
        this.wakeSoon(0);
    }
  }

  async onload() {
    this.off = false;
    this.addSettingTab(new SyncSettings(this.app, this));
    this.addCommand({
      id: "sync-center",
      name: "打开控制中心",
      callback: () => this.center(),
    });
    try {
      const service = new Controller(this.app, this.refresh);
      // Obsidian may create the enabled list only after onload returns.
      // Unbound vaults have nothing to restore. The center checks the list
      // before accessing credentials, as do all actual transfer entry points.
      if (service.s) {
        await checkExclusive(this.app.vault, "restore");
        if (this.off) return;
        service.check();
      }
      this.service = service;
      await service.init();
    } catch (e) {
      this.problem = reason(e);
      new Notice(this.problem);
      return;
    }
    if (this.off) return;
    const c = this.service,
      v = this.app.vault,
      ws = this.app.workspace;
    this.registerEvent(
      ws.on("file-menu", (menu, file) => {
        if (file instanceof TFile)
          menu.addItem((i) =>
            i
              .setTitle(brand + "：版本历史")
              .setIcon("history")
              .onClick(() => this.center({ history: file.path })),
          );
      }),
    );
    ws.onLayoutReady(() => {
      if (this.off) return;
      if (!Platform.isMobile) {
        const el = (this.desktop = this.addStatusBarItem());
        el.addClass("penvoryn-action");
        this.registerDomEvent(el, "click", () => void this.quick());
        this.registerDomEvent(el, "keydown", (e) => {
          if ((e.key === "Enter" || e.key === " ") && this.enabled()) {
            e.preventDefault();
            void this.quick();
          }
        });
      }
      this.attach();
      this.refresh();
      this.registerEvent(ws.on("layout-change", () => this.attach()));
      this.registerEvent(
        ws.on("file-open", (file) => {
          this.attach();
          if (file) c.preview.afterOpen(this.app, file.path);
          else c.preview.cancel();
        }),
      );
      const active = ws.getActiveFile();
      if (active) c.preview.afterOpen(this.app, active.path);
      const changed = (
        path: string,
        kind: "create" | "dirty" | "delete",
        to?: string,
        folder = false,
      ) => {
        if (path.startsWith(".")) return;
        const relevant = c.record(path, kind, to, folder);
        if (c.s?.mode === "oneway") {
          if (!relevant || !c.s.autoUpload || !c.s.ready) return;
          this.armUpload(true);
        }
        this.wakeSoon();
      };
      this.registerEvent(
        v.on("create", (f) =>
          changed(f.path, "create", undefined, "children" in f),
        ),
      );
      this.registerEvent(v.on("modify", (f) => changed(f.path, "dirty")));
      this.registerEvent(
        v.on("delete", (f) =>
          changed(f.path, "delete", undefined, "children" in f),
        ),
      );
      this.registerEvent(
        v.on("rename", (f, old) => {
          changed(old, "delete", f.path, "children" in f);
          changed(f.path, "create", undefined, "children" in f);
        }),
      );
      const wake = () => {
        this.refresh();
        if (!window.document.hidden && navigator.onLine) this.wakeSoon(1500);
      };
      this.registerDomEvent(window.document, "visibilitychange", () => {
        // File events can be missed while suspended. A change of transport
        // alone says nothing about local file validity.
        c.fingerprints.invalidate();
        wake();
      });
      this.registerDomEvent(window, "online", wake);
      this.registerDomEvent(window, "offline", wake);
      const link = mobileLink();
      if (link) {
        link.addEventListener("change", wake);
        this.register(() => link.removeEventListener("change", wake));
      }
      this.registerInterval(
        window.setInterval(() => {
          if (
            c.s?.mode === "sync" &&
            (Date.now() < this.warmUntil || c.retryAt > 0)
          )
            void this.tick();
        }, 15000),
      );
      this.registerInterval(
        window.setInterval(() => {
          if (c.s?.mode === "sync") void this.tick();
        }, 60000),
      );
      this.registerInterval(
        window.setInterval(() => void this.maintain(), 86400000),
      );
      this.armUpload();
      this.wakeSoon(2000);
    });
  }
  private async maintain() {
    if (
      this.off ||
      this.active ||
      this.busy ||
      window.document.hidden ||
      !this.service?.loaded
    )
      return;
    this.busy = true;
    try {
      await checkExclusive(this.app.vault);
      await this.service.maintain(this.service.check);
    } catch (e) {
      if (!this.off) new Notice(reason(e));
    } finally {
      this.busy = false;
      this.refresh();
      if (!this.active && this.uploadRequest && this.timer === undefined)
        this.wakeSoon(0);
    }
  }
  center(entry?: CenterEntry) {
    if (this.off || this.active) return;
    if (!this.service) {
      new Notice(this.problem || "正在初始化，请稍后再试。");
      return;
    }
    this.active = new Center(
      this.app,
      this.service,
      () => {
        this.active = undefined;
        this.armUpload();
        this.refresh();
        if (!this.busy && !this.service?.running) this.wakeSoon(2000);
      },
      entry,
      this.busy || this.service.running,
      () => {
        if (this.busy || this.off || this.service?.s?.mode !== "oneway") return;
        this.armUpload();
        if (this.uploadRequest && this.timer === undefined) this.wakeSoon(2000);
      },
    );
    this.refresh();
    this.active.open();
  }
  onunload() {
    this.off = true;
    this.uploadRequest = undefined;
    this.uploadScope = undefined;
    this.service?.close();
    this.active?.shutdown();
    window.clearTimeout(this.timer);
    for (const el of this.mobile.values()) el.remove();
    this.mobile.clear();
    this.desktop?.remove();
  }
}
