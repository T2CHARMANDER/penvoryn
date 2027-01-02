import { ensure, digest, utf8, uuid } from "./core";
import { uint, hashText, isHash, type LocalState } from "./state";
import {
  type Store,
  type Index,
  type Guard,
  type Version,
  Cache,
  pages,
  encode,
  publish,
  openIndex,
  putChecked,
  decideNext,
  successor,
  consistent,
} from "./protocol";
import {
  type Catalog,
  type Point,
  type Root,
  checkpoints,
  pointFiles,
  pointUsage,
  livePages,
  table,
  utc,
  validateNames,
  due,
  references,
  recheckPoints,
} from "./catalog";
export { type Catalog, type Point, checkpoints, pointFiles } from "./catalog";
import { verifyAll, receive, compute, ReadBatch } from "./blocks";
import { scan, type Plan } from "./transfer";
import { type Ledger, type Intent } from "./ledger";
import type { Local } from "./local";
import { root as localHistory, type Policy } from "./history";

function full(plan: Plan) {
  const { state: s, notesOnly, rows, review, index } = plan;
  ensure(
    s.verifyFull &&
      s.sendFiles &&
      s.receiveFiles &&
      !notesOnly &&
      plan.local.stream &&
      s.ready &&
      !s.old &&
      !s.pause &&
      !s.review &&
      !review,
    "需要桌面完整性核对设备、附件范围及可用网络。",
  );
  ensure(
    rows.every(
      (r) =>
        r.kind === "equal" ||
        (r.kind === "exclude" && !r.heads.length) ||
        (r.kind === "skip" && !r.input && r.heads.length === 1),
    ),
    "来源仍有未保存项目、冲突或排除范围不一致，未创建整库恢复点。",
  );
  const versions: Version[] = [];
  for (const list of index.heads.values()) {
    ensure(list.length === 1);
    if (list[0]!.content) versions.push(list[0]!);
  }
  versions.sort((a, b) => (a.path < b.path ? -1 : a.path === b.path ? 0 : 1));
  validateNames(versions, plan.local.vault.configDir);
  ensure(versions.length > 0, "远程库为空，未新增恢复点。");
  return versions;
}
export async function point(
  store: Store,
  idx: Index,
  s: LocalState,
  l: Ledger,
  local: Local,
  intents: Map<string, Intent>,
  guard: Guard,
  automatic: boolean,
  notesOnly = false,
  at = Date.now(),
  metadata?: Cache,
) {
  ensure(store.id === s.id && idx.vault === s.id);
  const scanAgain = () =>
    scan(
      local,
      s,
      s.mode === "sync" ? "sync" : "upload",
      idx,
      l,
      intents,
      notesOnly,
    );
  // A second automatic point on the same UTC day is not allowed.
  // Check the remote quota before reading the entire local vault again.
  // Reuse the verified index only for preflight, with freshly listed file
  // identities. The two lists around publication always re-read every root.
  const list = await checkpoints(store, idx, l.checkpoints, metadata);
  const prev = list.active[0];
  s.lastPoint = prev?.at;
  const latestTime = list.all[list.all.length - 1]?.at ?? 0;
  ensure(latestTime <= at, "恢复点时间超前，请核对设备时间。");
  if (automatic && list.dates.has(utc(at))) return;
  const first = await scanAgain();
  const rows = full(first),
    t = table(rows);
  // Older v2 points signed their raw local filter. Verify that original
  // signature before comparing actual contents; never re-publish the filter.
  const previous = prev?.exclude
    ? table(await pointFiles(store, idx, prev)).signature
    : prev?.signature;
  if (t.signature === previous) return;
  if (list.all.length > list.active.length) {
    const usage = pointUsage(
      idx,
      list,
      await store.list("pages"),
      await store.available(),
    );
    ensure(
      !usage.pointBlocked,
      "历史清单达到维护保护线，已暂停新增恢复点。查看存储空间了解详情。",
    );
  }
  const createdAt = Math.max(at, latestTime + 1);
  ensure(utc(createdAt) === utc(at), "恢复点即将跨日，请重新核对。");
  const cache = new ReadBatch(rows.map((r) => r.content));
  for (const v of rows) {
    local.report("核验恢复点正文");
    await verifyAll(store, v.content!, cache);
  }
  // Catch edits during the potentially long body check before uploading
  // manifest pages. This is only an early veto, not the publication check.
  await guard.check();
  for (const row of first.rows) row.input?.valid();
  await consistent(store, idx);
  // The manifest contains references, not a second copy of file bodies. A
  // fresh machine can recover even if the live journal is lost.
  const contents = await pages(
    store,
    rows,
    new Set(list.active.flatMap((p) => p.contents.pages)),
    idx.dropped,
  );
  const root: Root = {
    v: 2,
    schema: "point",
    name: idx.name,
    vault: s.id,
    at: createdAt,
    date: utc(at),
    automatic,
    author: s.device,
    tips: idx.tips,
    prior: list.tips,
    exclude: "",
    ...t,
    contents,
    excluded: first.stats.excluded,
  };
  const bytes = encode(root),
    id = await digest(bytes);
  await store.preflight?.(
    "checkpoint",
    id,
    bytes.byteLength,
    idx.managed ? successor(store.id, idx.tips[0]!, null) : undefined,
  );
  await pointFiles(store, idx, { ...root, id });
  const second = await scanAgain();
  full(second);
  ensure(
    first.signature === second.signature,
    "来源在核验期间变化，未创建恢复点。",
  );
  await consistent(store, idx);
  const latest = await checkpoints(store, idx, list.ids);
  ensure(
    latest.ids.size === list.ids.size,
    "其他设备刚建立恢复点，请重新核对。",
  );
  await guard.check();
  guard.remember("checkpoint", id, JSON.stringify(root));
  if (idx.managed) await decideNext(store, idx, bytes, null);
  await putChecked(store, "checkpoint", bytes);
  const after = await checkpoints(store, idx, list.ids);
  ensure(after.ids.has(id), "恢复点提交结果未知。");
  l.checkpoints = after.ids;
  s.lastPoint = after.active[0]?.at;
  return after.active.find((x) => x.id === id);
}

