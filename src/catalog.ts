import { ensure, isRecord, digest, json, validId } from "./core";
import { nameOf, uint, hashText, isHash } from "./state";
import {
  type Store,
  type Index,
  type Version,
  type Content,
  Cache,
  readPages,
  encode,
  verified,
  validBundle,
  type Bundle,
  mutation,
  versionId,
  consistent,
  ConcurrentCommit,
} from "./protocol";
import type { Ledger } from "./ledger";
import { archivePath } from "./archive";
import type { Policy } from "./history";
import { inventory, remoteNames } from "./obsidian/vault-preview";

export type Catalog = Pick<Index, "vault"> &
  Partial<
    Pick<Index, "ids" | "versions" | "pointParents" | "managed" | "tips">
  >;
export type Root = {
  v: 2;
  vault: string;
  schema: "point";
  name?: string;
  at: number;
  date: string;
  automatic: boolean;
  author: string;
  tips: string[];
  prior: string[];
  exclude: string;
  total: number;
  bytes: number;
  contents: Bundle;
  signature: string;
  excluded: number;
};
export type Point = Root & { id: string };
export const utc = (n: number) => new Date(n).toISOString().slice(0, 10);
function unique(a: unknown): a is string[] {
  return Array.isArray(a) && a.every(isHash) && new Set(a).size === a.length;
}
function parse(x: unknown, idx: Catalog, id: string): asserts x is Root {
  ensure(
    isRecord(x) &&
      x.v === 2 &&
      x.vault === idx.vault &&
      x.schema === "point" &&
      (x.name === undefined ||
        (typeof x.name === "string" && nameOf(x.name) === x.name)) &&
      isHash(id) &&
      uint(x.at) &&
      x.at <= 8640000000000000 &&
      x.date === utc(x.at) &&
      typeof x.automatic === "boolean" &&
      validId(x.author) &&
      unique(x.tips) &&
      x.tips.length > 0 &&
      x.tips.every((t) => !idx.ids || idx.ids.has(t)) &&
      unique(x.prior) &&
      typeof x.exclude === "string" &&
      uint(x.total) &&
      uint(x.bytes) &&
      uint(x.excluded) &&
      validBundle(x.contents) &&
      x.contents.items >= x.total &&
      isHash(x.signature),
    "恢复点清单或对应版本不完整，已暂停轮换。",
  );
}
export async function checkpoints(
  store: Store,
  idx: Catalog,
  seen: Iterable<string> = [],
  cache?: Cache,
) {
  const sizes = await store.list("checkpoint");
  const ids = new Set(sizes.keys());
  for (const id of seen) ensure(ids.has(id), "缺少已确认恢复点，停止维护。");
  for (const id of idx.pointParents?.keys() ?? [])
    ensure(ids.has(id), "缺少已确认恢复点，停止维护。");
  const all: Point[] = [];
  const roots = new Set<string>();
  const cited = new Set<string>();
  for (const id of ids) {
    const root = json(await verified(store, "checkpoint", id, cache));
    parse(root, idx, id);
    if (idx.managed) {
      const parent = idx.pointParents?.get(id) ?? idx.tips?.[0];
      ensure(
        parent &&
          root.tips.length === 1 &&
          root.tips[0] === parent &&
          !roots.has(parent),
        "恢复点链未能核对。",
      );
      roots.add(parent);
    }
    for (const key of root.prior) {
      ensure(ids.has(key) && key !== id, "恢复点链不完整。");
      cited.add(key);
    }
    all.push({ ...root, id });
  }
  all.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
  const dates = new Set<string>();
  const selected: Point[] = [];
  const past = new Set<string>();
  for (const p of all) {
    ensure(
      p.prior.every((id) => past.has(id)),
      "恢复点顺序异常，请校准设备时间。",
    );
    past.add(p.id);
    if (p.automatic && dates.has(p.date)) continue;
    if (p.automatic) dates.add(p.date);
    if (p.signature === selected[selected.length - 1]?.signature) continue;
    selected.push(p);
  }
  const tips = [...ids].filter((x) => !cited.has(x)).sort();
  return {
    all,
    active: selected.slice(-10).reverse(),
    tips,
    ids,
    dates,
    sizes,
  };
}
export function livePages(
  idx: Index,
  list: Awaited<ReturnType<typeof checkpoints>>,
) {
  const ids = new Set(idx.pages);
  const protectedIds = new Set([
    ...list.active.map((p) => p.id),
    ...(idx.readers?.values() ?? []),
  ]);
  for (const p of list.all)
    if (protectedIds.has(p.id))
      for (const key of p.contents.pages) {
        ensure(!idx.dropped?.has(key));
        ids.add(key);
      }
  return ids;
}
// A retired root remains a witness to the append-only chain. Count a page
// once and only as retired if no active point or journal still uses it.
export function pointUsage(
  idx: Index,
  list: Awaited<ReturnType<typeof checkpoints>>,
  pages: Map<string, number>,
  available: number,
) {
  const live = livePages(idx, list);
  const referenced = new Set(live);
  const active = new Set(list.active.map((p) => p.id));
  let retiredMetadata = 0,
    roots = 0;
  for (const p of list.all) {
    const size = list.sizes.get(p.id)!;
    roots += size;
    if (!active.has(p.id)) retiredMetadata += size;
    for (const id of p.contents.pages) referenced.add(id);
  }
  for (const id of referenced) {
    const n = pages.get(id);
    if (n === undefined && idx.dropped?.has(id) && !live.has(id)) continue;
    ensure(n !== undefined && uint(n), "索引缺页，禁止整理。");
    if (!live.has(id)) retiredMetadata += n;
  }
  ensure(uint(available) && uint(retiredMetadata) && uint(roots));
  const limit = Math.min(1024 ** 3, Math.max(64 * 1024 ** 2, available / 10));
  return {
    referenced,
    roots,
    retiredMetadata,
    retiredPoints: list.all.length - list.active.length,
    pointBlocked: retiredMetadata >= limit,
  };
}
export function table(rows: Version[], exclude = "") {
  const files = rows.filter((x) => !x.directory);
  const bytes = files.reduce((sum, x) => sum + x.content!.size, 0);
  ensure(uint(bytes));
  const signature = hashText(
    JSON.stringify([
      exclude,
      rows.map((x) => [x.path, x.content!.hash, !!x.directory]),
    ]),
  );
  return { total: files.length, bytes, signature };
}
export function validateNames(rows: Version[], configDir?: string) {
  const files = rows
    .filter((x) => !x.directory)
    .map((x) => ({ path: x.path, stat: { size: x.content!.size } }));
  const dirs = rows.filter((x) => x.directory);
  const all = files.concat(
    dirs.map((x) => ({ path: x.path + "/folder-marker", stat: { size: 0 } })),
  );
  const inv =
    configDir === undefined
      ? remoteNames(all)
      : inventory({ configDir, getFiles: () => all });
  ensure(
    inv.accepted.length === all.length &&
      rows.every((x) => archivePath(x.path)),
    "恢复目标有同名、配置或不安全路径。",
  );
}
export async function pointFiles(
  store: Store,
  idx: Catalog,
  p: Point,
  cache?: Cache,
) {
  parse(p, idx, p.id);
  const rows: Version[] = [];
  let last = "";
  ensure(store.id === p.vault);
  const { id, ...record } = p;
  ensure((await digest(encode(record))) === id, "恢复点记录已改变。");
  for await (const entry of readPages(store, p.contents, cache)) {
    ensure(isRecord(entry));
    ensure(
      isHash(entry.commit) &&
        isHash(entry.version) &&
        validId(entry.device) &&
        uint(entry.at) &&
        typeof entry.path === "string" &&
        entry.version === versionId(entry.commit, entry.path),
      "恢复清单的版本标识无效。",
    );
    mutation(entry);
    const v = entry as Version;
    if (idx.versions)
      ensure(
        JSON.stringify(idx.versions.get(v.version)) === JSON.stringify(v),
        "版本与恢复清单不符。",
      );
    ensure(v.content && v.path > last, "恢复点文件不完整或有重名。");
    rows.push(v);
    last = v.path;
  }
  validateNames(rows);
  const t = table(rows, p.exclude);
  ensure(
    t.total === p.total && t.bytes === p.bytes && t.signature === p.signature,
    "恢复点计数或签名不符。",
  );
  return rows;
}

