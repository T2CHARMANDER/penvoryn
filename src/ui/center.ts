import {
  App,
  ButtonComponent,
  Modal,
  Platform,
  Scope,
  Setting,
  setIcon,
  setTooltip,
} from "obsidian";
import { brand, checkExclusive } from "../identity";
import {
  networkLabels,
  networkScope,
  networkSession,
  type NetworkMode,
} from "../mobile-network";
import { type Account, type Config } from "../baidu/auth";
import { type Drive, vaultNumber, vaultOptions } from "../baidu/drive";
import { ensure, Failure, digest, UserStop } from "../core";
import { readDraft, prepareDraft, recordDraft } from "../draft";
import { preserve, readLedger } from "../ledger";
import { Controller, reason } from "../controller";
import { approvalFor, resumable } from "../upload";
import {
  type LocalState,
  type Rules,
  type Task,
  type Stats,
  change,
  automated,
  nameOf,
  hashText,
} from "../state";
import {
  canChoose,
  cloudOnly,
  type Choice,
  type Plan,
  type Row,
} from "../transfer";
import {
  type Store,
  openIndex,
  publish,
  consistent,
  remoteName,
} from "../protocol";
import {
  pointFiles,
  checkpoints,
  restore,
  space,
  type Point,
  type Catalog,
} from "../points";
import { compute, receive, split, collect, type Source } from "../blocks";
import { ARCHIVE_BUDGET } from "../archive";
import { restoreDesktop } from "../obsidian/desktop-archive";
import {
  compare,
  checkSource,
  oldSync,
  oldArchive,
  selected,
  migrate,
  type OldSet,
  type Selection,
} from "../legacy";
import {
  readHistory,
  cleanup,
  localVersions,
  expired,
  entries,
  staging,
  policy,
  savePolicy,
  removeOrdinary,
  memoryLimit,
  legacy,
  relocate,
  collectLegacy,
  type Entry,
} from "../history";
function formatBytes(bytes: number) {
  if (bytes < 1024) return bytes + " B";
  const exp = Math.min(4, Math.floor(Math.log2(bytes) / 10));
  return (
    (bytes / 1024 ** exp).toFixed(1) +
    " " +
    ["B", "KiB", "MiB", "GiB", "TiB"][exp]
  );
}

type Action = () => Promise<void> | void;
type Frame = {
  title: string;
  draw: () => void;
  parent?: Frame | null;
  top: number;
  dirty?: () => boolean;
  // A review can return to its editor without losing the draft.
  editing?: boolean;
  selected?: string;
};
const timestamp = (time: number) =>
  time ? new Date(time).toLocaleString() : "尚无";
const actionNames = { upload: "上传", download: "下载", sync: "同步" };
const unlocked = (s: LocalState) =>
  !s.pause && !s.inFlight && !s.pending && !s.retryJournal;
const rowNames: Record<Row["kind"], string> = {
  upload: "上传",
  download: "下载",
  equal: "一致",
  confirm: "新文件待确认",
  defer: "暂缓",
  skip: "保留另一端",
  exclude: "排除",
  conflict: "冲突",
  held: "已保护，待选择",
  check: "待核对",
  deleteRemote: "移除云端",
  deleteLocal: "移除本机",
  mkdir: "下载空目录",
  folder: "上传空目录",
};
function movedSummary(a: Stats) {
  return "上传 " + a.up + " · 下载 " + a.down + " · 移除 " + a.removed;
}
function checkSummary(a: Stats) {
  return (
    "一致 " +
    a.unchanged +
    " · 待处理 " +
    a.pending +
    " · 暂缓 " +
    a.deferred +
    " · 失败 " +
    a.failed +
    " · 排除 " +
    a.excluded +
    " · 跳过 " +
    a.skipped
  );
}
function summary(a: Stats) {
  return movedSummary(a) + " · " + checkSummary(a);
}

export type CenterEntry = "directions" | { history: string };

export class Center extends Modal {
  private frame?: Frame;
  private footer?: HTMLElement;
  private dismissPrompt?: () => void;
  private activity?: HTMLElement;
  private current?: HTMLElement;
  private savedProgress?: HTMLElement;
  private stopped = false;
  private busy = false;
  private pending?: HTMLElement;
  private result?: HTMLElement;
  private cancelCopyFeedback?: () => void;
  private account?: Account;
  private guard = () => {
    if (this.stopped) throw new UserStop();
    this.c.check();
  };
  private report = (s: string) => {
    this.guard();
    const text = this.c.running ? this.live(s) : s;
    if (this.pending && text && this.pending.textContent !== text)
      this.pending.setText(text);
  };
  private live(status: string) {
    const phase = this.c.phase;
    return [
      status,
      phase !== status && phase,
      this.workText(this.c.activeUpload),
    ]
      .filter(Boolean)
      .join(" · ");
  }
  private workText(w: LocalState["upload"]) {
    const s = this.c.s;
    if (!s || !w) return "";
    return [
      "本批 " + w.items + " 项",
      "已核验 " + formatBytes(w.verified) + "（含复用）",
      w.checking && "待核验 " + formatBytes(w.checking),
      s.pending || s.retryJournal ? "提交待核实" : "尚未提交",
    ]
      .filter(Boolean)
      .join(" · ");
  }
  private bodyObserver?: ResizeObserver;
  private revealField = () => {
    if (this.stopped) return;
    const field = this.contentEl.querySelector<HTMLElement>(
      "textarea:focus, input:focus",
    );
    // Keep the final textarea clear of the fixed action row on resize.
    field?.scrollIntoView({
      block: this.footer && field.tagName === "TEXTAREA" ? "end" : "nearest",
      behavior: "instant",
    });
  };
  private resize = () => {
    if (!Platform.isMobile) return;
    const h =
      this.contentEl.win.visualViewport?.height ??
      this.contentEl.win.innerHeight;
    this.modalEl.style.setProperty("--penvoryn-height", Math.max(1, h) + "px");
  };
  constructor(
    app: App,
    private c: Controller,
    private release: () => void,
    private entry?: CenterEntry,
    private observing = false,
    private idle?: () => void,
  ) {
    super(app);
    this.containerEl.addClass("penvoryn-layer");
    // Modal already handles Escape. A child scope gets first refusal while
    // keeping every unrelated binding in the original modal scope.
    this.scope = new Scope(this.scope);
    this.scope.register([], "Escape", (event) => {
      if (event.isComposing) return;
      if (!event.repeat) this.onHistoryBack();
      return false;
    });
  }
  get canObserve() {
    return (
      !!this.current &&
      !this.busy &&
      !this.stopped &&
      !this.observing &&
      this.frame?.parent === null
    );
  }
  observeUpload() {
    ensure(this.canObserve);
    this.observing = true;
    this.liveHome();
  }
  private liveHome() {
    this.page(
      brand + " · 控制中心",
      () => {
        const s = this.c.s;
        if (s && !s.old) {
          this.modeSelector(s, true);
          this.note(s.name);
          this.automation(s, true);
        }
        this.activity = this.contentEl.createEl("p", {
          text: this.live(this.c.running ? this.c.display() : "正在检查"),
          attr: { role: "status" },
        });
        if (s && !s.old) {
          this.activityDetails(s);
          const rules = this.contentEl.createEl("details", {
            cls: "penvoryn-metrics",
          });
          rules.createEl("summary", { text: "传输规则（只读）" });
          rules.createEl("p", { text: this.scopeText(s) });
        }
        this.note("任务运行中，设置只读。关闭控制中心不会中断任务。");
      },
      "root",
    );
  }
  // The task was started outside this modal. Observe it, never own its reads.
  observeTask(busy: boolean, status: string) {
    if (this.stopped) return;
    if (this.current) {
      const line = this.currentLabel();
      if (this.current.textContent !== line) this.current.setText(line);
    }
    if (!this.observing) return;
    if (!busy) {
      this.observing = false;
      this.activity = undefined;
      this.frame = undefined;
      void this.interactive();
    } else if (this.activity) {
      const text = this.live(status);
      if (this.activity.textContent !== text) this.activity.setText(text);
    }
  }
  async onOpen() {
    if (this.stopped) return;
    this.contentEl.addClass("penvoryn-panel", "penvoryn-center");
    this.modalEl.addClass("penvoryn-dialog");
    this.resize();
    if (Platform.isMobile) {
      const win = this.contentEl.win as Window & {
        ResizeObserver?: typeof ResizeObserver;
      };
      win.visualViewport?.addEventListener("resize", this.resize);
      // Android can overlay an unchanged visual viewport. Observe the actual
      // scroll area after Obsidian updates its keyboard inset as well.
      if (win.ResizeObserver) {
        this.bodyObserver = new win.ResizeObserver(this.revealField);
        this.bodyObserver.observe(this.contentEl);
        this.contentEl.addEventListener("focusin", this.revealField);
      }
    }
    if (this.observing) {
      this.liveHome();
      return;
    }
    await this.interactive();
  }
  private async interactive() {
    try {
      await checkExclusive(this.app.vault);
      this.guard();
      this.account = this.c.account(this.guard);
      // An opening request may wait for a running task. Once consumed it
      // must not be replayed when the same dialog leaves observation again.
      const entry = this.entry;
      this.entry = undefined;
      if (entry === "directions") this.oneWay();
      else if (entry) await this.fileMenu(entry.history);
      else this.home();
    } catch (e) {
      if (!this.stopped) {
        this.page(
          brand,
          () => {
            this.note(reason(e), true);
          },
          "root",
        );
      }
    }
  }
  onClose() {
    if (this.stopped) return;
    this.stopped = true;
    this.current = undefined;
    this.savedProgress = undefined;
    this.dismissPrompt = undefined;
    this.frame = undefined;
    if (this.bodyObserver) {
      this.bodyObserver.disconnect();
      this.bodyObserver = undefined;
      this.contentEl.removeEventListener("focusin", this.revealField);
    }
    this.contentEl.win.visualViewport?.removeEventListener(
      "resize",
      this.resize,
    );
    this.cancelCopyFeedback?.();
    this.footer?.remove();
    this.footer = undefined;
    if (!this.observing) this.c.stopReads();
    this.contentEl.empty();
    if (!this.busy) this.release();
  }
  private async run(fn: Action) {
    if (this.busy || this.stopped) return;
    this.dismissPrompt?.();
    this.busy = true;
    // Navigation restores the user's position, not the temporary progress
    // view. Capture it before a control can change the scroll height.
    if (this.frame) this.frame.top = this.contentEl.scrollTop;

    const controls = Array.from(
      this.modalEl.querySelectorAll<
        | HTMLButtonElement
        | HTMLInputElement
        | HTMLSelectElement
        | HTMLTextAreaElement
      >("button,input,select,textarea"),
    ).filter((control) => !control.disabled);
    for (const b of controls) b.disabled = true;
    // Never leave an old checkpoint next to live verification counters.
    const saved = this.savedProgress;
    if (saved) saved.hidden = true;
    this.result?.empty();
    // Use the same top-of-page live region as the result. A long preview
    // must never put actual progress below the old, disabled actions.
    const status = (this.result ?? this.contentEl).createDiv({
      cls: "penvoryn-summary",
    });
    this.contentEl.scrollTop = 0;
    this.pending = status.createEl("p", { text: "正在处理…" });
    const task = this.pending;
    status.createEl("button", { text: "停止并关闭" }).onclick = () => {
      if (this.pending === task) this.shutdown();
    };
    try {
      this.guard();
      await checkExclusive(this.app.vault);
      this.guard();
      await fn();
    } catch (e) {
      if (!this.stopped) {
        const msg =
          e instanceof Failure
            ? e.message
            : "操作未完成，请检查文件权限、可用空间和网络。";
        {
          this.result?.createEl("p", { text: msg, cls: "penvoryn-warning" });
          this.contentEl.scrollTop = 0;
        }
      }
    } finally {
      status.remove();
      this.pending = undefined;
      this.busy = false;
      if (saved && saved === this.savedProgress) {
        const work = this.c.s?.upload;
        saved.hidden = !work;
        if (work) saved.setText(this.workText(work));
      }
      for (const b of controls) b.disabled = false;
      if (this.stopped) this.release();
      else if (this.canObserve) this.idle?.();
    }
  }
  // Current hosts route the Android back gesture here. Only this modal owns
  // the handler; no global key listeners, browser history or native hooks.
  onHistoryBack() {
    if (this.stopped || this.busy) return;
    if (this.dismissPrompt) return this.dismissPrompt();
    const page = this.frame;
    if (!page || page.parent === null) return this.close();
    const parent = page.parent;
    const back = () => (parent ? this.show(parent) : this.home());
    if (page.editing) back();
    else this.leave(back);
  }
  close() {
    if (this.stopped) return;
    if (this.busy) {
      this.shutdown();
      return;
    }
    if (this.dismissPrompt) return this.dismissPrompt();
    this.leave(() => this.shutdown());
  }
  shutdown() {
    if (!this.stopped) super.close();
  }
  private leave(next: () => void) {
    if (!this.frame?.dirty?.()) return next();
    const prompt = this.result!.createDiv({ cls: "penvoryn-unsaved" });
    prompt.setAttribute("role", "alert");
    prompt.createEl("p", { text: "有未保存的修改，是否放弃？" });
    this.contentEl.scrollTop = 0;
    const cancel = () => {
      if (this.dismissPrompt !== cancel) return;
      this.dismissPrompt = undefined;
      prompt.remove();
    };
    this.dismissPrompt = cancel;
    prompt.createEl("button", {
      text: "继续编辑",
      cls: "mod-cta",
      type: "button",
    }).onclick = cancel;
    prompt.createEl("button", { text: "放弃修改", type: "button" }).onclick =
      () => {
        if (this.dismissPrompt !== cancel || this.stopped || this.busy) return;
        cancel();
        next();
      };
  }
  // Frames keep renderers only. Reads and writes run before entering a page
  // or from a live control, never while popping the navigation stack.
  private page(
    title: string,
    draw: () => void,
    kind: "child" | "root" | "replace" | "review" | "reset" = "child",
  ) {
    const current = this.frame;
    if (current) {
      if (!this.busy) current.top = this.contentEl.scrollTop;
      // Discard references to old input elements, including connection fields.
      current.dirty = undefined;
    }
    const parent =
      kind === "root"
        ? null
        : kind === "reset" || !current
          ? undefined
          : kind === "replace"
            ? current.parent
            : current;
    this.show({ title, draw, parent, top: 0, editing: kind === "review" });
  }
  private show(frame: Frame) {
    this.guard();
    this.dismissPrompt?.();
    this.current = undefined;
    this.savedProgress = undefined;
    this.cancelCopyFeedback?.();
    this.frame = frame;
    this.footer?.remove();
    this.footer = undefined;
    this.contentEl.empty();
    this.setTitle(frame.title);
    const page = (this.result = this.contentEl.createDiv());
    page.setAttribute("role", "status");
    const hasBack = frame.parent !== null;
    this.modalEl.toggleClass("penvoryn-with-back", hasBack);
    if (hasBack) {
      const back = this.titleEl.createEl("button", {
        type: "button",
        cls: "clickable-icon penvoryn-back",
        attr: { "aria-label": "返回上一级" },
      });
      setIcon(back, "arrow-left");
      setTooltip(back, "返回上一级");
      back.onclick = () => {
        if (this.result === page) this.onHistoryBack();
      };
    }
    frame.draw();
    this.modalEl.toggleClass("penvoryn-with-footer", Boolean(this.footer));
    this.contentEl.scrollTop = frame.top;
    if (this.canObserve) this.idle?.();
  }

