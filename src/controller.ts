import {
  type App,
  Platform,
  requestUrl,
  MarkdownView,
  type TFile,
} from "obsidian";
import {
  ensure,
  Failure,
  TransmissionFailure,
  UserStop,
  validId,
  uuid,
  type Report,
} from "./core";
import {
  Account,
  Http,
  ApiError,
  ReadFailure,
  ReadSlots,
  ReadTimeout,
  type Request,
} from "./baidu/auth";
import { Drive } from "./baidu/drive";
import { verifyAll, ReadBatch, DraftSlices } from "./blocks";
import { newerSource } from "./legacy";
import {
  type LocalState,
  type Origin,
  type Task,
  type Stats,
  Settings,
  emptyStats,
  mark,
  fresh,
  hashText,
  eligible,
} from "./state";
import {
  emptyLedger,
  readLedger,
  writeLedger,
  verifyLedger,
  pruneLedger,
  preserve,
  intents,
  putIntents,
} from "./ledger";
import { checkExclusive, instanceKey } from "./identity";
import {
  type Store,
  type Mutation,
  type Index,
  Cache,
  openIndex,
  consistent,
  verified,
  pendingRows,
  ConcurrentCommit,
  SlotLost,
} from "./protocol";
import { Local, Changed } from "./local";
import {
  type Choice,
  type Plan,
  scan,
  execute,
  Fingerprints,
  fileScope,
  uploadEvent,
  cloudOnly,
} from "./transfer";
import { approval, finishUpload, resumable, UploadSession } from "./upload";
import { point, reclaim } from "./points";
import { policy, cleanup } from "./history";
import { networkSession, networkScope, NetworkPause } from "./mobile-network";
import { pinConfig } from "./obsidian/vault-preview";
import { ImagePreview, keepImageTab } from "./obsidian/image-preview";

function pointCommit(s: LocalState, journal: string) {
  return hashText([s.id, s.device, s.generation, journal].join("/"));
}
export function reason(error: unknown) {
  return error instanceof Failure
    ? error.message
    : "操作未完成，请检查文件权限、可用空间和网络。";
}
export const changedPlan = (error: unknown) =>
  error instanceof Changed || error instanceof ConcurrentCommit;
export function transient(error: unknown) {
  return (
    error instanceof NetworkPause ||
    changedPlan(error) ||
    error instanceof ReadFailure ||
    error instanceof TransmissionFailure ||
    (error instanceof ApiError &&
      [429, 31034, 408, 502, 503, 504].includes(error.code))
  );
}
export function waitTime(error: unknown, previous: number) {
  if (error instanceof ApiError && [429, 31034].includes(error.code))
    return Math.min(900000, Math.max(60000, previous * 2));
  return Math.min(60000, Math.max(10000, previous * 2));
}
async function flush(app: App, guard: () => void) {
  guard();
  const normalize = (x: string) =>
    x.replace(/^\ufeff/, "").replace(/\r\n/g, "\n");
  const views = app.workspace
    .getLeavesOfType("markdown")
    .map((leaf) => leaf.view)
    .filter(
      (view): view is MarkdownView =>
        view instanceof MarkdownView && !!view.file,
    );
  const documents = new Map<TFile, string>();
  for (const view of views) {
    const file = view.file!,
      value = view.getViewData();
    if (documents.has(file) && documents.get(file) !== value)
      throw new Changed();
    documents.set(file, value);
  }
  for (const view of views) {
    const file = view.file;
    if (!file) throw new Changed();
    const value = documents.get(file);
    const check = () => {
      guard();
      if (
        value === undefined ||
        view.file !== file ||
        app.vault.getFileByPath(file.path) !== file ||
        view.getViewData() !== value
      )
        throw new Changed();
    };
    check();
    const expected = normalize(value!);
    const disk = normalize(await app.vault.read(file));
    check();
    if (expected === disk) continue;
    // TextFileView.data can advance before the actual shared-storage write.
    // Never force an in-memory copy over a different on-disk edit.
    const cached =
      typeof view.data === "string" ? normalize(view.data) : undefined;
    if (cached === undefined || cached === disk) await view.save();
    else if (cached !== expected) throw new Changed();
    // Only wait for this exact edit to appear. No replay of a failed write,
    // sync, or network operation. A third value is a real concurrent edit.
    for (let round = 0; ; round++) {
      check();
      const actual = normalize(await app.vault.read(file));
      check();
      if (actual === expected) break;
      if (actual !== disk) throw new Changed();
      if (round >= 24)
        throw new Failure(
          "编辑器内容尚未保存或磁盘内容已变化，未传输。请核对笔记后再试。",
        );
      await new Promise<void>((resolve) => window.setTimeout(resolve, 120));
    }
  }
}
export type Outcome = {
  stats: Stats;
  notesOnly: boolean;
  point?: string;
  info?: string;
  unstable?: number;
};
export type Display =
  | "未连接"
  | "正在检查"
  | "正在上传"
  | "正在下载"
  | "正在同步"
  | "已完成"
  | "存在修改"
  | "等待网络"
  | "等待重试"
  | "待处理"
  | "部分暂缓"
  | "异常暂停"
  | "就绪";