export async function restore(
  local: Local,
  store: Store,
  idx: Catalog,
  p: Point,
  selection?: Set<string>,
) {
  const all = await pointFiles(store, idx, p);
  const rows = selection ? all.filter((v) => selection.has(v.path)) : all;
  ensure(
    rows.length > 0 && (!selection || rows.length === selection.size),
    "请选择可恢复的项目。",
  );
  // An independent rescue is still possible if the journal has been lost.
  // For a managed live catalog, serialize point use with retirement first.
  if (!idx.managed) return recover(local, store, p.id, rows);
  const current = await openIndex(store, idx.ids);
  const list = await checkpoints(store, current);
  ensure(
    !current.staged && list.active.some((x) => x.id === p.id),
    "恢复点已轮换，请重新核对。",
  );
  const session = uuid();
  const mark = (
    index: Index,
    reader: { reading: string } | { released: string },
  ) =>
    publish(
      store,
      index,
      session,
      [],
      { remember() {}, check: async () => local.guard() },
      undefined,
      undefined,
      Date.now(),
      undefined,
      undefined,
      undefined,
      reader,
    );
  const pin = await mark(current, { reading: p.id });
  try {
    return await recover(local, store, p.id, rows);
  } finally {
    const next = await openIndex(store, pin.next.ids);
    await mark(next, { released: pin.id });
  }
}
export async function recover(
  local: Local,
  store: Store,
  id: string,
  rows: Version[],
) {
  const stream = local.stream;
  ensure(stream && isHash(id) && rows.length, "需要桌面端独立目录恢复。");
  const v = local.vault,
    a = v.adapter;
  validateNames(rows, v.configDir);
  const prefix = ".qingzhu-recovered-v1-";
  const dest =
    prefix +
    hashText(JSON.stringify([id, rows.map((x) => x.version).sort()])).slice(
      0,
      24,
    );
  ensure(v.configDir.toLowerCase().split(/[\\/]/)[0] !== dest);
  // A directory name alone does not prove ownership. Keep the proof outside
  // the destination so recovery contains only the selected original files.
  const proof = JSON.stringify({
    v: 1,
    vault: store.id,
    point: id,
    target: dest,
    selection: hashText(JSON.stringify(rows.map((r) => r.version).sort())),
  });
  const proofId = hashText(proof);
  let checkedStaging = false;
  const wanted = new Map<string, Version>(),
    folders = new Set<string>([dest]);
  for (const row of rows) {
    const path = dest + "/" + row.path;
    if (!row.directory) wanted.set(path, row);
    const pieces = path.split("/");
    if (!row.directory) pieces.pop();
    while (pieces.length > 1) {
      const dir = pieces.join("/");
      if (folders.has(dir)) break;
      folders.add(dir);
      pieces.pop();
    }
  }
  const mismatch = "恢复目录内已有其他内容或记录不符，请保留并核对。";
  const audit = async (complete: boolean) => {
    const queue = [dest],
      seen = new Set<string>();
    for (let i = 0; i < queue.length; i++) {
      const dir = queue[i]!;
      local.guard();
      await stream.checkDirectory(dir);
      const found = await a.list(dir);
      for (const child of found.folders) {
        ensure(
          folders.has(child) &&
            !seen.has(child) &&
            child !== dest &&
            child.startsWith(dir + "/"),
          mismatch,
        );
        seen.add(child);
        queue.push(child);
      }
      for (const name of found.files) {
        const row = wanted.get(name);
        ensure(row && !seen.has(name) && name.startsWith(dir + "/"), mismatch);
        const c = row.content!;
        await compute({
          path: name,
          size: c.size,
          hash: c.hash,
          read: () => stream.read(name, c.size, 0, local.guard, true),
        });
        seen.add(name);
      }
    }
    if (complete)
      ensure(
        seen.size === wanted.size + folders.size - 1,
        "恢复目录不完整，未确认完成。",
      );
    local.guard();
    if (complete)
      await local.reconcileStages(
        (function* () {
          for (const [path, r] of wanted)
            if (r.content)
              yield { path, hash: r.content.hash, size: r.content.size };
        })(),
        true,
      );
  };
  const proofPath = localHistory + "/restore-" + proofId + ".json";
  const existing = (await a.list("/")).folders.filter((f) =>
    f.toLowerCase().startsWith(prefix),
  );
  local.guard();
  if (!(await a.exists(dest))) {
    ensure(
      existing.length < 10,
      "请先在文件管理器核对并移出已完成的恢复目录。",
    );
    await local.hidden();
    if (!(await a.exists(proofPath))) {
      local.guard();
      await a.writeBinary(proofPath, utf8(proof).buffer);
    }
    ensure((await digest(await a.readBinary(proofPath))) === proofId, mismatch);
    local.guard();
    await stream.mkdir(dest, local.report);
  } else {
    ensure(existing.includes(dest), mismatch);
    if (!(await a.exists(proofPath))) {
      await audit(true);
      return dest;
    }
    ensure((await digest(await a.readBinary(proofPath))) === proofId, mismatch);
    await audit(false);
  }
  const made = new Set<string>();
  const cache = new ReadBatch(rows.map((r) => r.content));
  const parents = async (path: string) => {
    let folder = dest;
    for (const part of path.split("/")) {
      folder += "/" + part;
      if (!made.has(folder)) {
        local.guard();
        if (!(await a.exists(folder))) await stream.mkdir(folder, local.report);
        made.add(folder);
      }
    }
  };
  for (const row of rows) {
    local.report("恢复并核对文件");
    if (row.directory) {
      await parents(row.path);
      continue;
    }
    const name = dest + "/" + row.path;
    const parent = row.path.split("/").slice(0, -1).join("/");
    if (parent) await parents(parent);
    await stream.checkParent(name);
    local.guard();
    const c = row.content!;
    const exists = await a.exists(name);
    if (!exists) {
      await local.hidden();
      const stage = localHistory + "/incoming-" + c.hash + ".bin";
      const pending = await a.exists(stage);
      if (!pending && !checkedStaging) {
        await local.allowNewStage();
        checkedStaging = true;
      }
      await stream.write(
        stage,
        receive(store, c, cache),
        c.size,
        c.hash,
        local.report,
        pending,
      );
      local.guard();
      await stream.install(
        stage,
        name,
        c.size,
        c.hash,
        local.guard,
        true,
        local.finish,
      );
    }
  }
  await audit(true);
  return dest;
}