// History is measured from the event that superseded a version, not
// from its creation. A pin can preserve old bytes without making them a
// new deduplication source. Unresolved paths are protected separately.
export function due(
  idx: Index,
  limits: Pick<Policy, "days" | "attachmentDays">,
  now: number,
  landed = false,
) {
  const deadlines = new Map<string, number>();
  for (const v of idx.versions.values())
    for (const parent of v.parents) {
      const old = idx.versions.get(parent);
      ensure(old);
      const days = !v.content
        ? Math.max(30, limits.days, limits.attachmentDays)
        : /\.md$/i.test(old.path)
          ? Math.max(30, limits.days)
          : Math.max(14, limits.attachmentDays);
      const until =
        v.at < old.at
          ? Infinity
          : Math.max(
              v.at,
              landed && idx.managed
                ? (idx.landed?.get(v.commit) ?? Infinity)
                : 0,
            ) +
            days * 86400000;
      deadlines.set(parent, Math.max(deadlines.get(parent) ?? 0, until));
    }
  const expired = new Set<string>();
  for (const [id, until] of deadlines)
    if (
      now >= until ||
      (!landed &&
        idx.versions
          .get(id)
          ?.content?.parts.some(([key]) => idx.retired?.has(key)))
    )
      expired.add(id);
  return expired;
}

