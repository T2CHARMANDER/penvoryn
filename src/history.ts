import type { App, Vault } from "obsidian";
import {
  digest,
  ensure,
  isRecord,
  json,
  MAX as BLOCK,
  utf8,
  uuid,
  validId,
  type Report,
} from "./core";
import { inventory, pinConfig } from "./obsidian/vault-preview";

export const memoryLimit = BLOCK * 4;
const MAX = memoryLimit;
export const root = ".bvs-history-v1";
function safeLocation(v: Vault, item: string) {
  return v.configDir.split(/[\\/]/)[0]!.toLowerCase() !== item.toLowerCase();
}
// Temporary attachment files and saved versions share this root. Do not
// manage it if it is (or contains) Obsidian's configuration directory.
export function pinHistory(v: Vault): () => void {
  const guard = pinConfig(v);
  ensure(safeLocation(v, root), "配置目录与本机历史目录冲突，已停止操作。");
  return guard;
}
const pref = "baidu-vault-sync-retention-v1";
export const defaults = {
  days: 30,
  attachmentDays: 14,
  count: 10,
  mib: 500,
  protectedMiB: 500,
};
export type Policy = typeof defaults;
export const MiB = 1024 * 1024;
function validPolicy(p: unknown): p is Policy {
  return (
    isRecord(p) &&
    Object.keys(defaults).every((k) => {
      const n = p[k];
      return (
        typeof n === "number" &&
        Number.isSafeInteger(n) &&
        n >= 1 &&
        n <= 1000000
      );
    })
  );
}
function checked(p: unknown) {
  ensure(validPolicy(p), "历史设置应为 1 至 1000000 的整数。");
  return p;
}
export function policy(app: App) {
  const stored: unknown = app.loadLocalStorage(pref);
  ensure(stored == null || isRecord(stored), "历史设置损坏，已停止清理。");
  return checked({
    ...defaults,
    attachmentDays: stored?.days ?? defaults.attachmentDays,
    ...Object.fromEntries(
      Object.entries(stored ?? {}).filter(([k]) =>
        Object.hasOwnProperty.call(defaults, k),
      ),
    ),
  });
}
export function savePolicy(app: App, p: Policy) {
  app.saveLocalStorage(pref, checked(p));
  ensure(JSON.stringify(policy(app)) === JSON.stringify(p), "历史设置未保存。");
}

async function folder(v: Vault, guard: () => void) {
  guard();
  if (!(await v.adapter.exists(root))) {
    guard();
    await v.adapter.mkdir(root);
  }
}
export function validPath(v: Vault, path: string) {
  ensure(
    typeof path === "string" &&
      inventory({
        configDir: v.configDir,
        getFiles: () => [{ path, stat: { size: 1 } }],
      }).accepted.length === 1,
    "历史文件路径异常。",
  );
}
// One immutable, self-contained record. Filename fields permit retention scans
// without opening every attachment. Only a digest-verified ordinary
// record is eligible for eviction; its kind and timestamp are inside too.
const pattern =
  /^([nap])-(\d{13})-(\d{1,8})-([a-f0-9]{64})-([a-f0-9]{64})\.bvh$/;