  private note(text: string, warn = false) {
    return this.contentEl.createEl("p", {
      text,
      cls: warn ? "penvoryn-warning" : "penvoryn-note",
    });
  }
  private currentLabel() {
    const held = this.c.ledger.held.size;
    const s = this.c.s;
    const scope = Platform.isMobile && s ? networkScope(s.network) : "all";
    const reason = !navigator.onLine
      ? "设备离线。"
      : scope === "blocked"
        ? "等待 Wi-Fi"
        : scope !== "all"
          ? "当前网络仅传 Markdown，附件等待 Wi-Fi。"
          : "";
    return (
      "当前状态：" +
      this.c.display() +
      (reason ? " · " + reason : "") +
      (held ? " · 已保护 " + held + " 项，需主动选择" : "")
    );
  }
  private row(
    title: string,
    desc: string,
    label: string,
    fn: Action,
    primary = false,
  ) {
    const page = this.result;
    new Setting(this.contentEl)
      .setName(title)
      .setDesc(desc)
      .addButton((b) => {
        b.setButtonText(label).onClick(() => {
          if (page === this.result) return this.run(fn);
        });
        if (primary) b.setCta();
      });
  }

  private modeSelector(s: LocalState | undefined, locked: boolean) {
    const page = this.result;
    const current = this.c.settings.mode;
    const choices = this.contentEl.createDiv({ cls: "penvoryn-mode" });
    choices.createSpan({ text: "传输模式" });
    const group = choices.createDiv({ cls: "penvoryn-segments" });
    group.setAttribute("role", "group");
    group.setAttribute("aria-label", "传输模式");
    for (const mode of ["sync", "oneway"] as const) {
      const button = group.createEl("button", {
        text: mode === "sync" ? "同步" : "单向传输",
      });
      button.setAttribute("aria-pressed", String(current === mode));
      button.disabled = locked;
      button.onclick = () => {
        if (locked || current === mode || page !== this.result) return;
        return this.run(async () => {
          ensure(
            this.c.s === s &&
              this.c.settings.mode === current &&
              !this.c.running,
            "状态已变化，请重新打开控制中心。",
          );
          if (s) await this.c.save(change(s, { ...s, mode }));
          else this.c.settings.chooseUnboundMode(mode);
          this.home();
        });
      };
    }
    if (!s)
      this.note(
        current === "sync"
          ? "双向更新本机与云端的变化，可手动或自动同步。"
          : "分别选择上传或下载，也可以自动上传。不自动传播删除。",
      );
  }

  private automation(s: LocalState, locked: boolean) {
    const sync = s.mode === "sync";
    const label = sync ? "前台自动同步" : "自动上传";
    const page = this.result;
    const enabled = automated(s);
    new Setting(this.contentEl)
      .setClass("penvoryn-toggle-row")
      .setName(label)
      .setDesc(
        sync
          ? enabled
            ? "笔记图标仅显示状态。"
            : "点击笔记图标可手动同步。"
          : enabled && (!s.ready || s.review)
            ? "尚未启动：请先核对本机范围。"
            : enabled
              ? "在前台打开库时检查，停止修改 60 秒后上传。"
              : "手动选择上传或下载。",
      )
      .addToggle((t) => {
        t.toggleEl.setAttribute("aria-label", label);
        t.setValue(enabled)
          .setDisabled(locked)
          .onChange(async (value) => {
            // Obsidian flips the control before invoking us. Only redraw
            // with the new preference after its approval and save succeed.
            t.setValue(enabled);
            if (!locked && value !== enabled && page === this.result)
              await this.run(async () => {
                ensure(this.c.s === s && !this.c.running);
                if (!sync && value && !s.ready) {
                  await this.review(s, true);
                  return;
                }
                const next = change(
                  s,
                  sync
                    ? { ...s, autoSync: value }
                    : { ...s, autoUpload: value },
                );
                await this.c.save(next);
                this.home();
              });
          });
      });
  }

  private activityDetails(s: LocalState) {
    const { last, recent } = s;
    const box = this.contentEl.createEl("details", { cls: "penvoryn-metrics" });
    const moved = last
      ? [
          last.up && "上传 " + last.up,
          last.down && "下载 " + last.down,
          last.removed && "移除 " + last.removed,
        ].filter(Boolean)
      : [];
    const attention = recent
      ? [
          recent.pending && "待处理 " + recent.pending,
          recent.deferred && "暂缓 " + recent.deferred,
          recent.failed && "失败 " + recent.failed,
        ].filter(Boolean)
      : [];
    box.createEl("summary", {
      text: last
        ? ["最近传输 " + timestamp(last.at), ...moved].join(" · ")
        : s.upload
          ? "尚无已确认的传输"
          : "尚无传输记录",
    });
    box.createEl("p", {
      text:
        "最近检查 " +
        timestamp(s.checked) +
        (recent ? " · " + checkSummary(recent) : ""),
    });
    if (s.lastPoint || s.verifyFull)
      box.createEl("p", {
        text: "最近确认的完整恢复点：" + timestamp(s.lastPoint ?? 0),
      });
    if (attention.length)
      this.note("最近检查 · " + attention.join(" · "), true);
  }

  private action(
    parent: HTMLElement,
    label: string,
    fn: Action,
    icon?: string,
  ) {
    const page = this.result;
    const b = new ButtonComponent(parent).setButtonText(label).onClick(() => {
      if (page === this.result) return this.run(fn);
    });
    if (icon) setIcon(b.buttonEl.createSpan(), icon);
    return b;
  }

