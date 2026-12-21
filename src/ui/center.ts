import {
  App,
  Modal,
  Platform,
  Setting,
  requestUrl,
  setIcon,
  setTooltip,
} from "obsidian";
import { brand, checkExclusive, instanceKey } from "../identity";
import {
  networkLabels,
  networkScope,
  networkSession,
  type NetworkMode,
} from "../mobile-network";
import { grace, usage, full } from "../residue";
import { keepImageTab } from "../obsidian/image-preview";
import { exclusions, pinConfig } from "../obsidian/vault-preview";
import {
  archivePreview,
  restoreDesktop,
  recoveryDirectory,
} from "../obsidian/desktop-archive";
import { checkTree, version, ordered, publish, uploadReview } from "../upload";
import { rotationLog } from "../obsidian/rotation-log";
import { ARCHIVE_BUDGET, archiveItems, type ArchiveStore } from "../archive";
import {
  Account,
  ApiError,
  Http,
  type Config,
  type ReadSlots,
} from "../baidu/auth";
import {
  Drive,
  vaultName,
  vaultOptions,
  uploadId,
  ARCHIVE_ROOT_LIMIT,
} from "../baidu/drive";
import { digest, ensure, Failure, MAX, uuid, validId } from "../core";
import {
  cleanup,
  collectLegacy,
  entries,
  expired,
  legacy,
  localVersions,
  removeOrdinary,
  policy,
  readHistory,
  relocate,
  savePolicy,
} from "../history";
import {
  hasBinding,
  loadBinding,
  saveBinding,
  uploadBinding,
  saveUpload,
  type UploadBinding,
  bind,
  scan,
  applyBatches,
  fileVersions,
  readVersion,
  rollback,
  cloudBytes,
  planCloudCleanup,
  planResidue,
  needsDecision,
  unchangedPlan,
  verifyRules,
  type Binding,
} from "../sync";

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
// Cache payloads can be hydrated by a read. Compare the durable IDs instead.
const snapshot = (state?: Binding) =>
  state && JSON.stringify({ ...state, cache: state.cache.map(([id]) => id) });