export type Entry = {
  file: string;
  time: number;
  bytes: number;
  group: string;
  protected: boolean;
  attachment?: boolean;
};
export async function entries(v: Vault, stages?: string[]) {
  const guard = pinHistory(v);
  const items: Entry[] = [];
  if (await v.adapter.exists(root)) {
    guard();
    const { files } = await v.adapter.list(root);
    guard();
    for (const file of files) {
      if (!file.startsWith(root + "/")) continue;
      if (stages && file.startsWith(root + "/replace-")) stages.push(file);
      const m = pattern.exec(file.slice(root.length + 1));
      if (m)
        items.push({
          file,
          time: Number(m[2]),
          bytes: Number(m[3]),
          group: m[4]!,
          protected: m[1] === "p",
          attachment: m[1] === "a",
        });
    }
  }
  guard();
  return items.sort((a, b) => b.time - a.time);
}
async function checkedSize(v: Vault, file: string, message: string) {
  const stat = await v.adapter.stat(file);
  ensure(
    stat?.type === "file" && Number.isSafeInteger(stat.size) && stat.size >= 0,
    message,
  );
  return stat.size;
}
// Include incomplete large saves in the same protected space accounting,
// without trusting or reclaiming unverified local bytes.
export async function largeProtection(v: Vault, except?: string) {
  const guard = pinHistory(v);
  let used = 0;
  if (!(await v.adapter.exists(root))) return 0;
  guard();
  for (const file of (await v.adapter.list(root)).files) {
    if (
      !file.startsWith(root + "/") ||
      !/^large-[a-f0-9]{64}\.bin$/.test(file.slice(root.length + 1)) ||
      file === except
    )
      continue;
    guard();
    used += await checkedSize(v, file, "大文件保护副本状态未知，未覆盖。");
  }
  guard();
  ensure(Number.isSafeInteger(used));
  return used;
}
export async function staging(v: Vault) {
  const guard = pinHistory(v);
  const result = { count: 0, bytes: 0 };
  if (!(await v.adapter.exists(root))) return result;
  guard();
  for (const file of (await v.adapter.list(root)).files) {
    if (
      !file.startsWith(root + "/") ||
      !/^(?:incoming-[a-f0-9]{64}|replace-[a-f0-9]{64}-[a-f0-9]{64})\.bin$/.test(
        file.slice(root.length + 1),
      )
    )
      continue;
    guard();
    result.bytes += await checkedSize(v, file, "暂存文件无法核验。");
    result.count++;
  }
  guard();
  ensure(Number.isSafeInteger(result.bytes));
  return result;
}
export async function localVersions(v: Vault, path: string) {
  const guard = pinHistory(v);
  validPath(v, path);
  const group = await digest(utf8(path).buffer);
  guard();
  const items = await entries(v);
  guard();
  return items.filter((e) => e.group === group);
}
export async function removeOrdinary(
  v: Vault,
  e: Entry,
  path: string,
  report: Report,
) {
  ensure(!e.protected, "受保护副本不能删除。");
  const guard = pinHistory(v);
  const old = await readHistory(v, e);
  ensure(old.path === path, "不是所选文件的版本。");
  report("");
  guard();
  await v.adapter.remove(e.file);
  guard();
  ensure(!(await v.adapter.exists(e.file)), "版本删除未确认。");
  guard();
}
async function name(
  kind: string,
  time: number,
  path: string,
  raw: ArrayBuffer,
) {
  const group = await digest(utf8(path).buffer);
  return (
    root +
    "/" +
    [kind, time, raw.byteLength, group, await digest(raw)].join("-") +
    ".bvh"
  );
}
export async function readHistory(v: Vault, e: Entry) {
  const guard = pinHistory(v);
  const a = v.adapter;
  const m = pattern.exec(e.file.slice(root.length + 1));
  ensure(e.file.startsWith(root + "/") && m && Number(m[3]) <= MAX + 8192);
  const stat = await a.stat(e.file);
  guard();
  ensure(
    stat?.type === "file" && stat.size === Number(m[3]),
    "历史文件大小不符，已保留。",
  );
  const raw = await a.readBinary(e.file);
  guard();
  const split = new Uint8Array(raw).indexOf(10);
  ensure(split > 0 && split < 8192 && raw.byteLength - split - 1 <= MAX);
  const header = json(raw.slice(0, split));
  ensure(isRecord(header), "历史记录异常，已保留。");
  const { path, kind, time, target } = header;
  ensure(typeof path === "string", "历史文件路径异常。");
  validPath(v, path);
  ensure(
    header.format === "bvs-local-1" &&
      (header.id === undefined || validId(header.id)) &&
      (target === undefined ||
        (typeof target === "string" && /^[a-f0-9]{64}$/.test(target))) &&
      typeof kind === "string" &&
      kind === m[1] &&
      time === Number(m[2]) &&
      e.protected === (kind === "p") &&
      (await name(kind, time, path, raw)) === e.file,
    "历史内容校验失败，已保留。",
  );
  guard();
  return {
    path,
    data: raw.slice(split + 1),
    target,
  };
}

