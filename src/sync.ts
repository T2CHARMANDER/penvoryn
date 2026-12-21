import type { App, Vault, TFile } from "obsidian";
import type { Drive } from "./baidu/drive";
import type { NetworkMode } from "./mobile-network";
import {
  draft,
  full,
  grace,
  nextDrafts,
  validDrafts,
  verifyDraft,
  type Draft,
} from "./residue";
import { inventory, exclusions } from "./obsidian/vault-preview";
import {
  archive,
  cleanup,
  defaults,
  MiB,
  root,
  validPath,
  retryHistory,
  pinHistory,
  protectedStage,
} from "./history";
import {
  digest,
  ensure,
  Failure,
  MAX,
  utf8,
  uuid,
  validId,
  json,
  isList,
  isRecord,
  type Report,
} from "./core";

type Channel = Awaited<ReturnType<Drive["channel"]>>;
type TrashFile = (file: TFile) => Promise<boolean | void>;
// Session-only. No timestamp shortcut for a changed head, a pending upload,
// an explicit preview or an object that was invalidated during its read.
export class Fingerprints {
  private data = new Map<
    string,
    { file: TFile; size: number; mtime: number; hash: string }
  >();
  private generation = 0;
  private started = Date.now();
  invalidate(path?: string) {
    this.generation++;
    if (path) this.data.delete(path);
    else {
      this.data.clear();
      this.started = Date.now();
    }
  }
  begin(files: Map<string, TFile>) {
    const age = Date.now() - this.started;
    if (age < 0 || age >= 15 * 60000) this.invalidate();
    else
      for (const path of this.data.keys())
        if (!files.has(path)) this.data.delete(path);
  }
  async fingerprint(v: Vault, f: TFile, expected?: string) {
    const path = f.path,
      { size, mtime } = f.stat,
      item = this.data.get(path);
    if (
      expected &&
      item?.file === f &&
      item.hash === expected &&
      size === item.size &&
      mtime === item.mtime
    )
      return item.hash;
    const gen = this.generation;
    const hash = await digest(await v.readBinary(f));
    if (
      this.generation === gen &&
      f.path === path &&
      f.stat.size === size &&
      f.stat.mtime === mtime
    )
      this.data.set(path, { file: f, size, mtime, hash });
    return hash;
  }
}
type FileVersion = {
  path: string;
  hash: string | null;
  size: number;
  parents: string[];
};
type Commit = {
  v: 1;
  vault: string;
  device: string;
  rev: string;
  time: number;
  changes: FileVersion[];
};
type Version = FileVersion & {
  id: string;
  rev: string;
  time: number;
  device: string;
};
type Scope = "both" | "push" | "pull";
export type Binding = {
  v: 1;
  id: string;
  device: string;
  name: string;
  mode: Scope;
  attachments: boolean;
  network?: NetworkMode;
  exclude: string;
  auto: boolean;
  controlled: boolean;
  pending?: { rev: string; time: number; signature: string };
  drafts?: Draft[];
  base: [string, string][];
  cache: [string, Commit | null][];
  last: string;
  ready: boolean;
};
export function bind(id: string, device: string, name: string): Binding {
  return {
    v: 1,
    id,
    device,
    name,
    mode: "both",
    attachments: false,
    exclude: "",
    auto: false,
    controlled: true,
    base: [],
    cache: [],
    last: "",
    ready: false,
  };
}
const key = "baidu-vault-sync-binding-v1";
// Even a damaged or newer record must not be treated as an empty vault.
export function hasBinding(app: App) {
  return app.loadLocalStorage(key) != null;
}
// Same per-vault slot, disjoint schemas: a crash cannot activate both modes.
// Older clients reject v2 rather than starting their automatic sync engine.
export type UploadBinding = {
  v: 2;
  purpose: "upload";
  id: string;
  device: string;
  name: string;
  last: string;
};
export function uploadBinding(app: App): UploadBinding | undefined {
  return decodeUpload(app.loadLocalStorage?.(key));
}
function validUpload(value: Record<string, unknown>): value is UploadBinding {
  return (
    value.v === 2 &&
    value.purpose === "upload" &&
    validId(value.device) &&
    validId(value.id) &&
    value.id !== value.device &&
    typeof value.name === "string" &&
    value.name.length > 0 &&
    (value.last === "" || hashOk(value.last)) &&
    Object.keys(value).length === 6
  );
}
function decodeUpload(value: unknown) {
  if (!isRecord(value) || value.v !== 2) return;
  ensure(validUpload(value), "上传模式记录异常，已停止。");
  return value;
}
export function saveUpload(
  app: App,
  value: UploadBinding,
  expected?: UploadBinding,
) {
  ensure(
    expected
      ? JSON.stringify(uploadBinding(app)) === JSON.stringify(expected)
      : app.loadLocalStorage(key) == null,
    "库的用途已变化，请重新打开。",
  );
  app.saveLocalStorage(key, value);
  ensure(
    JSON.stringify(uploadBinding(app)) === JSON.stringify(value),
    "上传设置未能保存。",
  );
  sessionCache.delete(app);
}
// v1 permits a cache miss: the immutable ID is mandatory, the payload
// can always be reloaded and verified. Keep only one vault per live app.
const sessionCache = new WeakMap<
  App,
  { id: string; device: string; known: Map<string, Commit | null> }
>();
const recovery = new WeakMap<Binding, Map<string, Commit | null>>();
const hashOk = (h: unknown) =>
  typeof h === "string" && /^[0-9a-f]{64}$/.test(h);