  private home(message = "", warn = false) {
    this.page(
      brand + " · 控制中心",
      () => {
        const s = this.c.s,
          auth = this.account?.load();
        const locked = Boolean(
          this.c.running ||
          (s &&
            (!auth ||
              s.pause ||
              s.pending ||
              s.inFlight ||
              s.retryJournal ||
              s.manualResume)),
        );
        if (!this.c.loadingError && !s?.old) this.modeSelector(s, locked);
        if (message) this.note(message, warn);
        if (s?.retryJournal)
          this.note(
            "原提交仍待查明。只有原计划与最新内容一致才能重试，手动任务不会在后台重放。",
            true,
          );
        if (s?.legacyNotice === "changed")
          this.note(
            "迁移后旧版库又发生变化。请到历史与恢复对照旧资料，不会自动合并。",
            true,
          );
        if (s?.legacyNotice === "unknown")
          this.note("暂时无法比较旧资料，未向旧版库写入。", true);
        if (this.c.loadingError) {
          this.note(this.c.loadingError, true);
          if (
            this.c.badLedger &&
            auth &&
            s &&
            !s.pending &&
            !s.inFlight &&
            !s.retryJournal
          )
            this.row(
              "本机记录损坏",
              "只读比对文件与云端，不自动重置。",
              "检查本机记录",
              async () => {
                const checked = await this.c.reviewLedger(
                  this.guard,
                  this.report,
                );
                this.page("核对本机记录", () => {
                  this.note(
                    "可核验一致 " +
                      checked.equal +
                      " · 隔离差异 " +
                      checked.held +
                      "。保留旧记录，不传播缺失或重放删除。",
                    true,
                  );
                  this.row(
                    "仅建立本机新记录",
                    "重建后仍需确认范围，不自动传输。",
                    "确认重建",
                    async () => {
                      await checked.apply();
                      this.home("已重建，未改动文件或云端。");
                    },
                  );
                });
              },
            );
          this.row("本机历史", "", "查看", () => this.localHistory());
          return;
        }
        const draft = readDraft(this.app);
        if (draft) {
          this.row(
            "未结束的创建记录",
            draft.name +
              " · " +
              draft.id.slice(0, 8) +
              "。从原入口重新核对可继续。",
            "核对记录",
            () => {
              this.page("核对创建记录", () => {
                this.note(draft.name + " · " + draft.id);
                this.note(
                  "如原资料已变化，可只将这条本机任务记录归档。不会移除云端数据，已激活的库可从加入入口选择。",
                  true,
                );
                this.row(
                  "停止继续旧任务",
                  "保留核对副本，不会自动新建。",
                  "仅归档本机任务",
                  async () => {
                    const text = JSON.stringify(draft);
                    await preserve(this.app.vault, text, hashText(text), true);
                    this.guard();
                    recordDraft(this.app, draft, undefined);
                    this.home("已保留旧创建记录，未修改云端。");
                  },
                );
              });
            },
          );
        }
        if (!auth && s) {
          this.note(
            "未找到原凭证，已停止。请先检查本机凭证存储；无法找回时可在管理连接中单独解除绑定后再连接。",
            true,
          );
        } else if (!auth) {
          this.note(
            "使用自己的百度网盘应用。内容未经插件加密，请关闭同库其他同步工具。",
            true,
          );
          this.row(
            "连接百度网盘",
            "授权后再创建或加入远程库。",
            "开始连接",
            () => this.login(),
            true,
          );
        } else if (!s) {
          this.note("已连接百度网盘 · " + this.app.vault.getName());
          this.row(
            "第一台设备",
            "远程库名称可更改。",
            "创建远程库",
            () => this.connect(true),
            true,
          );
          this.row("已有远程库", "同一百度应用和账号。", "加入远程库", () =>
            this.connect(false),
          );
        } else if (s.old) {
          this.note(
            s.name + " · 已连接旧版资料，仅可读取。旧任务不会重放。",
            true,
          );
          this.row(
            "升级核对",
            "保留原库与已有历史。",
            "查看旧版数据",
            () => this.legacyMenu(),
            true,
          );
          this.row(
            "保留原资料，加入已迁移的新版库",
            "保留本机偏好与旧绑定副本，核对新库后切换。",
            "加入已迁移的库",
            () => this.connect(false),
          );
        } else {
          const context = this.contentEl.createDiv({
            cls: "penvoryn-identity",
          });
          context.createEl("strong", { text: s.name });
          this.current = context.createSpan({ text: this.currentLabel() });
          this.automation(s, locked);
          if (s.upload) this.savedProgress = this.note(this.workText(s.upload));
          this.activityDetails(s);
          if (this.c.lastIssue && this.c.lastIssue !== s.pause)
            this.note(this.c.lastIssue, true);
          const mayResume = resumable(s);
          if (s.manualResume && (mayResume || unlocked(s))) {
            this.note(
              "上次手动" +
                actionNames[s.manualResume] +
                "未完成，自动执行暂缓。可手动继续或结束上次任务。",
              true,
            );
            if (s.ready)
              this.row(
                "不重放上次任务",
                "核验后保留已成功的项目。按当前设置恢复自动检查，届时会处理现在的安全差异。",
                "结束上次任务",
                async () => {
                  ensure(this.c.s === s);
                  if (s.pause || s.inFlight) {
                    ensure(resumable(s));
                    await this.c.recheck(this.guard);
                    this.guard();
                  }
                  this.c.releaseManual();
                  this.home("已结束上次任务。");
                },
              );
          }
          if (s.retryJournal && !s.pending)
            this.row(
              "原提交待核对",
              "可继续核对，或隔离旧任务后单独处理涉及的文件。",
              "检查未决提交",
              async () => {
                const check = await this.c.inspectRetry(this.guard);
                if (!check) {
                  this.home("已确认原提交，请核对最新范围。");
                  return;
                }
                this.page("原提交仍未出现", () => {
                  this.note(
                    check.count +
                      " 项。保留原始回执及本机文件，隔离这些路径。不会重放旧上传或删除。",
                    true,
                  );
                  this.row(
                    "转为逐项核对",
                    "重新核对前不执行自动任务。",
                    "隔离原任务",
                    async () => {
                      await check.isolate();
                      this.home("已隔离，不会自动重传。");
                    },
                  );
                });
              },
            );
          if (mayResume) {
            this.row(
              "上次上传未完成",
              (s.pause ? s.pause + " " : "") +
                "先核实本机和云端，内容未变时沿用原确认。",
              "继续上传",
              async () => {
                ensure(this.c.s === s && resumable(s));
                if (s.pause || s.inFlight) {
                  this.report("核对上次上传");
                  await this.c.recheck(this.guard);
                }
                const { plan } = await this.c.inspect(
                  "upload",
                  this.report,
                  this.guard,
                );
                const includeNew = approvalFor(plan);
                if (includeNew === undefined)
                  this.showPlan(plan, "资料或原选择需要重新确认。");
                else await this.perform("upload", plan, includeNew);
              },
              true,
            );
          } else if (s.pause || s.pending || s.inFlight) {
            this.row(
              s.pause ? "异常暂停" : "上次任务待核验",
              s.pause || "上次任务未结束，先核验记录，不重放。",
              "重新核验",
              async () => {
                await this.c.recheck(this.guard);
                this.home(
                  s.ready
                    ? "已核验，将按当前规则运行。"
                    : "请核对最新差异后再继续。",
                );
              },
            );
          } else if (!s.ready || s.review) {
            this.row(
              "首次范围或规则发生变化",
              s.review || "核对前不会启动任务。",
              "核对传输范围",
              () => this.review(s),
              true,
            );
          } else if (s.mode === "sync") {
            this.action(
              this.contentEl.createDiv({ cls: "penvoryn-actions" }),
              "查看同步差异",
              () => this.plan("sync"),
              "arrow-left-right",
            ).setCta();
          } else this.directions();
        }
        const nav = this.contentEl.createDiv({ cls: "penvoryn-nav" });
        if (s && !s.old && auth)
          this.action(
            nav,
            "传输规则",
            () => this.settings(s),
            "sliders-horizontal",
          );
        this.action(nav, "历史与恢复", () => this.history(), "history");
        if (auth || s)
          this.action(nav, "管理连接", () => this.manage(), "link");
      },
      "root",
    );
  }

  private async remote() {
    const s = this.c.state();
    const net = networkSession(s.network);
    const guard = () => {
      this.guard();
      net.check();
      ensure(this.c.s === s);
    };
    const drive = await this.c.drive(guard);
    const store = drive.store(s.id);
    const idx = await openIndex(store, this.c.ledger.seen, this.c.cache);
    return { drive, store, idx, guard, notes: net.notesOnly };
  }
  private text(title: string, value: string) {
    const input = this.contentEl
      .createEl("label", { text: title, cls: "penvoryn-field" })
      .createEl("input", { type: "text" });
    input.value = value;
    return input;
  }
  private async connect(create: boolean, switching = false) {
    const source = this.c.s;
    const mode = this.c.settings.mode;
    if (switching)
      ensure(
        source &&
          !source.old &&
          !source.pending &&
          !source.pause &&
          !source.inFlight &&
          !source.retryJournal &&
          !source.manualResume,
      );
    const drive = await this.c.drive(this.guard);
    if (create) {
      this.page("创建远程库", () => {
        const draft = readDraft(this.app);
        const name = this.text(
          "远程库名称",
          draft?.device === drive.id && draft.stamp === "empty"
            ? draft.name
            : this.app.vault.getName(),
        );
        this.watchInput(name);
        this.note(
          (mode === "sync" ? "同步" : "单向传输") +
            " · 只创建空库，之后再核对本机范围。文件未经插件加密。",
        );
        this.row(
          "创建独立库",
          drive.label,
          "确认创建",
          async () => {
            this.guard();
            ensure(!this.c.s);
            const title = nameOf(name.value);
            const pending = await prepareDraft(
              this.app,
              drive,
              title,
              "empty",
              async () => {
                this.guard();
                ensure(!this.c.s);
              },
            );
            const { store } = pending;
            const idx = (await store.list("journal")).size
              ? await openIndex(store, [], this.c.cache)
              : (
                  await publish(
                    store,
                    undefined,
                    drive.id,
                    [],
                    pending.guard("root"),
                    this.c.cache,
                    title,
                  )
                ).next;
            pending.verify(idx.ids, "root");
            ensure(
              !idx.staged &&
                idx.name === title &&
                idx.ids.size === 1 &&
                !idx.heads.size,
              "库中已有变化，请通过加入远程库核对。",
            );
            await consistent(store, idx);
            await pending.check();
            await this.c.bind(store.id, idx.name, drive.id, mode);
            pending.finish();
            this.home("已创建，尚未传输。");
          },
          true,
        );
      });
    } else {
      const list = (await drive.remotes()).filter(
        (id) => !switching || source?.id !== id,
      );
      const names = new Map<string, string>();
      for (const id of list) {
        try {
          const saved = this.c.settings.previous(drive.id, id);
          if (saved) names.set(id, saved.name);
        } catch {
          // A corrupt local record must not hide other choices. Re-read it
          // strictly before opening that particular vault.
          this.guard();
        }
      }
      let failed = 0;
      this.page(switching ? "切换远程库" : "加入远程库", () => {
        const known = list.flatMap((id) => {
          const name = names.get(id);
          return name ? [{ id, name }] : [];
        });
        const options = new Map(vaultOptions(known, list));
        if (failed)
          this.note(failed + " 个库未能读取名称，仍可按编号核对。", true);
        this.select(
          list.map((id) => [
            id,
            options.get(id) ?? vaultNumber(id, list) + " · 待核对",
          ]),
          async (id) => {
            this.guard();
            ensure(
              this.c.s === source &&
                (!source || source.old || switching) &&
                list.includes(id),
            );
            const saved = this.c.settings.previous(drive.id, id);
            const seen = saved
              ? (await readLedger(this.app.vault, saved, this.c.cache)).seen
              : [];
            this.guard();
            const idx = await openIndex(
              drive.store(id),
              seen,
              this.c.cache,
              this.report,
            );
            this.guard();
            ensure(!idx.staged, "迁移候选尚未激活，不能加入。");
            names.set(id, idx.name);
            this.page(switching ? "确认切换远程库" : "确认加入", () => {
              if (saved)
                this.note(
                  "该库有本机记录，将恢复其规则并先核对差异；新文件重新确认。",
                  true,
                );
              this.note(
                drive.label + " · " + idx.name + " · " + vaultNumber(id, list),
              );
              this.row(
                mode === "sync" ? "同步" : "单向传输",
                switching
                  ? "从 " + source!.name + " 切换，不传输文件。"
                  : "加入不传输文件。",
                switching ? "确认切换远程库" : "确认加入",
                async () => {
                  this.guard();
                  ensure(
                    this.c.s === source && (!source || source.old || switching),
                  );
                  await consistent(drive.store(id), idx);
                  this.guard();
                  ensure(this.c.s === source, "本机绑定已变化，请重新核对。");
                  await this.c.bind(id, idx.name, drive.id, mode);
                  this.home(
                    switching
                      ? "已切换，请核对范围，尚未传输。"
                      : "已加入，尚未传输。",
                  );
                },
                true,
              );
            });
          },
          "核对远程库",
        );
        if (names.size < list.length)
          this.row(
            "不知道编号？",
            "可在原设备的「管理连接」查看编号，或按需读取库名。",
            "读取库名",
            async () => {
              failed = 0;
              const missing = list.filter((id) => !names.has(id));
              for (const [i, id] of missing.entries()) {
                this.guard();
                try {
                  const name = await remoteName(
                    drive.store(id),
                    this.c.cache,
                    (text) =>
                      this.report(
                        "读取库名 " +
                          (i + 1) +
                          " / " +
                          missing.length +
                          " · " +
                          text,
                      ),
                  );
                  names.set(id, name);
                } catch {
                  this.guard();
                  failed++;
                }
              }
              this.show(this.frame!);
            },
          );
      });
      return;
    }
  }