// Maintenance runs only after a successful write-capable operation. Keep
// retirement decisions durable before removing data. On restart, check
// which retired addresses are actually still present before retrying.
export async function reclaim(
  store: Store,
  idx: Index,
  device: string,
  limits: Policy,
  ledger: Ledger,
  check: () => void,
  now = Date.now(),
  confirmed = new Set<string>(),
  allow?: (path?: string, size?: number) => boolean,
) {
  const verifiedRows = new Set<string>();
  let total = 0,
    totalPages = 0;
  let current = idx;
  for (;;) {
    const result = await reclaimBatch(
      store,
      current,
      device,
      limits,
      ledger,
      check,
      now,
      confirmed,
      verifiedRows,
      allow,
    );
    total += result.removed;
    totalPages += result.pagesRemoved ?? 0;
    if (!result.more)
      return { index: result.index, removed: total, pagesRemoved: totalPages };
    current = result.index;
    check();
  }
}

async function reclaimBatch(
  store: Store,
  idx: Index,
  device: string,
  limits: Policy,
  ledger: Ledger,
  check: () => void,
  now: number,
  confirmed: Set<string>,
  verifiedRows: Set<string>,
  allow?: (path?: string, size?: number) => boolean,
) {
  const fence = store.fence;
  let removed = 0;
  if (!idx.managed || !fence || idx.staged) return { index: idx, removed };
  const remoteTime = fence.clock();
  if (!remoteTime) return { index: idx, removed };
  now = Math.min(now, remoteTime);
  const cleared = (id: string) =>
    !!idx.retired?.has(id) && confirmed.has(store.id + "/" + id);
  const elapsed = due(idx, limits, now, true);
  const couldHavePages = (idx.pointParents?.size ?? 0) >= 10;
  const expiredData = [...elapsed].some((v) =>
    idx.versions.get(v)?.content?.parts.some(([id]) => !cleared(id)),
  );
  if (
    !couldHavePages &&
    !expiredData &&
    ![...(idx.discarded ?? [])].some((id) => !cleared(id))
  )
    return { index: idx, removed };
  ensure(store.id === idx.vault);
  check();
  const refs = await references(store, idx, limits, ledger, now);
  const live = livePages(idx, refs.points);
  const oldPages = new Set<string>();
  if (refs.points.active.length === 10) {
    for (const p of refs.points.all)
      for (const id of p.contents.pages)
        if (!live.has(id) && !confirmed.has(store.id + "/pages/" + id))
          oldPages.add(id);
  }
  // A cleanup must not download attachments excluded on this device,
  // even to verify them. A shared block inherits the stricter scope.
  const outside = new Set<string>();
  if (allow) {
    if (!allow()) for (const id of idx.discarded ?? []) outside.add(id);
    for (const v of idx.versions.values())
      if (
        v.content &&
        (!allow(v.path, v.content.size) ||
          idx.heads
            .get(v.path)
            ?.some((r) => r.content && !allow(r.path, r.content.size)))
      )
        for (const [id] of v.content.parts) outside.add(id);
  }
  const candidates = [...refs.expired].filter(
    (id) => !outside.has(id) && !cleared(id),
  );
  if (!candidates.length && !oldPages.size) return { index: idx, removed };
  const sizes = oldPages.size ? await store.list("pages") : undefined;
  const drop: string[] = [],
    retryPages: string[] = [];
  for (const id of oldPages) {
    if (drop.length + retryPages.length >= 128) break;
    if (idx.dropped?.has(id)) {
      if (sizes?.has(id)) retryPages.push(id);
      else confirmed.add(store.id + "/pages/" + id);
    } else {
      ensure(sizes?.has(id), "恢复点清单缺页，未清退。");
      drop.push(id);
    }
  }
  if (!candidates.length && !drop.length && !retryPages.length)
    return { index: idx, removed };
  const objects = await store.list("objects");
  const available = candidates.filter((id) => objects.has(id));
  for (const id of candidates)
    if (idx.retired?.has(id) && !objects.has(id))
      confirmed.add(store.id + "/" + id);
  const selected = available
    .filter((id) => !idx.retired?.has(id))
    .sort()
    .slice(0, 256);
  const retry = available
    .filter((id) => idx.retired?.has(id))
    .slice(0, 256 - selected.length);
  if (!retry.length && !selected.length && !drop.length && !retryPages.length)
    return { index: idx, removed };
  const protectedRows = new Map<string, Version>();
  const targets = new Set([...selected, ...retry]);
  for (const v of idx.versions.values()) {
    if (!v.content?.parts.some(([id]) => targets.has(id))) continue;
    for (const active of idx.heads.get(v.path) ?? [])
      if (active.content) protectedRows.set(active.version, active);
  }
  // References from all active points were checked above. Rotation
  // additionally needs proof of every replacement point's readability.
  if (drop.length || retryPages.length)
    for (const p of refs.points.active) {
      for (const row of await pointFiles(store, idx, p)) {
        if (allow && !allow(row.path, row.content!.size))
          return { index: idx, removed };
        protectedRows.set(row.version, row);
      }
    }
  const batch = new ReadBatch(
    Array.from(protectedRows.values(), (v) => v.content),
  );
  for (const row of protectedRows.values()) {
    if (verifiedRows.has(row.version)) continue;
    check();
    await verifyAll(store, row.content!, batch);
    verifiedRows.add(row.version);
  }
  for (const id of refs.keep)
    ensure(
      objects.has(id) || idx.retired?.has(id),
      "保留的云端数据不完整，已停止清退。",
    );
  await recheckPoints(store, refs.points);
  await consistent(store, idx);
  check();
  const parent =
    refs.points.all.find((p) => p.tips.includes(idx.tips[0]!))?.id ?? null;
  let index = idx;
  if (selected.length || drop.length) {
    const previous = new Map(idx.decisions);
    if (parent) previous.set(successor(store.id, idx.tips[0]!, null), parent);
    ensure(previous.size === idx.ids.size - 1 + refs.points.ids.size);
    await fence.verify(
      previous,
      [],
      [],
      successor(store.id, idx.tips[0]!, parent),
    );
    const commit = await publish(
      store,
      idx,
      device,
      [],
      { remember() {}, check: async () => check() },
      undefined,
      undefined,
      now,
      undefined,
      selected,
      parent,
      undefined,
      drop.length ? drop : undefined,
    );
    index = commit.next;
  }
  const after = await references(store, index, limits, ledger, now);
  await recheckPoints(store, refs.points);
  await consistent(store, index);
  const receipts = new Map(index.decisions);
  const current = index.tips[0]!;
  const latest = after.points.all.find((p) => p.tips.includes(current));
  if (latest) receipts.set(successor(store.id, current, null), latest.id);
  ensure(receipts.size === index.ids.size - 1 + after.points.ids.size);
  await fence.verify(
    receipts,
    [...retry, ...selected],
    [...retryPages, ...drop],
  );
  for (const id of [...retry, ...selected]) {
    check();
    ensure(
      index.retired?.has(id) && after.expired.has(id) && !after.keep.has(id),
    );
    if (await fence.remove(id, "objects")) removed++;
    confirmed.add(store.id + "/" + id);
  }
  const stillLive = livePages(index, after.points);
  let pagesRemoved = 0;
  for (const id of [...retryPages, ...drop]) {
    check();
    ensure(index.dropped?.has(id) && !stillLive.has(id));
    if (await fence.remove(id, "pages")) pagesRemoved++;
    confirmed.add(store.id + "/pages/" + id);
  }
  return {
    index,
    removed,
    pagesRemoved,
    more:
      available.length > retry.length + selected.length || oldPages.size > 128,
  };
}

