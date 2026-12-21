import {
  App,
  Plugin,
  PluginSettingTab,
  Setting,
  TFile,
  requireApiVersion,
  Notice,
  requestUrl,
} from "obsidian";
import {
  Account,
  ApiError,
  AuthorizationFailure,
  Http,
  ReadFailure,
  ReadResponseError,
  ReadTimeout,
  ReadSlots,
  ReadsBusy,
} from "./baidu/auth";
import { Drive } from "./baidu/drive";
import {
  Fingerprints,
  LocalChange,
  loadBinding,
  uploadBinding,
  saveBinding,
  scan,
  applyBatches,
  needsDecision,
} from "./sync";
import { Failure, ensure, validId } from "./core";
import { Center } from "./ui/center";
import { policy, cleanup } from "./history";
import { brand, checkExclusive, instanceKey } from "./identity";
import { ImagePreview, keepImageTab } from "./obsidian/image-preview";
import { exclusions, pinConfig } from "./obsidian/vault-preview";
import {
  mobileLink,
  networkScope,
  networkSession,
  NetworkPause,
} from "./mobile-network";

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
      "请勿同时启用旧版或 Baidu Vault Sync。查看同步差异或管理本库用途。";
    return {
      name: name + " v" + version,
      desc,
      aliases: ["打开同步中心", "百度网盘", "同步设置", "上传", "恢复", "Sync"],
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
            .setButtonText("打开同步中心")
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

export default class PenvorynPlugin extends Plugin {
  // Match the visibility listener to the lifetime of this plugin, not a popout.
  private readonly hostDocument = window.document;
  private active?: Center;
  private running = false;
  private off = false;
  private timer?: number;
  private deferred = false;
  private activeUntil = 0;
  private idleProbeAt?: number;
  private lastCheck = 0;
  private hintInFlight = false;
  private editedAt?: number;
  private editBurst?: number;
  private warm() {
    this.idleProbeAt = undefined;
    this.activeUntil = Date.now() + 2 * 60000;
  }
  private hint() {
    const now = Date.now();
    if (
      this.off ||
      this.running ||
      this.active ||
      this.hostDocument.hidden ||
      !navigator.onLine ||
      this.timer !== undefined ||
      this.recheckAfterOutage ||
      this.cooldownUntil ||
      (now >= this.activeUntil &&
        (this.idleProbeAt === undefined ||
          now < this.idleProbeAt ||
          now - this.idleProbeAt >= 15000)) ||
      now - this.lastCheck < 5000
    )
      return;
    this.idleProbeAt = undefined;
    void this.automatic(true);
  }
  private lastAlert = "";
  private lastError = "";
  private readonly slots = new ReadSlots();
  private warnOnce(message: string) {
    if (this.hostDocument.hidden || message === this.lastError) return;
    this.lastError = message;
    new Notice(message);
  }
  private readonly fingerprints = new Fingerprints();
  // An in-flight scan can still cache reads after an offline event.
  // Refresh once at the next eligible check, even if "online" never fires.
  private recheckAfterOutage = false;
  private stopWatchingLink?: () => void;
  private cooldownUntil = 0;
  private backoff = 0;
  private retrySeconds = 0;
  private statusId = "";
  private blocked?: { id: string; device: string };
  private transfer = "";
  private problem = "";
  private readIssue = "";
  private autoStatus(id: string) {
    const preview = this.preview.status(this.app, id);
    if (id !== this.statusId) return preview;
    return [this.problem, this.transfer, preview].filter(Boolean).join(" · ");
  }
  private readonly preview = new ImagePreview();
  // Only Http's allow-listed reads may detach. Late results cannot apply.
  private async timedRead<T>(request: Promise<T>, wait = 60000) {
    let timer: number | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = window.setTimeout(() => reject(new ReadTimeout()), wait);
    });
    try {
      return await Promise.race([request, timeout]);
    } finally {
      window.clearTimeout(timer);
    }
  }
  private resume() {
    if (this.deferred && !this.running && !this.active && !this.off) {
      this.deferred = false;
      this.schedule();
    }
  }
  private schedule = (delay = 10000) => {
    if (this.off) return;
    if (this.running || this.active) {
      this.deferred = true;
      return;
    }
    window.clearTimeout(this.timer);
    this.timer = window.setTimeout(
      () => void this.automatic(),
      Math.max(delay, this.cooldownUntil - Date.now()),
    );
  };
  private async automatic(hint = false, periodic = false) {
    if (!navigator.onLine) this.recheckAfterOutage = true;
    if (!this.off && (this.running || this.active)) {
      this.deferred = true;
      return;
    }
    if (
      this.off ||
      this.hostDocument.hidden ||
      !navigator.onLine ||
      Date.now() < this.cooldownUntil ||
      !this.app.workspace.layoutReady
    )
      return;
    // A periodic check also consumes any outstanding reconnect/edit timer.
    window.clearTimeout(this.timer);
    this.timer = undefined;
    this.running = true;
    this.hintInFlight = hint;
    this.idleProbeAt = undefined;
    const started = Date.now();
    const edited = this.editedAt;
    if (!hint) this.editedAt = this.editBurst = undefined;
    let retry = false;
    let device = "";
    try {
      const s = loadBinding(this.app);
      if (!s?.auto || !s.ready) return;
      if (networkScope(s.network) === "blocked") return;
      const network = networkSession(s.network);
      // An invalid rule from an older build must be editable, never ignored.
      try {
        exclusions(s.exclude);
      } catch (e) {
        if (!(e instanceof Failure)) throw e;
        const warning = "自动同步已阻止：" + e.message;
        if (this.lastAlert !== warning) new Notice(warning);
        this.lastAlert = warning;
        return;
      }
      if (this.blocked?.id === s.id && this.blocked.device === s.device) return;
      if (
        hint &&
        (s.pending ||
          s.mode === "push" ||
          this.statusId !== s.id ||
          this.problem ||
          this.readIssue)
      )
        return;
      if (this.recheckAfterOutage) {
        this.fingerprints.invalidate();
        this.recheckAfterOutage = false;
      }
      device = s.device;
      if (s.id !== this.statusId) {
        this.statusId = s.id;
        this.lastError = "";
        this.problem = this.transfer = "";
        this.readIssue = "";
        this.retrySeconds = 0;
      }
      const active = () =>
        ensure(!this.off && !this.hostDocument.hidden, "同步已暂停。");
      const checkConfig = pinConfig(this.app.vault);
      const checkRequest = () => {
        checkConfig();
        network.check();
      };
      const guard = () => {
        active();
        checkRequest();
      };
      await checkExclusive(this.app.vault);
      guard();
      const instance: unknown = this.app.loadLocalStorage(instanceKey);
      ensure(validId(instance), "本机授权标识异常，已停止自动同步。");
      const account = new Account(
        this.app.secretStorage,
        new Http(
          requestUrl,
          active,
          (request) =>
            this.timedRead(
              request,
              this.hintInFlight
                ? Math.max(0, Math.min(5000, started + 5000 - Date.now()))
                : 60000,
            ),
          this.slots,
          checkRequest,
        ),
        instance,
      );
      const connection = hint
        ? await account.connectReadOnly(s.device)
        : await account.connect(s.device);
      if (!connection) return;
      guard();
      const drive = new Drive(account.http, connection);
      if (hint) {
        if (
          this.deferred ||
          this.recheckAfterOutage ||
          Date.now() - started >= 5000
        )
          return;
        ensure(drive.id === s.device, "仓库或授权已变化，请重新绑定。");
        const changed = await drive.indexChanged(
          s.id,
          new Set(s.cache.map(([id]) => id)),
        );
        guard();
        if (
          !changed ||
          this.deferred ||
          this.recheckAfterOutage ||
          Date.now() - started >= 5000
        )
          return;
        this.hintInFlight = false;
      }
      const limits = policy(this.app);
      const p = await scan(
        this.app.vault,
        await drive.channel(s.id),
        s,
        guard,
        true,
        this.fingerprints,
        limits,
        network.notesOnly,
      );
      guard();
      const checked = Date.now();
      const reopen = keepImageTab(
        this.app,
        (path) =>
          p.rows.find((r) => r.path === path && r.kind === "下载")?.heads[0]
            ?.hash,
      );
      const saved = await applyBatches(
        p,
        guard,
        new Map(),
        limits,
        (result) => {
          guard();
          saveBinding(this.app, result);
        },
      );
      this.backoff = 0;
      this.cooldownUntil = 0;
      this.retrySeconds = 0;
      this.problem = p.writeHold ?? "";
      this.readIssue = "";
      this.lastError = "";
      // One midpoint opportunity, only after a healthy periodic full check.
      // Skip slow networks and missed ticks; never run catch-up queries.
      const elapsed = Date.now() - started;
      if (
        periodic &&
        Date.now() >= this.activeUntil &&
        elapsed >= 0 &&
        elapsed < 12000 &&
        !this.problem &&
        !this.deferred &&
        !saved.pending
      ) {
        this.idleProbeAt = started + 25000;
      }
      const downloads = new Set(
        p.rows.filter((r) => r.kind === "下载").map((r) => r.path),
      );
      const uploads = p.rows.filter((r) => r.kind === "上传").length;
      if (uploads || downloads.size) {
        this.warm();
        const sec = (ms: number) => (Math.max(0, ms) / 1000).toFixed(1) + " 秒";
        this.transfer =
          "本次打开后最近自动传输 " +
          new Date().toLocaleTimeString() +
          " · 上传 " +
          uploads +
          "，下载 " +
          downloads.size +
          " · " +
          (hint ? "活跃检查" : "检查") +
          sec(checked - started) +
          " · 传输与校验" +
          sec(Date.now() - checked) +
          (uploads && edited !== undefined
            ? " · 变更后等待" + sec(started - edited)
            : "");
      }
      await reopen?.(() => this.off);
      if (!this.off) await this.preview.refresh(this.app, saved, p.rows);
      const review = p.rows.filter(needsDecision);
      const controlled = p.rows.filter((r) => r.kind === "待手动上传");
      const alert = JSON.stringify([
        s.id,
        review.map((r) => [r.path, r.kind]),
        controlled.map((r) => r.path),
        p.writeHold,
        p.oversized,
      ]);
      if (
        alert !== this.lastAlert &&
        (review.length ||
          controlled.length ||
          p.oversized.length ||
          p.writeHold)
      )
        new Notice(
          brand +
            "：" +
            [
              p.writeHold,
              review.length && "冲突或删除待确认 " + review.length + " 项",
              controlled.length &&
                "受控上传：新文件待手动确认 " + controlled.length + " 项",
              p.oversized.length &&
                "超过 4 MiB 未同步 " + p.oversized.length + " 项",
            ]
              .filter(Boolean)
              .join("，") +
            "。请查看同步差异。",
        );
      this.lastAlert = alert;
    } catch (e) {
      if (this.off) return;
      this.activeUntil = 0;
      const stamp = new Date().toLocaleTimeString() + " · ";
      if (e instanceof NetworkPause) {
        this.recheckAfterOutage = true;
        this.deferred = true;
        return;
      }
      if (
        e instanceof ReadFailure &&
        !(e instanceof ReadsBusy) &&
        !(e instanceof ReadResponseError)
      )
        this.recheckAfterOutage = true;
      if (this.hostDocument.hidden && e instanceof ReadFailure) return;
      if (e instanceof LocalChange) {
        this.fingerprints.invalidate();
        this.problem = stamp + "本机文件有变化，将在前台重新检查。";
        this.deferred = true;
        return;
      }
      this.readIssue = "";
      if (
        e instanceof AuthorizationFailure ||
        (e instanceof ApiError && [-6, 110, -10, 31190].includes(e.code))
      ) {
        this.pauseAutomatic(stamp, e, device);
        return;
      }
      if (e instanceof ReadFailure) {
        if (e instanceof ReadsBusy) {
          this.problem = stamp + e.message;
          this.warnOnce(e.message);
          return;
        }
        this.retrySeconds = Math.min(
          60,
          this.retrySeconds ? this.retrySeconds * 2 : 10,
        );
        // A foreground/edit event can replace the retry timer, and the
        // periodic tick can bypass it. Both must respect the same deadline.
        this.cooldownUntil = Date.now() + this.retrySeconds * 1000;
        retry = true;
        this.problem = "";
        const reason =
          e instanceof ReadTimeout
            ? "网盘读取超时"
            : e instanceof ReadResponseError
              ? "网盘响应异常"
              : "网络请求未完成，请检查网络";
        this.readIssue = stamp + reason;
        if (this.retrySeconds === 10) new Notice(reason + "，将在前台自动重试");
        return;
      }
      if (e instanceof ApiError && (e.code === 429 || e.code === 31034)) {
        this.backoff = Math.min(15, this.backoff ? this.backoff * 2 : 1);
        this.cooldownUntil = Date.now() + this.backoff * 60000;
        this.problem = stamp + "请求过于频繁，已延长检查间隔";
        this.deferred = true;
        if (!this.hostDocument.hidden)
          new Notice(
            "百度网盘请求过于频繁，" + this.backoff + " 分钟后在前台重新检查。",
          );
        return;
      }
      const message =
        e instanceof Failure ? e.message : "同步未完成，请打开同步中心检查。";
      this.problem = stamp + message;
      this.warnOnce(message);
    } finally {
      this.lastCheck = Date.now();
      const yieldToEdit =
        this.hintInFlight && this.deferred && !this.cooldownUntil;
      this.hintInFlight = false;
      this.running = false;
      if (yieldToEdit) {
        this.deferred = false;
        this.schedule(
          this.editedAt === undefined
            ? 0
            : Math.max(0, 3000 - (Date.now() - this.editedAt)),
        );
      } else if (retry && !this.deferred)
        this.schedule(this.retrySeconds * 1000);
      else this.resume();
    }
  }
  private pauseAutomatic(stamp: string, error: Failure, device: string) {
    const reason = stamp + "自动同步已暂停。" + error.message;
    this.transfer = "";
    this.retrySeconds = 0;
    this.blocked = { id: this.statusId, device };
    try {
      // A previous batch may already have committed. Never roll back its checkpoint.
      const current = loadBinding(this.app);
      if (
        !current?.auto ||
        current.id !== this.statusId ||
        current.device !== device
      )
        return;
      saveBinding(this.app, {
        ...current,
        auto: false,
        last: reason + "处理后请在同步设置中重新启用。",
      });
      this.blocked = undefined;
      this.problem = "";
    } catch {
      this.problem =
        reason + "本机暂停状态保存失败，请检查存储空间并关闭自动同步。";
    }
    if (!this.hostDocument.hidden) new Notice(this.problem || reason);
  }
  onload() {
    this.off = false;
    this.addSettingTab(new SyncSettings(this.app, this));
    const ws = this.app.workspace;
    if (ws.on)
      this.registerEvent(
        ws.on("file-menu", (menu, file) => {
          if (!(file instanceof TFile)) return;
          try {
            if (uploadBinding(this.app)) return;
          } catch {
            return;
          }
          menu.addItem((item) =>
            item
              .setTitle(brand + "：版本历史")
              .setIcon("history")
              .onClick(() => this.center(file.path)),
          );
        }),
      );
    this.addCommand({
      id: "sync-center",
      name: "打开同步中心",
      callback: () => this.center(),
    });
    this.app.workspace.onLayoutReady?.(() => {
      if (this.off) return;
      this.warm();
      this.schedule(2000);
      if (ws.on)
        this.registerEvent(
          ws.on("file-open", (file) => {
            if (!file || this.off) this.preview.cancel();
            else this.preview.afterOpen(this.app, file.path);
          }),
        );
      const initial = ws.getActiveFile?.();
      if (initial) this.preview.afterOpen(this.app, initial.path);
      const maintain = async () => {
        if (this.off || this.running || this.active || this.hostDocument.hidden)
          return;
        this.running = true;
        try {
          if (uploadBinding(this.app)) return;
          await checkExclusive(this.app.vault);
          await cleanup(this.app.vault, policy(this.app), () =>
            ensure(!this.off && !this.hostDocument.hidden),
          );
        } catch (error) {
          if (!this.off && !this.hostDocument.hidden)
            this.warnOnce(
              error instanceof Failure
                ? error.message
                : "本地历史清理未完成，请检查历史管理。",
            );
        } finally {
          this.running = false;
          this.resume();
        }
      };
      this.registerInterval(
        window.setInterval(() => void maintain(), 86400000),
      );
      const dirty = (file?: { path: string }, old?: string) => {
        this.preview.invalidate(file?.path, old);
        this.fingerprints.invalidate(
          file && file instanceof TFile ? file.path : undefined,
        );
        if (old) this.fingerprints.invalidate(old);
        if (!this.running || this.hintInFlight) {
          this.editedAt = Date.now();
          this.editBurst ??= this.editedAt;
        }
        this.schedule(3000);
      };
      this.registerEvent(this.app.vault.on("create", dirty));
      this.registerEvent(this.app.vault.on("modify", dirty));
      this.registerEvent(this.app.vault.on("delete", dirty));
      this.registerEvent(this.app.vault.on("rename", dirty));
      this.registerDomEvent(this.hostDocument, "visibilitychange", () => {
        this.fingerprints.invalidate();
        if (!this.hostDocument.hidden) {
          this.warm();
          this.active?.refreshNetwork();
          this.schedule(1500);
        }
      });
      this.registerDomEvent(window, "offline", () => {
        this.recheckAfterOutage = true;
        this.active?.refreshNetwork();
      });
      this.registerDomEvent(window, "online", () => {
        this.warm();
        // Invalidate in-flight reads too; they must not repopulate this cache.
        this.fingerprints.invalidate();
        this.recheckAfterOutage = true;
        this.schedule(2000);
        this.active?.refreshNetwork();
      });
      const link = mobileLink();
      if (link?.addEventListener && link.removeEventListener) {
        // WebView also emits "change" on speed fluctuations. Only a policy
        // boundary needs a full scan: a cached index may hide held files.
        let previous = networkScope("wifi");
        const changed = () => {
          const current = networkScope("wifi");
          if (this.off || current === previous) return;
          previous = current;
          this.active?.refreshNetwork();
          try {
            const s = loadBinding(this.app);
            if (!s?.auto || !s.ready || !s.network || s.network === "all")
              return;
          } catch {
            return;
          }
          this.fingerprints.invalidate();
          this.recheckAfterOutage = true;
          this.schedule(1500);
        };
        link.addEventListener("change", changed);
        this.stopWatchingLink = () =>
          link.removeEventListener("change", changed);
      }
      this.registerInterval(
        window.setInterval(() => {
          // Don't split a short burst at a minute boundary. Sustained
          // edits still get the normal full scan and the pre-commit reread.
          const now = Date.now();
          if (
            this.timer !== undefined &&
            this.editedAt !== undefined &&
            this.editBurst !== undefined &&
            !this.cooldownUntil &&
            !this.recheckAfterOutage &&
            now >= this.editedAt &&
            now - this.editedAt < 3000 &&
            now - this.editBurst < 15000
          )
            return;
          if (!this.running || this.hintInFlight)
            void this.automatic(false, true);
        }, 60000),
      );
      this.registerInterval(window.setInterval(() => this.hint(), 15000));
    });
  }
  center(path?: string) {
    if (this.running) {
      new Notice("正在自动同步，请稍后再打开。");
      return;
    }
    if (this.active) {
      if (this.active.closing) new Notice("上次操作正在结束，请稍后再打开。");
      return;
    }
    this.fingerprints.invalidate();
    const center = new Center(
      this.app,
      (checkOnClose) => {
        this.active = undefined;
        if (this.blocked) {
          try {
            const bound = loadBinding(this.app);
            if (
              !bound?.auto ||
              bound.id !== this.blocked.id ||
              bound.device !== this.blocked.device
            ) {
              this.blocked = undefined;
              this.problem = "";
            }
          } catch {
            // Keep the in-memory stop if storage is still unreadable.
          }
        }
        if (checkOnClose) this.deferred = true;
        this.resume();
      },
      path,
      (id) => ({
        details: this.autoStatus(id),
        readIssue: id === this.statusId ? this.readIssue : "",
      }),
      this.slots,
    );
    this.active = center;
    center.open();
  }
  onunload() {
    this.off = true;
    this.stopWatchingLink?.();
    this.preview.cancel();
    this.fingerprints.invalidate();
    this.deferred = false;
    if (this.timer !== undefined) window.clearTimeout(this.timer);
    this.active?.close();
  }
}