  private manage() {
    this.page("管理连接", () => {
      const s = this.c.s;
      this.note(
        this.account?.load() ? "本机已授权 · 操作前将核对账号" : "未连接",
      );
      if (s && !s.old) {
        this.note(
          "本机库：" +
            this.app.vault.getName() +
            " · 远程：" +
            s.name +
            " · " +
            s.id.slice(0, 8),
        );
        if (unlocked(s) && !s.manualResume) {
          this.row(
            "切换远程库",
            "先核验新库；旧库的设置和数据会保留。",
            "选择其他库",
            () => this.connect(false, true),
          );
        }
        if (unlocked(s))
          this.row(
            "重命名",
            "只改变显示名称，不移动数据。",
            "修改名称",
            async () => {
              const { store, idx, guard } = await this.remote();
              this.page("修改名称", () => {
                const field = this.text("远程库名称", idx.name);
                this.watchInput(field);
                this.row("所有设备可见", "", "保存名称", async () => {
                  const name = nameOf(field.value);
                  if (name !== idx.name) {
                    const { next } = await publish(
                      store,
                      idx,
                      s.device,
                      [],
                      {
                        check: async () => guard(),
                        remember: (kind, id, receipt) => {
                          guard();
                          s.pending = { kind, id, receipt, origin: "manual" };
                          this.c.settings.save(s);
                        },
                      },
                      this.c.cache,
                      name,
                    );
                    ensure(next.name === name, "其他设备已改名，请核对。");
                    s.pending = undefined;
                  }
                  s.name = name;
                  await this.c.save(s);
                  this.home();
                });
              });
            },
          );
      }
      if (s && this.account?.load()?.id === s.device)
        this.row(
          "重新授权",
          "使用同一应用和百度账号，保留原绑定、偏好与历史。",
          "更新授权",
          async () => {
            this.guard();
            const old = this.account!.load()!;
            const config = { key: old.key, secret: old.secret, root: old.root };
            const pending = await this.account!.begin(config);
            this.guard();
            this.authorize(config, pending, s.device);
          },
        );
      if (s && !s.pending && !s.inFlight && !s.retryJournal)
        this.row(
          "解除当前绑定",
          "保留本机授权，不删除本机或云端文件。",
          "解除绑定",
          () => {
            this.page("解除绑定", () => {
              this.row(
                s.name,
                "停止此绑定并重新核对范围；不删除文件、网盘数据或账号授权。",
                "确认解绑",
                async () => {
                  await this.c.switchTo();
                  this.home("绑定已解除。");
                },
              );
            });
          },
        );
      if (
        this.account?.load() &&
        (!s || (!s.pending && !s.inFlight && !s.retryJournal))
      )
        this.row(
          "断开账号",
          "解除本机绑定并清除本机授权，不影响云端文件。",
          "断开",
          () => {
            this.page("确认断开", () => {
              this.row(
                "需重新授权才能访问网盘",
                "已保存的文件和旧绑定核对记录仍保留。",
                "确认断开",
                async () => {
                  this.guard();
                  ensure(
                    this.c.s === s &&
                      (!s || this.account?.load()?.id === s.device),
                  );
                  if (s) await this.c.switchTo();
                  this.guard();
                  ensure(!this.c.s);
                  this.account?.clear();
                  this.home();
                },
              );
            });
          },
        );
    });
  }
  private settings(s: LocalState) {
    const draft: Rules = { ...s };

    let explicitNew = false;
    this.page("传输规则", () => {
      const changed = () =>
        draft.confirmNew !== s.confirmNew ||
        draft.sendFiles !== s.sendFiles ||
        draft.receiveFiles !== s.receiveFiles ||
        draft.verifyFull !== s.verifyFull ||
        draft.network !== s.network ||
        draft.exclude !== s.exclude;
      this.frame!.dirty = changed;
      const toggle = (
        name: string,
        desc: string,
        value: boolean,
        set: (value: boolean) => void,
      ) => {
        new Setting(this.contentEl)
          .setClass("penvoryn-toggle-row")
          .setName(name)
          .setDesc(desc)
          .addToggle((t) => {
            t.toggleEl.setAttribute("aria-label", name);
            t.setValue(value).onChange(set);
          });
      };
      toggle(
        "新文件上传前确认",
        "开启时新文件等待核对；关闭仅授权本机已确认范围。",
        draft.confirmNew,
        (x) => {
          draft.confirmNew = x;
          explicitNew = true;
        },
      );
      toggle(
        "上传附件",
        "允许本机新增或修改的附件上传。",
        draft.sendFiles,
        (x) => (draft.sendFiles = x),
      );
      toggle(
        "下载附件",
        "关闭时云端附件保留。",
        draft.receiveFiles,
        (x) => (draft.receiveFiles = x),
      );
      if (Platform.isDesktopApp)
        toggle(
          "完整性核对设备",
          "需同时允许上传及下载附件。完整上传后每天至多自动建一个恢复点。",
          draft.verifyFull,
          (x) => (draft.verifyFull = x),
        );
      if (Platform.isMobile)
        new Setting(this.contentEl)
          .setName("非 Wi-Fi 网络")
          .addDropdown((d) => {
            for (const k of Object.keys(networkLabels) as NetworkMode[])
              d.addOption(k, networkLabels[k]);
            d.setValue(draft.network).onChange(
              (n) => (draft.network = n as NetworkMode),
            );
          });
      const save = async () => {
        ensure(
          !draft.verifyFull || (draft.sendFiles && draft.receiveFiles),
          "完整性核对需要启用附件上传和下载。",
        );
        const next = change(s, draft, explicitNew);
        if (next === s) return this.home("规则没有变化。");
        this.page(
          "核对新规则",
          () => {
            this.frame!.dirty = changed;
            this.note(
              next.ready
                ? "确认保存后按本机新规则执行，无需再次核对范围。"
                : "保存本身不传输；须核对最新差异。",
            );
            this.note(this.scopeText(next), !next.confirmNew);
            if (next.confirmNew && !draft.confirmNew)
              this.note("范围已变，原授权不可沿用。新文件将先等待确认。", true);
            if (next.mode === "oneway" && next.autoUpload && next.confirmNew)
              this.note(
                "自动上传只会更新已批准的资料。要自动保存新增资料，请在本机规则中明确关闭新文件确认。",
                true,
              );
            this.row(
              "本机规则",
              "仅影响本机当前库。",
              "确认保存",
              async () => {
                await this.c.save(next);
                this.home(
                  next.ready
                    ? "规则已生效。"
                    : "规则已保存，核对前不执行任务。",
                );
              },
              true,
            );
          },
          "review",
        );
      };
      new Setting(this.contentEl)
        .setClass("penvoryn-path-row")
        .setName("排除路径（可留空）")
        .setDesc(
          "每行一个库内路径。自动排除配置、隐藏项、历史和部分密钥文件；不检查笔记正文中的隐私。",
        )
        .addTextArea((t) => {
          t.setValue(draft.exclude).onChange((x) => (draft.exclude = x));
          t.inputEl?.setAttribute("aria-label", "排除路径（可留空）");
        });
      if (Platform.isMobile) {
        // Keep the footer outside the scrolling body, above the keyboard.
        const page = this.result;
        this.footer = this.modalEl.createDiv({ cls: "penvoryn-rule-footer" });
        const b = new ButtonComponent(this.footer);
        const review = () => {
          if (page === this.result && b.buttonEl.isConnected && !this.stopped)
            return this.run(save);
        };
        b.setButtonText("保存规则").setCta().onClick(review);
        // Android can dismiss the keyboard and move the button before click.
        // Consume only a tap completed on this very button. Never save here:
        // the separate confirmation page still owns the settings write.
        const el = b.buttonEl;
        let start: Touch | undefined;
        el.ontouchstart = (event) => {
          start = event.touches.length === 1 ? event.touches[0] : undefined;
        };
        el.ontouchcancel = () => {
          start = undefined;
        };
        el.ontouchmove = (event) => {
          const touch = event.touches[0];
          if (
            !start ||
            event.touches.length !== 1 ||
            !touch ||
            Math.hypot(
              touch.clientX - start.clientX,
              touch.clientY - start.clientY,
            ) > 10
          )
            start = undefined;
        };
        el.addEventListener(
          "touchend",
          (event) => {
            const first = start,
              end = event.changedTouches[0];
            start = undefined;
            if (
              !event.cancelable ||
              !first ||
              !end ||
              event.touches.length ||
              first.identifier !== end.identifier ||
              el.disabled ||
              !el.isConnected ||
              Math.hypot(
                end.clientX - first.clientX,
                end.clientY - first.clientY,
              ) > 10
            )
              return;
            const box = el.getBoundingClientRect();
            if (
              end.clientX < box.left ||
              end.clientX > box.right ||
              end.clientY < box.top ||
              end.clientY > box.bottom
            )
              return;
            event.preventDefault();
            void review();
          },
          { passive: false },
        );
      } else this.row("应用本机设置", "", "保存规则", save, true);
    });
  }
  private scopeText(s: LocalState) {
    return [
      s.mode === "sync" ? "双向同步" : "单向传输",
      automated(s) ? (s.mode === "sync" ? "自动" : "自动上传") : "手动",
      s.sendFiles ? "上传含附件" : "仅上传笔记",
      s.receiveFiles ? "下载含附件" : "仅下载笔记",
      s.confirmNew ? "新文件上传前确认" : "允许自动上传范围内的新文件",
      s.verifyFull ? "核对完整性" : "按本机范围",
      Platform.isMobile ? networkLabels[s.network] : "",
      s.exclude ? "排除：" + s.exclude : "",
    ]
      .filter(Boolean)
      .join(" · ");
  }
  private directions() {
    const actions = this.contentEl.createDiv({ cls: "penvoryn-actions" });
    this.action(
      actions,
      "上传至云端",
      () => this.plan("upload"),
      "upload",
    ).setCta();
    this.action(actions, "下载至本机", () => this.plan("download"), "download");
    this.note("先预览再确认；仅按所选方向传输，不传播删除。");
  }
  private oneWay() {
    this.page("单向传输", () => {
      this.directions();
    });
  }