export class Center extends Modal {
  private stopped = false;
  private cancelCopyFeedback?: () => void;
  private readonly pendingReads = new Set<() => void>();
  // requestUrl has no abort signal. Stop waiting, not the native transport.
  private async waitForRead<T>(request: Promise<T>) {
    let stop!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      stop = () => reject(new Failure("任务已停止。"));
    });
    this.pendingReads.add(stop);
    try {
      return await Promise.race([request, cancelled]);
    } finally {
      this.pendingReads.delete(stop);
    }
  }
  get closing() {
    return this.stopped;
  }
  private busy = false;
  private pending?: HTMLElement;
  private result?: HTMLElement;
  private networkHint?: { el: HTMLElement; issue: string };
  private mobileHint?: {
    el: HTMLElement;
    mode: NetworkMode;
    attachments: boolean;
  };
  refreshNetwork() {
    if (this.mobileHint) {
      const { el, mode, attachments } = this.mobileHint;
      const scope = networkScope(mode);
      el.setText(
        !navigator.onLine
          ? "设备离线。"
          : scope === "blocked"
            ? "未确认 Wi-Fi 连接，已暂停同步。"
            : scope === "notes"
              ? "未确认 Wi-Fi 连接，仅同步 Markdown 笔记。" +
                (attachments ? "附件等待 Wi-Fi。" : "")
              : "已连接 Wi-Fi，按本机同步规则传输。",
      );
    }
    if (!this.networkHint) return;
    const { el, issue } = this.networkHint;
    const offline = !navigator.onLine;
    el.setAttribute(
      "class",
      offline || issue ? "bvs-summary bvs-warning" : "bvs-note",
    );
    el.setText(
      offline
        ? "设备离线。联网后请关闭同步中心，保持 Obsidian 在前台。"
        : issue
          ? "上次自动检查 " + issue + "。关闭同步中心后，将在前台自动重试。"
          : "自动检查条件：联网、关闭同步中心、保持 Obsidian 在前台。",
    );
  }
  private partial = "";
  private checkOnClose = false;
  private account?: Account;
  private instance?: string;
  private checkScope?: () => void;
  private guard = () => ensure(!this.stopped, "任务已停止。");
  private report = (text: string) => {
    this.guard();
    this.checkScope?.();
    if (text && this.pending) this.pending.setText(text);
  };
  constructor(
    app: App,
    private release: (checkOnClose: boolean) => void,
    private initialPath?: string,
    private autoStatus?: (id: string) => { details: string; readIssue: string },
    private slots?: ReadSlots,
  ) {
    super(app);
  }
  private accountFor(
    instance: string,
    guard: () => void,
    beforeRequest?: () => void,
  ) {
    return new Account(
      this.app.secretStorage,
      new Http(
        requestUrl,
        guard,
        (request) => this.waitForRead(request),
        this.slots,
        beforeRequest,
      ),
      instance,
    );
  }
  async onOpen() {
    this.contentEl.addClass("bvs-panel", "bvs-center");
    // Even opening the home page can allocate an instance or read a secret.
    // Recheck on each action as well: the enabled list can change meanwhile.
    try {
      this.checkScope = pinConfig(this.app.vault);
      await checkExclusive(this.app.vault);
      this.checkScope();
    } catch (error) {
      if (this.stopped) return;
      this.page(brand);
      this.note(
        error instanceof Failure
          ? error.message
          : "无法核对插件状态，请重启 Obsidian。",
        true,
      );
      return;
    }
    if (this.stopped) return;
    try {
      if (this.app.secretStorage) {
        let instance: unknown = this.app.loadLocalStorage(instanceKey);
        if (instance === null) {
          if (hasBinding(this.app)) {
            this.page(brand);
            this.note(
              "本库已有绑定，但找不到原授权标识。请核对原设备和本地库，不要重新建库或清除数据。",
              true,
            );
            if (loadBinding(this.app))
              this.row("版本历史", "", "历史管理", () => this.localHistory());
            return;
          }
          instance = uuid();
          this.app.saveLocalStorage(instanceKey, instance);
          ensure(this.app.loadLocalStorage(instanceKey) === instance);
        }
        ensure(validId(instance));
        this.account = this.accountFor(instance, this.guard);
        this.instance = instance;
      }
    } catch {
      this.account = undefined;
    }
    if (this.initialPath) this.fileMenu(this.initialPath);
    else this.home();
  }
  onClose() {
    if (this.stopped) return;
    this.stopped = true;
    this.cancelCopyFeedback?.();
    this.networkHint = undefined;
    this.mobileHint = undefined;
    for (const stop of this.pendingReads) stop();
    this.contentEl.empty();
    this.account = undefined;
    if (!this.busy) this.release(this.checkOnClose);
  }
  private async run(fn: Action) {
    if (this.busy || this.stopped) return;
    this.busy = true;
    this.partial = "";
    const controls = Array.from(
      this.contentEl.querySelectorAll<
        | HTMLButtonElement
        | HTMLInputElement
        | HTMLSelectElement
        | HTMLTextAreaElement
      >("button,input,select,textarea"),
    ).filter((control) => !control.disabled);
    for (const b of controls) b.disabled = true;
    this.result?.empty();
    const status = this.contentEl.createDiv({ cls: "bvs-summary" });
    status.setAttribute("aria-live", "polite");
    this.pending = status.createEl("p", { text: "正在处理…" });
    status.createEl("button", { text: "停止并关闭" }).onclick = () =>
      this.close();
    try {
      this.checkScope?.();
      await checkExclusive(this.app.vault);
      this.guard();
      this.checkScope?.();
      await fn();
    } catch (e) {
      if (!this.stopped) {
        const msg =
          e instanceof Failure
            ? e.message
            : "操作未完成，请检查文件权限、可用空间和网络。";
        if (this.partial)
          this.home(this.partial + " 结果未确认，可能不完整。" + msg, true);
        else {
          this.result?.createEl("p", { text: msg, cls: "bvs-warning" });
          this.contentEl.scrollTop = 0;
        }
      }
    } finally {
      status.remove();
      this.pending = undefined;
      this.busy = false;
      for (const b of controls) b.disabled = false;
      if (this.stopped) this.release(this.checkOnClose);
    }
  }
  private page(title: string) {
    this.guard();
    this.cancelCopyFeedback?.();
    this.networkHint = undefined;
    this.mobileHint = undefined;
    this.setTitle(title);
    this.contentEl.empty();
    this.contentEl.scrollTop = 0;
    this.result = this.contentEl.createDiv();
    this.result.setAttribute("role", "status");
  }
  private note(text: string, warn = false) {
    this.contentEl.createEl("p", {
      text,
      cls: warn ? "bvs-warning" : "bvs-note",
    });
  }
  private row(
    title: string,
    desc: string,
    label: string,
    fn: Action,
    primary = false,
  ) {
    new Setting(this.contentEl)
      .setName(title)
      .setDesc(desc)
      .addButton((b) => {
        b.setButtonText(label).onClick(() => this.run(fn));
        if (primary) b.setCta();
      });
  }
  private back() {
    this.row("", "", "返回首页", () => this.home());
  }
  private home(message = "", warning = false) {
    this.page(brand);
    if (message)
      this.contentEl.createDiv({
        text: message,
        cls: warning ? "bvs-warning" : "bvs-summary",
      });
    const v = this.app.vault;
    this.contentEl.createEl("p", {
      text: v.getName() + (Platform?.isDesktopApp ? "" : " · 文件级增量同步"),
      cls: "bvs-label",
    });
    let session: ReturnType<Account["load"]>;
    let blocked = false;
    try {
      session = this.account?.load();
      if (this.account && !session && hasBinding(this.app)) {
        this.note(
          "原绑定仍在，但未读到对应的授权。请先重启并核对原设备和本地库，不要重新建库或清除数据。",
          true,
        );
        return;
      }
    } catch {
      blocked = true;
    }
    let bound: Binding | undefined;
    let uploading: UploadBinding | undefined;
    if (session) {
      try {
        uploading = uploadBinding(this.app);
        if (uploading) this.uploadMenu(uploading, session.id);
        else bound = this.syncMenu(session.id);
        if (Platform?.isDesktopApp)
          this.row(
            "手动恢复",
            "在这台电脑上查找本账号的上传库和旧存档，无需加入同步。",
            "找回存档",
            () => this.discover(session.id),
          );
      } catch {
        this.note("库的用途记录异常，已停止。请核对本机连接。", true);
      }
    } else if (this.account && !blocked) {
      this.row(
        "连接百度网盘",
        "使用你自己的百度开放平台应用。",
        "开始连接",
        () => this.login(),
        true,
      );
    } else
      this.note(
        blocked
          ? "连接记录损坏，请在管理连接中断开后重新连接。"
          : "凭证存储不可用，请升级 Obsidian。离线功能仍可使用。",
        true,
      );
    this.note(
      uploading
        ? "仅限独立测试库。上传未加密，只读本地资料，不会自动写回。"
        : "仅限独立测试库。同步未加密，会更新同路径文件。请暂停 Obsidian Sync、OneDrive 等其他同步工具。",
      true,
    );
    const retired = bound?.drafts?.filter((d) => d.retired) ?? [];
    if (!uploading)
      this.row(
        "版本历史",
        retired.length
          ? "有中断后作废的上传，最多占用 " +
              formatBytes(usage(retired).bytes) +
              "。可在此核对。"
          : "管理本机副本和过期的云端正文。",
        "历史管理",
        () => this.localHistory(),
      );
    if (session || blocked)
      this.row(
        "百度网盘",
        bound ? "修改库名、切换远程库或断开账号。" : "断开账号。",
        "管理连接",
        () => this.connection(bound),
      );
  }
  private connection(bound?: Binding) {
    this.page("管理连接");
    if (bound?.drafts?.length)
      this.note(
        "解绑或断开会移除本机上传记录，不会清理网盘。建议先在历史管理中核对未提交上传。",
        true,
      );
    if (bound) {
      this.row(bound.name, "远程库编号：" + bound.id, "修改库名", async () => {
        const drive = await this.syncNetwork(bound).connect();
        ensure(drive.id === bound.device, "设备已变化，请核对绑定。");
        const current = await drive.identity(bound.id);
        this.page("修改远程库名称");
        const read = this.nameField(current);
        this.row(
          current,
          "只修改远程名称，不移动文件。其他新版设备下次同步或查看差异时更新。",
          "保存名称",
          async () => {
            const name = read();
            const latest = loadBinding(this.app);
            ensure(
              latest && latest.id === bound.id && latest.device === drive.id,
              "绑定已变化，请重新打开。",
            );
            this.partial = "改名结果请返回管理连接核对。";
            await drive.rename(bound.id, current, name);
            this.guard();
            saveBinding(this.app, { ...latest, name });
            this.home("远程库名称已保存。");
          },
          true,
        );
        this.back();
      });
      this.row("切换远程库", "仅解绑当前库，保留账号连接。", "解除绑定", () => {
        this.page("解除绑定");
        this.row(
          bound.name,
          "关闭自动同步，不删除文件。重新绑定后会重新比对。",
          "确认解绑",
          () => {
            ensure(
              snapshot(loadBinding(this.app)) === snapshot(bound),
              "库的用途已变化，请重新核对。",
            );
            saveBinding(this.app);
            this.home();
          },
        );
        this.back();
      });
    }
    this.row("清除本机连接", "不会删除网盘数据。", "断开", () => {
      this.page("断开百度网盘");
      this.row(
        "清除本机授权和仓库绑定",
        "不会删除远程库。重新授权后可加入原远程库，百度侧授权需另行撤销。",
        "确认断开",
        () => {
          saveBinding(this.app);
          this.account!.clear();
          this.home("已清除本机连接。");
        },
      );
      this.back();
    });
    this.back();
  }
  private fileMenu(path: string) {
    this.page("版本历史");
    this.note(path);
    let bound = false;
    try {
      bound = !!this.account && !!loadBinding(this.app);
    } catch {
      this.note("绑定记录损坏，请在同步中心管理连接。", true);
    }
    if (bound)
      this.row(
        "云端版本",
        "查看当前远程库中这份文件的已提交版本。",
        "查看云端版本",
        async () => {
          const s = loadBinding(this.app);
          ensure(s && this.account, "请先绑定远程库，或查看本机恢复。");
          const network = this.syncNetwork(s);
          ensure(
            !network.notesOnly || /\.md$/i.test(path),
            "请连接 Wi-Fi 后查看附件的云端版本。",
          );
          const drive = await network.connect();
          const channel = await drive.channel(s.id);
          const history = await fileVersions(
            this.app.vault,
            channel,
            s,
            path,
            this.report,
          );
          this.page("云端版本");
          this.note(channel.name + " · " + path);
          this.note("过期的旧正文可在历史管理中预览清理范围。");
          if (!history.versions.length) {
            this.note("此路径没有已提交的文件版本。");
            this.back();
            return;
          }
          this.select(
            history.versions.map((h) => [
              h.id,
              new Date(h.time).toLocaleString() +
                " · " +
                formatBytes(h.size) +
                " · 设备 " +
                h.device.slice(0, 8) +
                " · " +
                h.id.slice(0, 6),
            ]),
            async (id) => {
              network.guard();
              const h = history.versions.find((x) => x.id === id)!;
              await this.previewVersion(
                path,
                "云端 · " +
                  new Date(h.time).toLocaleString() +
                  " · 设备 " +
                  h.device.slice(0, 8),
                await readVersion(channel, h),
                async () => {
                  const now = loadBinding(this.app);
                  ensure(
                    now?.id === s.id && now?.device === s.device,
                    "绑定已改变，请重新打开。",
                  );
                  await history.check();
                },
              );
            },
            "查看",
          );
        },
      );
    this.row(
      "本机恢复",
      "只查看本设备的覆盖前副本，无需联网。",
      "查看本机版本",
      async () => {
        const v = this.app.vault;
        const items = await localVersions(v, path);
        this.page("本机恢复");
        this.note(path);
        if (!items.length) {
          this.note("没有本机历史。");
          this.back();
          return;
        }
        this.select(
          items.map((e) => [
            e.file,
            new Date(e.time).toLocaleString() +
              " · " +
              (e.protected ? "受保护" : "普通") +
              " · 记录占用 " +
              formatBytes(e.bytes),
          ]),
          async (file) => {
            const item = items.find((e) => e.file === file)!;
            const old = await readHistory(v, item);
            ensure(old.path === path);
            await this.previewLocal(item, old);
          },
          "查看",
        );
      },
    );
    this.back();
  }
  private async previewLocal(
    item: import("../history").Entry,
    old: { path: string; data: ArrayBuffer },
  ) {
    const v = this.app.vault;
    await this.previewVersion(
      old.path,
      "本机 · " +
        new Date(item.time).toLocaleString() +
        (item.protected ? " · 受保护" : ""),
      old.data,
      async () => {
        await readHistory(v, item);
      },
    );
    if (!item.protected)
      this.row(
        "删除这个本机版本",
        "不会删除当前文件或云端版本。",
        "删除版本",
        () => {
          this.page("确认删除单个本机版本");
          this.note(
            old.path +
              " · " +
              new Date(item.time).toLocaleString() +
              "。只删除这份普通历史，无法撤销。",
            true,
          );
          this.row("保留其他版本", "", "确认删除", async () => {
            await removeOrdinary(v, item, old.path, this.report);
            this.home("已删除所选本机普通历史。");
          });
          this.row("", "", "取消", () => this.fileMenu(old.path));
        },
      );
  }
  private async previewVersion(
    path: string,
    label: string,
    data: ArrayBuffer,
    verify: () => Promise<void>,
  ) {
    this.checkScope?.();
    const v = this.app.vault;
    const file = v.getFileByPath(path);
    const current =
      file && file.stat.size <= MAX ? await v.readBinary(file) : null;
    const expected = current ? await digest(current) : undefined;
    const targetHash = await digest(data);
    this.checkScope?.();
    const identical = expected === targetHash;
    this.page("版本对照");
    this.note(path + " · " + label + " · 正文 " + formatBytes(data.byteLength));
    if (/\.(md|txt|canvas|json)$/i.test(path)) {
      const show = (title: string, raw: ArrayBuffer) => {
        this.note(title);
        this.contentEl.createEl("pre", {
          cls: "bvs-list",
          text: new TextDecoder().decode(raw),
        });
      };
      show("所选版本", data);
      if (current && !identical) show("当前文件", current);
    } else this.note("二进制附件仅展示大小和内容是否一致。");
    if (identical) this.note("当前内容与此版本一致。");
    else if (!file || current)
      this.row(
        file ? "恢复到原文件" : "恢复到原路径",
        current
          ? "将替换当前内容（" + formatBytes(current.byteLength) + "）。"
          : "原文件缺失，仅在原路径仍为空时创建。",
        "恢复此版本",
        () => {
          this.page("确认恢复到原文件");
          this.note(path + " · " + label);
          this.note(
            (file
              ? "先将当前内容保存在隐藏历史中，再替换此文件。"
              : "将在原路径重新创建文件，不覆盖已有内容。受控上传开启时，已确认删除的文件恢复后需手动确认上传。") +
              "后续同步可能上传恢复结果或提示冲突。",
            true,
          );
          this.row("只恢复这一份文件", "", "确认恢复", async () => {
            await verify();
            this.guard();
            this.checkScope?.();
            ensure(
              (v.getFileByPath(path) ?? null) === (file ?? null),
              "原文件已移动或被替换，请重新查看。",
            );
            const reopen = keepImageTab(this.app, (p) =>
              p === path ? targetHash : undefined,
            );
            await rollback(
              v,
              path,
              expected,
              data,
              this.report,
              policy(this.app),
              verify,
            );
            this.checkOnClose = true;
            await reopen?.(() => this.stopped);
            this.home(
              "已恢复 " +
                path +
                (file ? "。原内容已保存在本机受保护版本中。" : "。"),
            );
          });
          this.row("", "", "取消", () => this.fileMenu(path));
        },
      );
    else this.note("原文件超过大小限制，不能安全替换。");
    this.row("", "", "返回文件历史", () => this.fileMenu(path));
  }
  private cleanupGuard(s: Binding) {
    const network = this.syncNetwork(s);
    ensure(
      !network.notesOnly,
      "核对云端历史可能下载附件，请连接 Wi-Fi 后继续。",
    );
    const session = this.account?.load();
    ensure(session && session.id === s.device, "连接已变化，请重新预览。");
    let expected = snapshot(s);
    const guard = () => {
      network.guard();
      const active = this.account?.load();
      ensure(
        active &&
          active.id === session.id &&
          active.root === session.root &&
          active.owner === session.owner &&
          active.key === session.key &&
          snapshot(loadBinding(this.app)) === expected,
        "连接或同步状态已变化，请重新预览。",
      );
    };
    guard();
    return {
      guard,
      connect: network.connect,
      save: (next: Binding) => {
        guard();
        saveBinding(this.app, next);
        expected = snapshot(next);
      },
    };
  }
  private async cloudHistory(s: Binding) {
    const { guard, connect } = this.cleanupGuard(s);
    const drive = await connect();
    const channel = await drive.channel(s.id);
    const plan = await planCloudCleanup(
      this.app.vault,
      channel,
      s,
      this.report,
    );
    this.page("云端历史清理预览");
    this.note(drive.label + " · " + channel.name);
    this.note(
      "只处理已被替代满 30 天的笔记、满 14 天的附件，至少保留最新两版。跳过冲突、删除、排除及本机未对齐路径。每批最多 20 项。",
    );
    if (!plan.items.length) this.note("没有符合条件的旧正文。");
    else {
      this.note(
        plan.items.length +
          " 项 · 可减少逻辑占用 " +
          formatBytes(plan.items.reduce((n, i) => n + i.bytes, 0)) +
          "。保留版本索引，不删除现用文件。",
      );
      const list = this.contentEl.createDiv({ cls: "bvs-list" });
      for (const i of plan.items)
        list.createDiv({
          text:
            i.path +
            " · " +
            new Date(i.time).toLocaleString() +
            " · " +
            i.id.slice(0, 8) +
            " · " +
            (i.missing ? "正文已缺失，仅补记" : formatBytes(i.bytes)),
        });
      this.note(
        "这会从网盘删除列出的旧正文，所有设备将不能恢复这些版本。请确认其他设备均已更新并完成同步，暂停编辑。",
        true,
      );
      let confirmed = false;
      new Setting(this.contentEl)
        .setName("我已确认所有设备同步完毕并保留所需备份")
        .addToggle((t) =>
          t.setValue(false).onChange((v) => {
            confirmed = v;
          }),
        );
      this.row("仅清理以上旧版，不可撤销", "", "确认清理云端旧版", async () => {
        ensure(confirmed, "请先确认设备状态。");
        guard();
        await connect();
        guard();
        this.partial = "云端历史清理，请重新预览核对剩余项。";
        const count = await plan.execute(confirmed, guard);
        this.home("已处理 " + count + " 项云端旧版本。");
      });
    }
    this.back();
  }
  private async unfinished(s: Binding, offset = 0, now = Date.now()) {
    const { guard, save, connect } = this.cleanupGuard(s);
    const drive = await connect();
    const channel = await drive.channel(s.id);
    const plan = await planResidue(
      this.app.vault,
      channel,
      s,
      this.report,
      now,
      offset,
    );
    this.page("未提交上传");
    this.note(drive.label + " · " + channel.name);
    this.note(
      "仅列出本机换稿或调整计划后满 24 小时、未被任何版本引用的文件。每次最多核对 20 项，不清理目录。",
    );
    if (plan.skipped.length) {
      this.note(
        "本批跳过 " +
          plan.skipped.length +
          " 项：网盘文件编号、大小或内容不匹配。保留文件和本机记录，不参与清理。",
        true,
      );
      const skipped = this.contentEl.createDiv({ cls: "bvs-list" });
      for (const item of plan.skipped)
        skipped.createDiv({ text: item.path + " · " + item.rev.slice(0, 8) });
    }
    if (!plan.items.length) this.note("本批没有可清理的未提交上传。");
    else {
      const bytes = plan.items.reduce((n, i) => n + i.bytes, 0);
      this.note(
        "本批 " +
          plan.items.length +
          " 项 · 已核实正文 " +
          formatBytes(bytes) +
          "。未找到的文件只移除本机记录。",
      );
      const list = this.contentEl.createDiv({ cls: "bvs-list" });
      for (const i of plan.items)
        list.createDiv({
          text:
            i.path +
            " · " +
            new Date(i.time).toLocaleString() +
            " · " +
            i.rev.slice(0, 8) +
            " · " +
            (i.missing ? "未找到" : formatBytes(i.bytes)),
        });
      this.note(
        "未提交稿可能包含未保留的修改。请先核对清单，备份所需内容并暂停其他设备同步。删除后无法通过版本历史恢复。",
        true,
      );
      let confirmed = false;
      new Setting(this.contentEl)
        .setName("已暂停其他设备并备份所需的未提交稿")
        .addToggle((t) =>
          t.setValue(false).onChange((v) => {
            confirmed = v;
          }),
        );
      this.row(
        "仅处理本批可清理项",
        "不删除本机笔记和已提交版本。",
        bytes ? "确认清理未提交上传" : "确认移除失效记录",
        async () => {
          ensure(confirmed, "请先确认备份和设备状态。");
          guard();
          await connect();
          guard();
          this.partial = "未提交上传清理中断，请重新核对剩余项。";
          const n = await plan.execute(confirmed, guard, save);
          this.home(
            "已清理 " +
              n +
              " 个未提交文件，移除 " +
              (plan.items.length - n) +
              " 条失效记录。",
          );
        },
      );
    }
    const next = plan.next;
    if (next !== undefined)
      this.row(
        "继续核对",
        "不清理本批，下一批需要单独确认。",
        "查看下一批",
        () => this.unfinished(s, next, now),
      );
    this.back();
  }
  private async localHistory() {
    const v = this.app.vault;
    const items = await entries(v);
    const p = policy(this.app);
    const old = await legacy(v, false),
      stored = await legacy(v, true);
    this.page("历史管理");
    let bound: Binding | undefined;
    try {
      bound = this.account && loadBinding(this.app);
    } catch {
      this.note("远程库绑定异常，仅管理本机副本。", true);
    }
    if (bound?.drafts?.some((d) => d.retired)) {
      const s = bound;
      const retired = s.drafts!.filter((d) => d.retired);
      const eligible = retired.some((d) => d.retired <= Date.now() - grace);
      const { count, bytes } = usage(retired);
      this.row(
        "未提交上传",
        count +
          " 项，最多 " +
          formatBytes(bytes) +
          "。" +
          (full(retired) ? "已限制新增上传。" : "") +
          (eligible ? "先预览，确认前不删除。" : "作废满 24 小时后才能清理。"),
        "核对未提交上传",
        () => this.unfinished(s),
      );
    }
    if (bound?.ready) {
      const s = bound;
      this.row("云端历史", "只读预览，确认前不会删除。", "查看过期版本", () =>
        this.cloudHistory(s),
      );
    }
    const normal = items.filter((e) => !e.protected);
    const bytes = (list: typeof items) =>
      formatBytes(list.reduce((n, e) => n + e.bytes, 0));
    this.note(
      "普通 " +
        normal.length +
        " 份 · " +
        bytes(normal) +
        " / " +
        p.mib +
        " MiB；受保护 " +
        (items.length - normal.length) +
        " 份 · " +
        bytes(items.filter((e) => e.protected)) +
        " / " +
        p.protectedMiB +
        " MiB。",
    );
    this.note(
      "仅普通历史自动清理。恢复直接写回原路径，原内容在隐藏区受保护。已收纳的旧目录不会自动删除。",
    );
    if (items.length) {
      const browse = async (start: number) => {
        const options: [string, string][] = [];
        const paths = new Map<string, string>();
        const pageSize = 25;
        const page = items.slice(start, start + pageSize);
        for (const e of page) {
          this.guard();
          if (!paths.has(e.group)) {
            try {
              paths.set(e.group, (await readHistory(v, e)).path);
            } catch {
              continue;
            }
          }
          options.push([
            e.file,
            (e.protected ? "保护 · " : "") +
              paths.get(e.group) +
              " · " +
              new Date(e.time).toLocaleString(),
          ]);
        }
        this.page(
          "本地历史 · " +
            (start + 1) +
            "–" +
            (start + page.length) +
            " / " +
            items.length,
        );
        if (options.length !== page.length)
          this.note("部分历史无法读取，已保留原文件。", true);
        if (start > 0)
          this.row("更新的版本", "", "上一页", () => browse(start - pageSize));
        if (start + pageSize < items.length)
          this.row("更早的版本", "", "下一页", () => browse(start + pageSize));
        if (options.length)
          this.select(
            options,
            async (file) => {
              const item = items.find((e) => e.file === file)!;
              await this.previewLocal(item, await readHistory(v, item));
            },
            "查看",
          );
        else this.back();
      };
      this.row("查看和恢复", "按时间选择，预览后恢复到原路径", "浏览", () =>
        browse(0),
      );
    }
    for (const [list, hide] of [
      [old, true],
      [stored, false],
    ] as const) {
      if (!list.length) continue;
      const action = hide ? "整理旧目录" : "移回根目录";
      this.row(
        hide ? "旧版历史和恢复副本" : "已收纳的旧目录或中断副本",
        list.length +
          (hide
            ? " 项，可一次收纳或单独选择"
            : " 项，可按需移回，不参与自动清理"),
        action,
        () => {
          this.page("确认" + action);
          this.note(
            "仅整理确认属于插件的项目。整项移动，不删除内容；路径会变化，原有链接可能失效。",
            true,
          );
          if (hide) {
            this.contentEl.createEl("pre", {
              cls: "bvs-list",
              text: list.join("\n"),
            });
            this.row(
              "收纳以上 " + list.length + " 项",
              "移至隐藏区，之后可在历史管理逐项移回。",
              "确认全部收纳",
              async () => {
                this.partial = "收纳可能部分完成，请返回历史管理核对剩余目录。";
                await collectLegacy(v, list, this.report);
                this.home("已收纳 " + list.length + " 项，未删除内容。");
              },
              true,
            );
          }
          this.select(
            list.map((n) => [n, n]),
            async (n) => {
              await relocate(v, n, hide);
              await this.localHistory();
            },
            hide ? "仅收纳所选项" : "确认移回根目录",
          );
        },
      );
    }
    for (const [k, label] of [
      ["days", "本机笔记与旧版普通历史保留天数"],
      ["attachmentDays", "本机新附件历史保留天数"],
      ["count", "每个文件最多份数"],
      ["mib", "普通历史合计 MiB"],
      ["protectedMiB", "受保护副本合计 MiB"],
      ["cloud", "云端正文写入预算 MiB"],
    ] as const)
      new Setting(this.contentEl).setName(label).addText((t) =>
        t.setValue(String(p[k])).onChange((x) => {
          p[k] = Number(x);
        }),
      );
    this.note(
      "普通历史按期限、份数和容量淘汰。受保护副本不自动清理，空间不足时停止需要保护的操作。云端不自动删除，超预算停止新增正文。",
      true,
    );
    this.row("保存策略", "保存后新策略在后续清理时生效。", "保存", async () => {
      const count = expired(items, p).length;
      this.page("确认保留策略");
      this.note(
        p.days +
          " 天 · 新附件 " +
          p.attachmentDays +
          " 天 · 每路径 " +
          p.count +
          " 份 · 合计 " +
          p.mib +
          " MiB · 受保护 " +
          p.protectedMiB +
          " MiB · 云端 " +
          p.cloud +
          " MiB",
      );
      this.note("当前预计淘汰 " + count + " 份普通历史。", true);
      this.row("仅在此设备生效", "", "确认保存", async () => {
        savePolicy(this.app, p);
        await this.localHistory();
      });
      this.back();
    });
    this.row(
      "按已保存策略清理",
      "仅处理超过限制且校验通过的普通历史",
      "查看清理计划",
      async () => {
        const saved = policy(this.app);
        const list = expired(await entries(v), saved);
        this.page("清理普通历史");
        this.note(
          "预计清理 " + list.length + " 份 · " + bytes(list) + "，不可撤销。",
          true,
        );
        if (list.length)
          this.row("不涉及受保护副本和云端", "", "确认清理", async () => {
            ensure(
              JSON.stringify(policy(this.app)) === JSON.stringify(saved),
              "保留策略已变化，请重新预览。",
            );
            const count = await cleanup(v, saved, this.report, list);
            this.home("已清理 " + count + " 份过期普通历史。");
          });
        this.back();
      },
    );
    this.back();
  }
  private async connect(acc = this.account!, expectedDevice?: string) {
    this.report("正在核对百度账号…");
    return new Drive(acc.http, await acc.connect(expectedDevice));
  }
  private syncNetwork(s: Binding) {
    const network = networkSession(s.network);
    const checkConfig = pinConfig(this.app.vault);
    const guard = () => {
      this.guard();
      checkConfig();
      network.check();
    };
    const connect = async () => {
      guard();
      const drive = await this.connect(
        this.accountFor(this.instance!, this.guard, guard),
        s.device,
      );
      guard();
      return drive;
    };
    return { guard, connect, notesOnly: network.notesOnly };
  }
  private nameField(initial: string) {
    let value = initial;
    new Setting(this.contentEl).setName("远程库名称").addText((t) =>
      t.setValue(initial).onChange((v) => {
        value = v;
      }),
    );
    return () => vaultName(value);
  }
  // The user may leave a setup page open while another window changes the
  // vault purpose. Pin the original connection, not its refreshable tokens.
  private setupGuard(device: string) {
    const instance = this.instance;
    const origin = this.account?.load();
    const vault = this.app.vault;
    const { adapter, configDir } = vault;
    return () => {
      this.guard();
      const session = this.account?.load();
      ensure(
        instance &&
          this.app.loadLocalStorage(instanceKey) === instance &&
          this.app.vault === vault &&
          vault.adapter === adapter &&
          vault.configDir === configDir &&
          origin &&
          session &&
          origin.id === device &&
          session.id === device &&
          session.owner === origin.owner &&
          session.root === origin.root &&
          session.key === origin.key &&
          !loadBinding(this.app) &&
          !uploadBinding(this.app),
        "连接或库的用途已变化，请返回首页重新选择。",
      );
    };
  }
  private async chooseVault(
    drive: Drive,
    ids: string[],
    check: () => void,
    start = 0,
  ) {
    check();
    const page = ids.slice(start, start + 20);
    const items: { id: string; name: string }[] = [];
    for (const id of page) {
      this.report("读取远程库名称 " + (items.length + 1) + "/" + page.length);
      try {
        items.push({ id, name: await drive.identity(id) });
      } catch (e) {
        this.guard();
        if (e instanceof ApiError && e.code !== -9) throw e;
        this.report("跳过无法核对的远程库");
      }
    }
    check();
    this.page("选择远程库");
    if (items.length !== page.length)
      this.note("部分库无法核对，已跳过。请检查网络并返回重试。", true);
    if (start > 0)
      this.row("", "", "上一页", () =>
        this.chooseVault(drive, ids, check, start - 20),
      );
    if (start + page.length < ids.length)
      this.row("", "", "下一页", () =>
        this.chooseVault(drive, ids, check, start + 20),
      );
    const options = vaultOptions(items, ids);
    this.select(
      options,
      async (id) => {
        check();
        const chosen = items.find((i) => i.id === id);
        ensure(chosen);
        const channel = await drive.channel(id);
        ensure(channel.name === chosen.name, "库名已变更，请返回重新选择。");
        await channel.list();
        check();
        this.page("确认加入");
        this.row(
          options.find(([value]) => value === id)![1],
          drive.label + " · 不会立即改动文件。",
          "确认加入",
          async () => {
            check();
            ensure(
              (await drive.identity(id)) === channel.name,
              "库名已变更，请返回重新选择。",
            );
            check();
            saveBinding(this.app, bind(id, drive.id, channel.name));
            this.home("已加入，请查看同步差异。");
          },
          true,
        );
        this.back();
      },
      "核对远程库",
    );
  }
  private syncMenu(device: string) {
    let state: Binding | undefined;
    try {
      state = loadBinding(this.app);
    } catch {
      this.note("绑定损坏，请断开后重新授权。", true);
      return;
    }
    if (state) {
      const s = state;
      this.row(
        s.name,
        (!s.auto ? "手动同步" : s.ready ? "前台自动同步" : "自动同步待确认") +
          " · " +
          (s.last || "尚未同步"),
        "查看同步差异",
        () => this.diff(s),
        true,
      );
      const status = s.auto && s.ready ? this.autoStatus?.(s.id) : undefined;
      try {
        exclusions(s.exclude);
        if (s.auto && s.ready) {
          const el = this.contentEl.createEl("p", { text: "" });
          this.networkHint = { el, issue: status?.readIssue ?? "" };
          el.setAttribute("role", "status");
          this.refreshNetwork();
        }
      } catch (e) {
        if (!(e instanceof Failure)) throw e;
        this.note("同步已阻止：" + e.message, true);
      }
      if (status?.details) this.note(status.details);
      if (Platform?.isMobile && s.network && s.network !== "all") {
        const el = this.contentEl.createEl("p", { cls: "bvs-note", text: "" });
        el.setAttribute("role", "status");
        this.mobileHint = { el, mode: s.network, attachments: s.attachments };
        this.refreshNetwork();
      }
      if (s.auto && !s.ready)
        this.note(
          "自动同步尚未启动。请查看同步差异，核对后确认，再关闭同步中心。",
          true,
        );
      this.row(
        "本机同步规则",
        { both: "双向", push: "仅上传", pull: "仅下载" }[s.mode] +
          (s.attachments ? " · 含附件" : " · 仅 Markdown") +
          (Platform?.isMobile
            ? " · 移动数据：" + networkLabels[s.network ?? "all"]
            : ""),
        "同步设置",
        () => this.settings(s),
      );
      if (Platform?.isDesktopApp)
        this.note("同步模式 · 如需改为上传，请在管理连接中确认解绑后再选择。");
      return s;
    }
    const check = this.setupGuard(device);
    if (Platform?.isDesktopApp && !Platform.isMobile) {
      this.contentEl.createEl("h3", { text: "选择本库的使用模式" });
      this.row(
        "同步模式",
        "电脑和手机双向同步，适合随手记录和跨设备查看。",
        "选择同步模式",
        () => {
          check();
          this.page("同步模式");
          this.note(
            "第一台设备创建远程库，其他设备加入同一个库。确认后再查看同步差异。",
          );
          this.setupSync(device, check);
          this.back();
        },
        true,
      );
      this.chooseUpload(device, check);
      return;
    }
    this.setupSync(device, check);
  }
  private setupSync(device: string, check: () => void) {
    const connect = async () => {
      check();
      const drive = await this.connect(this.accountFor(this.instance!, check));
      check();
      ensure(drive.id === device, "设备已变化，请重新核对。");
      return drive;
    };
    this.row(
      "第一台设备",
      "为本库创建独立远程库。",
      "创建远程库",
      () => {
        check();
        this.page("创建远程库");
        const read = this.nameField(this.app.vault.getName());
        this.row(
          "默认使用本地仓库名称",
          "名称将保存到百度网盘。不会自动上传笔记。",
          "确认创建",
          async () => {
            const name = read();
            const drive = await connect();
            await drive.initialize(name);
            check();
            await (await drive.channel(device, true)).list();
            const remoteName = await drive.identity(device);
            check();
            saveBinding(this.app, bind(device, device, remoteName));
            this.home("远程库已创建，请查看同步差异。");
          },
          true,
        );
        this.back();
      },
      true,
    );
    this.row(
      "第二台及后续设备",
      "用同一应用和百度账号，选择已有的远程库。",
      "加入远程库",
      async () => {
        const drive = await connect(),
          ids = await drive.sources();
        if (!ids.length)
          throw new Failure("未找到远程库，请先在第一台设备创建。");
        await this.chooseVault(drive, ids, check);
      },
    );
  }
  private archiveSession(device: string) {
    const origin = this.account?.load();
    const instance = this.instance;
    ensure(instance, "设备已变化，请重新核对。");
    const vault = this.app.vault,
      adapter = vault.adapter,
      configDir = vault.configDir;
    const identity = () =>
      JSON.stringify(uploadBinding(this.app)) ??
      snapshot(loadBinding(this.app));
    const expected = identity();
    const guard = () => {
      this.guard();
      ensure(
        Platform?.isDesktopApp === true &&
          !Platform.isMobile &&
          this.app.vault === vault &&
          vault.adapter === adapter &&
          vault.configDir === configDir &&
          this.app.loadLocalStorage(instanceKey) === instance,
        "设备或本机库已变化，请重新核对。",
      );
      const session = account.load();
      ensure(
        session &&
          origin &&
          session.id === device &&
          origin.id === device &&
          session.root === origin.root &&
          session.owner === origin.owner &&
          session.key === origin.key &&
          session.secret === origin.secret &&
          identity() === expected,
        "连接、用途或平台已变化，请重新核对。",
      );
    };
    // Archive requests can list many pages or perform several writes inside a
    // single store call. Guard the HTTP transport, including OAuth refresh.
    const account = this.accountFor(instance, guard);
    const report = (text: string) => {
      guard();
      this.report(text);
    };
    guard();
    const connect = async () => {
      guard();
      const drive = await this.connect(account);
      guard();
      ensure(drive.id === device, "设备已变化，请重新核对。");
      return drive;
    };
    const open = async (id: string, write = false): Promise<ArchiveStore> => {
      const drive = await connect();
      if (write) ensure(uploadBinding(this.app)?.id === id, "不是当前上传库。");
      const store = await drive.archive(id, write);
      guard();
      return {
        incomplete: () => store.incomplete?.() ?? false,
        available: async () => {
          guard();
          ensure(
            typeof store.available === "function",
            "无法读取百度网盘剩余空间。",
          );
          const bytes = await store.available();
          guard();
          return bytes;
        },
        retire: async (kind, key, roots) => {
          guard();
          ensure(
            write && typeof store.retire === "function",
            "非独立上传库，禁止清理。",
          );
          await store.retire(kind, key, roots);
          guard();
        },
        roots: async () => {
          guard();
          const value = await store.roots();
          guard();
          return value;
        },
        get: async (k, key) => {
          guard();
          const data = await store.get(k, key);
          guard();
          return data;
        },
        put: async (k, key, data, roots) => {
          guard();
          ensure(write);
          const result = await store.put(k, key, data, roots);
          guard();
          return result;
        },
      };
    };
    return { open, guard, connect, report };
  }

  private chooseUpload(device: string, check: () => void) {
    this.row(
      "上传模式",
      "仅从电脑备份到百度网盘，不同步到手机。需要时手动恢复。",
      "选择上传模式",
      () => {
        check();
        const { guard } = this.archiveSession(device);
        this.page("选择上传模式");
        const read = this.nameField(this.app.vault.getName());
        this.note(
          "当前只支持手动上传。名称随首次上传保存；不继承同步规则。启用时不传文件。",
        );
        this.row(
          "仅本机启用",
          "不创建同步库，不自动恢复历史。",
          "确认启用上传",
          async () => {
            const name = read(),
              id = await uploadId(device);
            guard();
            check();
            saveUpload(this.app, {
              v: 2,
              purpose: "upload",
              device,
              id,
              name,
              last: "",
            });
            this.home("已启用上传模式，尚未执行上传。");
          },
          true,
        );
        this.back();
      },
      true,
    );
  }

  private uploadMenu(b: UploadBinding, device: string) {
    if (!Platform?.isDesktopApp || device !== b.device) {
      this.note("仅原授权电脑可上传，请核对连接。", true);
      return;
    }
    const { open, guard, report } = this.archiveSession(device);
    this.row(
      "上传模式 · " + b.name,
      b.last
        ? "本机最近核验 " + b.last.slice(0, 12)
        : "手动上传 · 尚无本机确认记录",
      "立即上传",
      () => {
        guard();
        const vault = this.app.vault;
        const p = archivePreview(
          vault,
          Platform?.isDesktopApp === true && !Platform.isMobile,
        );
        const log = rotationLog(b.id, guard);
        this.page("上传 · 本地预检");
        this.note(vault.getName() + " → " + b.name + " · " + b.id.slice(0, 8));
        this.note(
          p.count +
            " 个文件 · " +
            formatBytes(p.bytes) +
            " · 排除 " +
            p.excluded +
            " 项",
        );
        this.note(
          "包含可见笔记、附件和空目录。大文件分块上传。不含隐藏项、配置、插件和旧恢复目录；不是系统镜像。",
        );
        this.note("网盘未加密。请暂停编辑，核对范围后再确认上传。", true);
        if (p.blocked || !p.count) {
          this.note(p.blocked || "空库不会替换已保存的内容。", true);
          if (p.details.length)
            this.contentEl.createEl("pre", {
              cls: "bvs-list",
              text: p.details
                .map((f) => f.path + " · " + formatBytes(f.bytes))
                .join("\n"),
            });
        } else
          this.row(
            "复核本机及网盘",
            "只读比对文件列表，不上传正文。",
            "核对云端",
            async () => {
              guard();
              const empty = await checkTree(vault, p.source, report);
              const review = await uploadReview(
                await open(b.id),
                b,
                p.source,
                empty,
                report,
                log,
              );
              guard();
              this.page("上传 · 确认范围");
              this.note(
                vault.getName() +
                  " → " +
                  b.name +
                  " · " +
                  b.id.slice(0, 8) +
                  " · 未加密",
                true,
              );
              this.note(
                p.count +
                  " 个文件 · " +
                  formatBytes(p.bytes) +
                  " · " +
                  empty.length +
                  " 个空目录 · 排除 " +
                  p.excluded +
                  " 项。",
              );
              if (!review.pending)
                this.note(
                  "新增路径 " +
                    review.added +
                    "，旧路径不再包含 " +
                    review.removed.length +
                    "。已有路径将逐字节核验并更新，无变化不新增版本。",
                );
              if (review.available !== undefined)
                this.note(
                  "百度网盘当前可用 " +
                    formatBytes(review.available) +
                    "。只增加未保存过的数据和清单；需要先存入新版本才能释放空间。",
                );
              else if (!review.pending)
                this.note(
                  "暂时无法核实网盘空间。可以复核已有版本，新增前必须成功查到余量。",
                  true,
                );
              this.note(
                "保留最近 " +
                  ARCHIVE_ROOT_LIMIT +
                  " 个恢复点（含当前）。" +
                  (review.pending
                    ? "上次滚动保留未完成。本次只核验并继续清理，不上传当前改动。"
                    : "已有 " + review.ids.length + " 个。"),
                review.pending,
              );
              const rolling = review.oldest
                ? "核验新版本后，将移除 " +
                  new Date(review.oldest.root.upload!.time).toLocaleString() +
                  " 的最早版本及其专用数据。"
                : review.pending
                  ? "只清理已核实的旧版专用数据。"
                  : "";
              if (rolling) this.note(rolling, true);
              if (review.head)
                this.note(
                  "上次保存 " +
                    new Date(review.head.root.upload!.time).toLocaleString() +
                    " · " +
                    review.head.id.slice(0, 12),
                );
              if (review.unexpected && !review.pending)
                this.note(
                  "云端有本机尚未确认的版本，请先核查。继续将以该版本为上一个恢复点。",
                  true,
                );
              if (!review.pending && review.removed.length)
                this.contentEl.createEl("pre", {
                  cls: "bvs-list",
                  text:
                    review.removed.slice(0, 100).join("\n") +
                    (review.removed.length > 100 ? "\n仅显示前 100 项。" : ""),
                });
              const confirm = () => {
                this.row(
                  review.pending ? "继续核验上次存档" : "仅更新云端当前版本",
                  (rolling
                    ? (review.pending ? "" : "有变动时，") + rolling
                    : "") + "不删除或覆盖本机文件。",
                  review.pending ? "核验并继续清理" : "确认上传",
                  async () => {
                    guard();
                    p.source();
                    const store = await open(b.id, true);
                    this.partial =
                      "操作中断，部分数据可能已保存或清理。请先查看云端存档，再重新预检。";
                    const saved = await publish(
                      vault,
                      b,
                      store,
                      p.source,
                      review,
                      report,
                      p.limit,
                      log,
                    );
                    guard();
                    if (saved.id !== b.last)
                      saveUpload(this.app, { ...b, last: saved.id }, b);
                    if (saved.reconciled) {
                      this.home(
                        "已核验上次存档并完成清理。本轮未上传当前修改，请重新预检。",
                      );
                      return;
                    }
                    if (!saved.sourceVerified) {
                      this.home(
                        "云端恢复点已保留，但本地内容有变化或无法复核。最新修改可能未保存，请停止编辑并重新上传。",
                        true,
                      );
                      return;
                    }
                    this.home(
                      "上传完成 · " +
                        (saved.written
                          ? "新写 " + saved.written + " 个对象"
                          : "内容未变，新增 0 个对象") +
                        " · 复用 " +
                        saved.reused +
                        " · " +
                        saved.count +
                        " 个文件 · " +
                        formatBytes(saved.bytes),
                    );
                  },
                  true,
                );
                this.back();
              };
              if (
                !review.pending &&
                (review.removed.length || review.unexpected)
              ) {
                this.row(
                  "需复核变动",
                  "请核对缺失或改名的文件及当前恢复点，误删时先退出。",
                  "已核对变动",
                  () => {
                    this.page("确认上传变动");
                    this.note(
                      b.name +
                        " · 将不再包含 " +
                        review.removed.length +
                        " 个旧路径。请确认这符合预期。",
                      true,
                    );
                    confirm();
                  },
                );
                this.back();
              } else confirm();
            },
            true,
          );
        this.back();
      },
      true,
    );
    this.row("当前上传库", "查看本库所有已提交版本。", "查看云端存档", () => {
      guard();
      return this.restoreMenu(device, b.id);
    });
    this.row("切换用途", "先停用上传，再选择同步。", "切换模式", () => {
      guard();
      this.page("停用上传模式");
      this.row(
        b.name,
        "清除本机用途和核验记录，不删除文件或网盘存档，不自动加入同步。",
        "确认停用上传",
        () => {
          guard();
          saveBinding(this.app);
          this.home("已停用上传，尚未选择新用途。");
        },
      );
      this.back();
    });
  }
  private async discover(device: string, start = 0) {
    const { connect, guard } = this.archiveSession(device);
    const drive = await connect(),
      ids = await drive.archiveSources();
    guard();
    const page = ids.slice(start, start + 20);
    const items: { id: string; name: string }[] = [];
    for (const id of page) {
      this.report("读取存档名称 " + (items.length + 1) + " / " + page.length);
      let name = "旧存档或名称未知 · " + id.slice(0, 8);
      try {
        const store = await drive.archive(id, false);
        const key = (await store.roots())[0];
        if (key)
          name = (await version(store, id, key)).root.upload?.name ?? name;
      } catch {
        guard();
      }
      guard();
      items.push({ id, name });
    }
    this.page("找回存档");
    this.note(
      drive.label + " · 仅查找，不创建同步绑定。旧存档可按原库编号识别。",
    );
    if (start)
      this.row("", "", "上一批库", () => this.discover(device, start - 20));
    if (start + 20 < ids.length)
      this.row("", "", "下一批库", () => this.discover(device, start + 20));
    this.select(
      vaultOptions(items, ids),
      async (id) => {
        guard();
        ensure(page.includes(id));
        await this.restoreMenu(device, id);
      },
      "查看恢复点",
    );
  }
  private async restoreMenu(device: string, id: string, start = 0) {
    const { open, guard, report } = this.archiveSession(device);
    const store = await open(id);
    const ids = await store.roots();
    const page = ids.slice(start, start + 20);
    const options: Awaited<ReturnType<typeof version>>[] = [];
    for (const key of page) {
      this.report(
        "核验恢复点 " + (page.indexOf(key) + 1) + " / " + page.length,
      );
      try {
        options.push(await version(store, id, key));
      } catch {
        guard();
      }
    }
    guard();
    this.page("云端存档");
    this.note("库编号 " + id + " · 摘要不代表全部正文已验证。");
    const local = uploadBinding(this.app);
    const incomplete =
      store.incomplete?.() ||
      page.length !== options.length ||
      (local?.id === id && !!local.last && !ids.includes(local.last));
    if (incomplete)
      this.note(
        "部分清单不可读或已缺失，无法确认最新版本。请核对其他版本或稍后重试。",
        true,
      );
    if (!ids.length) {
      if (!incomplete) this.note("还没有已提交的存档。");
      this.back();
      return;
    }
    if (start)
      this.row("", "", "上一批版本", () =>
        this.restoreMenu(device, id, start - 20),
      );
    if (start + 20 < ids.length)
      this.row("", "", "下一批版本", () =>
        this.restoreMenu(device, id, start + 20),
      );
    let list = options,
      current = "";
    try {
      if (!incomplete && options.length && options.length === ids.length) {
        list = ordered(options);
        current = list[0]!.id;
      }
    } catch {
      guard();
    }
    if (!current && !incomplete)
      this.note("旧存档或版本关系不完整，无法确认最新版本，请按内容核对。");
    const label = (v: (typeof options)[number]) => {
      const m = v.root.upload;
      return (
        (m
          ? (v.id === current
              ? list.length > ARCHIVE_ROOT_LIMIT
                ? "待核验 · "
                : "当前 · "
              : "") +
            m.name +
            " · " +
            new Date(m.time).toLocaleString()
          : "旧存档 · 时间未知") +
        " · " +
        v.root.count +
        " 个文件 · " +
        formatBytes(v.root.bytes) +
        " · " +
        v.id.slice(0, 12)
      );
    };
    this.select(
      list.map((v) => [v.id, label(v)]),
      async (key) => {
        guard();
        const v = list.find((x) => x.id === key);
        ensure(v);
        const root = v.root;
        const restore = async (dest: string, selected?: Set<string>) => {
          guard();
          const source = await open(id);
          const dir = await restoreDesktop(
            this.app.vault,
            source,
            id,
            key,
            report,
            ARCHIVE_BUDGET,
            selected,
            () => {
              this.partial = "还原中断，请在文件管理器核对 " + dest + "。";
            },
            true, // archiveSession has verified the desktop host. Never fall back to a replacing write.
          );
          guard();
          this.home("已还原到库内隐藏目录，请用文件管理器查看：" + dir);
        };
        const dest = await recoveryDirectory(key);
        guard();
        this.page("还原预览");
        this.note(label(v) + " · 空目录 " + (root.emptyDirs?.length ?? 0));
        this.note(
          "只写入新的独立隐藏目录，原文件不变。相同目标不重复创建，每库最多 10 个。请确保本机空间充足。",
        );
        this.row(
          "单篇、多篇、附件或文件夹",
          "核对清单后选择，不替换原文件。",
          "选择部分恢复",
          async () => {
            const items = await archiveItems(await open(id), id, key, report);
            guard();
            this.pickFiles(items, guard, async (selected) => {
              const dir = await recoveryDirectory(
                key,
                selected,
                root.emptyDirs?.length ? undefined : root.count,
              );
              guard();
              this.page("核对部分恢复");
              this.note(label(v));
              const included = items.filter((f) => selected.has(f.path));
              const size = included.reduce((n, f) => n + f.size, 0);
              const same = included.filter((f) =>
                this.app.vault.getFileByPath(f.path),
              ).length;
              this.note(
                selected.size +
                  " 个文件 · " +
                  formatBytes(size) +
                  " · 与当前库同名 " +
                  same +
                  " 个，均不覆盖。文件夹只包含其下的文件。",
              );
              this.contentEl.createEl("pre", {
                cls: "bvs-list",
                text:
                  included
                    .slice(0, 100)
                    .map((f) => f.path)
                    .join("\n") +
                  (included.length > 100 ? "\n仅显示前 100 项" : ""),
              });
              this.row(
                "还原至独立隐藏目录",
                dir,
                "确认恢复所选",
                () => restore(dir, selected),
                true,
              );
              this.back();
            });
          },
        );
        this.row(
          "全部存档文件",
          "还原到 " + dest + "，已有目录时停止。",
          "确认还原到新目录",
          () => restore(dest),
          true,
        );
        this.back();
      },
      "查看摘要",
    );
  }

  private pickFiles(
    items: { path: string; size: number }[],
    guard: () => void,
    confirm: (s: Set<string>) => Promise<void>,
  ) {
    const selected = new Set<string>();
    let query = "";
    const draw = (start = 0) => {
      guard();
      this.page("选择部分恢复");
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
      const checked = () => ensure(query === value.trim(), "请先点击筛选。");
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
      this.back();
    };
    draw();
  }
  private settings(state: Binding) {
    const s = { ...state };
    this.page("本机同步设置");
    new Setting(this.contentEl).setName("方向").addDropdown((d) =>
      d
        .addOption("both", "双向")
        .addOption("push", "仅上传")
        .addOption("pull", "仅下载")
        .setValue(s.mode)
        .onChange((v) => {
          s.mode = v as Binding["mode"];
        }),
    );
    if (Platform?.isMobile)
      new Setting(this.contentEl)
        .setName("移动数据同步")
        .setDesc(
          "未检测到 Wi-Fi 时，手动和自动同步都遵守此设置。「仅同步笔记」只传 Markdown 和必要索引；「仅 Wi-Fi」暂停同步。",
        )
        .addDropdown((d) => {
          for (const [key, label] of Object.entries(networkLabels))
            d.addOption(key, label);
          d.setValue(s.network ?? "all").onChange((value) => {
            if (Object.hasOwnProperty.call(networkLabels, value))
              s.network = value as NetworkMode;
          });
        });
    for (const [key, title, desc] of [
      [
        "attachments",
        "包含附件和其他文件",
        "默认只同步 Markdown。单文件上限 4 MiB。",
      ],
      [
        "auto",
        "启用前台自动同步",
        "已确认规则时，保存并关闭同步中心后自动检查。首次或更改同步范围时需先确认。不会自动删除或解决冲突。",
      ],
      [
        "controlled",
        "受控上传",
        "开启时，只自动上传已同步文件的修改。新文件（含确认删除后同路径重建）需手动确认；关闭后新文件也会自动上传。",
      ],
    ] as const)
      new Setting(this.contentEl)
        .setName(title)
        .setDesc(desc)
        .addToggle((t) =>
          t.setValue(s[key]).onChange((v) => {
            s[key] = v;
          }),
        );
    new Setting(this.contentEl)
      .setName("排除路径（选填）")
      .setDesc(
        "通常留空。每行一个库内路径，如 私人/日记。忽略大小写，支持正反斜杠，不支持通配符。排除不会删除云端文件。",
      )
      .addTextArea((t) =>
        t.setValue(s.exclude).onChange((v) => {
          s.exclude = v;
        }),
      );
    this.row(
      "更改方向、附件、受控上传或排除路径后需重新确认",
      "仅限测试库。内容和路径未加密。",
      "保存规则",
      () => {
        try {
          exclusions(s.exclude);
        } catch (e) {
          if (!(e instanceof Failure)) throw e;
          throw new Failure(e.message + " 本次未保存，仍沿用原规则。");
        }
        const sameRules =
          s.mode === state.mode &&
          s.attachments === state.attachments &&
          s.controlled === state.controlled &&
          s.exclude === state.exclude;
        if (sameRules && s.auto === state.auto && s.network === state.network)
          return this.home();
        ensure(
          snapshot(loadBinding(this.app)) === snapshot(state),
          "绑定或规则已变化，请重新打开。",
        );
        // A scheduling change cannot grant permission for a pending scope.
        s.ready = state.ready && sameRules;
        if (s.auto && !state.auto && s.last.includes("自动同步已暂停"))
          s.last = "等待下一次自动检查";
        saveBinding(this.app, s);
        if (!s.ready)
          return this.home(s.auto ? "" : "规则已保存，请查看同步差异并确认。");
        this.checkOnClose = s.auto;
        this.home(
          s.auto
            ? "已启用。关闭同步中心后将在前台自动检查。"
            : "已关闭自动同步。",
        );
      },
      true,
    );
    this.back();
  }
  private async diff(s: Binding) {
    ensure(this.app.workspace.layoutReady);
    const network = this.syncNetwork(s);
    const report = (text: string) => {
      network.guard();
      this.report(text);
    };
    const drive = await network.connect();
    const channel = await drive.channel(s.id);
    const limits = policy(this.app);
    const p = await scan(
      this.app.vault,
      channel,
      s,
      report,
      false,
      undefined,
      limits,
      network.notesOnly,
    );
    network.guard();
    if (channel.name && s.name !== channel.name) {
      this.guard();
      s.name = channel.name;
      saveBinding(this.app, s);
    }
    this.page("同步差异");
    this.note(drive.label + " · " + s.name);
    if (network.notesOnly)
      this.note(
        "本轮仅同步 Markdown 笔记。" +
          (p.wifiSkipped
            ? "附件等其他文件待 Wi-Fi 比对：" + p.wifiSkipped + " 项。"
            : ""),
      );
    if (p.writeHold) this.note(p.writeHold, true);
    this.note(
      "云端已提交正文（含旧版） " +
        formatBytes(cloudBytes(p.cache, p.removed)) +
        " / " +
        limits.cloud +
        " MiB · 索引 " +
        p.ids.length +
        " / 5000。仅本机写入预算，非网盘总占用。",
    );
    const choices = new Map<string, string>();
    const changed = p.rows.filter((r) => r.kind !== "一致");
    this.contentEl.createDiv({
      cls: "bvs-summary",
      text:
        "上传 " +
        changed.filter((r) => r.kind === "上传").length +
        " · 下载 " +
        changed.filter((r) => r.kind === "下载").length +
        " · 一致 " +
        (p.rows.length - changed.length) +
        " · 排除或超限 " +
        p.ignored,
    });
    const actionable = changed.some(
      (r) => r.kind !== "跳过" && (!p.writeHold || r.kind === "下载"),
    );
    if (p.unmatchedLines.length)
      this.note(
        "排除路径第 " +
          p.unmatchedLines.join("、") +
          " 行未匹配到当前文件，请核对路径。",
        true,
      );
    if (p.excludedPaths.length) {
      const details = this.contentEl.createEl("details", {});
      details.createEl("summary", {
        text: "按路径排除：" + p.excludedPaths.length + " 项",
      });
      details.createEl("pre", {
        cls: "bvs-list",
        text: p.excludedPaths.join("\n"),
      });
    }
    const decisions = changed.filter(needsDecision).length;
    if (decisions && !p.writeHold)
      this.note("冲突或删除 " + decisions + " 项，未选择时保留原状。", true);
    if (p.oversized.length) {
      const details = this.contentEl.createEl("details", {});
      details.createEl("summary", {
        text: "超过 4 MiB 未同步：" + p.oversized.length + " 项",
      });
      details.createEl("pre", {
        cls: "bvs-list",
        text: p.oversized.join("\n"),
      });
    }
    if (actionable)
      this.note(
        "同步会更新同路径文件，覆盖前保留本机历史。移动显示为新增和旧路径删除。",
        true,
      );
    const list = this.contentEl.createDiv({ cls: "bvs-list" });
    for (const r of changed) {
      if (!needsDecision(r) || p.writeHold) {
        list.createDiv({ text: r.kind + " · " + r.path });
        continue;
      }
      new Setting(list).setName(r.kind + " · " + r.path).addDropdown((d) => {
        d.addOption("", "暂不处理");
        if (s.mode !== "pull")
          d.addOption(
            r.local ? "local" : "delete",
            r.local ? "保留本地并上传" : "确认发布删除标记",
          );
        if (s.mode !== "push" && (r.heads.length === 1 || s.mode === "both"))
          for (const h of r.heads)
            d.addOption(
              h.id,
              h.hash
                ? "采用云端 " +
                    new Date(h.time).toLocaleString() +
                    " " +
                    h.id.slice(0, 6)
                : "确认按本机删除偏好处理（保留历史）",
            );
        d.onChange((v) => {
          if (v) choices.set(r.path, v);
          else choices.delete(r.path);
        });
      });
    }
    if (!actionable && !p.writeHold)
      this.note(
        p.oversized.length
          ? "除跳过的文件外，无需传输。"
          : "按当前规则无需传输文件。",
      );
    if (!unchangedPlan(p))
      this.row(
        !s.ready && s.auto
          ? "确认后启用前台自动同步"
          : actionable
            ? "本轮同步"
            : !s.ready
              ? "确认本机同步规则"
              : "更新本机版本记录",
        actionable
          ? "未加密，确认所选操作后继续。"
          : "仅保存本机同步状态，不传输文件。",
        actionable ? "确认同步" : !s.ready ? "确认规则" : "更新记录",
        async () => {
          const latest = loadBinding(this.app);
          ensure(
            latest?.id === s.id && latest.device === s.device,
            "绑定已变化，请重新预览。",
          );
          verifyRules(latest, p.rules);
          network.guard();
          this.partial = "同步中断，请重新查看差异，已提交的批次会保留。";
          const reopen = keepImageTab(this.app, (path) => {
            const row = p.rows.find((r) => r.path === path);
            if (!row) return;
            return row.kind === "下载"
              ? row.heads[0]?.hash
              : row.heads.find((h) => h.id === choices.get(path))?.hash;
          });
          await applyBatches(
            p,
            report,
            choices,
            limits,
            (next) => {
              network.guard();
              saveBinding(this.app, next);
            },
            (file) => {
              network.guard();
              ensure(
                typeof this.app.fileManager?.trashFile === "function",
                "无法使用本机回收设置，未删除文件。",
              );
              return this.app.fileManager.trashFile(file);
            },
          );
          await reopen?.(() => this.stopped);
          if (!s.ready && s.auto) this.checkOnClose = true;
          this.home();
        },
        true,
      );
    const paths = p.rows.filter((r) => r.hasHistory).map((r) => r.path);
    if (paths.length)
      this.row(
        "本机缺失文件的历史",
        "包括旧路径。其他文件请从文件菜单查看版本历史。",
        "查看历史",
        () => {
          if (paths.length === 1) return this.fileMenu(paths[0]!);
          this.page("选择文件");
          this.select(
            paths.map((path) => [path, path]),
            async (path) => this.fileMenu(path),
            "查看版本历史",
          );
        },
      );
    this.back();
  }
  private checkNewLogin() {
    this.guard();
    ensure(
      this.instance &&
        this.app.loadLocalStorage(instanceKey) === this.instance &&
        !hasBinding(this.app) &&
        this.account &&
        !this.account.load(),
      "连接或绑定已变化，请重新打开同步中心核对。",
    );
  }
  private login() {
    this.checkNewLogin();
    this.page("连接百度网盘");
    this.note(
      "请使用你自己的百度网盘应用。凭证保存在本机的 Obsidian 凭证存储中。",
    );
    const guide = this.contentEl.createEl("details", { cls: "bvs-setup" });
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
        cls: "bvs-field",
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
    this.note(
      "仅用于独立测试库。请勿分享密钥或授权码，只在百度官方页面输入短码。",
      true,
    );
    this.row(
      "设备码授权",
      "获取授权码即开始联网。",
      "确认测试库并获取授权码",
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
    this.back();
  }
  private authorize(config: Config, p: Awaited<ReturnType<Account["begin"]>>) {
    this.page("在百度完成授权");
    this.note("点击短码旁的图标复制，粘贴到百度授权页。授权后回到这里检查。");
    const row = this.contentEl.createDiv({ cls: "bvs-code-row" });
    row.createEl("code", { text: p.user, cls: "bvs-code" });
    const copy = row.createEl("button", {
      type: "button",
      cls: "clickable-icon bvs-copy-code",
      attr: { "aria-label": "复制授权码" },
    });
    setIcon(copy, "copy");
    setTooltip(copy, "复制授权码");
    const status = row.createDiv({ cls: "bvs-note bvs-copy-status" });
    status.setAttribute("role", "status");
    const page = this.result;
    const current = () => !this.stopped && this.result === page;
    copy.onclick = async () => {
      if (!current() || this.busy || copy.disabled) return;
      this.cancelCopyFeedback?.();
      try {
        this.checkScope?.();
        this.checkNewLogin();
      } catch {
        status.setText("连接已变化，请重新打开同步中心。");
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
        this.checkNewLogin();
        const name = await this.accountFor(this.instance!, () =>
          this.checkNewLogin(),
        ).finish(config, p);
        this.home("已连接 " + name);
      },
      true,
    );
    this.back();
  }
  private select(
    options: [string, string][],
    fn: (value: string) => Promise<void>,
    label: string,
  ) {
    if (!options.length) {
      this.note("没有可选择的项目。");
      this.back();
      return;
    }
    let value = options[0]![0];
    new Setting(this.contentEl).setName("选择").addDropdown((d) => {
      for (const [v, s] of options) d.addOption(v, s);
      d.setValue(value).onChange((v) => {
        value = v;
      });
    });
    this.row("", "", label, () => fn(value), true);
    this.back();
  }
}
