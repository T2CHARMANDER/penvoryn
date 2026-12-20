import type { Vault } from "obsidian";
import { digest, ensure, json, MAX, utf8, type Report } from "./core";
import {
  archiveItems,
  archiveReferences,
  archiveCountMax,
  restoreArchive,
  ARCHIVE_BUDGET,
  archivePath,
  archiveSummary,
  saveArchive,
  type ArchiveStore,
  type ArchiveSource,
} from "./archive";
import { vaultName, ARCHIVE_ROOT_LIMIT, uploadId } from "./baidu/drive";
import type { UploadBinding } from "./sync";

type Meta = {
  name: string;
  time: number;
  parent: string;
  trim?: string;
  proof?: string;
};
const hash = (s: unknown): s is string =>
  typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
type Journal = { head: string; candidates: string[] };
export type RotationLog = {
  read(): Promise<Journal | null>;
  write(entry: Journal | null): Promise<void>;
};
type Summary = Awaited<ReturnType<typeof archiveSummary>> & { upload?: Meta };
type Version = { id: string; root: Summary };
const conflict = "云端恢复点缺失、分叉或发生变化。请先手动找回核对，不会覆盖。";

export async function version(
  store: ArchiveStore,
  vaultId: string,
  id: string,
): Promise<Version> {
  const root: Summary = await archiveSummary(store, vaultId, id);
  const m = root.upload;
  if (m !== undefined)
    ensure(
      m &&
        typeof m.name === "string" &&
        vaultName(m.name) === m.name &&
        Number.isSafeInteger(m.time) &&
        m.time > 0 &&
        m.time <= 8640000000000000 &&
        typeof m.parent === "string" &&
        (!m.parent || hash(m.parent)) &&
        ((m.trim === undefined && m.proof === undefined) ||
          (hash(m.trim) && hash(m.proof) && !!m.parent)),
      conflict,
    );
  return { id, root };
}

// Independent discovery can still list individual good versions of a broken chain.
// Only the sole tip of a complete chain may be extended, never a timestamp guess.
export function ordered(all: Version[]) {
  const remaining = new Map(all.map((v) => [v.id, v]));
  const parents = new Set(all.map((v) => v.root.upload?.parent));
  const tips = all.filter((v) => !parents.has(v.id));
  ensure(tips.length === 1 && remaining.size === all.length, conflict);
  const list: Version[] = [];
  let key = tips[0]!.id;
  while (key && remaining.has(key)) {
    const v = remaining.get(key);
    ensure(
      v?.root.upload && v.root.upload.name === tips[0]!.root.upload?.name,
      conflict,
    );
    remaining.delete(key);
    list.push(v);
    key = v.root.upload.parent;
  }
  const n = list.length,
    limit = ARCHIVE_ROOT_LIMIT;
  ensure(
    !remaining.size &&
      n <= limit + 1 &&
      (!key || !all.some((v) => v.id === key)),
    conflict,
  );
  const trim = (i: number) => list[i]?.root.upload?.trim;
  if (n === limit + 1) ensure(trim(0) === list[limit]!.id, conflict);
  const offset = n === limit + 1 ? 1 : 0;
  ensure(key === (trim(offset) ?? "") && (!key || n >= limit), conflict);
  const trims = new Set<string>();
  for (let i = 0; i < n; i++) {
    const k = trim(i);
    if (k) {
      ensure(
        n >= limit &&
          (i === 0 || trim(i - 1)) &&
          !trims.has(k) &&
          (!all.some((v) => v.id === k) || (i === 0 && offset === 1)),
        conflict,
      );
      trims.add(k);
    }
  }
  return list;
}

const stale =
  "实际目录与预检不一致、路径不兼容或有文件未被识别，请停止编辑并重新预检。";