  private details(p: Plan) {
    this.note(p.index.name + " · " + this.scopeText(p.state));
    this.note("预计 " + summary(p.stats));
    const changes = p.rows.filter(
      (r) => !["equal", "skip", "exclude"].includes(r.kind),
    );
    if (changes.length) {
      const box = this.contentEl.createDiv({ cls: "penvoryn-list" });
      for (const r of changes.slice(0, 100))
        box.createDiv({
          text:
            rowNames[r.kind] +
            " · " +
            r.path +
            (r.detail || r.warning ? " · " + (r.detail ?? r.warning) : ""),
        });
      if (changes.length > 100)
        this.note("仅列前 100 项，共 " + changes.length + " 项。");
    }
    if (p.stats.removed)
      this.note("日常删除会传到另一端，正文至少保护 30 天。", true);
  }
  private async review(s: LocalState, enableUpload = false) {
    const task = s.mode === "sync" ? "sync" : "upload";
    const { plan, store, valid } = await this.c.inspect(
      task,
      this.report,
      this.guard,
    );
    this.page("核对传输范围", () => {
      this.details(
        enableUpload ? { ...plan, state: { ...s, autoUpload: true } } : plan,
      );
      this.note(
        "内容未经插件加密。请勿同时使用其他同步工具。核对本机范围不执行手动传输。",
        true,
      );
      this.row(
        "确认本机范围",
        s.manualResume
          ? "仍需手动继续或结束上次任务。"
          : enableUpload || automated(s)
            ? s.mode === "oneway"
              ? "确认后在前台自动检查。"
              : "关闭控制中心后按自动设置运行。"
            : "本机仅手动执行。",
        enableUpload ? "确认并启用自动上传" : "确认范围",
        async () => {
          valid();
          await this.c.approve(plan, store, enableUpload);
          this.home(
            enableUpload || automated(s)
              ? s.mode === "oneway"
                ? "已确认，将在前台自动检查。"
                : "已确认，关闭控制中心后自动检查。"
              : "范围已确认。",
          );
        },
        true,
      );
    });
  }
  private async perform(
    task: Task,
    plan?: Plan,
    acceptNew = false,
    choices?: Map<string, Choice>,
  ) {
    try {
      const out = await this.c.run(
        task,
        "manual",
        this.report,
        this.guard,
        plan,
        acceptNew,
        choices,
      );
      this.home(out.point ? "已创建整库恢复点。" : "");
    } catch (error) {
      if (!this.stopped && task === "upload" && this.c.s?.pause) {
        this.home();
        return;
      }
      throw error;
    }
  }
  private async plan(task: Task) {
    const { plan: p } = await this.c.inspect(task, this.report, this.guard);
    this.showPlan(p);
  }
  private showPlan(p: Plan, message = "") {
    const task = p.task;
    this.page(actionNames[task] + "差异", () => {
      if (message) this.note(message);
      this.details(p);
      const can = p.stats.up + p.stats.down + p.stats.removed;
      const fresh = p.rows.filter((r) => r.kind === "confirm");
      if (
        task === "upload" &&
        p.state.verifyFull &&
        !p.notesOnly &&
        !p.stats.deferred &&
        p.stats.pending === fresh.length &&
        (can || fresh.length)
      )
        this.note("全部核验后可随本轮建立当日恢复点。");
      if (can)
        this.row(
          "执行安全项目",
          "冲突、暂缓及未批准的新文件会保留。",
          "确认" + actionNames[task],
          () => this.perform(task, p),
          true,
        );
      if (fresh.length) {
        this.row(
          "待确认新文件 " + fresh.length + " 项",
          "连同本轮安全项目，仅批准本次预览。",
          "确认本轮新文件",
          () => this.perform(task, p, true),
          true,
        );
        this.pickPending(p, fresh, "逐项确认");
      }
      const unresolved = p.rows.filter((r) =>
        ["conflict", "held", "check"].includes(r.kind),
      );
      if (unresolved.length) this.pickPending(p, unresolved, "处理差异");
      if (task === "download") {
        const recoverable = p.rows.filter(
          (r) =>
            cloudOnly(r) &&
            canChoose(p, r, {
              decision: "remote",
              version: r.heads[0]!.version,
            }),
        );
        if (recoverable.length)
          this.pickPending(p, recoverable, "选择重新取回");
      }
      if (!can && !p.stats.pending && !p.stats.deferred)
        this.note("按当前方向和范围无需传输。");
    });
  }
  private pickPending(plan: Plan, rows: Row[], label: string) {
    this.row("逐项核对", rows.length + " 项", label, () => {
      this.page("选择文件", () => {
        this.select(
          rows.map((r) => [r.path, r.path + " · " + rowNames[r.kind]]),
          async (path) => {
            const r = rows.find((x) => x.path === path)!;
            this.page("待处理项目", () => {
              this.note(r.path + " · " + rowNames[r.kind], true);
              if (r.detail || r.warning)
                this.note((r.detail ?? r.warning)!, true);
              const run = (choice: Choice) =>
                this.perform(plan.task, plan, false, new Map([[path, choice]]));
              if (canChoose(plan, r, { decision: "local" }))
                this.row(
                  r.input ? "采用本机版本" : "采用本机空目录",
                  r.input
                    ? "发布为新版本，保留云端历史。"
                    : "只上传当前选择的空目录。",
                  "确认上传本机",
                  () => run({ decision: "local" }),
                );
              for (const v of r.heads) {
                const choice: Choice = {
                  decision: "remote",
                  version: v.version,
                };
                if (!canChoose(plan, r, choice)) continue;
                this.row(
                  v.content ? "采用云端版本" : "采用云端删除",
                  timestamp(v.at) +
                    " · " +
                    v.version.slice(0, 8) +
                    " · 当前内容会先保存为受保护版本。",
                  v.content ? "确认取回" : "确认移除",
                  () => run(choice),
                );
              }
              if (r.kind !== "confirm")
                this.row(
                  "同时保留",
                  "保持待处理，可在版本历史对照后手动合并。",
                  "查看版本",
                  () => this.fileMenu(path),
                );
            });
          },
          "核对选择",
        );
      });
    });
  }

  private history() {
    this.page("历史与恢复", () => {
      this.row("本机历史", "受保护版本不会被普通清理移除。", "查看本机", () =>
        this.localHistory(),
      );
      const s = this.c.s;
      if (s && !s.old) {
        this.row(
          "云端版本",
          "包含已删除、已移动和当前文件。",
          "查看文件",
          async () => {
            const { idx } = await this.remote();
            this.page("云端版本", () => {
              const all = [...idx.history.keys()].filter((path) =>
                idx.history.get(path)!.some((v) => v.content && !v.directory),
              );
              const deleted = all.filter((p) =>
                idx.heads.get(p)?.every((v) => !v.content),
              );
              if (deleted.length)
                this.row(
                  "已删除文件",
                  deleted.length + " 项",
                  "筛选已删除",
                  () => {
                    this.page("已删除文件", () => {
                      this.paths(deleted, (p) => this.fileMenu(p));
                    });
                  },
                );
              this.paths(all, (p) => this.fileMenu(p));
            });
          },
        );
        this.row(
          "整库恢复点",
          "最近 10 个有效点。整库恢复在电脑独立目录中进行。",
          "查看恢复点",
          () => this.points(),
        );
        this.row("存储空间", "检查引用、待核验数据以及空间。", "检查空间", () =>
          this.storage(),
        );
      }
      if (this.account?.load())
        this.row(
          "找回其他资料",
          "只读查找其他远程库、独立恢复点或旧版资料。",
          "选择来源",
          () => this.otherSources(s),
        );
    });
  }
  private async otherSources(s?: LocalState) {
    const d = await this.c.drive(this.guard);
    const detected = await Promise.allSettled([
      d.sources(),
      d.archiveSources(),
    ]);
    const known = detected.some(
      (x) => x.status === "fulfilled" && x.value.length > 0,
    );
    this.guard();
    this.page("找回其他资料", () => {
      if (Platform.isDesktopApp)
        this.row(
          "独立找回",
          "只读检查恢复点，无需原设备、本机基线或当前工作索引。",
          "按远程库找回",
          async () => {
            const network = networkSession(s?.network);
            const guard = () => {
              this.guard();
              network.check();
            };
            this.report("正在查找恢复点");
            const d = await this.c.drive(guard);
            const ids = await d.remotes();
            const options: { id: string; name: string }[] = [];
            let failed = 0;
            for (const id of ids) {
              try {
                const latest = (await checkpoints(d.store(id), { vault: id }))
                  .active[0];
                if (latest)
                  options.push({
                    id,
                    name:
                      latest.name ?? (s?.id === id ? s.name : "未命名恢复点"),
                  });
              } catch {
                guard();
                failed++;
              }
            }
            guard();
            this.page("选择恢复来源", () => {
              this.note(
                "核对名称与短编号。不会更改绑定，只另存至独立目录。名称取自最近的恢复点。",
              );
              if (failed)
                this.note(failed + " 个库的恢复点未能核对，请稍后重试。", true);
              this.select(
                vaultOptions(options, ids).map(([id, name]) => [
                  id,
                  name.startsWith(id.slice(0, 8))
                    ? name
                    : name + " · " + id.slice(0, 8),
                ]),
                async (id) => {
                  const store = d.store(id),
                    idx = { vault: id };
                  this.report("正在读取恢复点");
                  const list = await checkpoints(store, idx);
                  guard();
                  this.page("只读恢复点", () => {
                    this.note("有效恢复点 " + list.active.length + " / 10");
                    for (const p of list.active)
                      this.row(
                        timestamp(p.at),
                        p.total + " 个文件 · " + formatBytes(p.bytes),
                        "查看",
                        () => this.pointView(store, idx, p, guard, false, true),
                      );
                  });
                },
                "读取恢复点",
              );
            });
          },
        );
      if (detected.some((x) => x.status === "rejected"))
        this.note("部分旧区暂时无法读取。", true);
      else if (!Platform.isDesktopApp && !known)
        this.note("未发现旧版资料；整库恢复请在电脑进行。");
      if (known)
        this.row(
          "旧版资料",
          "保留旧区原件，不自动转换或合并。",
          "检查旧版",
          () => this.legacyMenu(),
        );
    });
  }
  private paths(
    items: string[],
    fn: (path: string) => Promise<void>,
    start = 0,
    query = "",
  ) {
    const filter = this.text("搜索文件或目录", query);
    const hits = items
      .filter((x) => x.toLowerCase().includes(query.toLowerCase()))
      .sort();
    const draw = (offset: number) => {
      const search = filter.value.trim();
      this.page(
        "选择文件",
        () => {
          this.paths(items, fn, offset, search);
        },
        "replace",
      );
    };
    this.row("共 " + hits.length + " 项", "", "筛选", () => draw(0));
    if (start) this.row("", "", "上一页", () => draw(start - 100));
    if (start + 100 < hits.length)
      this.row("", "", "下一页", () => draw(start + 100));
    this.select(
      hits.slice(start, start + 100).map((x) => [x, x]),
      fn,
      "查看",
    );
  }
  private async localHistory(refresh = false) {
    const v = this.app.vault,
      items = await entries(v);
    const large = await this.c.local(this.report, this.guard).largeEntries();
    const pending = await staging(v);
    const old = await legacy(v, false),
      hidden = await legacy(v, true);
    this.page(
      "本机历史",
      () => {
        if (pending.count)
          this.note(
            "未结束的暂存 " +
              pending.count +
              " 项 · " +
              formatBytes(pending.bytes) +
              "。请先重试原任务；来源已变化时，保留并核对 .bvs-history-v1 中的暂存内容。",
            true,
          );
        this.note(
          "普通 " +
            items.filter((x) => !x.protected).length +
            " · 受保护 " +
            (items.filter((x) => x.protected).length + large.length),
        );
        if (items.length || large.length)
          this.row(
            "历史版本",
            "也可在文件菜单直接查看。",
            "查找文件",
            async () => {
              const names = new Set(large.map((x) => x.path));
              for (const e of items) {
                this.guard();
                names.add((await readHistory(v, e)).path);
              }
              this.page("本机版本", () => {
                this.paths([...names], (path) => this.fileMenu(path));
              });
            },
          );
        const limits = policy(this.app);
        this.row(
          "保留策略",
          "笔记 " +
            limits.days +
            " 天 · 附件 " +
            limits.attachmentDays +
            " 天 · 每文件 " +
            limits.count +
            " 份",
          "调整",
          () => {
            this.page("普通历史与保护空间", () => {
              const fields = [
                ["days", "笔记保留天数"],
                ["attachmentDays", "附件保留天数"],
                ["count", "每文件普通历史数量"],
                ["mib", "普通历史容量 MiB"],
                ["protectedMiB", "保护容量 MiB"],
              ] as const;
              const edit = fields.map(([key, label]) => ({
                key,
                input: this.text(label, String(limits[key])),
              }));
              this.watchInput(...edit.map((x) => x.input));
              this.note(
                "仅调整本机。调低后，下一次整理可能移除过期的普通版本。",
                true,
              );
              this.row("受保护副本不自动过期", "", "确认保留策略", () => {
                for (const { key, input } of edit)
                  limits[key] = Number(input.value);
                savePolicy(this.app, limits);
                this.home("本机历史策略已保存。");
              });
            });
          },
        );
        const stale = expired(items, limits);
        if (stale.length)
          this.row("可清理普通历史", stale.length + " 项", "预览清理", () => {
            this.page("确认清理普通历史", () => {
              this.note(
                stale.length +
                  " 项 · " +
                  formatBytes(stale.reduce((x, e) => x + e.bytes, 0)) +
                  "，仅清理过期的普通历史，不能撤销。",
                true,
              );
              this.row("不删除当前笔记或保护版本", "", "确认清理", async () => {
                ensure(
                  JSON.stringify(policy(this.app)) === JSON.stringify(limits),
                );
                const n = await cleanup(v, limits, this.report, stale);
                this.home("已清理普通版本 " + n + " 项。");
              });
            });
          });
        if (old.length)
          this.row(
            "收纳旧目录",
            "移动 " +
              old.length +
              " 个旧版历史或恢复目录到隐藏区，原链接可能失效。",
            "确认收纳",
            async () => {
              await collectLegacy(v, old, this.report);
              await this.localHistory(true);
            },
          );
        if (hidden.length)
          this.row("曾收纳的旧目录", "需要时可单独取出。", "选择目录", () => {
            this.page("选择取出", () => {
              this.select(
                hidden.map((x) => [x, x]),
                async (p) => {
                  await relocate(v, p, false);
                  this.home("已取出 " + p);
                },
                "确认取出",
              );
            });
          });
      },
      refresh ? "reset" : "child",
    );
  }
  private async fileMenu(path: string, refresh = false) {
    const v = this.app.vault,
      local = this.c.local(this.report, this.guard);
    const items = await localVersions(v, path),
      large = (await local.largeEntries()).filter((x) => x.path === path);
    this.page(
      "版本历史",
      () => {
        this.note(path);
        if (items.length)
          this.row("本机历史", items.length + " 个版本", "查看本机版本", () => {
            this.page("本机版本", () => {
              this.select(
                items.map((e) => [
                  e.file,
                  timestamp(e.time) +
                    " · " +
                    (e.protected ? "保护" : "普通") +
                    " · 记录 " +
                    formatBytes(e.bytes),
                ]),
                async (key) => {
                  const e = items.find((x) => x.file === key)!;
                  const old = await readHistory(v, e);
                  ensure(old.path === path);
                  await this.compareFile(
                    {
                      path,
                      size: old.data.byteLength,
                      hash: await digest(old.data),
                      read: () => split(old.data),
                    },
                    this.guard,
                    e,
                  );
                },
                "对照",
              );
            });
          });
        for (const e of large)
          this.row(
            "大文件保护版本",
            timestamp(e.time) + " · " + formatBytes(e.size),
            "查看",
            async () => {
              const file = await local.largeData(e.file, e.size, e.hash);
              await this.compareFile({ ...file, path }, this.guard);
            },
          );
        if (this.c.s && !this.c.s.old)
          this.row(
            "云端历史",
            "可以找回旧版本或已删除文件。",
            "查看云端版本",
            async () => {
              const { idx, store, guard, notes } = await this.remote();
              const versions =
                idx.history
                  .get(path)
                  ?.filter((v) => v.content && !v.directory)
                  .reverse() ?? [];
              this.page("云端版本", () => {
                this.note(path);
                this.select(
                  versions.map((v) => [
                    v.version,
                    timestamp(v.at) +
                      " · " +
                      formatBytes(v.content!.size) +
                      " · " +
                      v.version.slice(0, 8),
                  ]),
                  async (id) => {
                    ensure(
                      !notes || /\.md$/i.test(path),
                      "当前网络仅允许笔记。",
                    );
                    const version = idx.versions.get(id)!;
                    const file = version.content!;
                    await this.compareFile(
                      { path, ...file, read: () => receive(store, file) },
                      guard,
                      undefined,
                      async () => consistent(store, idx),
                    );
                  },
                  "对照",
                );
              });
            },
          );
      },
      refresh ? "reset" : "child",
    );
  }