function validCommit(m: unknown): m is Commit {
  return (
    isRecord(m) &&
    m.v === 1 &&
    validId(m.vault) &&
    validId(m.rev) &&
    validId(m.device) &&
    typeof m.time === "number" &&
    Number.isSafeInteger(m.time) &&
    isList(m.changes) &&
    m.changes.length > 0 &&
    m.changes.every(
      (f) =>
        isRecord(f) &&
        typeof f.path === "string" &&
        typeof f.size === "number" &&
        Number.isSafeInteger(f.size) &&
        f.size >= 0 &&
        f.size <= MAX &&
        (hashOk(f.hash) || (f.hash === null && f.size === 0)) &&
        isList(f.parents) &&
        f.parents.every(hashOk),
    )
  );
}
function validBinding(s: unknown): s is Binding {
  return (
    isRecord(s) &&
    s.v === 1 &&
    validId(s.id) &&
    validId(s.device) &&
    (s.drafts === undefined || validDrafts(s.drafts)) &&
    (s.pending === undefined ||
      (isRecord(s.pending) &&
        validId(s.pending.rev) &&
        typeof s.pending.time === "number" &&
        Number.isSafeInteger(s.pending.time) &&
        s.pending.time > 0 &&
        hashOk(s.pending.signature))) &&
    typeof s.name === "string" &&
    typeof s.last === "string" &&
    (s.mode === "both" || s.mode === "push" || s.mode === "pull") &&
    (s.network === undefined ||
      s.network === "all" ||
      s.network === "notes" ||
      s.network === "wifi") &&
    typeof s.exclude === "string" &&
    [s.attachments, s.ready, s.auto, s.controlled].every(
      (x) => typeof x === "boolean",
    ) &&
    isList(s.base) &&
    isList(s.cache) &&
    s.cache.length <= 5000 &&
    s.cache.every(
      (entry): entry is [string, Commit | null] =>
        isList(entry) &&
        entry.length === 2 &&
        hashOk(entry[0]) &&
        (entry[1] === null || validCommit(entry[1])),
    ) &&
    new Set(s.cache.map(([id]) => id)).size === s.cache.length &&
    s.base.every(
      (x): x is [string, string] =>
        isList(x) && x.length === 2 && typeof x[0] === "string" && hashOk(x[1]),
    ) &&
    new Map(s.base).size === s.base.length
  );
}
export function loadBinding(app: App): Binding | undefined {
  const state: unknown = app.loadLocalStorage?.(key);
  if (state == null || decodeUpload(state)) return;
  ensure(validBinding(state), "绑定记录损坏，请在同步中心检查连接。");
  if (state.cache.some(([, m]) => m === null)) {
    const session = sessionCache.get(app);
    const known =
      session && session.id === state.id && session.device === state.device
        ? session.known
        : new Map<string, Commit | null>();
    sessionCache.set(app, { id: state.id, device: state.device, known });
    const restored: Binding = {
      ...state,
      cache: state.cache.map(([id, m]) => [id, m ?? known.get(id) ?? null]),
    };
    recovery.set(restored, known);
    return restored;
  }
  return state;
}
export function saveBinding(app: App, s?: Binding) {
  if (s) ensure(!uploadBinding(app), "此库已切换为上传模式，禁止同步。");
  const write = (data: Binding | null) => {
    const raw = JSON.stringify(data);
    app.saveLocalStorage(key, data);
    ensure(JSON.stringify(app.loadLocalStorage(key)) === raw);
  };
  const session = sessionCache.get(app);
  if (
    !s ||
    !s.cache.length ||
    !session ||
    session.id !== s.id ||
    session.device !== s.device
  ) {
    try {
      write(s ?? null);
      sessionCache.delete(app);
      return;
    } catch {
      if (!s?.cache.length)
        throw new Failure("本机同步状态未能保存。请检查存储空间，重新预览。");
    }
  }
  try {
    write({ ...s, cache: s.cache.map(([id]) => [id, null]) });
    sessionCache.set(app, {
      id: s.id,
      device: s.device,
      known: new Map(s.cache),
    });
  } catch {
    throw new Failure("本机同步进度未能保存。请释放存储空间后重新预览。");
  }
}
export type Kind =
  | "上传"
  | "下载"
  | "一致"
  | "冲突"
  | "本地删除"
  | "远程删除"
  | "跳过"
  | "暂缓上传"
  | "待手动上传";
export type Row = {
  path: string;
  kind: Kind;
  local?: string;
  heads: Version[];
  hasHistory: boolean;
  base?: string;
  interrupted?: { file: string; original: string };
};
// TFile is mutable (rename) and must never be serialized into sync state.
const observedFiles = new WeakMap<Row, TFile>();
export class LocalChange extends Failure {}
function fileStamp(file: TFile) {
  const { size, mtime } = file.stat;
  return { file, size, mtime };
}
function verifyFile(
  vault: Vault,
  path: string,
  { file, size, mtime }: ReturnType<typeof fileStamp>,
) {
  if (file.path !== path || vault.getFileByPath(path) !== file)
    throw new LocalChange("文件已移动或替换，请重新比较。");
  if (file.stat.size !== size || file.stat.mtime !== mtime)
    throw new LocalChange("操作期间文件已变化，请重新比较。");
}
// Never refresh this guard when a preview is applied or split into batches.
// A new configuration directory can turn ordinary notes into protected files.
type PinnedVault = {
  vault: Vault;
  checkConfig: () => void;
};
function scopedReport(checkConfig: () => void, report: Report): Report {
  return (message) => {
    checkConfig();
    report(message);
    checkConfig();
  };
}
type Plan = PinnedVault & {
  rules: string;
  excludedPaths: string[];
  unmatchedLines: number[];
  writeHold?: string;
  controlledRetry?: boolean;
  laterUpload?: boolean;
  rows: Row[];
  state: Binding;
  channel: Channel;
  ids: string[];
  cache: [string, Commit][];
  ignored: number;
  wifiSkipped: number;
  oversized: string[];
  removed: Set<string>;
};
function rules(s: Binding) {
  return JSON.stringify([
    s.mode,
    s.controlled,
    s.attachments,
    s.exclude,
    s.network ?? "all",
  ]);
}
export function verifyRules(s: Binding | undefined, expected: string) {
  ensure(s && rules(s) === expected, "同步规则已变化，请重新预览。");
}
const equal = (a: string[], b: string[]) =>
  JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
