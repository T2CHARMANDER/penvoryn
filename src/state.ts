import type { App } from "obsidian";
import type { NetworkMode } from "./mobile-network";
import { ensure, isRecord, validId, uuid, hasControl, utf8, hex } from "./core";
import { sha256 } from "@noble/hashes/sha2.js";
import { exclusions } from "./obsidian/vault-preview";

export const bindingKey = "baidu-vault-sync-binding-v1";
const unboundModeKey = "penvoryn-unbound-mode-v1";
export type Mode = "sync" | "oneway";
export type Task = "sync" | "upload" | "download";
export type Origin = "manual" | "automatic";
export type Stats = {
  up: number;
  down: number;
  removed: number;
  pending: number;
  excluded: number;
  deferred: number;
  unchanged: number;
  failed: number;
  skipped: number;
};
export const emptyStats = (): Stats => ({
  up: 0,
  down: 0,
  removed: 0,
  pending: 0,
  excluded: 0,
  deferred: 0,
  unchanged: 0,
  failed: 0,
  skipped: 0,
});
export type Result = Stats & {
  at: number;
  task: Task;
  origin: Origin;
  recheck?: boolean;
};
export type Rules = {
  mode: Mode;
  autoSync: boolean;
  autoUpload: boolean;
  confirmNew: boolean;
  sendFiles: boolean;
  receiveFiles: boolean;
  exclude: string;
  network: NetworkMode;
  verifyFull: boolean;
};
// Small bounded progress record. Neither statistics nor an address hint
// authorizes a write or constitutes a published remote version.
export type UploadWork = {
  v: 1;
  origin: Origin;
  items: number;
  blocks: number;
  verified: number;
  checking: number;
};
export type LocalState = Rules & {
  v: 3;
  device: string;
  id: string;
  name: string;
  generation: string;
  ready: boolean;
  pause: string;
  checked: number;
  retryJournal?: string;
  retryOrigin?: Origin;
  attempt?: string;
  upload?: UploadWork;
  nextFull?: number;
  lastPoint?: number;
  // Scope + submitted journal id, never a time or a replayable file operation.
  pointCommit?: string;
  scanLegacyAt?: number;
  witness?: string[];
  replacedLedger?: string;
  legacyNotice?: "changed" | "unknown" | "same" | "absent";
  retryAt?: number;
  last?: Result;
  recent?: Result;
  ledger: string;
  review: string;
  pending?: {
    id: string;
    origin: Origin;
    kind: "journal" | "checkpoint";
    receipt?: string;
    task?: Task;
  };
  inFlight?: Origin;
  manualResume?: Task;
  returning?: boolean;
  old?: {
    id: string;
    source: "sync" | "archive";
    review: boolean;
    root?: string;
  };
};
export type Storage = Pick<App, "loadLocalStorage" | "saveLocalStorage">;
export const hashText = (s: string) => hex(sha256(utf8(s)));
export const isHash = (x: unknown): x is string =>
  typeof x === "string" && /^[0-9a-f]{64}$/.test(x);
export const uint = (x: unknown): x is number =>
  typeof x === "number" && Number.isSafeInteger(x) && x >= 0;