  private async compareFile(
    source: Source,
    guard: () => void,
    entry?: Entry,
    verify?: () => Promise<void>,
  ) {
    const { path, hash, size } = source;
    ensure(hash);
    const v = this.app.vault,
      f = v.getFileByPath(path),
      local = this.c.local(this.report, guard);
    ensure(local.supports(size), "本机暂不支持，请在电脑取回。");
    const expected = f ? await compute(await local.checkedInput(f)) : undefined;
    let selectedText: string | undefined, currentText: string | undefined;

    if (/\.md$/i.test(path) && size <= memoryLimit) {
      const data = await collect(source.read(), size, memoryLimit);
      ensure((await digest(data)) === hash);
      selectedText = new TextDecoder().decode(data).slice(0, 32000);
      if (f && f.stat.size <= memoryLimit)
        currentText = (await v.read(f)).slice(0, 32000);
    }
    this.page("版本对照", () => {
      this.note(
        path +
          " · 正文 " +
          formatBytes(size) +
          " · " +
          (expected === hash
            ? "与当前一致"
            : f
              ? "与当前不同"
              : "原路径不存在"),
      );
      if (selectedText !== undefined) {
        this.note("所选版本");
        this.contentEl.createEl("pre", {
          cls: "penvoryn-list",
          text: selectedText,
        });
        if (currentText !== undefined) {
          this.note("当前文件");
          this.contentEl.createEl("pre", {
            cls: "penvoryn-list",
            text: currentText,
          });
        }
      }
      if (expected !== hash) {
        this.row(
          "恢复到原路径",
          "先保护当前版本。恢复稿不会自动回传。",
          "核对恢复",
          () => {
            this.page("确认恢复", () => {
              this.note(
                path + " · " + (f ? "将替换现有文件" : "将重新创建文件"),
                true,
              );
              this.row(
                "仅修改本机",
                "",
                "确认恢复此版本",
                async () => {
                  guard();
                  await this.c.restoreFile(
                    path,
                    f ?? undefined,
                    expected,
                    { size, hash },
                    source.read(),
                    this.report,
                    guard,
                    verify,
                  );
                  this.home("已恢复本机版本，需明确选择发布后才会更新云端。");
                },
                true,
              );
            });
          },
        );
      }
      if (entry && !entry.protected)
        this.row(
          "移除本机普通历史",
          "不动当前文件或云端版本。",
          "删除版本",
          () => {
            this.page("确认删除版本", () => {
              this.row(
                path,
                "仅此普通版本，不能撤销。",
                "确认删除",
                async () => {
                  await removeOrdinary(v, entry, path, this.report);
                  await this.fileMenu(path, true);
                },
              );
            });
          },
        );
    });
  }
  private async points() {
    const { idx, store, guard, notes } = await this.remote(),
      s = this.c.state();
    const list = await checkpoints(store, idx, this.c.ledger.checkpoints);
    guard();
    s.lastPoint = list.active[0]?.at;
    this.c.settings.save(s);
    this.page("整库恢复点", () => {
      this.note(
        "有效恢复点 " + list.active.length + " / 10 · 相同内容不重复创建。",
      );
      if (Platform.isDesktopApp && s.verifyFull && s.ready && unlocked(s))
        this.row(
          "手动建立恢复点",
          "按当前远程库完整版本核验，不替换原库。",
          "核验并建立",
          async () => {
            const p = await this.c.makePoint(store, idx, this.report, guard);
            this.home(p ? "已建立完整恢复点。" : "内容未变化，未新增。");
          },
        );
      for (const p of list.active)
        this.row(
          timestamp(p.at),
          p.total +
            " 个文件 · " +
            formatBytes(p.bytes) +
            (p.automatic ? " · 自动" : " · 手动"),
          "查看",
          () => this.pointView(store, idx, p, guard, notes),
        );
    });
  }
  private async pointView(
    store: Store,
    idx: Catalog,
    p: Point,
    guard: () => void,
    notes: boolean,
    standalone = false,
  ) {
    const files = await pointFiles(store, idx, p);
    this.page("恢复点详情", () => {
      this.note(
        timestamp(p.at) +
          " · " +
          p.total +
          " 个文件 · " +
          formatBytes(p.bytes) +
          " · 自动排除及规则排除 " +
          p.excluded +
          " 项",
      );
      if (p.exclude)
        this.note("旧恢复点曾记录排除路径，已隐藏。新恢复点不记录排除路径。");
      const local = this.c.local(this.report, guard);
      if (Platform.isDesktopApp && local.stream) {
        this.row(
          "恢复整个知识库",
          "仅写入独立隐藏目录，已有同一恢复目录时逐项核验。",
          "确认恢复整库",
          async () => {
            guard();
            const dest = await restore(local, store, idx, p);
            this.home(
              "已恢复到库下独立目录 " + dest + "。在文件管理器中显示隐藏项。",
            );
          },
        );
        this.row("部分文件、附件或文件夹", "另存至独立目录。", "选择部分", () =>
          this.pickFiles(
            files.map((v) => ({ path: v.path, size: v.content!.size })),
            guard,
            async (selected) => {
              this.page("确认恢复所选", () => {
                this.row(
                  selected.size + " 项",
                  "不覆盖当前库。",
                  "确认另存",
                  async () => {
                    guard();
                    const dest = await restore(local, store, idx, p, selected);
                    this.home("已另存到 " + dest);
                  },
                );
              });
            },
          ),
        );
      } else
        this.note("此设备仅支持单文件查看和取回，整库或目录请在电脑恢复。");
      if (standalone) {
        return;
      }
      const rows = files.filter((x) => !x.directory);
      this.row("单个文件", "取回旧版本前可先对照。", "选择文件", () => {
        this.page("查找文件", () => {
          const byPath = new Map(rows.map((x) => [x.path, x]));
          this.paths([...byPath.keys()], async (path) => {
            ensure(!notes || /\.md$/i.test(path), "仅笔记网络下无法取回附件。");
            guard();
            const f = byPath.get(path)!.content!;
            await this.compareFile(
              { ...f, path, read: () => receive(store, f) },
              guard,
            );
          });
        });
      });
    });
  }