async function history(c: Channel, s: Binding, report: Report) {
  ensure(
    c.id === s.id && s.device === c.device,
    "仓库或授权已变化，请重新绑定。",
  );
  const ids = await c.list(),
    remoteIds = new Set(ids),
    known = new Map(s.cache),
    cache = new Map<string, Commit>();
  ensure(
    ids.length <= 5000 &&
      remoteIds.size === ids.length &&
      s.cache.every(([id]) => remoteIds.has(id)),
    "远程版本记录缺失或超限，停止同步。",
  );
  const paths = new Map<string, Map<string, Version>>();
  for (const id of ids) {
    report("检查远程版本 " + (cache.size + 1) + " / " + ids.length);
    let m: unknown = known.get(id);
    if (!m || (await digest(utf8(JSON.stringify(m)).buffer)) !== id) {
      const raw = await c.entry(id);
      ensure((await digest(raw)) === id, "远程索引损坏。");
      m = json(raw);
    }
    ensure(validCommit(m) && m.vault === s.id);
    cache.set(id, m);
    recovery.get(s)?.set(id, m);
    for (const f of m.changes) {
      const versions = paths.get(f.path) ?? new Map<string, Version>();
      ensure(!versions.has(id));
      versions.set(id, {
        ...f,
        id,
        rev: m.rev,
        time: m.time,
        device: m.device,
      });
      paths.set(f.path, versions);
    }
  }
  for (const [p, id] of s.base)
    ensure(paths.get(p)?.has(id), "历史基线缺失，无法安全比较。");
  const removed = (await c.removed?.()) ?? new Set<string>();
  if (removed.size) {
    for (const versions of paths.values())
      for (const h of leaves(versions))
        ensure(
          !removed.has(h.id + ":" + h.path),
          "清理记录与当前版本冲突，已停止。",
        );
  }
  return { ids, cache: [...cache.entries()], paths, removed };
}
function hasContent(versions: Map<string, Version>) {
  for (const v of versions.values()) if (v.hash !== null) return true;
  return false;
}
function leaves(versions: Map<string, Version>) {
  const parents = new Set<string>();
  for (const v of versions.values())
    for (const id of v.parents) {
      ensure(versions.has(id), "版本依赖不完整，请稍后重新预览。");
      parents.add(id);
    }
  return [...versions.values()].filter((v) => !parents.has(v.id));
}
export async function fileVersions(
  vault: Vault,
  channel: Channel,
  s: Binding,
  path: string,
  report: Report,
) {
  const checkConfig = pinHistory(vault);
  validPath(vault, path);
  ensure(
    (s.attachments || /\.md$/i.test(path)) &&
      !exclusions(s.exclude).matches(path),
    "文件不在当前同步范围内。",
  );
  const { paths, ids, removed } = await history(
    channel,
    s,
    scopedReport(checkConfig, report),
  );
  checkConfig();
  const all = paths.get(path) ?? new Map<string, Version>();
  leaves(all);
  return {
    versions: [...all.values()]
      .filter((v) => v.hash !== null && !removed.has(v.id + ":" + path))
      .sort((a, b) => b.time - a.time),
    async check() {
      checkConfig();
      ensure(equal(ids, await channel.list()), "云端已变化，请重新预览。");
      checkConfig();
    },
  };
}
// Only a retired local batch is eligible. Absence from the current heads
// alone says nothing about historical references or another writer.
export async function planResidue(
  vault: Vault,
  channel: Channel,
  s: Binding,
  report: Report,
  now = Date.now(),
  offset = 0,
) {
  const checkConfig = pinHistory(vault);
  report = scopedReport(checkConfig, report);
  const drafts = s.drafts ?? [];
  ensure(validDrafts(drafts));
  ensure(Number.isSafeInteger(offset) && offset >= 0);
  const { ids, cache, paths } = await history(channel, s, report);
  checkConfig();
  for (const versions of paths.values()) leaves(versions);
  const committed = new Set(cache.map(([, m]) => m.rev));
  const check = async () => {
    checkConfig();
    ensure(equal(ids, await channel.list()), "云端已变化，请重新预览。");
    checkConfig();
  };
  const candidates: {
    rev: string;
    path: string;
    size: number;
    hash: string;
    time: number;
    number: number | null;
  }[] = [];
  const skipped: { rev: string; path: string }[] = [];
  let position = 0,
    nextPage: number | undefined;
  batches: for (const d of drafts) {
    if (
      !d.retired ||
      d.retired > now - grace ||
      d.rev === s.pending?.rev ||
      committed.has(d.rev)
    )
      continue;
    await verifyDraft(s, d);
    for (const f of d.files) {
      if (position++ < offset) continue;
      const checked = candidates.length + skipped.length;
      if (checked === 20) {
        nextPage = offset + checked;
        break batches;
      }
      validPath(vault, f.path);
      report("检查未提交上传 " + (checked + 1) + " / 20");
      const number = await channel.inspectOld(
        d.rev,
        f.path,
        f.hash,
        f.size,
        f.number,
      );
      if (number === "changed" || (number !== null && number !== f.number)) {
        skipped.push({ rev: d.rev, path: f.path });
        continue;
      }
      candidates.push({ ...f, rev: d.rev, time: d.retired, number });
    }
  }
  await check();
  let used = false;
  return {
    skipped,
    next: nextPage,
    items: candidates.map(({ rev, path, size, time, number }) => ({
      rev,
      path,
      time,
      bytes: number === null ? 0 : size,
      missing: number === null,
    })),
    async execute(
      confirmed: boolean,
      guard: () => void,
      save: (next: Binding) => void,
    ) {
      ensure(
        confirmed && !used && candidates.length,
        "请确认清理范围或重新预览。",
      );
      used = true;
      const active = () => {
        guard();
        checkConfig();
      };
      let remaining = drafts;
      let deleted = 0;
      for (const item of candidates) {
        active();
        await check();
        const { rev, path, size, hash, number } = item;
        ensure(
          (await channel.inspectOld(rev, path, hash, size)) === number,
          "文件已变化，请重新预览。",
        );
        await check();
        active();
        if (number !== null) {
          await channel.removeOld(
            rev,
            path,
            number,
            active,
            check,
            item,
            check,
          );
          deleted++;
        } else {
          ensure(
            (await channel.inspectOld(rev, path, hash, size)) === null,
            "文件已变化，请重新预览。",
          );
          await check();
        }
        const next: Draft[] = [];
        for (const d of remaining) {
          if (d.rev !== rev) next.push(d);
          else {
            const files = d.files.filter((f) => f.path !== path);
            if (files.length) next.push(await draft(s, rev, d.retired, files));
          }
        }
        active();
        save({ ...s, drafts: next });
        checkConfig();
        remaining = next;
      }
      return deleted;
    },
  };
}
export async function planCloudCleanup(
  vault: Vault,
  channel: Channel,
  s: Binding,
  report: Report,
  now = Date.now(),
) {
  const checkConfig = pinHistory(vault);
  report = scopedReport(checkConfig, report);
  ensure(s.ready, "请先完成首轮同步。");
  const expectedRules = rules(s),
    excluded = exclusions(s.exclude);
  const { paths, ids, cache, removed } = await history(channel, s, report);
  checkConfig();
  const revs = new Set(cache.map(([, m]) => m.rev));
  ensure(revs.size === cache.length, "远程版本目录重用，不能清理。");
  const checked = inventory({
    configDir: vault.configDir,
    getFiles: () =>
      [...paths.keys()].map((path) => ({ path, stat: { size: 1 } })),
  });
  ensure(checked.accepted.length === paths.size, "远端路径不兼容，不能清理。");
  const base = new Map(s.base);
  const items: {
    old: Version;
    head: Version;
    previous: Version;
    number: number | null;
    stamp: ReturnType<typeof fileStamp>;
  }[] = [];
  for (const [path, versions] of paths) {
    if (items.length >= 20) break;
    if (
      versions.size < 3 ||
      (!s.attachments && !/\.md$/i.test(path)) ||
      excluded.matches(path)
    )
      continue;
    const heads = leaves(versions),
      head = heads[0];
    if (heads.length !== 1 || !head?.hash || head.id !== base.get(path))
      continue;
    const chain: Version[] = [];
    let cursor: Version | undefined = head;
    while (
      cursor &&
      cursor.hash &&
      cursor.parents.length <= 1 &&
      cursor.time > 0 &&
      cursor.time <= now
    ) {
      chain.push(cursor);
      cursor = versions.get(cursor.parents[0] ?? "");
      if (
        cursor &&
        (cursor.time > chain[chain.length - 1]!.time ||
          chain.length >= versions.size)
      )
        break;
    }
    if (cursor || chain.length !== versions.size) continue;
    const cutoff = now - (/\.md$/i.test(path) ? 30 : 14) * 86400000;
    const eligible = chain
      .filter(
        (v, i) =>
          i >= 2 &&
          chain[i - 1]!.time <= cutoff &&
          v.size > 0 &&
          !removed.has(v.id + ":" + path),
      )
      .reverse();
    if (!eligible.length) continue;
    checkConfig();
    const file = vault.getFileByPath(path);
    if (!file || file.stat.size !== head.size) continue;
    const stamp = fileStamp(file);
    if ((await digest(await vault.readBinary(file))) !== head.hash) continue;
    checkConfig();
    verifyFile(vault, path, stamp);
    const previous = chain[1]!;
    ensure(
      !removed.has(previous.id + ":" + path),
      "保留版本不完整，已停止清理。",
    );
    await readVersion(channel, head);
    checkConfig();
    await readVersion(channel, previous);
    for (const old of eligible) {
      report("核对过期正文 " + (items.length + 1) + " / 20");
      const number = await channel.inspectOld(
        old.rev,
        path,
        old.hash!,
        old.size,
      );
      ensure(number !== "changed", "旧版本正文不匹配，未清理。");
      items.push({ old, head, previous, number, stamp });
      if (items.length === 20) break;
    }
  }
  const check = async () => {
    checkConfig();
    verifyRules(s, expectedRules);
    ensure(
      equal(ids, await channel.list()),
      "远程版本已变化，请重新预览清理。",
    );
    checkConfig();
  };
  await check();
  let used = false;
  return {
    items: items.map(({ old, number }) => ({
      path: old.path,
      id: old.id,
      time: old.time,
      bytes: number === null ? 0 : old.size,
      missing: number === null,
    })),
    async execute(confirmDevices: boolean, guard: () => void) {
      ensure(confirmDevices && !used, "请确认全部设备已同步，或重新预览。");
      used = true;
      const completed: [string, string][] = [];
      for (const { old, head, previous, number, stamp } of items) {
        guard();
        await check();
        const unchanged = () => {
          guard();
          checkConfig();
          verifyRules(s, expectedRules);
          verifyFile(vault, head.path, stamp);
        };
        const checkLocal = async () => {
          checkConfig();
          const f = vault.getFileByPath(head.path);
          ensure(
            f === stamp.file &&
              f.stat.size === head.size &&
              (await digest(await vault.readBinary(f))) === head.hash,
            "本机已变化，停止清理。",
          );
          unchanged();
        };
        await checkLocal();
        await readVersion(channel, head);
        checkConfig();
        await readVersion(channel, previous);
        checkConfig();
        ensure(
          (await channel.inspectOld(old.rev, old.path, old.hash!, old.size)) ===
            number,
          "旧正文已变化，停止清理。",
        );
        const recheck = async () => {
          await check();
          await checkLocal();
        };
        await recheck();
        if (number !== null) {
          await channel.removeOld(
            old.rev,
            old.path,
            number,
            unchanged,
            recheck,
            { hash: old.hash!, size: old.size },
            check,
          );
        } else {
          ensure(
            (await channel.inspectOld(
              old.rev,
              old.path,
              old.hash!,
              old.size,
            )) === null,
            "旧正文已变化，停止清理。",
          );
          await check();
          unchanged();
        }
        completed.push([old.id, old.path]);
      }
      guard();
      checkConfig();
      if (completed.length) await channel.remember(completed);
      checkConfig();
      return completed.length;
    },
  };
}
// Only an ordinary attachment download may be resumed. Never infer intent
// from a missing file, a previous version alone, or a legacy UUID backup.
async function stagedFile(path: string, base: string, target: string) {
  return (
    root +
    "/pending-" +
    (await digest(utf8(JSON.stringify([path, base, target])).buffer)) +
    ".bin"
  );
}
async function verifiedStage(
  { vault, checkConfig }: PinnedVault,
  row: Row,
  reuse: ReturnType<typeof retryHistory>,
) {
  checkConfig();
  const { file, original } = row.interrupted!;
  const target = row.heads[0]!.id;
  const stat = await vault.adapter.stat(file);
  checkConfig();
  ensure(
    stat?.type === "file" &&
      stat.size <= MAX &&
      (await digest(await vault.adapter.readBinary(file))) === original &&
      (await reuse(row.path, target, original)),
    "附件中断记录与历史不符，已保留，请检查本机版本。",
  );
  checkConfig();
}
export async function scan(
  vault: Vault,
  channel: Channel,
  state: Binding,
  report: Report,
  auto = false,
  fingerprints?: Fingerprints,
  limits = defaults,
  notesOnly = false,
): Promise<Plan> {
  const checkConfig = pinHistory(vault);
  report = scopedReport(checkConfig, report);
  ensure(
    !notesOnly || state.ready || !state.attachments,
    "请连接 Wi-Fi 后核对含附件的首次同步，或先关闭包含附件和其他文件。",
  );
  const expectedRules = rules(state),
    excluded = exclusions(state.exclude);
  const { paths, cache, ids, removed } = await history(channel, state, report);
  checkConfig();
  const { accepted, summary } = inventory(vault);
  ensure(
    !summary.review,
    summary.review +
      " 项路径重名、不兼容或大小异常，请检查文件名和大小后重试。",
  );
  const files = new Map(accepted.map((f) => [f.path, f])),
    base = new Map(state.base);
  if (auto) fingerprints?.begin(files);
  const all = [...new Set([...paths.keys(), ...files.keys()])].sort();
  const checked = inventory({
    configDir: vault.configDir,
    getFiles: () => all.map((path) => ({ path, stat: { size: 1 } })),
  });
  ensure(
    checked.accepted.length === all.length,
    "两端存在路径冲突或受保护路径，已停止。",
  );
  let ignored = summary.excluded;
  let wifiSkipped = 0;
  const oversized: string[] = [];
  const rows: Row[] = [];
  const staged = new Set<string>();
  if (
    state.attachments &&
    !notesOnly &&
    state.mode !== "push" &&
    (await vault.adapter.exists(root))
  ) {
    checkConfig();
    for (const file of (await vault.adapter.list(root)).files)
      if (file.startsWith(root + "/pending-")) staged.add(file);
  }
  checkConfig();
  const reuse = retryHistory(vault, limits);
  const excludedPaths: string[] = [];
  for (const path of all) {
    report("比对本地文件 " + path);
    if (excluded.matches(path)) {
      excludedPaths.push(path);
      ignored++;
      continue;
    }
    if ((!state.attachments || notesOnly) && !/\.md$/i.test(path)) {
      // These paths haven't been compared, so this isn't a queue length.
      if (state.attachments) wifiSkipped++;
      else ignored++;
      continue;
    }
    const file = files.get(path),
      versions = paths.get(path) ?? new Map<string, Version>(),
      heads = leaves(versions),
      remote = heads[0],
      previous = base.get(path);
    if (file && file.stat.size > MAX) {
      ignored++;
      oversized.push(path);
      continue;
    }
    const stamp = file && fileStamp(file);
    if (stamp) verifyFile(vault, path, stamp);
    const expected =
      heads.length === 1 && remote?.id === previous
        ? (remote?.hash ?? undefined)
        : undefined;
    const local = !file
      ? undefined
      : auto && fingerprints
        ? await fingerprints.fingerprint(vault, file, expected)
        : await digest(await vault.readBinary(file));
    checkConfig();
    if (stamp) verifyFile(vault, path, stamp);
    const last = previous ? versions.get(previous) : undefined;
    let kind: Kind;
    if (heads.length > 1) kind = "冲突";
    else if (!remote) kind = "上传";
    else if (remote.hash === (local ?? null)) kind = "一致";
    else if (!last) kind = local === undefined ? "下载" : "冲突";
    else if (remote.id === last.id)
      kind = local === undefined ? "本地删除" : "上传";
    else if ((local ?? null) === last.hash)
      kind = remote.hash === null ? "远程删除" : "下载";
    else kind = "冲突";
    if (
      (state.mode === "pull" && ["上传", "本地删除"].includes(kind)) ||
      (state.mode === "push" && ["下载", "远程删除"].includes(kind))
    )
      kind = "跳过";
    if (kind === "上传" && auto && state.controlled && !last?.hash)
      kind = "待手动上传";
    const row: Row = {
      path,
      kind,
      local,
      heads,
      hasHistory: !local && hasContent(versions),
      base: previous,
    };
    if (
      staged.size &&
      last?.hash &&
      remote?.hash &&
      heads.length === 1 &&
      last.id !== remote.id &&
      !/\.md$/i.test(path) &&
      (local === undefined || local === remote.hash)
    ) {
      const file = await stagedFile(path, last.id, remote.id);
      if (staged.has(file)) {
        row.interrupted = { file, original: last.hash };
        try {
          await verifiedStage({ vault, checkConfig }, row, reuse);
          if (local === undefined) row.kind = "下载";
        } catch {
          checkConfig();
          // Keep the normal three-way decision, including a conflict for
          // a missing original. Nothing may clean up an unverified stage.
          delete row.interrupted;
        }
      }
    }
    if (file) observedFiles.set(row, file);
    rows.push(row);
  }
  checkConfig();
  const plan: Plan = {
    checkConfig,
    rules: expectedRules,
    excludedPaths,
    unmatchedLines: [...excluded.unmatched],
    rows,
    cache,
    ids,
    channel,
    state,
    vault,
    ignored,
    wifiSkipped,
    oversized,
    removed,
  };
  // A scan with only downloads may span batches. Check the whole plan
  // before passive rows are separated from the later batches.
  // There is only one in-flight upload ticket per device. Never retire
  // a partially sent attachment batch just to start a different one on data.
  if (
    notesOnly &&
    state.pending &&
    !cache.some(([, m]) => m.rev === state.pending!.rev)
  ) {
    const active = state.drafts?.find((d) => d.rev === state.pending?.rev);
    if (!active || active.files.some((f) => !/\.md$/i.test(f.path))) {
      plan.writeHold =
        "上次上传尚未完成，等待 Wi-Fi 恢复上传和冲突处理。仍可下载笔记。";
      for (const row of rows) {
        if (row.kind === "上传") row.kind = "暂缓上传";
      }
    }
  }
  if (auto && state.controlled && state.pending) {
    const active = state.drafts?.find((d) => d.rev === state.pending?.rev);
    if (active && !active.retired) {
      const waiting = new Map(
        rows
          .filter((r) => r.kind === "待手动上传")
          .map((r) => [r.path, r.local]),
      );
      plan.controlledRetry = active.files.every(
        (f) => waiting.get(f.path) === f.hash,
      );
    }
  }
  if (auto && rows.some((r) => r.kind === "上传")) {
    const { incoming, commits } = splitTransfers(plan);
    let reason = "";
    if (ids.length + commits > 5000) reason = "云端版本记录将超过 5000 条";
    else if (
      incoming &&
      cloudBytes(cache, removed) + incoming > limits.cloud * MiB
    )
      reason = "超出本机云端写入预算，请检查历史设置";
    else if (incoming && state.drafts?.length) {
      const committed = new Set(cache.map(([, m]) => m.rev));
      if (full(state.drafts.filter((d) => d.retired && !committed.has(d.rev))))
        reason = "未提交上传已达保护上限，请在历史管理中核对";
    }
    if (reason) {
      const uploads = rows.filter((r) => r.kind === "上传");
      for (const r of uploads) r.kind = "暂缓上传";
      plan.writeHold = "暂缓上传 " + uploads.length + " 项：" + reason;
    }
  }
  return plan;
}
export function needsDecision(r: Row) {
  return r.kind === "冲突" || r.kind === "本地删除" || r.kind === "远程删除";
}
export function unchangedPlan(p: Plan) {
  return (
    !p.state.pending &&
    p.state.ready &&
    p.cache.length === p.state.cache.length &&
    p.rows.every(
      (r) =>
        r.kind === "跳过" || (r.kind === "一致" && r.heads[0]?.id === r.base),
    )
  );
}
export async function readVersion(c: Channel, v: Version) {
  ensure(v.hash !== null);
  const data = v.size ? await c.fetch(v.rev, v.path) : new ArrayBuffer(0);
  ensure(
    data.byteLength === v.size && (await digest(data)) === v.hash,
    "远程原文件内容校验失败。",
  );
  return data;
}
async function current({ vault, checkConfig }: PinnedVault, r: Row) {
  checkConfig();
  const f = vault.getFileByPath(r.path);
  if (!f) {
    ensure(
      r.local === undefined &&
        !(await vault.adapter.exists(r.path)) &&
        !vault.getFileByPath(r.path),
      "本地路径发生变化，请重新比较。",
    );
    checkConfig();
    return;
  }
  const observed = observedFiles.get(r);
  if (observed && f !== observed)
    throw new LocalChange("文件已移动或替换，请重新比较。");
  ensure(
    f.stat.size <= MAX && f.path === r.path && r.local !== undefined,
    "本地路径发生变化，请重新比较。",
  );
  const stamp = fileStamp(f);
  const data = await vault.readBinary(f);
  ensure(
    (await digest(data)) === r.local,
    "预览后本地文件已修改，请重新比较。",
  );
  checkConfig();
  verifyFile(vault, r.path, stamp);
  return { f, data, stamp };
}
async function add(
  { vault, checkConfig }: PinnedVault,
  path: string,
  data: ArrayBuffer,
  report: Report,
) {
  checkConfig();
  let prefix = "";
  for (const segment of path.split("/").slice(0, -1)) {
    prefix += prefix ? "/" + segment : segment;
    if (!vault.getFolderByPath(prefix)) {
      ensure(!(await vault.adapter.exists(prefix)), "文件夹路径被占用。");
      report("");
      await vault.createFolder(prefix);
      checkConfig();
    }
  }
  ensure(!(await vault.adapter.exists(path)), "目标已经存在，未覆盖。");
  report("");
  const f = await vault.createBinary(path, data);
  checkConfig();
  const stamp = fileStamp(f);
  ensure(
    f.path === path &&
      (await digest(await vault.readBinary(f))) === (await digest(data)),
    "本地新文件回读失败。",
  );
  checkConfig();
  return stamp;
}
async function receive(
  p: Plan,
  r: Row,
  v: Version,
  report: Report,
  limits: typeof defaults,
  reuse: ReturnType<typeof retryHistory>,
  fresh: () => Promise<void>,
  trashFile?: TrashFile,
) {
  p.checkConfig();
  const data = v.hash === null ? null : await readVersion(p.channel, v);
  if (r.interrupted) await verifiedStage(p, r, reuse);
  const source = await replace(
    p,
    r,
    data,
    v.hash,
    report,
    limits,
    reuse,
    needsDecision(r) ? fresh : undefined,
    trashFile,
  );
  return { data, source };
}
export async function rollback(
  vault: Vault,
  path: string,
  expected: string | undefined,
  data: ArrayBuffer,
  report: Report,
  limits = defaults,
  verifyRevision?: () => Promise<void>,
) {
  const checkConfig = pinHistory(vault);
  report = scopedReport(checkConfig, report);
  validPath(vault, path);
  const original = vault.getFileByPath(path);
  ensure(
    data.byteLength <= MAX && (expected === undefined || hashOk(expected)),
  );
  if (expected === undefined) {
    const paths = inventory({
      configDir: vault.configDir,
      getFiles: () => [
        ...vault.getFiles(),
        { path, stat: { size: data.byteLength } },
      ],
    });
    ensure(
      !paths.summary.review && paths.accepted.some((f) => f.path === path),
      "原路径已被占用或存在重名，请重新查看。",
    );
  }
  const hash = await digest(data);
  checkConfig();
  ensure(hash !== expected, "当前内容与此版本一致。");
  const row: Row = {
    path,
    local: expected,
    kind: "冲突",
    heads: [],
    hasHistory: false,
  };
  if (expected !== undefined) {
    ensure(original, "原文件已移动或被替换，请重新查看。");
    observedFiles.set(row, original);
  }
  await replace(
    { vault, checkConfig },
    row,
    data,
    hash,
    report,
    limits,
    undefined,
    verifyRevision,
  );
  checkConfig();
}
async function replace(
  scope: PinnedVault,
  r: Row,
  data: ArrayBuffer | null,
  hash: string | null,
  report: Report,
  limits: typeof defaults,
  reuse?: ReturnType<typeof retryHistory>,
  recheckDecision?: () => Promise<void>,
  trashFile?: TrashFile,
) {
  const { vault, checkConfig } = scope;
  const before = await current(scope, r);
  report("");
  if (!before) {
    await recheckDecision?.();
    checkConfig();
    if (data) return add(scope, r.path, data, report);
    return;
  }
  if (data && r.local === hash) return before.stamp;
  const protect = r.kind !== "下载" || !data;
  const target = protect ? undefined : r.heads[0]?.id;
  let record: string | undefined;
  if (target && r.local && (await reuse?.(r.path, target, r.local))) {
    report("已核验并复用本次下载前的历史");
  } else {
    checkConfig();
    record = await archive(
      vault,
      r.path,
      before.data,
      protect,
      report,
      limits,
      target,
    );
  }
  checkConfig();
  if (recheckDecision) await recheckDecision();
  const again = await current(scope, r);
  ensure(again && again.f === before.f);
  report("");
  verifyFile(vault, r.path, again.stamp);
  if (!data) {
    ensure(
      trashFile && recheckDecision && record,
      "缺少删除确认或保护副本，已停止。",
    );
    // Older hosts return void, newer ones can explicitly decline deletion.
    const removed = await trashFile(before.f);
    checkConfig();
    ensure(
      (removed === true || removed === undefined) &&
        !(await vault.adapter.exists(r.path)) &&
        !vault.getFileByPath(r.path),
      "删除已取消或未完成，请重新查看差异。",
    );
    checkConfig();
    return;
  }
  if (/\.md$/i.test(r.path)) {
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    const original = decoder.decode(before.data),
      updated = decoder.decode(data);
    await vault.process(before.f, (text) => {
      report("");
      verifyFile(vault, r.path, again.stamp);
      ensure(
        text === original && before.f.path === r.path,
        "写入前笔记已变化，已停止。",
      );
      return updated;
    });
  } else {
    // Preserve the exact file by moving it aside before exclusive creation.
    ensure(hash);
    let moved: string;
    if (protect) {
      ensure(record, "缺少附件保护记录，已停止替换。");
      moved = protectedStage(record, hash);
    } else {
      ensure(target && r.base, "附件同步基线缺失，已停止替换。");
      moved = await stagedFile(r.path, r.base, target);
      checkConfig();
    }
    ensure(!(await vault.adapter.exists(moved)));
    report("");
    verifyFile(vault, r.path, again.stamp);
    await vault.adapter.rename(r.path, moved);
    checkConfig();
    let created;
    try {
      ensure(
        (await digest(await vault.adapter.readBinary(moved))) === r.local,
        "附件同时发生修改，已保留本地副本。",
      );
      created = await add(scope, r.path, data, report);
    } catch (error) {
      // Preserve both the original and its history if the target is no longer safe.
      checkConfig();
      if (!(await vault.adapter.exists(r.path))) {
        checkConfig();
        await vault.adapter.rename(moved, r.path);
      }
      throw error;
    }
    report("");
    ensure(
      (await digest(await vault.adapter.readBinary(moved))) === r.local,
      "附件临时副本已变化，已保留。",
    );
    checkConfig();
    await vault.adapter.remove(moved);
    checkConfig();
    return created;
  }
  checkConfig();
  const stamp = fileStamp(before.f);
  ensure(
    (await digest(await vault.readBinary(before.f))) === hash,
    "本地更新回读失败，请检查历史副本。",
  );
  checkConfig();
  return stamp;
}
export function cloudBytes(cache: Plan["cache"], removed?: Set<string>) {
  return cache.reduce(
    (sum, [id, m]) =>
      sum +
      m.changes.reduce(
        (n, c) => n + (removed?.has(id + ":" + c.path) ? 0 : c.size),
        0,
      ),
    0,
  );
}
function splitTransfers(p: Plan) {
  const batches: Row[][] = [];
  const passive: Row[] = [];
  let bytes = 0,
    incoming = 0;
  for (const r of p.rows) {
    if (r.kind !== "上传" && r.kind !== "下载") {
      passive.push(r);
      continue;
    }
    const size =
      r.kind === "上传"
        ? p.vault.getFileByPath(r.path)?.stat.size
        : r.heads[0]?.size;
    ensure(size !== undefined && size <= MAX, "传输范围已变化，请重新比较。");
    if (r.kind === "上传") incoming += size;
    if (
      !batches.length ||
      batches[batches.length - 1]!.length >= 100 ||
      bytes + size > 16 * MiB
    ) {
      batches.push([]);
      bytes = 0;
    }
    batches[batches.length - 1]!.push(r);
    bytes += size;
  }
  const commits = batches.filter((batch) =>
    batch.some((r) => r.kind === "上传"),
  ).length;
  return { batches, passive, incoming, commits };
}
// Unselected conflicts and deletions are passive. Explicit resolutions
// stay together in the original, preflighted plan.
export async function applyBatches(
  p: Plan,
  report: Report,
  choices: Map<string, string>,
  limits: typeof defaults,
  save: (s: Binding) => void,
  trashFile?: TrashFile,
) {
  p.checkConfig();
  const checkpoint = (state: Binding) => {
    p.checkConfig();
    save(state);
    p.checkConfig();
  };
  const split = choices.size ? undefined : splitTransfers(p);
  if (!split || split.batches.length < 2) {
    const next = await apply(
      p,
      report,
      choices,
      limits,
      undefined,
      checkpoint,
      trashFile,
    );
    checkpoint(next);
    return next;
  }
  const { batches, passive, incoming, commits } = split;
  ensure(
    p.ids.length + commits <= 5000,
    "云端版本记录将超过 5000 条，未开始传输。",
  );
  ensure(
    !incoming ||
      cloudBytes(p.cache, p.removed) + incoming <= limits.cloud * MiB,
    "超出本机云端写入预算，本轮未执行。",
  );
  let next: Binding & { cache: Plan["cache"] } = { ...p.state, cache: p.cache },
    cache = p.cache,
    ids = p.ids;
  const totals = { up: 0, down: 0, pending: 0, maintenance: "" };
  let awaitingUpload = commits > 0;
  for (const [i, batch] of batches.entries()) {
    if (batch.some((r) => r.kind === "上传")) awaitingUpload = false;
    const final = i === batches.length - 1;
    const rows = i === 0 ? batch.concat(passive) : batch;
    const label = "批次 " + (i + 1) + " / " + batches.length + " · ";
    next = await apply(
      { ...p, rows, state: next, cache, ids, laterUpload: awaitingUpload },
      (msg) => report(label + msg),
      choices,
      limits,
      totals,
      checkpoint,
    );
    if (!final)
      next = {
        ...next,
        ready: p.state.ready,
        last: label + next.last + "，尚未完成",
      };
    checkpoint(next);
    cache = next.cache;
    ids = cache.map(([id]) => id);
  }
  return next;
}
export async function apply(
  p: Plan,
  report: Report,
  choices = new Map<string, string>(),
  limits = defaults,
  totals = { up: 0, down: 0, pending: 0, maintenance: "" },
  checkpoint?: (state: Binding) => void,
  trashFile?: TrashFile,
) {
  const { state, channel, vault, checkConfig } = p;
  checkConfig();
  report = scopedReport(checkConfig, report);
  verifyRules(state, p.rules);
  const reuse = retryHistory(vault, limits);
  async function finishStage(row: Row, head: Version) {
    if (!row.interrupted) return;
    await verifiedStage(p, row, reuse);
    const restored = await current(p, { ...row, local: head.hash! });
    ensure(restored);
    report("");
    await vault.adapter.remove(row.interrupted.file);
    checkConfig();
  }
  const base = new Map(state.base),
    changes: FileVersion[] = [];
  const fresh = async () => {
    checkConfig();
    ensure(equal(p.ids, await channel.list()), "远程版本已变化，请重新比较。");
    checkConfig();
  };
  if (!unchangedPlan(p)) await fresh();
  let incoming = 0,
    writing = false;
  const commit: Commit = {
    v: 1,
    vault: state.id,
    device: state.device,
    rev: uuid(),
    time: Date.now(),
    changes,
  };
  let indexBytes = utf8(JSON.stringify(commit)).byteLength;
  for (const r of p.rows) {
    const pick = choices.get(r.path);
    if (
      r.local &&
      pick &&
      r.heads.some((h) => h.id === pick && h.hash === null)
    )
      ensure(
        needsDecision(r) && trashFile,
        "请手动确认删除，并检查文件管理器。",
      );
    if (r.kind === "下载" && r.local && !/\.md$/i.test(r.path))
      ensure(
        hashOk(r.base) &&
          r.base === base.get(r.path) &&
          r.heads.length === 1 &&
          hashOk(r.heads[0]?.id),
        "附件同步基线缺失或已变化，请重新比较。",
      );
    let proposed: FileVersion | undefined;
    if (r.kind === "上传" || pick === "local" || pick === "delete") {
      proposed = {
        path: r.path,
        size: vault.getFileByPath(r.path)?.stat.size ?? 0,
        hash: r.local ?? null,
        parents: r.heads.map((h) => h.id).sort(),
      };
    } else if (pick && r.heads.length > 1) {
      const h = r.heads.find((h) => h.id === pick);
      ensure(h);
      proposed = {
        path: r.path,
        size: h.size,
        hash: h.hash,
        parents: r.heads.map((h) => h.id).sort(),
      };
    }
    if (proposed) {
      indexBytes +=
        utf8(JSON.stringify(proposed)).byteLength + (writing ? 1 : 0);
      ensure(
        indexBytes <= MAX,
        "本次版本清单超过 4 MiB，尚未传输。请在同步设置中缩小范围，分批同步。",
      );
      incoming += proposed.size;
      changes.push(proposed);
      writing = true;
    }
  }
  ensure(
    !writing || p.ids.length < 5000,
    "云端已有 5000 条版本记录，已暂停新增提交。请勿手动删除索引。",
  );
  ensure(
    !incoming ||
      cloudBytes(p.cache, p.removed) + incoming <= limits.cloud * MiB,
    "超出本机云端写入预算，本轮未执行。请调整历史设置或切换为仅下载。",
  );
  // A ticket only identifies the freshly reviewed batch. It is never a queue
  // of operations to replay. Persist it before sending any immutable object.
  let resume = false;
  const signature = (rev: string, time: number) =>
    digest(
      utf8(
        JSON.stringify([
          "upload-v1",
          state.id,
          state.device,
          rev,
          time,
          changes,
        ]),
      ).buffer,
    );
  if (writing) {
    const ticket = state.pending;
    if (
      ticket &&
      ticket.signature === (await signature(ticket.rev, ticket.time))
    ) {
      commit.rev = ticket.rev;
      commit.time = ticket.time;
      resume = true;
    }
    ensure(
      !p.cache.some(([, m]) => m?.rev === commit.rev),
      "上传批次已经提交，请重新比较。",
    );
  }
  // Keeping a ticket never authorizes a write. A later confirmation still
  // has to match the complete batch signature before reusing any object.
  const committed = new Set(p.cache.map(([, m]) => m.rev));
  const heldTicket =
    (p.writeHold || p.laterUpload || (!writing && p.controlledRetry)) &&
    state.pending &&
    !committed.has(state.pending.rev)
      ? state.pending
      : undefined;
  ensure(!p.writeHold || !writing, p.writeHold);
  checkConfig();
  const drafts = await nextDrafts(
    state,
    committed,
    resume || !!heldTicket,
    channel,
  );
  checkConfig();
  if (writing && checkpoint) {
    const { rev, time } = commit;
    const files = changes.flatMap((f) =>
      f.hash && f.size ? [{ path: f.path, size: f.size, hash: f.hash }] : [],
    );
    if (!resume && files.length && full(drafts)) {
      checkpoint({ ...state, pending: undefined, drafts });
      throw new Failure(
        "未提交上传已达到保护上限，请在历史管理中核对清理后继续。",
      );
    }
    if (!resume || (files.length && !drafts.some((d) => d.rev === rev))) {
      const active = files.length ? [await draft(state, rev, 0, files)] : [];
      const pending = { rev, time, signature: await signature(rev, time) };
      checkConfig();
      checkpoint({
        ...state,
        drafts: [...drafts, ...active],
        pending,
      });
    }
  }
  const planned = new Map(changes.map((f) => [f.path, f]));
  const sources = new Map<string, ReturnType<typeof fileStamp>>();
  const send = async (path: string, data: ArrayBuffer | undefined | null) => {
    const f = planned.get(path);
    ensure(
      f &&
        (data?.byteLength ?? 0) === f.size &&
        (!data || (await digest(data)) === f.hash),
      "待上传文件已变化，请重新比较。",
    );
    checkConfig();
    const source = sources.get(path);
    if (source) verifyFile(vault, path, source);
    if (data?.byteLength) await channel.send(commit.rev, path, data, resume);
    checkConfig();
    planned.delete(path);
  };
  for (const r of p.rows) {
    const pick = choices.get(r.path);
    const h = r.heads[0];
    report("处理 " + r.path);
    if (r.kind === "一致") {
      if (h && r.interrupted) await finishStage(r, h);
      if (h) base.set(r.path, h.id);
      continue;
    }
    if (r.kind === "上传" || pick === "local" || pick === "delete") {
      ensure(state.mode !== "pull");
      const local = await current(p, r);
      ensure(local || pick === "delete");
      if (local) sources.set(r.path, local.stamp);
      await send(r.path, local?.data);
      totals.up++;
      continue;
    }
    const selected = pick
      ? r.heads.find((v) => v.id === pick)
      : r.kind === "下载"
        ? h
        : undefined;
    if (selected) {
      ensure(
        state.mode !== "push" &&
          (r.heads.length === 1 || state.mode === "both"),
      );
      const received = await receive(
        p,
        r,
        selected,
        report,
        limits,
        reuse,
        fresh,
        pick ? trashFile : undefined,
      );
      await finishStage(r, selected);
      if (r.heads.length > 1) {
        ensure(state.mode === "both", "仅双向模式可合并多个版本。");
        // Binary replacement creates a new file. Bind the decision to the
        // verified result, not the original or a later lookup by path.
        if (received.source) sources.set(r.path, received.source);
        await send(r.path, received.data);
      } else base.set(r.path, selected.id);
      totals.down++;
    } else if (r.kind !== "跳过") totals.pending++;
  }
  const cache = [...p.cache];
  if (changes.length) {
    ensure(!planned.size);
    const m = commit;
    const raw = utf8(JSON.stringify(m)).buffer;
    ensure(raw.byteLength <= MAX, "本次改动过多，请缩小同步范围。");
    await fresh();
    // Sending a body can take long enough for another save. Size and
    // mtime can stay identical, even when the file object is unchanged.
    for (const change of changes) {
      checkConfig();
      if (change.hash !== null) {
        const source = sources.get(change.path);
        ensure(source);
        verifyFile(vault, change.path, source);
        if ((await digest(await vault.readBinary(source.file))) !== change.hash)
          throw new LocalChange("上传期间本机内容已变化，请重新比较。");
      } else {
        // A restored file must not inherit an earlier deletion decision.
        ensure(
          !(await vault.adapter.exists(change.path)),
          "本地路径发生变化，请重新比较。",
        );
      }
    }
    report("提交增量索引");
    for (const [path, file] of sources) verifyFile(vault, path, file);
    for (const change of changes) {
      if (change.hash === null)
        ensure(
          !vault.getFileByPath(change.path),
          "本地路径发生变化，请重新比较。",
        );
    }
    checkConfig();
    const id = await channel.commit(raw);
    checkConfig();
    cache.push([id, m]);
    for (const f of changes) base.set(f.path, id);
  }
  report("");
  try {
    await cleanup(vault, limits, report);
  } catch {
    totals.maintenance = " · 历史清理未完成，请检查本地历史";
  }
  report("");
  return {
    ...state,
    pending: heldTicket,
    drafts: drafts.filter((d) => d.retired > 0 || d.rev === heldTicket?.rev),
    name: channel.name ?? state.name,
    ready: true,
    base: [...base.entries()],
    cache,
    last:
      new Date().toLocaleString() +
      " · 上传 " +
      totals.up +
      "，下载 " +
      totals.down +
      "，待处理 " +
      totals.pending +
      "，排除或超限 " +
      p.ignored +
      (p.wifiSkipped ? "，待 Wi-Fi 比对 " + p.wifiSkipped : "") +
      (p.oversized.length ? "（超限 " + p.oversized.length + "）" : "") +
      totals.maintenance,
  };
}