// Only index once per batch. A previous failure may have saved the original
// successfully even though creating its replacement failed.
export function retryHistory(v: Vault, limits: Policy) {
  const guard = pinHistory(v);
  let latest: Map<string, Entry> | undefined;
  return async (path: string, target: string, original: string) => {
    guard();
    if (!latest) {
      const items = await entries(v);
      guard();
      const skip = new Set(expired(items, limits));
      latest = new Map();
      for (const e of items) {
        if (!e.protected && !skip.has(e) && !latest.has(e.group))
          latest.set(e.group, e);
      }
    }
    const candidate = latest.get(await digest(utf8(path).buffer));
    guard();
    if (!candidate) return false;
    const old = await readHistory(v, candidate);
    const matches =
      old.target === target &&
      old.path === path &&
      (await digest(old.data)) === original;
    guard();
    return matches;
  };
}
export async function archive(
  v: Vault,
  path: string,
  data: ArrayBuffer,
  protect: boolean,
  report: Report,
  limits = defaults,
  target?: string,
) {
  const guard = pinHistory(v);
  validPath(v, path);
  ensure(data.byteLength <= MAX);
  checked(limits);
  let available = limits.mib * MiB;
  if (protect) {
    const items = (await entries(v)).filter((e) => e.protected);
    const group = await digest(utf8(path).buffer);
    const hash = await digest(data);
    for (const record of items) {
      if (
        record.group !== group ||
        record.bytes <= data.byteLength ||
        record.bytes > data.byteLength + 8192
      )
        continue;
      report("核验已有保护版本");
      guard();
      const previous = await readHistory(v, record);
      if (previous.path === path && (await digest(previous.data)) === hash) {
        report("已核验并复用原保护副本");
        guard();
        return record.file;
      }
    }
    available =
      limits.protectedMiB * MiB -
      items.reduce((n, e) => n + e.bytes, 0) -
      (await largeProtection(v));
  }
  const kind = protect ? "p" : /\.md$/i.test(path) ? "n" : "a",
    time = Date.now();
  const header = utf8(
    JSON.stringify({
      format: "bvs-local-1",
      kind,
      time,
      path,
      id: uuid(),
      target,
    }) + "\n",
  );
  ensure(header.length <= 8192);
  const raw = new Uint8Array(header.length + data.byteLength);
  ensure(
    raw.byteLength <= available,
    protect
      ? "受保护副本空间不足，未替换或删除此文件。请在历史管理中调整保护容量。"
      : "单份历史超过本地预算，请先调高历史容量。原件未覆盖。",
  );
  raw.set(header);
  raw.set(new Uint8Array(data), header.length);
  const file = await name(kind, time, path, raw.buffer);
  report("保存本地历史");
  await folder(v, guard);
  guard();
  ensure(!(await v.adapter.exists(file)));
  guard();
  await v.adapter.writeBinary(file, raw.buffer);
  guard();
  ensure(
    (await name(kind, time, path, await v.adapter.readBinary(file))) === file,
    "本地历史回读失败，未覆盖原文。",
  );
  guard();
  return file;
}

// Reference the exact protected record, including its random operation id.
// Old UUID backups and ordinary pending downloads have different lifecycles.
export function protectedStage(record: string, target: string) {
  const m = pattern.exec(record.slice(root.length + 1));
  ensure(m?.[1] === "p" && /^[a-f0-9]{64}$/.test(target));
  return root + "/replace-" + m[5] + "-" + target + ".bin";
}

async function finishReplacement(
  v: Vault,
  file: string,
  items: Entry[],
  report: Report,
  guard: () => void,
) {
  const m = /^replace-([a-f0-9]{64})-([a-f0-9]{64})\.bin$/.exec(
    file.slice(root.length + 1),
  );
  if (!m) return;
  const record = items.find(
    (e) => e.protected && e.file.endsWith("-" + m[1] + ".bvh"),
  );
  if (!record) return;
  const { path, data } = await readHistory(v, record);
  guard();
  const f = v.getFileByPath(path);
  if (!f || f.path !== path || f.stat.size > MAX || /\.md$/i.test(path)) return;
  const meta = await v.adapter.stat(file);
  guard();
  if (meta?.type !== "file" || meta.size !== data.byteLength) return;
  if ((await digest(await v.readBinary(f))) !== m[2]) return;
  guard();
  if ((await digest(await v.adapter.readBinary(file))) !== (await digest(data)))
    return;
  report("核验替换临时件");
  guard();
  await v.adapter.remove(file);
}
function retention(
  items: Entry[],
  p: Policy,
  now: number,
  preview?: readonly Entry[],
) {
  checked(p);
  const approved = preview && new Set(preview.map((e) => e.file));
  const stale: Entry[] = [],
    kept: Entry[] = [];
  const groups = new Set<string>();
  let budgetPrefix = 0;
  let bytes = 0;
  const counts = new Map<string, number>();
  const limit = p.mib * MiB;
  for (const e of [...items].sort((a, b) => b.time - a.time)) {
    if (e.protected || e.time > now) continue;
    const count = counts.get(e.group) ?? 0;
    const aged =
      e.time <= now - (e.attachment ? p.attachmentDays : p.days) * 86400000;
    if (!aged && count < p.count && bytes + e.bytes <= limit) {
      kept.push(e);
      bytes += e.bytes;
      counts.set(e.group, count + 1);
      continue;
    }
    if (approved && !approved.has(e.file)) continue;
    stale.push(e);
    // Only records already retained at this point can displace this item.
    // Age and single records larger than the limit need no other evidence.
    if (aged || e.bytes > limit) continue;
    if (count >= p.count) groups.add(e.group);
    else budgetPrefix = kept.length;
  }
  return {
    stale,
    verify: kept.filter((e, i) => i < budgetPrefix || groups.has(e.group)),
  };
}
export function expired(items: Entry[], p: Policy, now = Date.now()) {
  return retention(items, p, now).stale;
}
export async function cleanup(
  v: Vault,
  p: Policy,
  report: Report,
  preview?: readonly Entry[],
) {
  const guard = pinHistory(v);
  let removed = 0,
    failed = 0;
  const stages: string[] = [];
  const items = await entries(v, preview ? undefined : stages);
  guard();
  const { stale, verify } = retention(items, p, Date.now(), preview);
  for (const e of verify) {
    report("核验占用历史名额的版本");
    guard();
    try {
      await readHistory(v, e);
    } catch {
      guard();
      ensure(false, "保留版本校验失败，已停止清理，未删除普通历史。");
    }
  }
  for (const e of stale) {
    report("检查过期的普通历史");
    guard();
    try {
      await readHistory(v, e);
    } catch {
      guard();
      failed++;
      continue;
    }
    report("");
    guard();
    await v.adapter.remove(e.file);
    guard();
    removed++;
  }
  ensure(!failed, "部分普通历史校验失败，已跳过异常文件。");
  for (const file of stages) {
    await finishReplacement(v, file, items, report, guard);
    guard();
  }
  return removed;
}