// Reflect only files also visible to Vault: never follow an unindexed path.
export async function checkTree(
  vault: Vault,
  source: ArchiveSource,
  report: Report,
) {
  const files = new Set(source().map((f) => f.path));
  const pending = ["/"],
    seen = new Set<string>(),
    empty: string[] = [];
  const ignore = (p: string) =>
    p.split("/").some((part) => part.startsWith(".")) ||
    /^bvs-(?:export|restore|conflict|history)-/i.test(p) ||
    p.toLowerCase() === vault.configDir.toLowerCase();
  let scanned = 0;
  while (pending.length) {
    const dir = pending.pop()!;
    report("核对本机目录 " + ++scanned);
    const listing = await vault.adapter.list(dir);
    let count = 0;
    for (const group of ["files", "folders"] as const)
      for (const p of listing[group]) {
        const parent = p.split("/").slice(0, -1).join("/") || "/";
        ensure(
          parent === dir &&
            !p
              .split("/")
              .some((segment) => segment === ".." || segment === "."),
          stale,
        );
        if (ignore(p)) continue;
        const key = p.normalize("NFC").toLowerCase().normalize("NFC");
        ensure(!seen.has(key) && archivePath(p), stale);
        seen.add(key);
        count++;
        if (group === "files") ensure(files.delete(p), stale);
        else pending.push(p);
      }
    if (!count && dir !== "/") empty.push(dir);
  }
  ensure(files.size === 0 && empty.length <= archiveCountMax, stale);
  source();
  return empty.sort();
}