  private async storage() {
    this.report("检查云端存储空间");
    const { idx, store } = await this.remote(),
      s = this.c.state();
    const x = await space(store, idx, policy(this.app), this.c.ledger);
    this.page("存储空间", () => {
      this.note(
        "网盘可用 " +
          formatBytes(x.available) +
          " · 当前逻辑大小 " +
          formatBytes(x.logical),
      );
      this.note(
        "当前对象 " +
          formatBytes(x.current) +
          " · 历史额外 " +
          formatBytes(x.retained) +
          " · 索引与清单 " +
          formatBytes(x.metadata),
      );
      this.note(
        "未关联 " +
          x.orphanCount +
          " 项 · " +
          formatBytes(x.unfinished) +
          " · 超过保留期 " +
          x.expiredCount +
          " 项 · " +
          formatBytes(x.extra) +
          " · 可用恢复点 " +
          x.points +
          " / 10",
      );
      if (x.retiredPoints)
        this.note(
          "另有 " +
            x.retiredPoints +
            " 份历史清单，专用索引占 " +
            formatBytes(x.retiredMetadata) +
            "（已计入上方索引与清单）。" +
            (x.pointBlocked
              ? "已达维护保护线，暂停新增恢复点，不影响找回已有版本。"
              : ""),
          x.pointBlocked,
        );
      this.note(
        "以上为目录统计，不是实际计费。未关联不代表已过期，归属不明的暂不删除。只清理经核验已过期且不再被引用的内容。",
      );
      if (s.mode === "oneway" && s.ready && unlocked(s))
        this.row(
          "本机以外的资料",
          "可批量选择保留或明确移除。本机缺少文件不会自动联删。",
          "查看云端保留",
          async () => {
            const { plan } = await this.c.inspect(
              "upload",
              this.report,
              this.guard,
            );
            const rows = plan.rows.filter(cloudOnly);
            this.page("云端保留", () => {
              this.note(
                "仅列本机参与范围内未持有的文件。未决定的也会保留，不随上传移除。",
              );
              const removable = new Set(
                rows
                  .filter((r) => canChoose(plan, r, { decision: "remove" }))
                  .map((r) => r.path),
              );
              this.note(
                "与本机已持有版本相同 " +
                  removable.size +
                  " 项。未持有、已有更新或不在上传范围内的文件不可移除。",
              );
              const sizes = new Map(
                rows.map((r) => [r.path, r.heads[0]!.content!.size]),
              );
              for (const saved of [false, true]) {
                const items = rows
                  .filter(
                    (r) =>
                      this.c.ledger.kept.has(r.heads[0]!.version) === saved,
                  )
                  .map((r) => ({ path: r.path, size: sizes.get(r.path)! }));
                const title = saved ? "已决定保留" : "尚未决定";
                const total =
                  title +
                  " " +
                  items.length +
                  " 个 · " +
                  formatBytes(items.reduce((n, x) => n + x.size, 0));
                if (!items.length) {
                  this.note(total);
                  continue;
                }
                this.row(
                  total,
                  "逻辑大小，不等于可释放的网盘空间。",
                  saved ? "管理已保留" : "选择文件",
                  () =>
                    this.pickFiles(
                      items,
                      this.guard,
                      (paths) => {
                        this.page("核对所选云端版本", () => {
                          const label =
                            paths.size +
                            " 个文件 · " +
                            formatBytes(
                              [...paths].reduce((n, x) => n + sizes.get(x)!, 0),
                            );
                          this.note(label);
                          const box = this.contentEl.createDiv({
                            cls: "penvoryn-list",
                          });
                          for (const path of [...paths].slice(0, 100))
                            box.createDiv({ text: path });
                          if (paths.size > 100) this.note("仅列前 100 项。");
                          this.row(
                            "本机记录",
                            "仅针对这一版云端内容，不下载、不改变云端正文。",
                            saved ? "撤销保留标记" : "保留云端",
                            async () => {
                              await this.c.keepRemote(
                                plan,
                                paths,
                                !saved,
                                this.report,
                                this.guard,
                              );
                              this.home(
                                saved
                                  ? "已撤销标记，云端内容仍保留。"
                                  : "已记录保留，未更改任何云端文件。",
                              );
                            },
                          );
                          if (
                            !saved &&
                            [...paths].every((path) => removable.has(path))
                          )
                            this.row(
                              "移除云端当前版本",
                              "这会影响同步设备，旧恢复点不变。",
                              "核对移除",
                              () => {
                                this.page("确认移除云端当前版本", () => {
                                  this.note(
                                    "仅移除刚才选定的版本，会影响同步设备。正文至少保护 30 天。",
                                    true,
                                  );
                                  this.row(
                                    label,
                                    "不处理其他文件。",
                                    "确认移除",
                                    () =>
                                      this.perform(
                                        "upload",
                                        plan,
                                        false,
                                        new Map(
                                          [...paths].map((path) => [
                                            path,
                                            { decision: "remove" },
                                          ]),
                                        ),
                                      ),
                                  );
                                });
                              },
                            );
                        });
                      },
                      title,
                    ),
                );
              }
            });
          },
        );
    });
  }
  private async legacyMenu() {
    const net = networkSession(this.c.s?.network);
    const guard = () => {
      this.guard();
      net.check();
    };
    const d = await this.c.drive(guard);
    const sources = await d.sources(),
      archives = await d.archiveSources();
    const old = this.c.s?.old;
    for (const ids of [sources, archives])
      ids.sort((a, b) => Number(b === old?.id) - Number(a === old?.id));
    const opts: { id: string; name: string }[] = [];
    let failed = 0;
    for (const id of sources) {
      try {
        opts.push({ id, name: await d.identity(id) });
      } catch {
        guard();
        failed++;
      }
    }
    this.page("旧版资料 · 只读", () => {
      this.note(
        "旧同步库 " +
          sources.length +
          " · 旧存档库 " +
          archives.length +
          "。不根据名称配对，旧设备不会写进新库。",
      );
      if (failed)
        this.note(failed + " 份旧同步库未能核对，仍可查看其他来源。", true);
      const can = !this.c.s || this.c.s.old;
      if (opts.length)
        this.row(
          "旧同步库",
          "读取当前版本、已删除及历史。",
          "选择同步库",
          () => {
            this.page("旧同步库", () => {
              this.select(
                vaultOptions(opts, sources),
                async (id) => {
                  const sync = await oldSync(d, id, this.report);
                  guard();
                  this.page(sync.name, () => {
                    this.row(
                      "原有历史",
                      "读取仍保留的旧正文，不改旧记录。",
                      "查看旧文件",
                      () => {
                        this.page("旧文件", () => {
                          this.paths([...sync.history.keys()], async (path) => {
                            const items = sync.history
                              .get(path)!
                              .filter((x) => !x.deleted && !x.removed);
                            this.page(path, () => {
                              this.select(
                                items.map((f) => [
                                  f.revision,
                                  timestamp(f.time) +
                                    " · " +
                                    formatBytes(f.size),
                                ]),
                                async (key) => {
                                  ensure(!net.notesOnly || /\.md$/i.test(path));
                                  guard();
                                  await this.compareFile(
                                    items.find((f) => f.revision === key)!,
                                    guard,
                                  );
                                },
                                "对照",
                              );
                            });
                          });
                        });
                      },
                    );
                    if (can && Platform.isDesktopApp) {
                      this.row(
                        "仅以此库建立候选",
                        "旧历史仍可在这里找回。",
                        "分析迁移",
                        () => this.migration(d, guard, sync),
                      );
                      if (archives.length)
                        this.row(
                          "另选一份存档",
                          "只比较选定的两个来源。",
                          "比较两份资料",
                          () => this.archiveMenu(d, archives, guard, sync),
                        );
                    }
                  });
                },
                "检查",
              );
            });
          },
        );
      if (archives.length)
        this.row(
          "旧独立存档",
          "桌面可恢复到新目录或建立新候选。",
          "选择存档",
          () => this.archiveMenu(d, archives, guard),
        );
    });
  }
  private archiveMenu(
    d: Drive,
    ids: string[],
    guard: () => void,
    sync?: OldSet,
  ) {
    this.page("旧存档库", () => {
      this.select(
        ids.map((id) => [
          id,
          (this.c.s?.old?.source === "archive" && this.c.s.old.id === id
            ? this.c.s.name + " · 本机原存档"
            : "旧存档") +
            " · " +
            id.slice(0, 8) +
            "…" +
            id.slice(-4),
        ]),
        async (id) => {
          const store = await d.archive(id),
            roots = await store.roots();
          const last = this.c.s?.old?.id === id ? this.c.s.old.root : undefined;
          roots.sort((a, b) => Number(b === last) - Number(a === last));
          this.page("选择旧恢复点", () => {
            this.note("时间为网盘记录时间，以实际内容为准。");
            this.select(
              roots.map((k, i) => [
                k,
                (last === k ? "本机上次保存 · " : "") +
                  (store.modified?.(k)
                    ? timestamp(store.modified(k))
                    : "恢复点 " + (i + 1)) +
                  " · " +
                  k.slice(0, 12),
              ]),
              async (root) => {
                const a = await oldArchive(d, id, root, this.report);
                guard();
                this.page("旧存档 · " + root.slice(0, 12), () => {
                  this.note(a.heads.size + " 项。保留原始存档。");
                  if (Platform.isDesktopApp) {
                    const perform = async (selection?: Set<string>) => {
                      guard();
                      const dest = await restoreDesktop(
                        this.app.vault,
                        store,
                        id,
                        root,
                        this.report,
                        ARCHIVE_BUDGET,
                        selection,
                        guard,
                        true,
                      );
                      this.home("已恢复至独立目录 " + dest);
                    };
                    this.row("完整旧存档", "写入独立新目录", "确认还原", () =>
                      perform(),
                    );
                    this.row(
                      "部分还原",
                      "选文件、附件或文件夹",
                      "选择范围",
                      () =>
                        this.pickFiles(
                          [...a.heads.values()]
                            .map((xs) => xs[0]!)
                            .filter((x) => !x.directory),
                          guard,
                          async (paths) => {
                            this.page("还原所选旧文件", () => {
                              this.row(
                                paths.size + " 项",
                                "仅独立目录。",
                                "确认还原",
                                () => perform(paths),
                              );
                            });
                          },
                        ),
                    );
                    if (!this.c.s || this.c.s.old)
                      this.row(
                        "选择迁移来源",
                        "预览不改动网盘。",
                        "分析迁移",
                        () => this.migration(d, guard, sync, a),
                      );
                  } else this.note("旧版整库存档请在电脑取回。");
                });
              },
              "读取旧清单",
            );
          });
        },
        "查看恢复点",
      );
    });
  }