export const nameOf = (s: string) => {
  const n = s.trim().normalize("NFC");
  ensure(
    n &&
      Array.from(n).length <= 80 &&
      !hasControl(n) &&
      !/[\x7f-\x9f\u2028-\u202e\u2066-\u2069]/.test(n),
    "请填写 1 至 80 个字符的远程库名称，不能含控制字符。",
  );
  return n;
};
export function fresh(
  device: string,
  id: string,
  name: string,
  mode: Mode = "sync",
): LocalState {
  ensure(validId(device) && validId(id) && device !== id);
  return initial(device, id, name, mode);
}
function initial(
  device: string,
  id: string,
  name: string,
  mode: Mode,
): LocalState {
  return {
    v: 3,
    device,
    id,
    name: nameOf(name),
    mode,
    autoSync: false,
    autoUpload: false,
    confirmNew: true,
    sendFiles: false,
    receiveFiles: false,
    exclude: "",
    network: "all",
    verifyFull: false,
    generation: uuid(),
    ready: false,
    pause: "",
    checked: 0,
    ledger: "",
    review: "",
  };
}
function isTask(t: unknown): t is Task {
  return t === "sync" || t === "upload" || t === "download";
}
function result(x: unknown) {
  return (
    isRecord(x) &&
    uint(x.at) &&
    isTask(x.task) &&
    (x.origin === "automatic" || x.origin === "manual") &&
    (x.recheck === undefined || typeof x.recheck === "boolean") &&
    Object.keys(emptyStats()).every((k) => uint(x[k]))
  );
}
export function checked(s: unknown): asserts s is LocalState {
  ensure(
    isRecord(s) &&
      s.v === 3 &&
      validId(s.device) &&
      validId(s.id) &&
      // A v1 creator's remote ID was its device ID. This is valid only
      // inside the read-only upgrade view, never in a working binding.
      (s.device !== s.id ||
        (isRecord(s.old) && s.old.source === "sync" && s.old.id === s.id)) &&
      typeof s.name === "string" &&
      nameOf(s.name) === s.name &&
      validId(s.generation) &&
      (s.mode === "sync" || s.mode === "oneway") &&
      [
        s.autoSync,
        s.autoUpload,
        s.sendFiles,
        s.receiveFiles,
        s.ready,
        s.confirmNew,
        s.verifyFull,
      ].every((x) => typeof x === "boolean") &&
      (s.network === "wifi" || s.network === "notes" || s.network === "all") &&
      typeof s.exclude === "string" &&
      uint(s.checked) &&
      (s.retryJournal === undefined || typeof s.retryJournal === "string") &&
      (s.retryOrigin === undefined ||
        s.retryOrigin === "manual" ||
        s.retryOrigin === "automatic") &&
      (s.attempt === undefined || isHash(s.attempt)) &&
      (s.upload === undefined ||
        (isRecord(s.upload) &&
          s.upload.v === 1 &&
          isHash(s.attempt) &&
          (s.upload.origin === "manual" || s.upload.origin === "automatic") &&
          uint(s.upload.items) &&
          uint(s.upload.blocks) &&
          uint(s.upload.verified) &&
          uint(s.upload.checking))) &&
      (s.nextFull === undefined || uint(s.nextFull)) &&
      (s.lastPoint === undefined || uint(s.lastPoint)) &&
      (s.pointCommit === undefined || isHash(s.pointCommit)) &&
      (s.witness === undefined ||
        (Array.isArray(s.witness) && s.witness.every(isHash))) &&
      (s.replacedLedger === undefined || isHash(s.replacedLedger)) &&
      (s.scanLegacyAt === undefined || uint(s.scanLegacyAt)) &&
      (s.legacyNotice === undefined ||
        s.legacyNotice === "changed" ||
        s.legacyNotice === "unknown" ||
        s.legacyNotice === "same" ||
        s.legacyNotice === "absent") &&
      (s.retryAt === undefined || uint(s.retryAt)) &&
      typeof s.pause === "string" &&
      typeof s.review === "string" &&
      (s.ledger === "" || isHash(s.ledger)) &&
      (s.last === undefined || result(s.last)) &&
      (s.recent === undefined || result(s.recent)) &&
      (s.pending === undefined ||
        (isRecord(s.pending) &&
          isHash(s.pending.id) &&
          (s.pending.receipt === undefined ||
            (typeof s.pending.receipt === "string" &&
              hashText(s.pending.receipt) === s.pending.id)) &&
          (s.pending.task === undefined || isTask(s.pending.task)) &&
          (s.pending.origin === "manual" || s.pending.origin === "automatic") &&
          (s.pending.kind === "journal" || s.pending.kind === "checkpoint"))) &&
      (s.returning === undefined || typeof s.returning === "boolean") &&
      (s.manualResume === undefined ||
        s.manualResume === "upload" ||
        s.manualResume === "download" ||
        s.manualResume === "sync") &&
      (s.inFlight === undefined ||
        s.inFlight === "manual" ||
        s.inFlight === "automatic") &&
      (s.old === undefined ||
        (isRecord(s.old) &&
          s.old.id === s.id &&
          s.ready === false &&
          s.autoUpload === false &&
          s.ledger === "" &&
          s.pending === undefined &&
          s.inFlight === undefined &&
          s.retryJournal === undefined &&
          s.manualResume === undefined &&
          (s.old.source === "sync" || s.old.source === "archive") &&
          typeof s.old.review === "boolean" &&
          (s.old.root === undefined ||
            (s.old.source === "archive" && isHash(s.old.root))))),
    "本机连接记录异常，未启动传输。请保留原记录并核验。",
  );
}