export class Controller {
  readonly cache = new Cache();
  readonly fingerprints = new Fingerprints();
  private drafts = new DraftSlices();
  private cleared = new Set<string>();
  readonly preview = new ImagePreview();
  readonly slots = new ReadSlots();
  settings: Settings;
  ledger = emptyLedger();
  off = false;
  running = false;
  dirty = false;
  loaded = false;
  loadingError = "";
  badLedger = false;
  status: Display = "就绪";
  phase = "";
  private session?: UploadSession;
  get activeUpload() {
    return this.session?.progress;
  }
  lastIssue = "";
  retryAt = 0;
  private retry = 0;
  private writing?: Local;
  private pinned: () => void;
  private cancel = new Set<() => void>();
  constructor(
    readonly app: App,
    readonly refresh: () => void,
  ) {
    this.settings = new Settings(app);
    this.pinned = pinConfig(app.vault);
  }
  get s() {
    return this.settings.value;
  }
  async init() {
    try {
      const s = this.s;
      if (s && !s.old) {
        try {
          this.ledger = await readLedger(this.app.vault, s, this.cache);
        } catch (e) {
          this.badLedger = !!s.ledger;
          throw e;
        }
      }
      this.pinned();
      this.settings.normalize();
      if (s?.upload) this.hints("restore", s);
      this.retryAt = s?.retryAt ?? 0;
      this.loaded = true;
    } catch (e) {
      this.loadingError = reason(e);
    }
    this.refresh();
  }
  state() {
    const s = this.s;
    ensure(s && !s.old, "请先连接远程库。");
    return s;
  }
  display(): Display {
    const s = this.s;
    if (this.loadingError) return "异常暂停";
    if (!s) return "未连接";
    if (!this.loaded) return "正在检查";
    if (this.running) return this.status;
    if (s.pause) return "异常暂停";
    if (
      s.old ||
      s.review ||
      !s.ready ||
      s.pending ||
      s.inFlight ||
      s.retryJournal ||
      s.manualResume ||
      this.ledger.held.size
    )
      return "待处理";
    if (s.recent?.pending) return "待处理";
    if (!navigator.onLine || networkScope(s.network) === "blocked")
      return "等待网络";
    if (s.recent?.recheck) return "存在修改";
    if (this.retryAt > Date.now() && s.recent?.failed) return "等待重试";
    if (s.recent?.failed) return "待处理";
    if (this.dirty) return "存在修改";
    if (s.recent?.deferred) return "部分暂缓";
    return s.checked ? "已完成" : "就绪";
  }
  check = () => {
    ensure(!this.off, "插件已关闭。");
    this.pinned();
    this.settings.check();
  };
  close() {
    this.off = true;
    this.stopReads();
    this.preview.cancel();
    this.drafts.clear();
  }
  stopReads() {
    for (const stop of this.cancel) stop();
  }