function same(a: string[], b: string[]) {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

async function chainFor(store: ArchiveStore, b: UploadBinding, ids: string[]) {
  ensure(
    !store.incomplete?.() && ids.length <= ARCHIVE_ROOT_LIMIT + 1,
    conflict,
  );
  const versions: Version[] = [];
  for (const key of ids) versions.push(await version(store, b.id, key));
  const chain = versions.length ? ordered(versions) : [];
  ensure(!b.last || ids.includes(b.last), conflict);
  ensure(!chain.length || chain[0]!.root.upload?.name === b.name, conflict);
  return chain;
}
async function verifyRoots(store: ArchiveStore, ids: string[]) {
  ensure(
    same(ids, (await store.roots()).sort()) && !store.incomplete?.(),
    conflict,
  );
}
const receipt = (keys: string[]) => digest(utf8(keys.join("")).buffer);
async function rotate(
  store: ArchiveStore,
  b: UploadBinding,
  ids: string[],
  report: Report,
  log?: RotationLog,
) {
  await verifyRoots(store, ids);
  const chain = await chainFor(store, b, ids);
  const head = chain[0]!,
    oldest = chain[ARCHIVE_ROOT_LIMIT];
  const pending = await log?.read();
  ensure(
    store.retire &&
      head?.root.upload?.trim &&
      chain.length >= ARCHIVE_ROOT_LIMIT,
    conflict,
  );
  const meta = head.root.upload;
  // On restart only use a local journal matching the immutable tip and its
  // commitment. A remote list of proposed deletions alone is not authority.
  if (pending) ensure(pending.head === head.id, conflict);
  report("核验新恢复点能否完整取回");
  await restoreArchive(
    store,
    b.id,
    head.id,
    async () => {},
    report,
    ARCHIVE_BUDGET,
    undefined,
    async (_, chunks) => {
      for await (const chunk of chunks) ensure(chunk.byteLength);
    },
  );
  const candidates = oldest
    ? [...(await archiveReferences(store, b.id, oldest.id, report))].sort()
    : pending?.candidates;
  ensure(
    Array.isArray(candidates) &&
      candidates.length &&
      candidates.every(hash) &&
      (await receipt(candidates)) === meta.proof,
    conflict,
  );
  const exclusive = new Set(candidates);
  const retained = chain.slice(0, ARCHIVE_ROOT_LIMIT);
  for (const v of retained) {
    for (const key of await archiveReferences(store, b.id, v.id, report))
      exclusive.delete(key);
  }
  const keep = retained.map((v) => v.id).sort();
  await verifyRoots(store, ids);
  if (oldest) {
    ensure(meta.trim === oldest.id && oldest.id !== b.last, conflict);
    report("正在移除最早的云端恢复点");
    await log?.write({ head: head.id, candidates });
    await store.retire("root", oldest.id, ids);
  }
  await verifyRoots(store, keep);
  let done = 0;
  for (const key of exclusive) {
    report("回收旧版本专用数据 " + ++done + " / " + exclusive.size);
    await store.retire("block", key, keep);
  }
  await verifyRoots(store, keep);
  await log?.write(null);
  return head;
}
const running = new Set<string>();

export async function uploadReview(
  store: ArchiveStore,
  binding: UploadBinding,
  source: ArchiveSource,
  empty: string[],
  report: Report,
  log?: RotationLog,
) {
  const ids = (await store.roots()).sort();
  const chain = await chainFor(store, binding, ids);
  const head = chain[0];
  const journal = await log?.read();
  ensure(
    !journal || (head && journal.head === head.id && head.root.upload?.trim),
    conflict,
  );
  const pending = chain.length > ARCHIVE_ROOT_LIMIT || !!journal;
  const old =
    head && !pending
      ? await archiveItems(store, binding.id, head.id, report)
      : [];
  const paths = new Set(source().map((f) => f.path));
  const removed = old.filter((f) => !paths.has(f.path)).map((f) => f.path);
  const added = paths.size - (old.length - removed.length);
  const dirs = new Set(empty);
  for (const d of head?.root.emptyDirs ?? [])
    if (!dirs.has(d)) removed.push(d + "/");
  return {
    ids,
    head,
    removed,
    added,
    empty,
    pending,
    oldest:
      chain.length >= ARCHIVE_ROOT_LIMIT &&
      (!journal || chain.length > ARCHIVE_ROOT_LIMIT)
        ? chain[chain.length - 1]
        : undefined,
    available: pending
      ? undefined
      : await store.available?.().catch(() => undefined),
    unexpected: (head?.id ?? "") !== binding.last,
  };
}

export async function publish(
  vault: Vault,
  b: UploadBinding,
  store: ArchiveStore,
  source: ArchiveSource,
  review: Awaited<ReturnType<typeof uploadReview>>,
  report: Report,
  limit: number,
  log?: RotationLog,
) {
  ensure(!running.has(b.id), "正在处理此存档，请稍后再试。");
  running.add(b.id);
  try {
    ensure(b.id === (await uploadId(b.device)), conflict);
    const { head, ids, empty } = review;
    if (review.pending) {
      const v = await rotate(store, b, ids, report, log);
      return {
        id: v.id,
        count: v.root.count,
        bytes: v.root.bytes,
        written: 0,
        reused: 0,
        sourceVerified: false,
        reconciled: true,
      };
    }
    ensure(!(await log?.read()), conflict);
    const check = async () => {
      ensure(
        same(ids, (await store.roots()).sort()) && !store.incomplete?.(),
        conflict,
      );
      ensure(same(empty, await checkTree(vault, source, report)), stale);
    };
    await check();
    let current = "",
      sourceVerified = false;
    const result = await saveArchive(
      source,
      {
        ...store,
        put: async (kind, key, data) => {
          if (kind !== "root") return store.put(kind, key, data);
          await check();
          const plain = json(data) as Summary;
          if (
            head &&
            head.root.count === plain.count &&
            head.root.bytes === plain.bytes &&
            same(head.root.pages, plain.pages) &&
            same(head.root.emptyDirs ?? [], empty)
          ) {
            current = head.id;
            const prior = await store.get("root", current);
            ensure((await digest(prior)) === current, conflict);
            ensure(!(await store.put("root", current, prior, ids)), conflict);
            return false;
          }
          const upload: Meta = {
            name: b.name,
            parent: head?.id ?? "",
            time: Date.now(),
          };
          if (ids.length === ARCHIVE_ROOT_LIMIT) {
            ensure(
              review.oldest && store.retire && b.last !== review.oldest.id,
              conflict,
            );
            upload.trim = review.oldest.id;
            upload.proof = await receipt(
              [
                ...(await archiveReferences(store, b.id, upload.trim, report)),
              ].sort(),
            );
          }
          const bytes = utf8(
            JSON.stringify({ ...plain, emptyDirs: empty, upload }),
          ).buffer as ArrayBuffer;
          ensure(bytes.byteLength <= MAX, "目录和文件清单过大，未发布新版本。");
          current = await digest(bytes);
          return store.put("root", current, bytes, ids);
        },
      },
      b.id,
      report,
      limit,
      async (verify) => {
        const after = (await store.roots()).sort();
        ensure(
          current &&
            !store.incomplete?.() &&
            same([...new Set([...ids, current])].sort(), after),
          conflict,
        );
        await version(store, b.id, current);
        const recheck = async () => {
          try {
            await verify();
            sourceVerified = same(
              empty,
              await checkTree(vault, source, report),
            );
          } catch {
            // The immutable point is valid; the current local state is no longer proven.
            sourceVerified = false;
          }
        };
        await recheck();
        if (
          sourceVerified &&
          !ids.includes(current) &&
          ids.length === ARCHIVE_ROOT_LIMIT
        ) {
          await rotate(store, b, after, report, log);
          await recheck();
        }
      },
    );
    return { ...result, id: current, sourceVerified, reconciled: false };
  } finally {
    running.delete(b.id);
  }
}