export async function references(
  store: Store,
  idx: Index,
  limits: Policy,
  ledger?: Ledger,
  now = Date.now(),
) {
  ensure(store.id === idx.vault && !idx.staged, "远程库尚未核验，禁止整理。");
  const points = await checkpoints(store, idx, ledger?.checkpoints);
  const keep = new Set<string>(),
    present = new Set<string>(),
    expired = new Set<string>(idx.discarded);
  const refs = (v: Version, target: Set<string>) =>
    v.content?.parts.forEach(([id]) => target.add(id));
  const protectedVersions = new Set<string>(ledger?.kept);
  let logical = 0;
  for (const list of idx.heads.values()) {
    for (const v of list) {
      if (v.content) logical += v.content.size;
      refs(v, present);
      protectedVersions.add(v.version);
    }
  }
  for (const base of ledger?.base.values() ?? [])
    if (
      !idx.versions
        .get(base.version)
        ?.content?.parts.some(([id]) => idx.retired?.has(id))
    )
      protectedVersions.add(base.version);
  const elapsed = due(idx, limits, now, true);
  for (const v of idx.versions.values()) {
    const live = idx.heads.get(v.path);
    ensure(live?.length);
    if (live.length > 1 || ledger?.held.has(v.path))
      protectedVersions.add(v.version);
  }
  // Share checked manifest pages inside this inspection only. Never trust
  // the cache between inspections or when the provider lacks a revision hint.
  const cache = new Cache();
  const pinned = new Set(idx.readers?.values());
  const protectedPoints = new Set(points.active);
  for (const p of points.all) if (pinned.delete(p.id)) protectedPoints.add(p);
  ensure(!pinned.size, "读取中的恢复点清单缺失。");
  for (const p of protectedPoints)
    for (const v of await pointFiles(store, idx, p, cache))
      protectedVersions.add(v.version);
  for (const v of idx.versions.values()) {
    if (!elapsed.has(v.version)) protectedVersions.add(v.version);
    refs(v, protectedVersions.has(v.version) ? keep : expired);
  }
  for (const id of keep) expired.delete(id);
  return {
    points,
    keep,
    present,
    expired,
    logical,
    protectedVersions,
    elapsed,
  };
}

export async function recheckPoints(
  store: Store,
  points: Awaited<ReturnType<typeof checkpoints>>,
) {
  // Re-list roots after walking objects: concurrent points (even on an
  // unchanged journal) must not be misreported as abandoned uploads.
  const latest = await store.list("checkpoint");
  ensure(
    latest.size === points.sizes.size &&
      [...points.sizes].every(([id, size]) => latest.get(id) === size),
    "恢复点在检查期间变化，请重新检查空间。",
  );
}

// A receipt or a transfer started earlier can cross the expiry boundary.
// Only an independently live reference to the exact same slice is valid.
export function checkSources(
  idx: Index,
  elapsed: Set<string>,
  selected: Iterable<Content>,
) {
  const slices = new Set<string>();
  for (const c of selected)
    for (const part of c.parts) {
      if (idx.retired?.has(part[0])) throw new ConcurrentCommit();
      if (elapsed.size) slices.add(part.join(":"));
    }
  if (!slices.size) return;
  const stale = new Set<string>();
  for (const id of elapsed)
    for (const part of idx.versions.get(id)?.content?.parts ?? []) {
      const key = part.join(":");
      if (slices.has(key)) stale.add(key);
    }
  if (!stale.size) return;
  for (const [id, v] of idx.versions)
    if (!elapsed.has(id))
      for (const part of v.content?.parts ?? []) stale.delete(part.join(":"));
  if (stale.size) throw new ConcurrentCommit();
}

export function replacementGuard(
  store: Store,
  idx: Index,
  limits: Policy,
  ledger: Ledger,
) {
  let snapshot: Awaited<ReturnType<typeof references>> | undefined;
  const written = new Set<string>();
  const decisionTime = () => Math.max(Date.now(), store.fence?.clock() ?? 0);
  const now = decisionTime();
  const elapsed = due(idx, limits, now);
  const tested = new Set<string>();
  return {
    elapsed,
    async retiring(id: string) {
      if (tested.has(id)) return;
      snapshot ??= await references(store, idx, limits, ledger, now);
      // This check protects an independently retained copy. Its content
      // must never supply the new upload, even if it is still recoverable.
      if (snapshot.keep.has(id) && !idx.retired?.has(id))
        await verified(store, "objects", id);
      await consistent(store, idx);
      tested.add(id);
    },
    track(id: string) {
      written.add(id);
    },
    async check(selected: Iterable<Content>) {
      checkSources(idx, due(idx, limits, decisionTime()), selected);
      for (const id of written) await verified(store, "objects", id);
      if (snapshot) await recheckPoints(store, snapshot.points);
    },
  };
}