  private migration(
    d: Drive,
    guard: () => void,
    sync?: OldSet,
    archive?: OldSet,
  ) {
    const rows = compare(sync, archive);
    const choice = new Map<string, string>();
    const labels = {
      same: "相同",
      onlySync: "仅旧同步",
      onlyArchive: "仅旧存档",
      different: "内容不同",
      deleted: "旧删除",
      conflict: "旧冲突",
    };
    const defaultName = sync?.name ?? this.app.vault.getName();
    let newName = defaultName;
    this.page("旧数据迁移核对", () => {
      this.note(
        Object.entries(labels)
          .map(
            ([k, v]) =>
              v + " " + [...rows.values()].filter((r) => r.kind === k).length,
          )
          .join(" · "),
      );
      this.note(
        "本机未入云文件在首次范围核对时另列核对，不计入旧来源。旧库、旧历史均保留；不自动上传本机文件。",
      );
      if (sync && archive) {
        this.row("分别保留", "仅使用旧同步库作为新库来源", "选同步库", () =>
          this.migration(d, guard, sync),
        );
        this.row("分别保留", "仅使用旧存档作为新库来源", "选存档", () =>
          this.migration(d, guard, undefined, archive),
        );
      }
      const list = this.contentEl.createDiv({ cls: "penvoryn-list" });
      for (const [path, r] of [...rows].slice(0, 100))
        list.createDiv({ text: labels[r.kind] + " · " + path });
      const conflicts = [...rows].filter(
        ([, r]) =>
          r.kind === "different" ||
          r.kind === "conflict" ||
          (r.kind === "deleted" && r.archive),
      );
      for (const [path] of conflicts) {
        const files = [
          ...(sync?.heads.get(path) ?? []),
          ...(archive?.heads.get(path) ?? []),
        ];
        new Setting(this.contentEl).setName(path).addDropdown((drop) => {
          drop.addOption("", "请选择来源");
          for (const f of files)
            drop.addOption(
              f.revision,
              (f.deleted
                ? "保持已删除"
                : f.time
                  ? "同步库 " + timestamp(f.time)
                  : "存档") +
                " · " +
                f.revision.slice(0, 8),
            );
          drop
            .setValue(choice.get(path) ?? "")
            .onChange((id) => choice.set(path, id));
        });
      }
      const field = this.text("新库名称", newName);
      const changed = () =>
        field.value !== defaultName || [...choice.values()].some(Boolean);
      this.frame!.dirty = changed;
      this.row(
        "候选仅含选定来源的当前文件",
        "不选择则返回，不会写入。",
        "预览候选",
        async () => {
          newName = field.value;
          const selection = selected(
              sync,
              archive,
              choice,
              this.app.vault.configDir,
            ),
            title = nameOf(field.value);
          const bytes = selection.files.reduce((n, f) => n + f.size, 0);
          const room = await d.available();
          guard();
          this.page(
            "确认建立新协议候选",
            () => {
              this.frame!.dirty = () =>
                newName !== defaultName || [...choice.values()].some(Boolean);
              this.note(
                "可用 " +
                  formatBytes(room) +
                  " · 新库正文预计最多增加 " +
                  formatBytes(bytes) +
                  "，另需索引空间。相同数据块可复用，不改动旧区。",
              );
              if (room <= 0) {
                this.note("可用空间不足，保留原资料。", true);

                return;
              }
              this.note(
                title +
                  " · " +
                  selection.files.length +
                  " 项 · " +
                  formatBytes(selection.files.reduce((n, f) => n + f.size, 0)) +
                  "；保留 " +
                  selection.deleted.length +
                  " 个旧删除标记，不恢复已删除正文。",
              );
              this.note(
                "会增加网盘占用，请暂停旧设备，确定已有独立备份。历史仍在旧区。切换后不要用旧插件继续写同一个本机库。",
                true,
              );
              const verify = async () => {
                guard();
                if (sync) await checkSource(d, sync);
                if (archive) await checkSource(d, archive);
                guard();
              };
              this.row(
                "仅写独立候选",
                "完成后还要单独确认绑定。",
                "确认建立候选",
                () => this.candidate(d, selection, title, verify),
                true,
              );
            },
            "review",
          );
        },
      );
    });
  }
  private async candidate(
    d: Drive,
    sel: Selection,
    title: string,
    verify: () => Promise<void>,
  ) {
    await this.c.prepareUpgrade();
    await verify();
    const pending = await prepareDraft(this.app, d, title, sel.stamp, verify);
    const { store } = pending;
    const idx = await migrate(
      store,
      d.id,
      title,
      sel,
      pending.guard("root"),
      this.report,
    );
    pending.verify(idx.ids, "root");
    if (!idx.staged) pending.verify(idx.ids, "activation");
    this.page(
      "候选已核验",
      () => {
        this.note(
          title +
            " · " +
            idx.heads.size +
            " 项。切换后仍需核对范围，不会启动自动任务。",
        );
        this.row("保留原云端数据及回退设置", "", "确认切换", async () => {
          await verify();
          await consistent(store, idx);
          this.guard();
          if (idx.staged) {
            const { next } = await publish(
              store,
              idx,
              d.id,
              [],
              pending.guard("activation"),
              undefined,
              title,
              Date.now(),
              { activate: idx.tips[0]! },
            );
            ensure(!next.staged && next.migration?.candidate === sel.stamp);
          }
          await pending.check();
          await this.c.bind(store.id, title, d.id, this.c.settings.mode);
          pending.finish();
          this.home("迁移已核对，尚未启动传输。");
        });
      },
      "reset",
    );
  }
  private pickFiles(
    items: { path: string; size: number }[],
    guard: () => void,
    confirm: (s: Set<string>) => Promise<void> | void,
    title = "选择部分恢复",
  ) {
    const selected = new Set<string>();
    let query = "";
    let drawn = false;
    const draw = (start = 0) => {
      guard();
      this.page(
        title,
        () => {
          drawn = true;
          this.note(
            "已选 " +
              selected.size +
              " 个文件。筛选不会清空已选项。可搜索路径，或填写以 / 结尾的完整文件夹路径。",
          );
          let value = query;
          new Setting(this.contentEl).setName("筛选路径").addText((t) =>
            t.setValue(query).onChange((v) => {
              value = v;
            }),
          );
          this.row("", "", "筛选", () => {
            query = value.trim();
            draw();
          });
          const folder = query.endsWith("/");
          const filter = query.toLowerCase();
          const hits = query
            ? items.filter((i) =>
                folder
                  ? i.path.startsWith(query)
                  : i.path.toLowerCase().includes(filter),
              )
            : items;
          const page = hits.slice(start, start + 40);
          const checked = () =>
            ensure(query === value.trim(), "请先点击筛选。");
          if (page.length) {
            let item = page[0]!;
            new Setting(this.contentEl)
              .setName(
                "文件 · " +
                  (start + 1) +
                  "–" +
                  (start + page.length) +
                  " / " +
                  hits.length,
              )
              .addDropdown((d) => {
                for (const [index, f] of page.entries())
                  d.addOption(
                    String(index),
                    (selected.has(f.path) ? "✓ " : "") +
                      f.path +
                      " · " +
                      formatBytes(f.size),
                  );
                d.setValue("0").onChange((n) => {
                  item = page[Number(n)]!;
                });
              });
            this.row("", "", "选中此项", () => {
              checked();
              selected.add(item.path);
              draw(start);
            });
            if (folder)
              this.row(query, hits.length + " 个文件", "选中整个文件夹", () => {
                checked();
                for (const f of hits) selected.add(f.path);
                draw(start);
              });
            if (selected.size)
              this.row("", "", "取消选中此项", () => {
                checked();
                selected.delete(item.path);
                draw(start);
              });
            if (start)
              this.row("", "", "上一页", () => {
                checked();
                draw(start - 40);
              });
            if (start + 40 < hits.length)
              this.row("", "", "下一页", () => {
                checked();
                draw(start + 40);
              });
          } else this.note("没有匹配的文件。");
          if (selected.size) {
            this.row(
              "",
              "",
              "预览选中内容",
              () => {
                guard();
                checked();
                return confirm(new Set(selected));
              },
              true,
            );
            this.row("", "", "清空选择", () => {
              selected.clear();
              query = value.trim();
              draw();
            });
          }
        },
        drawn ? "replace" : "child",
      );
    };
    draw();
  }
  private checkNewLogin(renew?: string) {
    this.guard();
    if (renew) {
      ensure(this.c.s?.device === renew && this.account?.load()?.id === renew);
      return;
    }
    ensure(
      !this.c.s && this.account && !this.account.load(),
      "当前连接已变化，请重新核对。",
    );
  }
  private login() {
    this.checkNewLogin();
    this.page("连接百度网盘", () => {
      this.note(
        "请使用你自己的百度网盘应用。凭证保存在本机的 Obsidian 凭证存储中。",
      );
      const guide = this.contentEl.createEl("details", {
        cls: "penvoryn-setup",
      });
      guide.createEl("summary", { text: "这三项在哪里找？" });
      const portal = guide.createEl("a", {
        text: "打开百度网盘开放平台 · 我的应用 ↗",
        href: "https://pan.baidu.com/union/console/applist",
      });
      portal.target = "_blank";
      portal.rel = "noopener noreferrer";
      for (const text of [
        "登录后打开自己的应用详情。没有应用？先按平台要求认证，创建有网盘权限的软件应用。新申请可能需要企业资质。",
        "App Key：复制 AppKey，不是数字 AppID。App Secret：复制同一应用的 SecretKey，不是百度登录密码。",
        "应用根目录：填 /apps/ 加上百度分配的目录名。例如目录名为 DemoNotes，就填 /apps/DemoNotes。保留大小写，不加末尾斜杠或笔记库名。",
        "使用设备码授权：获取短码 → 在百度授权页输入 → 回来点「检查授权」。其他设备用相同应用、目录和百度账号分别授权。",
      ])
        guide.createEl("p", { text });
      const field = (name: string, placeholder: string, secret = false) => {
        const label = this.contentEl.createEl("label", {
          text: name,
          cls: "penvoryn-field",
        });
        const input = label.createEl("input", {
          type: secret ? "password" : "text",
          placeholder,
        });
        input.autocomplete = "off";
        input.spellcheck = false;
        input.autocapitalize = "off";
        return input;
      };
      const key = field("App Key", "应用的 App Key"),
        secret = field("App Secret", "请勿发送给他人", true),
        root = field("应用根目录", "/apps/实际目录名");
      this.watchInput(key, secret, root);
      this.note(
        "仅用于独立测试库。请勿分享密钥或授权码，只在百度官方页面输入短码。",
        true,
      );
      this.row(
        "设备码授权",
        "获取授权码即开始联网。",
        "获取授权码",
        async () => {
          const config = {
            key: key.value.trim(),
            secret: secret.value.trim(),
            root: root.value.trim(),
          };
          this.checkNewLogin();
          const pending = await this.account!.begin(config);
          this.guard();
          secret.value = "";
          this.authorize(config, pending);
        },
        true,
      );
    });
  }
  private authorize(
    config: Config,
    p: Awaited<ReturnType<Account["begin"]>>,
    renew?: string,
  ) {
    this.page("在百度完成授权", () => {
      this.note("点击短码旁的图标复制，粘贴到百度授权页。授权后回到这里检查。");
      const row = this.contentEl.createDiv({ cls: "penvoryn-code-row" });
      row.createEl("code", { text: p.user, cls: "penvoryn-code" });
      const copy = row.createEl("button", {
        type: "button",
        cls: "clickable-icon penvoryn-copy-code",
        attr: { "aria-label": "复制授权码" },
      });
      setIcon(copy, "copy");
      setTooltip(copy, "复制授权码");
      const status = row.createDiv({
        cls: "penvoryn-note penvoryn-copy-status",
      });
      status.setAttribute("role", "status");
      const page = this.result;
      const current = () => !this.stopped && this.result === page;
      copy.onclick = async () => {
        if (!current() || this.busy || copy.disabled) return;
        this.cancelCopyFeedback?.();
        try {
          this.guard();
          this.checkNewLogin(renew);
        } catch {
          status.setText("连接已变化，请重新打开控制中心。");
          return;
        }
        if (Date.now() >= p.until) {
          status.setText("授权码已过期，请重新获取。");
          return;
        }
        copy.disabled = true;
        status.setText("");
        try {
          // Keep the write inside the click gesture, before any asynchronous work.
          await copy.win.navigator.clipboard.writeText(p.user);
          if (!current()) return;
          setIcon(copy, "check");
          status.setAttribute("data-copied", "true");
          status.setText("已复制授权码。");
          const reset = () => {
            this.cancelCopyFeedback = undefined;
            if (!current()) return;
            setIcon(copy, "copy");
            status.setText("");
            status.setAttribute("data-copied", "false");
          };
          const timer = copy.win.setTimeout(reset, 1600);
          this.cancelCopyFeedback = () => {
            copy.win.clearTimeout(timer);
            reset();
          };
        } catch {
          if (current()) status.setText("复制失败，请手动选取授权码。");
        } finally {
          if (current()) copy.disabled = false;
        }
      };
      const link = this.contentEl.createEl("a", {
        text: "打开百度授权页 ↗",
        href: p.url,
      });
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      this.row(
        "已在百度授权？",
        "有效至 " + new Date(p.until).toLocaleTimeString(),
        "检查授权",
        async () => {
          this.checkNewLogin(renew);
          const name = await this.account!.finish(config, p, renew);
          this.home("已连接 " + name);
        },
        true,
      );
    });
  }
  private watchInput(...inputs: HTMLInputElement[]) {
    const values = inputs.map((x) => x.value);
    this.frame!.dirty = () => inputs.some((x, i) => x.value !== values[i]);
  }
  private select(
    options: [string, string][],
    fn: (value: string) => Promise<void>,
    label: string,
  ) {
    if (!options.length) {
      this.note("没有可选择的项目。");

      return;
    }
    const frame = this.frame!;
    let value = frame.selected ?? options[0]![0];
    new Setting(this.contentEl).setName("选择").addDropdown((d) => {
      for (const [v, s] of options) d.addOption(v, s);
      d.setValue(value).onChange((v) => {
        if (frame === this.frame) frame.selected = value = v;
      });
    });
    this.row("", "", label, () => fn(value), true);
  }
}