// Old folders may include manually saved or unsynced copies. Move only the
// explicitly selected legacy object, never classify its contents as expirable.
const legacyName = (s: string) =>
  (s.startsWith("BVS-History-") &&
    validId(s.slice(12).replace(/\.bin$/, ""))) ||
  (s.startsWith("BVS-Restore-") && validId(s.slice(12)));
export async function legacy(v: Vault, hidden: boolean) {
  const guard = pinHistory(v);
  const base = hidden ? root : "/";
  if (hidden) {
    const found = await v.adapter.exists(root);
    guard();
    if (!found) return [];
  }
  const list = await v.adapter.list(base);
  guard();
  return [
    ...list.folders.filter((p) => !p.endsWith(".bin")),
    ...list.files.filter((p) => p.endsWith(".bin")),
  ]
    .filter((p) => !hidden || p.startsWith(root + "/"))
    .map((path) => (hidden ? path.slice(root.length + 1) : path))
    .filter((item) => legacyName(item) && safeLocation(v, item));
}
export async function relocate(v: Vault, item: string, hide: boolean) {
  const guard = pinHistory(v);
  ensure(legacyName(item) && (await legacy(v, !hide)).includes(item));
  await moveLegacy(v, item, hide, guard);
}
export async function collectLegacy(
  v: Vault,
  selected: string[],
  report: Report,
) {
  const guard = pinHistory(v);
  const visible = new Set(await legacy(v, false));
  guard();
  ensure(
    selected.length &&
      new Set(selected).size === selected.length &&
      selected.every((n) => visible.has(n)),
    "旧目录已变化，请重新检查。",
  );
  for (const name of selected) {
    ensure(
      !(await v.adapter.exists(root + "/" + name)),
      "隐藏区已有同名项，未移动。",
    );
    guard();
  }
  for (const [i, item] of selected.entries()) {
    report("收纳 " + (i + 1) + " / " + selected.length);
    await moveLegacy(v, item, true, guard);
  }
}
async function moveLegacy(
  v: Vault,
  item: string,
  hide: boolean,
  guard: () => void,
) {
  guard();
  ensure(legacyName(item) && safeLocation(v, item));
  await folder(v, guard);
  guard();
  const hidden = root + "/" + item;
  const from = hide ? item : hidden,
    to = hide ? hidden : item;
  ensure(await v.adapter.exists(from), "原目录已变化，请重新检查。");
  guard();
  ensure(!(await v.adapter.exists(to)), "目标已存在，未移动。");
  guard();
  await v.adapter.rename(from, to);
  guard();
  const message = "移动结果未确认，请检查两个目录。";
  ensure(await v.adapter.exists(to), message);
  guard();
  ensure(!(await v.adapter.exists(from)), message);
  guard();
}