// Read through old settings, never schedule them. Preserve the original record,
// including unknown in-flight state, before replacing the single binding slot.
export function decode(raw: unknown): LocalState | undefined {
  if (raw == null) return;
  if (isRecord(raw) && (raw.v === 1 || raw.v === 2)) {
    ensure(
      validId(raw.device) &&
        validId(raw.id) &&
        (raw.v === 1 || raw.device !== raw.id) &&
        typeof raw.name === "string" &&
        typeof raw.last === "string",
      "旧绑定不可读，保留原记录。",
    );
    const s = initial(
      raw.device,
      raw.id,
      raw.name,
      raw.v === 1 && raw.mode === "both" ? "sync" : "oneway",
    );
    if (raw.v === 1) {
      ensure(
        (raw.mode === "both" || raw.mode === "push" || raw.mode === "pull") &&
          typeof raw.auto === "boolean" &&
          typeof raw.attachments === "boolean" &&
          typeof raw.exclude === "string" &&
          typeof raw.controlled === "boolean" &&
          Array.isArray(raw.base) &&
          Array.isArray(raw.cache),
      );
      ensure(
        raw.network === undefined ||
          raw.network === "wifi" ||
          raw.network === "notes" ||
          raw.network === "all",
      );
      s.sendFiles = s.receiveFiles = raw.attachments;
      s.autoSync = raw.mode === "both" && raw.auto;
      s.exclude = raw.exclude;
      s.network = raw.network ?? "all";
      s.confirmNew = raw.controlled;
    } else {
      ensure(raw.purpose === "upload" && (raw.last === "" || isHash(raw.last)));
      s.sendFiles = s.receiveFiles = true;
    }
    s.old = {
      source: raw.v === 1 ? "sync" : "archive",
      id: raw.id,
      review: !!raw.pending || !!raw.drafts,
      ...(raw.v === 2 && isHash(raw.last) ? { root: raw.last } : {}),
    };
    s.review = "旧版数据未迁移";
    checked(s);
    return s;
  }
  return binding(raw);
}
// Retire only the obsolete v3 fields. Never convert their values into work.
function binding(raw: unknown): LocalState {
  checked(raw);
  const clean = { ...raw };
  for (const key of ["minutes", "hour", "due", "maintenance", "inspectedAt"])
    Reflect.deleteProperty(clean, key);
  return clean;
}
export class Settings {
  private expected: string;
  private raw: unknown;
  value?: LocalState;
  constructor(private app: Storage) {
    this.raw = app.loadLocalStorage(bindingKey);
    this.expected = JSON.stringify(this.raw ?? null);
    this.value = decode(JSON.parse(JSON.stringify(this.raw ?? null)));
  }
  check() {
    ensure(
      JSON.stringify(this.app.loadLocalStorage(bindingKey) ?? null) ===
        this.expected,
      "连接记录已被其他窗口修改，请重新打开插件。",
    );
  }
  // Only after the associated ledger and current window have been checked.
  normalize() {
    this.check();
    if (
      isRecord(this.raw) &&
      this.raw.v === 3 &&
      this.value &&
      this.expected !== JSON.stringify(this.value)
    )
      this.save(this.value);
  }
  // While bound, only the active state decides the mode. Before connecting
  // there is no remote ID, journal, or scope to create just for this choice.
  get mode(): Mode {
    return (
      this.value?.mode ??
      (this.app.loadLocalStorage(unboundModeKey) === "oneway"
        ? "oneway"
        : "sync")
    );
  }
  chooseUnboundMode(mode: Mode) {
    this.check();
    ensure(!this.value && (mode === "sync" || mode === "oneway"));
    this.app.saveLocalStorage(unboundModeKey, mode);
    ensure(
      this.app.loadLocalStorage(unboundModeKey) === mode,
      "未能保存传输模式。",
    );
  }
  previous(device: string, id: string) {
    ensure(validId(device) && validId(id));
    const raw: unknown = this.app.loadLocalStorage(
      "penvoryn-paused-" + device + "-" + id,
    );
    if (raw == null) return;
    const saved = binding(raw);
    ensure(
      saved.device === device &&
        saved.id === id &&
        !saved.old &&
        !saved.ready &&
        !saved.pending &&
        !saved.inFlight &&
        !saved.retryJournal,
    );
    return { ...saved };
  }
  park(previous: LocalState) {
    this.check();
    ensure(
      !previous.old &&
        this.value === previous &&
        !previous.inFlight &&
        !previous.retryJournal &&
        !previous.pending,
    );
    const inactive = {
      ...previous,
      ready: false,
      returning: true,
      pointCommit: undefined,
      attempt: undefined,
      upload: undefined,
      generation: uuid(),
      review: "重新连接：核对差异，不沿用旧删除与批准",
    };
    checked(inactive);
    const text = JSON.stringify(inactive);
    this.app.saveLocalStorage(
      "penvoryn-paused-" + previous.device + "-" + previous.id,
      JSON.parse(text),
    );
    ensure(
      JSON.stringify(this.previous(previous.device, previous.id)) === text,
      "未能保留原绑定，已停止切换。",
    );
  }
  async backup(put: (text: string, id: string) => Promise<void>) {
    this.check();
    if (isRecord(this.raw) && this.raw.v !== 3) {
      await put(this.expected, hashText(this.expected));
      this.check();
      this.backed = this.expected;
    }
  }
  private backed = "";
  save(value?: LocalState) {
    if (value) {
      checked(value);
      ensure(!value.old || !value.ready);
    }
    this.check();
    ensure(
      !isRecord(this.raw) || this.raw.v === 3 || this.backed === this.expected,
      "旧设置尚未保留，未切换。",
    );
    if (!value && this.value)
      this.app.saveLocalStorage(unboundModeKey, this.value.mode);
    const raw = JSON.stringify(value ?? null);
    this.app.saveLocalStorage(bindingKey, JSON.parse(raw));
    ensure(
      JSON.stringify(this.app.loadLocalStorage(bindingKey) ?? null) === raw,
      "设置未能安全保存，自动操作已停止。",
    );
    this.raw = JSON.parse(raw);
    this.value = value;
    this.expected = raw;
  }
}
export function change(s: LocalState, rules: Rules, explicitNew = false) {
  ensure(
    s.mode === rules.mode || (!s.pause && !s.manualResume),
    "请先处理上次任务，再切换传输模式。",
  );
  ensure(
    !s.old && !s.pending && !s.inFlight && !s.retryJournal,
    "请先查明上次任务结果。",
  );
  const proposed = exclusions(rules.exclude);
  const previous = exclusions(s.exclude);
  const samePaths =
    proposed.coveredBy(previous) && previous.coveredBy(proposed);
  const next = { ...s, pointCommit: undefined };
  for (const key of [
    "mode",
    "autoSync",
    "autoUpload",
    "sendFiles",
    "receiveFiles",
    "confirmNew",
    "exclude",
    "network",
    "verifyFull",
  ] as const)
    Object.assign(next, { [key]: rules[key] });
  if (samePaths) next.exclude = s.exclude;
  const wider =
    !previous.coveredBy(proposed) || (next.sendFiles && !s.sendFiles);
  if (
    !explicitNew &&
    (wider ||
      (s.mode !== "oneway" &&
        (!samePaths ||
          next.sendFiles !== s.sendFiles ||
          next.network !== s.network)))
  )
    next.confirmNew = true;
  checked(next);
  const sameScope =
    next.mode === s.mode &&
    next.exclude === s.exclude &&
    next.sendFiles === s.sendFiles &&
    next.receiveFiles === s.receiveFiles &&
    next.network === s.network &&
    next.confirmNew === s.confirmNew &&
    next.verifyFull === s.verifyFull;
  if (
    sameScope &&
    next.autoSync === s.autoSync &&
    next.autoUpload === s.autoUpload
  )
    return s;
  // Switching automation on or off does not change the approved scope.
  // A one-way rule save is explicit; it cannot propagate a deletion.
  if (
    s.ready &&
    !s.review &&
    !s.returning &&
    !s.pause &&
    !s.manualResume &&
    (sameScope || (s.mode === "oneway" && next.mode === "oneway"))
  ) {
    if (!sameScope) {
      next.generation = uuid();
      next.attempt = undefined;
      next.upload = undefined;
    }
    return next;
  }
  next.attempt = undefined;
  next.upload = undefined;
  next.generation = uuid();
  next.ready = false;
  next.review = "请核对本机范围及尚未处理的差异";
  return next;
}
export const automated = (s: LocalState) =>
  s.mode === "sync" ? s.autoSync : s.autoUpload;
export function eligible(s: LocalState) {
  return (
    s.ready &&
    !s.old &&
    !s.pause &&
    !s.review &&
    !s.pending &&
    !s.inFlight &&
    !s.manualResume &&
    !(s.retryJournal && s.retryOrigin !== "automatic") &&
    automated(s)
  );
}
export function mark(s: LocalState, result: Result) {
  s.checked = result.at;
  s.recent = result;
  if (result.up || result.down || result.removed) s.last = result;
}