  private async waitRead(p: ReturnType<Request>) {
    let timer = 0;
    let cancel!: () => void;
    const stopped = new Promise<never>((_, reject) => {
      cancel = () => reject(new UserStop());
      timer = window.setTimeout(() => reject(new ReadTimeout()), 60000);
      this.cancel.add(cancel);
    });
    try {
      return await Promise.race([p, stopped]);
    } finally {
      window.clearTimeout(timer);
      this.cancel.delete(cancel);
    }
  }
  account(guard = () => {}, before = () => {}) {
    this.check();
    ensure(this.app.secretStorage, "请先升级 Obsidian，凭证存储不可用。");
    let id: unknown = this.app.loadLocalStorage(instanceKey);
    if (id == null) {
      ensure(!this.s, "原授权标识缺失，已停止。");
      id = uuid();
      this.app.saveLocalStorage(instanceKey, id);
      ensure(this.app.loadLocalStorage(instanceKey) === id);
    }
    ensure(validId(id));
    const check = () => {
      this.check();
      guard();
      ensure(
        this.app.loadLocalStorage(instanceKey) === id,
        "授权身份已变化，请重新核对。",
      );
    };
    return new Account(
      this.app.secretStorage,
      new Http(requestUrl, check, (p) => this.waitRead(p), this.slots, before),
      id,
    );
  }
  async drive(guard = () => {}, expected = this.s?.device) {
    const network = networkSession(this.s?.network);
    const account = this.account(guard, network.check);
    const d = new Drive(account.http, await account.connect(expected));
    guard();
    network.check();
    return d;
  }
  async prepareUpgrade() {
    await this.settings.backup((raw, id) =>
      preserve(this.app.vault, raw, id, true),
    );
    this.check();
  }
  async save(s?: LocalState) {
    await this.prepareUpgrade();
    const old = this.s;
    this.settings.save(s);
    if (old?.upload && s?.generation !== old.generation)
      this.hints("forget", old);
    this.refresh();
  }
  private hints(action: "restore" | "checkpoint" | "forget", s: LocalState) {
    this.check();
    try {
      this.drafts[action](this.app, s);
    } catch {
      // An optional acceleration record must not block a receipt or recovery.
      if (action === "restore") this.drafts.clear();
    }
  }
  private completed(s: LocalState) {
    const hints = s.upload;
    finishUpload(s);
    if (hints) this.hints("forget", s);
  }
  async switchTo(s?: LocalState) {
    const old = this.s;
    ensure(
      !old?.pending && !old?.inFlight && !old?.retryJournal,
      "请先核对未完成操作。",
    );
    if (s && old && old.id === s.id && !old.old)
      ensure(s.ledger === old.ledger);
    const target = s?.ledger
      ? await readLedger(this.app.vault, s, this.cache)
      : emptyLedger();
    this.check();
    if (old && !old.old && old.id !== s?.id) {
      await verifyLedger(this.app.vault, old);
      this.settings.park(old);
    }
    await this.save(s);
    this.ledger = target;
    this.drafts.clear();
    this.lastIssue = "";
    this.fingerprints.invalidate();
    this.retryAt = 0;
    this.refresh();
  }
  async bind(
    id: string,
    name: string,
    device: string,
    mode: LocalState["mode"],
  ) {
    const previous = this.settings.previous(device, id);
    const s = previous
      ? {
          ...previous,
          mode,
          name,
          generation: uuid(),
          confirmNew: true,
        }
      : fresh(device, id, name, mode);
    if (!previous && this.s?.old) {
      const prev = this.s;
      for (const key of [
        "autoSync",
        "sendFiles",
        "receiveFiles",
        "confirmNew",
        "network",
        "exclude",
      ] as const)
        Object.assign(s, { [key]: prev[key] });
    }
    if (!previous && this.s && !this.s.old) s.network = this.s.network;
    return this.switchTo(s);
  }
  private async persist(s: LocalState) {
    this.check();
    const old = s.ledger;
    const hash = await writeLedger(this.app.vault, s, this.ledger, this.cache);
    this.check();
    s.ledger = hash;
    this.settings.save(s);
    await pruneLedger(this.app.vault, old, s, this.check);
  }
  record(
    path: string,
    event: "dirty" | "create" | "delete",
    to?: string,
    folder = false,
  ) {
    this.preview.invalidate(path, to);
    // The weak key follows the TFile through renames. Disappearing files
    // cannot hit a replacement's cache entry. A folder event can affect an
    // arbitrary subtree, so keep the conservative full fallback there.
    const changed = this.app.vault.getFileByPath(to ?? path);
    if (folder) this.fingerprints.invalidate();
    else if (changed) this.fingerprints.invalidate(changed);
    const s = this.s;
    if (
      !this.loaded ||
      !s ||
      s.old ||
      path.startsWith(".") ||
      this.writing?.writing.has(path)
    )
      return;
    if (
      s.mode === "oneway" &&
      !uploadEvent(s, path, this.app.vault.configDir, folder)
    )
      return;
    this.dirty = true;
    if (
      s.ready &&
      s.mode === "sync" &&
      event !== "dirty" &&
      fileScope(s, path)
    ) {
      const base = this.ledger.base.get(path);
      if (base?.hash) {
        try {
          this.check();
          const log = intents(this.app, s);
          if (event === "delete")
            log.set(path, {
              generation: s.generation,
              version: base.version,
              to: to && fileScope(s, to) ? to : undefined,
              again: !!to && !fileScope(s, to),
            });
          else if (log.has(path)) log.get(path)!.again = true;
          putIntents(this.app, s, log);
        } catch {
          this.loadingError = "无法安全保存删除记录。已暂停，请核对本机空间。";
        }
      }
    }
    this.refresh();
    return true;
  }
  local(report: Report, guard = () => {}) {
    return new Local(
      this.app,
      Platform.isDesktopApp,
      policy(this.app),
      report,
      () => {
        this.check();
        guard();
      },
      (path, previous) => {
        for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
          const v = leaf.view;
          if (
            v instanceof MarkdownView &&
            v.file?.path === path &&
            (previous === undefined ||
              v.getViewData().replace(/\r\n/g, "\n") !==
                previous.replace(/^\ufeff/, "").replace(/\r\n/g, "\n"))
          )
            throw new Changed();
        }
      },
      (path, from, to) =>
        keepImageTab(this.app, path, from, to, () => this.off),
      this.check,
    );
  }
  private async prepareTransfer(
    s: LocalState,
    report: Report,
    guard: () => void,
    preview?: Plan,
  ) {
    this.check();
    report("保存正在编辑的笔记");
    await flush(this.app, guard);
    guard();
    this.check();
    ensure(this.s === s);
    if (navigator.onLine === false)
      throw new NetworkPause("设备离线，请联网后再试。");
    const network = networkSession(s.network);
    if (preview && preview.notesOnly !== network.notesOnly)
      throw new NetworkPause("网络已变化，请重新查看同步差异。");
    return network;
  }
  async inspect(task: Task, report: Report, guard: () => void) {
    const s = this.state();
    const network = await this.prepareTransfer(s, report, guard);
    return this.readPlan(s, task, report, guard, network, false);
  }
  private async readPlan(
    s: LocalState,
    task: Task,
    report: Report,
    guard: () => void,
    network: ReturnType<typeof networkSession>,
    automatic: boolean,
  ) {
    const valid = () => {
      guard();
      this.check();
      network.check();
    };
    valid();
    const d = await this.drive(valid),
      store = d.store(s.id);
    report("检查云端版本");
    const index = await openIndex(store, this.ledger.seen, this.cache);
    if (
      index.migration &&
      !network.notesOnly &&
      (!s.scanLegacyAt || s.scanLegacyAt <= Date.now())
    ) {
      try {
        s.legacyNotice = (await newerSource(d, index.migration))
          ? "changed"
          : "same";
        s.scanLegacyAt = Date.now() + 86400000;
      } catch (e) {
        valid();
        if (transient(e)) throw e;
        if (s.legacyNotice !== "changed") s.legacyNotice = "unknown";
        s.scanLegacyAt = Date.now() + 3600000;
      }
    }
    const local = this.local(report, valid);
    const deletes = intents(this.app, s);
    report("核对文件范围");
    const plan = await scan(
      local,
      s,
      task,
      index,
      this.ledger,
      deletes,
      network.notesOnly,
      automatic ? this.fingerprints : undefined,
    );
    valid();
    return { store, plan, deletes, valid };
  }
  async reviewLedger(guard: () => void, report: Report) {
    const s = this.state();
    ensure(
      this.badLedger &&
        this.loadingError &&
        s.ledger &&
        !s.pending &&
        !s.retryJournal &&
        !s.inFlight,
      "未决操作尚未查明，请先从独立副本核对。",
    );
    const net = networkSession(s.network);
    const check = () => {
      guard();
      net.check();
      this.check();
    };
    ensure(!net.notesOnly, "完整核对请使用不受限的网络。");
    const store = (await this.drive(check)).store(s.id);
    const idx = await openIndex(store, s.witness);
    const v = this.app.vault;
    const read = await scan(
      this.local(report, check),
      s,
      s.mode === "sync" ? "sync" : "upload",
      idx,
      emptyLedger(),
      new Map(),
    );
    const ledger = emptyLedger();
    ensure(
      !read.review && read.stats.deferred === 0,
      "资料不完整，不能安全重建。",
    );
    ledger.seen = new Set(idx.ids);
    const cache = new ReadBatch(
      read.rows
        .filter((r) => r.kind === "equal" && r.input)
        .map((r) => r.heads[0]?.content),
    );
    for (const r of read.rows) {
      check();
      if (r.kind === "exclude") continue;
      const head = r.heads[0];
      if (
        r.kind === "equal" &&
        r.input &&
        head?.content &&
        r.input.hash === head.content.hash
      ) {
        await verifyAll(store, head.content, cache);
        ledger.base.set(r.path, {
          version: head.version,
          hash: head.content.hash,
        });
      } else if (
        !head?.directory &&
        (r.input || r.heads.some((h) => h.content))
      )
        ledger.held.add(r.path);
    }
    await consistent(store, idx);
    check();
    return {
      equal: ledger.base.size,
      held: ledger.held.size,
      apply: async () => {
        check();
        ensure(this.badLedger && this.s === s);
        const again = await scan(
          this.local(report, check),
          s,
          read.task,
          idx,
          emptyLedger(),
          new Map(),
        );
        ensure(again.signature === read.signature, "文件已变化，请重新核对。");
        await consistent(store, idx);
        const next = {
          ...s,
          ready: false,
          review: "已重建本机记录，所有差异保留待核对",
          generation: uuid(),
          replacedLedger: s.ledger,
          witness: idx.tips,
        };
        check();
        next.ledger = await writeLedger(v, next, ledger);
        check();
        this.settings.save(next);
        this.ledger = ledger;
        this.badLedger = false;
        this.loadingError = "";
        this.loaded = true;
        this.fingerprints.invalidate();
        this.refresh();
      },
    };
  }
  async keepRemote(
    plan: Plan,
    paths: Set<string>,
    keep: boolean,
    report: Report,
    guard: () => void,
  ) {
    const s = this.state();
    ensure(
      s.ready &&
        s.mode === "oneway" &&
        plan.task === "upload" &&
        plan.state === s &&
        paths.size &&
        !s.pause &&
        !s.pending &&
        !s.inFlight,
    );
    const {
      plan: latest,
      valid,
      store,
    } = await this.inspect("upload", report, guard);
    ensure(latest.signature === plan.signature, "清单已改变，请重新核对。");
    const kept = new Set(this.ledger.kept);
    let count = 0;
    for (const row of latest.rows)
      if (paths.has(row.path)) {
        ensure(cloudOnly(row));
        const head = row.heads[0]!;
        if (keep) kept.add(head.version);
        else kept.delete(head.version);
        count++;
      }
    ensure(count === paths.size);
    await consistent(store, latest.index);
    valid();
    this.ledger.kept = kept;
    await this.persist(s);
  }
  async approve(plan: Plan, store: Store, enableUpload = false) {
    const current = this.state();
    ensure(
      current === plan.state &&
        !current.pause &&
        !current.pending &&
        !current.inFlight &&
        current.generation === plan.generation,
    );
    if (enableUpload)
      ensure(
        current.mode === "oneway" &&
          !current.ready &&
          !current.retryJournal &&
          !current.manualResume,
      );
    const s = enableUpload ? { ...current, autoUpload: true } : current;
    if (s.returning) {
      await flush(this.app, this.check);
      const freshPlan = await scan(
        plan.local,
        s,
        plan.task,
        plan.index,
        this.ledger,
        intents(this.app, s),
        plan.notesOnly,
      );
      ensure(
        freshPlan.signature === plan.signature,
        "切换后请在范围完整且不受限时重新核对。",
      );
    }
    await consistent(store, plan.index);
    this.check();
    this.ledger.seen = new Set(plan.index.ids);
    s.witness = plan.index.tips;
    for (const r of plan.rows) {
      const h = r.heads[0];
      if (h?.content === null && r.base?.hash)
        this.ledger.ignored.add(h.version);
    }
    if (s.returning) {
      for (const row of plan.rows) {
        if (row.kind === "held") this.ledger.held.add(row.path);
        if (
          row.kind === "defer" ||
          row.kind === "exclude" ||
          row.kind === "check"
        ) {
          // Only a verified content match may restore authority after a scope gap.
          this.ledger.base.delete(row.path);
        }
      }
    }
    s.returning = undefined;
    s.name = plan.index.name;
    s.checked = Date.now();
    s.ready = true;
    s.review = "";
    s.recent = {
      ...plan.stats,
      up: 0,
      down: 0,
      removed: 0,
      at: Date.now(),
      task: plan.task,
      origin: "manual",
    };
    await this.persist(s);
    this.refresh();
  }
  releaseManual() {
    const s = this.state();
    this.check();
    ensure(
      s.manualResume &&
        s.ready &&
        !s.pending &&
        !s.pause &&
        !s.retryJournal &&
        !s.inFlight &&
        !this.running,
    );
    s.manualResume = undefined;
    this.completed(s);
    this.settings.save(s);
    this.refresh();
  }
  async inspectRetry(guard: () => void) {
    const s = this.state(),
      receipt = s.retryJournal;
    ensure(receipt && !s.pending);
    const id = hashText(receipt);
    const store = (await this.drive(guard)).store(s.id);
    const index = await openIndex(store, this.ledger.seen, this.cache);
    const { paths } = await pendingRows(store, receipt, s.device);
    guard();
    if (index.ids.has(id)) {
      s.pending = {
        kind: "journal",
        id,
        origin: s.retryOrigin ?? "manual",
        receipt,
        task: s.mode === "sync" ? "sync" : "upload",
      };
      this.settings.save(s);
      await this.recheck(guard);
      return;
    }
    return {
      count: paths.size,
      isolate: async () => {
        guard();
        ensure(s === this.s && receipt === s.retryJournal);
        await consistent(store, index);
        await preserve(this.app.vault, receipt, id, true);
        guard();
        const ledger = await readLedger(this.app.vault, s);
        for (const path of paths.keys()) ledger.held.add(path);
        guard();
        this.ledger = ledger;
        s.ready = false;
        s.review = "已隔离未决路径，请检查最新差异";
        this.completed(s);
        s.manualResume = undefined;
        s.retryJournal = undefined;
        s.retryOrigin = undefined;
        s.inFlight = undefined;
        s.pause = "";
        s.generation = uuid();
        await this.persist(s);
      },
    };
  }
  receiptFailure(s: LocalState, error: unknown) {
    if (
      this.off ||
      this.s !== s ||
      !(s.pending || s.inFlight) ||
      s.pause ||
      this.retryAt > Date.now()
    )
      return;
    try {
      this.check();
      if (transient(error)) {
        this.retry = waitTime(error, this.retry);
        this.retryAt = s.retryAt = Date.now() + this.retry;
      } else s.pause = "上次传输仍待核验：" + reason(error);
      this.settings.save(s);
    } catch {
      this.loadingError = "无法保存核验状态，已暂停。请重新打开插件。";
    }
  }
  async recheck(guard: () => void, automatic = false) {
    ensure(!this.running);
    this.running = true;
    this.status = "正在检查";
    try {
      this.refresh();
      await this.verifyOutstanding(guard, automatic);
    } finally {
      this.running = false;
      this.refresh();
    }
  }
  private async verifyOutstanding(guard: () => void, automatic: boolean) {
    const s = this.state();
    let reviewedUpload =
      resumable(s) ||
      (s.mode === "oneway" &&
        s.ready &&
        !s.review &&
        !s.returning &&
        !s.pending &&
        !s.retryJournal &&
        !s.manualResume &&
        s.upload?.origin === "automatic");
    if (automatic)
      ensure(
        !s.pause &&
          s.ready &&
          (s.inFlight === "automatic" || s.pending?.origin === "automatic"),
      );
    const d = await this.drive(guard),
      store = d.store(s.id);
    // List both directories afresh. Only unchanged verified index records can
    // be reused; the outstanding receipt itself is still read independently.
    const idx = await openIndex(store, this.ledger.seen, this.cache);
    const persisted = await readLedger(this.app.vault, s);
    guard();
    this.lastIssue = "";
    if (s.pending) {
      const { id, kind, origin, task, receipt } = s.pending;
      if ((await store.list(kind)).has(id)) {
        await verified(store, kind, id);
        if (kind === "journal") {
          ensure(idx.ids.has(id), "云端列表暂不一致，请稍后再试。");
          const stats = emptyStats();
          for (const v of idx.versions.values()) {
            if (v.commit !== id) continue;
            ensure(v.device === s.device);
            if (!v.content) stats.removed++;
            else stats.up++;
            if (
              idx.heads.get(v.path)?.length !== 1 ||
              idx.heads.get(v.path)?.[0]?.commit !== id
            ) {
              stats.pending++;
              continue;
            }
            if (!v.directory)
              persisted.base.set(v.path, {
                version: v.version,
                hash: v.content?.hash ?? null,
              });
          }
          if (task) {
            // Rechecking by hand does not change who owned the upload.
            // Keep an existing approval only for this complete, current
            // receipt. A later edit still needs its own fresh plan.
            if (
              !automatic &&
              task === "upload" &&
              (origin === "manual"
                ? s.manualResume === task
                : s.inFlight === origin && s.autoUpload && !s.manualResume) &&
              s.mode === "oneway" &&
              s.ready &&
              !s.review &&
              !s.returning &&
              !s.old &&
              !s.retryJournal &&
              s.upload?.origin === origin &&
              s.upload.items === stats.up &&
              stats.up &&
              !stats.pending &&
              !stats.removed &&
              receipt &&
              hashText(receipt) === id
            ) {
              reviewedUpload = true;
              s.manualResume = undefined;
            }
            this.completed(s);
            if (
              (automatic || (reviewedUpload && origin === "automatic")) &&
              task === "upload" &&
              s.verifyFull &&
              stats.up &&
              !stats.pending
            )
              s.pointCommit = pointCommit(s, id);
            mark(s, { ...stats, task, origin, at: Date.now() });
          }
        } else {
          persisted.checkpoints.add(id);
          s.pointCommit = undefined;
        }
        s.retryJournal = undefined;
        s.retryOrigin = undefined;
      } else {
        ensure(receipt, "未查明提交结果。已保留原记录，请稍后重新核验。");
        if (kind === "journal" && task) {
          s.retryJournal = receipt;
          s.retryOrigin = origin;
        } else {
          // Metadata-only writes have no file operation to replay. Retain the
          // original receipt and block automatic continuation until review.
          await preserve(this.app.vault, receipt, id, true);
          automatic = false;
          s.nextFull = Date.now() + 86400000;
          this.lastIssue =
            "名称或恢复点提交尚未列出，已保留回执，不重放；请检查远程库。";
        }
      }
    }
    guard();
    this.ledger = persisted;
    this.ledger.seen = new Set(idx.ids);
    s.witness = idx.tips;
    s.pending = undefined;
    s.inFlight = undefined;
    s.pause = "";
    if (!automatic && !reviewedUpload) {
      s.ready = false;
      s.review = "已核对上次状态，请检查最新差异";
    }
    this.retryAt = 0;
    s.retryAt = 0;
    this.retry = 0;
    await this.persist(s);
  }

  async run(
    task: Task,
    origin: Origin,
    notify: Report,
    guard: () => void,
    preview?: Plan,
    acceptNew = false,
    choices?: Map<string, Choice>,
  ): Promise<Outcome> {
    const s = this.state(),
      auto = origin === "automatic";
    ensure(
      !this.running &&
        this.loaded &&
        !this.loadingError &&
        s.ready &&
        !s.review &&
        !s.pause &&
        !s.pending &&
        !s.inFlight,
      "请完成核对后再传输。",
    );
    ensure(
      !auto ||
        (eligible(s) &&
          (s.mode === "sync" ? task === "sync" : task === "upload")),
    );
    ensure(task === "sync" || auto || preview, "单向传输需要先预览。");
    this.running = true;
    this.status = "正在检查";
    this.phase = "";
    const report: Report = (message) => {
      if (message !== this.phase) {
        this.phase = message;
        this.refresh();
      }
      notify(message);
    };
    this.refresh();
    const previousManual = s.manualResume;
    let stage: "exclusive" | "local" | "remote" = "exclusive";
    const claimManual = () => {
      if (auto || s.manualResume) return;
      s.manualResume = task;
      s.pointCommit = undefined;
      this.settings.save(s);
    };
    let result: Stats | undefined;
    try {
      await checkExclusive(this.app.vault);
      stage = "local";
      const check = () => {
        this.check();
        guard();
        if (auto && window.document.hidden)
          throw new NetworkPause("应用不在前台。");
      };
      check();
      const network = await this.prepareTransfer(s, report, check, preview);
      check();
      network.check();
      // Ownership begins after local preflight but before the first remote
      // request. A blocked retry must not disturb the original receipt.
      stage = "remote";
      claimManual();
      const { store, plan, deletes, valid } = await this.readPlan(
        s,
        task,
        report,
        check,
        network,
        auto,
      );
      ensure(
        !preview || preview.signature === plan.signature,
        "文件或范围已变化，请重新查看差异。",
      );
      let receiptRows: Map<string, Mutation> | undefined;
      if (s.retryJournal && plan.index.ids.has(hashText(s.retryJournal))) {
        s.retryJournal = undefined;
        s.retryOrigin = undefined;
      }
      if (s.retryJournal) {
        ensure(
          !auto || s.retryOrigin === "automatic",
          "手动未决任务必须单独核对。",
        );
        const prior = await pendingRows(store, s.retryJournal, s.device);
        receiptRows = prior.paths;
        const byPath = new Map(plan.rows.map((r) => [r.path, r]));
        ensure(
          plan.task !== "download" &&
            prior.tips.join() === plan.index.tips.join() &&
            [...prior.paths].every(([path, m]) => {
              const r = byPath.get(path);
              return (
                r &&
                (m.directory
                  ? r.kind === "folder" || r.kind === "confirm"
                  : m.content
                    ? r.input?.hash === m.content.hash
                    : !r.input)
              );
            }),
          "原提交涉及的文件已变化，请检查未决提交。",
        );
      }
      const remember = (
        kind: "journal" | "checkpoint",
        id: string,
        receipt?: string,
      ) => {
        valid();
        if (s.retryJournal)
          ensure(
            kind === "journal" && hashText(s.retryJournal) === id,
            "正在等待原提交核验。",
          );
        s.pending = { id, origin, kind, receipt, task };
        s.retryJournal = undefined;
        s.retryOrigin = undefined;
        this.settings.save(s);
      };
      const commit = async () => {
        valid();
        const receipt = s.pending;
        if (
          auto &&
          task === "upload" &&
          s.verifyFull &&
          receipt?.kind === "journal" &&
          result?.up &&
          !result.pending
        )
          s.pointCommit = pointCommit(s, receipt.id);
        try {
          // Persist the verified result in the same settings revision as
          // removal of the receipt. A restart after this point must not
          // show staged bytes as uncommitted or forget the transfer.
          if (receipt?.kind === "journal" && task === "upload" && result) {
            mark(s, { ...result, at: Date.now(), task, origin });
            this.completed(s);
          }
          s.pending = undefined;
          await this.persist(s);
        } catch (e) {
          s.pending = receipt;
          throw e;
        }
      };
      const changing =
        plan.rows.some((r) =>
          [
            "upload",
            "download",
            "mkdir",
            "deleteLocal",
            "deleteRemote",
            "folder",
          ].includes(r.kind),
        ) ||
        choices?.size ||
        acceptNew;
      if (changing) {
        await verifyLedger(this.app.vault, s);
        valid();
        const writes =
          plan.stats.up ||
          plan.rows.some((r) => r.kind === "deleteRemote") ||
          (choices &&
            [...choices.values()].some((c) => c.decision !== "remote")) ||
          acceptNew;
        if (writes) {
          const attempt = approval(plan, acceptNew, choices);
          if (s.attempt !== attempt) finishUpload(s);
          s.attempt = attempt;
        }
        s.inFlight = origin;
        this.settings.save(s);
      }
      this.writing = plan.local;
      this.dirty = false;
      this.status = !changing
        ? "正在检查"
        : task === "sync"
          ? "正在同步"
          : task === "upload"
            ? "正在上传"
            : "正在下载";
      this.refresh();
      if (task === "upload")
        this.session = new UploadSession(s, origin, (checkpoint) => {
          valid();
          if (checkpoint) {
            this.settings.save(s);
            this.hints("checkpoint", s);
          }
          this.refresh();
          notify(this.phase);
        });
      const action = {
        report,
        origin,
        acceptNew,
        choices,
        cache: this.cache,
        retry: () => s.retryJournal,
        drafts: this.drafts,
        session: this.session,
        receipt: receiptRows,
        progress: (value: Stats) => {
          result = value;
        },
        remember,
        commit,
        verify: async () => {
          valid();
        },
      };
      const out = await execute(plan, store, this.ledger, action);
      result = out.stats;
      if (out.index !== plan.index || (task === "upload" && !s.retryJournal))
        this.completed(s);
      if (out.settled.size && deletes.size) {
        const current = intents(this.app, s);
        for (const path of out.settled)
          if (
            JSON.stringify(current.get(path)) ===
            JSON.stringify(deletes.get(path))
          )
            current.delete(path);
        putIntents(this.app, s, current);
      }
      valid();
      if (result.down || result.removed) {
        for (const row of plan.rows) {
          if (
            row.kind === "download" ||
            row.kind === "deleteLocal" ||
            choices?.has(row.path)
          ) {
            const file = this.app.vault.getFileByPath(row.path);
            if (file) this.fingerprints.invalidate(file);
          }
        }
      }
      s.name = out.index.name;
      s.witness = out.index.tips;
      const outcome: Outcome = {
        stats: result,
        notesOnly: plan.notesOnly,
        unstable: out.unstable,
      };
      if (out.unstable)
        outcome.info =
          out.unstable + " 项文件仍在写入或长度不符，已保留原版本。";
      await this.preview.refresh(this.app, s, plan.rows, this.ledger);
      const daily =
        task === "sync" &&
        auto &&
        (s.nextFull ?? 0) <= Date.now() &&
        !result.up &&
        !result.down &&
        !result.removed;
      // No automatic point work on an empty vault open. A dropped connection
      // after publishing may still need to verify that exact submission.
      const uploadPoint =
        task === "upload" &&
        (!auto ||
          !!result.up ||
          (out.index.tips.length === 1 &&
            s.pointCommit === pointCommit(s, out.index.tips[0]!)));
      if (
        (uploadPoint || daily) &&
        !choices?.size &&
        !s.retryJournal &&
        s.verifyFull &&
        !result.pending &&
        !result.deferred &&
        !result.failed &&
        !plan.notesOnly
      ) {
        try {
          const created = await point(
            store,
            out.index,
            s,
            this.ledger,
            plan.local,
            deletes,
            { remember, check: async () => valid() },
            true,
            plan.notesOnly,
            undefined,
            auto && task === "upload" ? this.cache : undefined,
          );
          if (created) outcome.point = created.id;
          s.nextFull = Date.now() + 86400000;
        } catch (e) {
          if (s.pending || transient(e) || e instanceof UserStop) throw e;
          s.nextFull = Date.now() + 3600000;
          outcome.info = "整库恢复点未创建：" + reason(e);
          result.pending++;
        }
      }
      valid();
      s.pointCommit = undefined;
      mark(s, { ...result, at: Date.now(), task, origin });
      if (
        !auto &&
        s.manualResume === task &&
        (!previousManual || !choices?.size) &&
        !s.retryJournal
      )
        s.manualResume = undefined;
      s.inFlight = undefined;
      s.retryAt = 0;
      await commit();
      if (
        task !== "download" &&
        !plan.notesOnly &&
        !s.pending &&
        !s.retryJournal &&
        !s.attempt &&
        !s.pause &&
        !s.review &&
        s.ready &&
        !choices?.size &&
        !result.pending &&
        !result.deferred &&
        !result.failed
      ) {
        try {
          const receipt = await reclaim(
            store,
            out.index,
            s.device,
            policy(this.app),
            this.ledger,
            valid,
            Date.now(),
            this.cleared,
            (path, size) =>
              path !== undefined
                ? fileScope(s, path) && plan.local.supports(size!)
                : !!plan.local.stream &&
                  s.sendFiles &&
                  s.receiveFiles &&
                  !s.exclude,
          );
          if (receipt.index !== out.index) {
            valid();
            this.ledger.seen = new Set(receipt.index.ids);
            s.witness = receipt.index.tips;
            await this.persist(s);
          }
        } catch (error) {
          valid();
          outcome.info = "本轮传输已完成，历史清退待核验：" + reason(error);
        }
      }
      this.lastIssue = outcome.info ?? "";
      this.retry = 0;
      this.retryAt = 0;
      return outcome;
    } catch (e) {
      if (stage === "local" && e instanceof NetworkPause) throw e;
      this.dirty = true;
      // A deliberate stop is not a transport failure. Do not release the
      // manual owner or clear the in-flight barrier: a restart must still
      // verify the batch, especially when the commit may already exist.
      const stopped = !auto && e instanceof UserStop;
      this.lastIssue = stopped ? "" : reason(e);
      try {
        this.check();
        // Failed saves and explicit stops still need the manual barrier.
        if (stage === "local") claimManual();
        if (e instanceof SlotLost) s.pending = undefined;
        if (transient(e) && auto) {
          if (!s.pending) s.inFlight = undefined;
          this.retry = waitTime(e, this.retry);
          this.retryAt = s.retryAt = Date.now() + this.retry;
        } else if (s.pending) s.pause = "上次提交结果待核验。";
        else if (!stopped && (s.inFlight || auto)) s.pause = this.lastIssue;
        const stats = result ?? emptyStats();
        // A superseded plan needs revalidation, not a failed-file count.
        const recheck = auto && !s.pending && changedPlan(e);
        if (!recheck && !(e instanceof UserStop)) stats.failed++;
        mark(s, {
          ...stats,
          at: Date.now(),
          task,
          origin,
          ...(recheck && { recheck }),
        });
        this.settings.save(s);
        if (s.upload) this.hints("checkpoint", s);
      } catch {
        this.loadingError = "上次任务记录未保存，请重新打开插件核验。";
      }
      throw e;
    } finally {
      this.writing = undefined;
      this.session = undefined;
      this.running = false;
      this.phase = "";
      this.refresh();
    }
  }
  async maintain(report: Report) {
    await cleanup(this.app.vault, policy(this.app), report);
  }
  async restoreFile(
    path: string,
    current: TFile | undefined,
    expected: string | undefined,
    src: { size: number; hash: string },
    chunks: AsyncIterable<ArrayBuffer>,
    report: Report,
    guard: () => void,
    verify?: () => Promise<void>,
  ) {
    const local = this.local(report, guard),
      s = this.s;
    await flush(this.app, guard);
    const input = current ? await local.checkedInput(current) : undefined;
    if (input) input.hash = expected;
    if (s && !s.old) {
      this.ledger.held.add(path);
      this.refresh();
      await this.persist(s);
    }
    try {
      this.writing = local;
      await local.apply(
        path,
        input,
        src,
        chunks,
        async () => {
          guard();
          await verify?.();
        },
        undefined,
        true,
      );
    } finally {
      this.writing = undefined;
    }
  }
  async makePoint(store: Store, idx: Index, report: Report, guard: () => void) {
    const s = this.state();
    ensure(
      !s.inFlight &&
        !s.pending &&
        !s.retryJournal &&
        networkScope(s.network) === "all",
    );
    await flush(this.app, guard);
    const p = await point(
      store,
      idx,
      s,
      this.ledger,
      this.local(report, guard),
      intents(this.app, s),
      {
        check: async () => guard(),
        remember: (kind, id, receipt) => {
          guard();
          s.pending = { id, kind, receipt, origin: "manual" };
          this.settings.save(s);
        },
      },
      false,
    );
    guard();
    s.pending = undefined;
    await this.persist(s);
    return p;
  }
}