export async function space(
  store: Store,
  idx: Index,
  limits: Policy,
  ledger?: Ledger,
  now = Date.now(),
) {
  const { points, keep, present, expired, logical } = await references(
    store,
    idx,
    limits,
    ledger,
    now,
  );
  const objects = await store.list("objects"),
    pageSizes = await store.list("pages");
  const available = await store.available();
  const { referenced, roots, ...usage } = pointUsage(
    idx,
    points,
    pageSizes,
    available,
  );
  for (const v of idx.versions.values()) {
    for (const [id, start, length] of v.content?.parts ?? []) {
      if (!keep.has(id) || (idx.retired?.has(id) && !objects.has(id))) continue;
      const size = objects.get(id);
      ensure(
        size !== undefined && uint(size) && start + length <= size,
        "正在使用的正文不完整，禁止整理。",
      );
    }
  }
  let current = 0,
    retained = 0,
    unfinished = 0,
    extra = 0,
    expiredCount = 0,
    orphanCount = 0;
  for (const [id, n] of objects) {
    if (present.has(id)) current += n;
    else if (keep.has(id)) retained += n;
    else if (expired.has(id)) {
      extra += n;
      expiredCount++;
    } else {
      unfinished += n;
      orphanCount++;
    }
  }
  let metadata = roots;
  const journal = await store.list("journal");
  ensure(journal.size === idx.ids.size, "远程库有新改动，请重新检查空间。");
  for (const id of idx.ids) {
    const bytes = journal.get(id);
    ensure(bytes !== undefined && uint(bytes), "云端日志不完整，禁止整理。");
    metadata += bytes;
  }
  for (const [id, n] of pageSizes) {
    if (referenced.has(id)) metadata += n;
    else {
      unfinished += n;
      orphanCount++;
    }
  }
  await recheckPoints(store, points);
  // A commit during the last point listing may have just adopted an
  // unassociated or old object. A refresh veto is not deletion authority.
  if (orphanCount || expiredCount) await consistent(store, idx);
  ensure([logical, current, retained, extra, unfinished, metadata].every(uint));
  return {
    ...usage,
    available,
    logical,
    current,
    retained,
    extra,
    expiredCount,
    unfinished,
    metadata,
    orphanCount,
    points: points.active.length,
    // A preview never deletes data, including on a managed remote.
    physical: false,
  };
}
