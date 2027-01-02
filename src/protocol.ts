import {
  digest,
  ensure,
  utf8,
  json,
  uuid,
  validId,
  isList,
  isRecord,
  yieldToHost,
  type Report,
  MAX,
  Failure,
} from "./core";
import { isHash, uint, hashText, nameOf } from "./state";
import { isSyncPath } from "./obsidian/vault-preview";

export type Kind = "journal" | "checkpoint" | "pages" | "objects";
export type ByteRange = { start: number; length: number };
export interface Fence {
  created(key: string): boolean;
  clock(): number | undefined;
  committed(key: string): number | undefined;
  claim(parent: string, proposal: ArrayBuffer): Promise<ArrayBuffer>;
  verify(
    receipts: ReadonlyMap<string, string>,
    bodies: readonly string[],
    pages: readonly string[],
    next?: string,
  ): Promise<void>;
  remove(id: string, kind: "objects" | "pages"): Promise<boolean>;
}
export interface Store {
  fence?: Fence;
  id: string;
  list(kind: Kind, objects?: ReadonlySet<string>): Promise<Map<string, number>>;
  hasObject(id: string, size?: number): Promise<boolean>;
  token?(kind: Kind, key: string): string | undefined;
  get(kind: Kind, id: string, range?: ByteRange): Promise<ArrayBuffer>;
  put(kind: Kind, id: string, bytes: ArrayBuffer): Promise<void>;
  available(): Promise<number>;
  preflight?(
    kind: "journal" | "checkpoint",
    id: string,
    size: number,
    parent?: string,
  ): Promise<void>;
}
export type Part = [string, number, number];
export type Content = { size: number; hash: string; parts: Part[] };
export type Mutation = {
  path: string;
  parents: string[];
  content: Content | null;
  directory?: boolean;
  importedDeletion?: true;
};
export type Version = Mutation & {
  version: string;
  commit: string;
  device: string;
  at: number;
};
export type Bundle = { pages: string[]; items: number };
type Journal = {
  v: 2 | 3;
  retire?: string[];
  dropPages?: string[];
  discarded?: string[];
  reading?: string;
  released?: string;
  point?: string;
  vault: string;
  nonce: string;
  at: number;
  device: string;
  prior: string[];
  name?: string;
  batch: Bundle;
  migration?: Migration;
};
export type Migration =
  | {
      candidate: string;
      source?: string;
      archive?: string;
      root?: string;
      syncStamp?: string;
      archiveStamp?: string;
    }
  | { activate: string };
export type Index = {
  managed?: boolean;
  retired?: Set<string>;
  discarded?: Set<string>;
  dropped?: Set<string>;
  landed?: Map<string, number>;
  pointParents?: Map<string, string>;
  decisions?: Map<string, string>;
  readers?: Map<string, string>;
  migration?: Extract<Migration, { candidate: string }>;
  staged?: boolean;
  vault: string;
  name: string;
  tips: string[];
  ids: Set<string>;
  versions: Map<string, Version>;
  heads: Map<string, Version[]>;
  pages: Set<string>;
  history: Map<string, Version[]>;
};
type SavedIndex = [string, string][];
const maxSaved = 2 * 1024 * 1024;
const maxEntry = 64 * 1024;
const metaKey =
  /^(?:journal|pages)\/([a-f0-9]{64})\/(?:[a-f0-9]{64}|\d+:\d+:\d*:[a-f0-9]{64})$/;
export class Cache {
  private saved?: { vault: string; rows: SavedIndex };
  // A bounded restart hint inside the verified local ledger. Store no content
  // objects, download addresses, credentials, or unverified directory hints.
  snapshot(vault: string): SavedIndex {
    if (this.saved?.vault === vault) return this.saved.rows;
    const rows: SavedIndex = [];
    const prefix = vault + "/";
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    let free = maxSaved - 2;
    for (const [key, bytes] of [...this.values].reverse()) {
      if (bytes.byteLength > maxEntry || !key.startsWith(prefix)) continue;
      const relative = key.slice(prefix.length);
      if (!metaKey.test(relative)) continue;
      const pair: [string, string] = [relative, decoder.decode(bytes)];
      const length = utf8(JSON.stringify(pair)).byteLength + 1;
      if (length > free) break;
      free -= length;
      rows.push(pair);
    }
    rows.reverse();
    this.saved = { vault, rows };
    return rows;
  }
  restore(vault: string, raw: unknown) {
    if (!isList(raw) || raw.length > maxSaved / 100) return;
    let free = maxSaved;
    for (const pair of raw) {
      if (!isList(pair) || pair.length !== 2) continue;
      const [key, body] = pair;
      if (
        typeof key !== "string" ||
        key.length > 224 ||
        typeof body !== "string" ||
        !body.length ||
        body.length > maxEntry
      )
        continue;
      free -= utf8(JSON.stringify(pair)).byteLength + 1;
      if (free < 0) break;
      const parsed = metaKey.exec(key);
      if (!parsed || hashText(body) !== parsed[1]) continue;
      const data = utf8(body);
      if (data.byteLength <= maxEntry) this.add(vault + "/" + key, data.buffer);
    }
  }
  private values = new Map<string, ArrayBuffer>();
  private size = 0;
  constructor(private limit = 24 * 1024 * 1024) {}
  get(id: string) {
    return this.values.get(id);
  }
  add(id: string, bytes: ArrayBuffer) {
    if (this.values.has(id) || bytes.byteLength > this.limit) return;
    this.saved = undefined;
    this.size += bytes.byteLength;
    this.values.set(id, bytes);
    while (this.size > this.limit) {
      const first = this.values.entries().next().value!;
      this.values.delete(first[0]);
      this.size -= first[1].byteLength;
    }
  }
}
export const encode = (data: unknown) => utf8(JSON.stringify(data)).buffer;
export async function verified(
  store: Store,
  kind: Kind,
  id: string,
  cache?: Cache,
) {
  ensure(isHash(id));
  const identity = kind === "objects" ? "in-task" : store.token?.(kind, id);
  const key = store.id + "/" + kind + "/" + id + "/" + identity,
    hit = identity && cache?.get(key);
  if (hit) return hit;
  const bytes = await store.get(kind, id);
  ensure(
    bytes.byteLength > 0 &&
      bytes.byteLength <= MAX &&
      (await digest(bytes)) === id,
    "云端数据未通过校验，未覆盖本机文件。",
  );
  if (identity) cache?.add(key, bytes);
  return bytes;
}
export async function putChecked(
  store: Store,
  kind: Kind,
  bytes: ArrayBuffer,
  stored?: () => void,
) {
  ensure(
    bytes.byteLength > 0 && bytes.byteLength <= MAX,
    "索引或对象超过安全分块大小。",
  );
  const id = await digest(bytes);
  await store.put(kind, id, bytes);
  stored?.();
  await verified(store, kind, id);
  return id;
}
export async function pages(
  store: Store,
  rows: Mutation[],
  pointPages?: ReadonlySet<string>,
  dropped?: ReadonlySet<string>,
): Promise<Bundle> {
  const ids: string[] = [];
  let buf: string[] = [];
  const anchors: string[] = [];
  let size = 2;
  const save = async (items: string[]) => {
    let bytes = utf8("[" + items.join(",") + "]").buffer;
    if (dropped?.size && dropped.has(await digest(bytes))) {
      if (items.length > 1) {
        const cut = items.length >> 1;
        await save(items.slice(0, cut));
        await save(items.slice(cut));
        return;
      }
      for (let pad = 1; dropped.has(await digest(bytes)); pad++) {
        ensure(bytes.byteLength < MAX);
        bytes = utf8("[" + items[0]! + "]" + " ".repeat(pad)).buffer;
      }
    }
    const id = pointPages?.size ? await digest(bytes) : undefined;
    if (id && pointPages?.has(id)) {
      // Referenced bytes must be read back by pointFiles before publication.
      ids.push(id);
    } else if (pointPages && items.length > 256 && items === buf) {
      // Respect existing v2 page boundaries. Only split a new/changed large
      // page, at most once. A stable path near the middle avoids renumbering
      // the second half when the first file is inserted or removed.
      let cut = Math.ceil(items.length / 3);
      for (let i = cut + 1; i <= (2 * items.length) / 3; i++)
        if (anchors[i]! < anchors[cut]!) cut = i;
      await save(items.slice(0, cut));
      await save(items.slice(cut));
    } else ids.push(await putChecked(store, "pages", bytes));
  };
  const flush = async () => {
    if (buf.length) await save(buf);
    buf = [];
    anchors.length = 0;
    size = 2;
  };
  for (const row of rows) {
    const str = JSON.stringify(row),
      len = utf8(str).byteLength;
    if (size + len + 1 > MAX || buf.length >= 10000) await flush();
    ensure(len + 2 <= MAX);
    buf.push(str);
    size += len + 1;
    if (!pointPages) continue;
    const anchor = hashText(row.path);
    anchors.push(anchor);
    // Anchor manifest boundaries to stable paths, never to a note's content,
    // version or position. A single insertion should not rewrite the suffix.
    // Journal pagination must remain identical for outstanding receipts.
    if (
      buf.length >= 64 &&
      (buf.length >= 2048 ||
        (Number.parseInt(anchor.slice(0, 3), 16) & 511) === 0)
    )
      await flush();
  }
  await flush();
  return { pages: ids, items: rows.length };
}
function hashes(arr: unknown): arr is string[] {
  return (
    Array.isArray(arr) && arr.every(isHash) && new Set(arr).size === arr.length
  );
}
export function validBundle(x: unknown): x is Bundle {
  return (
    isRecord(x) &&
    hashes(x.pages) &&
    uint(x.items) &&
    (x.items === 0) === (x.pages.length === 0)
  );
}
export async function* readPages(
  store: Store,
  batch: Bundle,
  cache?: Cache,
  step?: () => void,
) {
  ensure(validBundle(batch));
  let count = 0;
  for (const id of batch.pages) {
    step?.();
    const list = json(await verified(store, "pages", id, cache));
    ensure(Array.isArray(list) && list.length > 0 && list.length <= 10000);
    for (const row of list) {
      ensure(++count <= batch.items);
      yield row as unknown;
    }
  }
  ensure(count === batch.items, "索引缺页，已停止。");
}
export function validContent(c: unknown): c is Content {
  if (
    !isRecord(c) ||
    !isHash(c.hash) ||
    !uint(c.size) ||
    !Array.isArray(c.parts)
  )
    return false;
  let n = 0;
  for (const p of c.parts) {
    if (
      !Array.isArray(p) ||
      p.length !== 3 ||
      !isHash(p[0]) ||
      !uint(p[1]) ||
      !uint(p[2]) ||
      !p[2] ||
      p[1] + p[2] > MAX
    )
      return false;
    n += p[2];
  }
  return n === c.size && (n !== 0 || c.hash === hashText(""));
}
export function mutation(x: unknown): asserts x is Mutation {
  ensure(
    isRecord(x) &&
      typeof x.path === "string" &&
      isSyncPath(x.path) &&
      hashes(x.parents) &&
      (x.directory === undefined || x.directory === true) &&
      (x.importedDeletion === undefined ||
        (x.importedDeletion === true &&
          x.content === null &&
          !x.parents.length &&
          !x.directory)) &&
      (x.content === null
        ? x.parents.length > 0 || x.importedDeletion === true
        : validContent(x.content) && (!x.directory || x.content.size === 0)),
    "远程文件记录异常。",
  );
}
export function versionId(commit: string, path: string) {
  return hashText(commit + "\n" + path);
}
function journal(x: unknown, id: string): asserts x is Journal {
  ensure(
    isRecord(x) &&
      (x.v === 2 || x.v === 3) &&
      (x.v !== 3 ||
        x.point === undefined ||
        (isHash(x.point) && Array.isArray(x.prior) && x.prior.length === 1)) &&
      ((x.reading === undefined && x.released === undefined) ||
        (x.v === 3 &&
          (isHash(x.reading)
            ? x.released === undefined
            : isHash(x.released) && x.reading === undefined) &&
          !x.migration &&
          !x.retire &&
          !x.name &&
          Array.isArray(x.prior) &&
          x.prior.length === 1 &&
          validBundle(x.batch) &&
          !x.batch.items)) &&
      (x.discarded === undefined ||
        (x.v === 3 &&
          validBundle(x.batch) &&
          x.batch.items > 0 &&
          hashes(x.discarded) &&
          x.discarded.length > 0)) &&
      (x.dropPages === undefined ||
        (x.v === 3 &&
          hashes(x.dropPages) &&
          x.dropPages.length &&
          x.retire !== undefined)) &&
      (x.retire === undefined ||
        (x.v === 3 &&
          hashes(x.retire) &&
          (x.retire.length > 0 || x.dropPages !== undefined) &&
          !x.migration &&
          !x.name &&
          Array.isArray(x.prior) &&
          x.prior.length === 1 &&
          validBundle(x.batch) &&
          !x.batch.items)) &&
      x.vault === id &&
      validId(x.device) &&
      validId(x.nonce) &&
      uint(x.at) &&
      x.at > 0 &&
      hashes(x.prior) &&
      validBundle(x.batch) &&
      (x.migration === undefined ||
        (isRecord(x.migration) &&
          (x.prior.length === 0
            ? isHash(x.migration.candidate) &&
              x.migration.activate === undefined &&
              (x.migration.source === undefined ||
                (validId(x.migration.source) &&
                  isHash(x.migration.syncStamp))) &&
              (x.migration.archive === undefined ||
                (validId(x.migration.archive) &&
                  isHash(x.migration.root) &&
                  isHash(x.migration.archiveStamp)))
            : isHash(x.migration.activate) &&
              x.migration.candidate === undefined &&
              x.prior.length === 1 &&
              !x.batch.items))) &&
      (x.name === undefined ||
        (typeof x.name === "string" && nameOf(x.name) === x.name)) &&
      (x.prior.length > 0 || x.name !== undefined) &&
      (x.batch.items > 0 ||
        x.name !== undefined ||
        x.retire !== undefined ||
        x.reading !== undefined ||
        x.released !== undefined),
    "远程库身份或提交格式无效。",
  );
}
export async function pendingRows(
  store: Store,
  receipt: string,
  device: string,
) {
  const j = json(utf8(receipt).buffer);
  journal(j, store.id);
  ensure(j.device === device && !j.migration);
  const paths = new Map<string, Mutation>();
  for await (const row of readPages(store, j.batch)) {
    mutation(row);
    ensure(!paths.has(row.path));
    paths.set(row.path, row);
  }
  return { paths, name: j.name, tips: j.prior };
}
export async function enumerate(store: Store, seen: Iterable<string> = []) {
  const ids = new Set((await store.list("journal")).keys());
  for (const id of seen)
    ensure(ids.has(id), "云端已确认记录缺失，已阻止写入。");
  return ids;
}
async function journalPlan(
  store: Store,
  seen: Iterable<string>,
  cache?: Cache,
  report?: Report,
) {
  report?.("核对远程提交目录");
  const ids = await enumerate(store, seen);
  const graph = new Map<string, Journal>();
  const landed = new Map<string, number>();
  const kids = new Map<string, string[]>(),
    degree = new Map<string, number>();
  for (const id of ids) {
    report?.("核对远程提交 " + (graph.size + 1) + " / " + ids.size);
    const j = json(await verified(store, "journal", id, cache));
    journal(j, store.id);
    graph.set(id, j);
    if (j.v === 3 && store.fence)
      landed.set(id, store.fence.committed(id) ?? Infinity);
    degree.set(id, j.prior.length);
    for (const p of j.prior) {
      ensure(ids.has(p), "远程目录缺页或提交链不完整，已停止。");
      const children = kids.get(p) ?? [];
      children.push(id);
      kids.set(p, children);
    }
  }
  const roots = [...ids].filter((id) => !degree.get(id));
  ensure(roots.length === 1, "远程库未完成初始化或存在多个身份，请核对。");
  let name = "";
  const root = roots[0]!;
  const managed = graph.get(root)!.v === 3;
  const migration = graph.get(root)!.migration;
  const source = migration && "candidate" in migration ? migration : undefined;
  let staged = !!source;
  const queue = roots;
  for (let pos = 0; pos < queue.length; pos++) {
    const commit = queue[pos]!,
      j = graph.get(commit)!;
    ensure(
      (j.v === 3) === managed &&
        (!managed ||
          (j.prior.length <= 1 && (kids.get(commit)?.length ?? 0) <= 1)),
      "远程提交顺序不完整。",
    );
    if (commit !== root && staged) {
      ensure(
        j.migration &&
          "activate" in j.migration &&
          j.migration.activate === root &&
          j.prior[0] === root &&
          graph.get(root)!.device === j.device &&
          j.name === name,
        "迁移候选尚未激活。",
      );
      staged = false;
    } else if (commit !== root)
      ensure(
        !j.migration && (!source || !j.prior.includes(root)),
        "候选分支异常。",
      );
    if (j.name) name = j.name;
    for (const k of (kids.get(commit) ?? []).sort()) {
      const n = degree.get(k)! - 1;
      degree.set(k, n);
      if (n === 0) queue.push(k);
    }
  }
  ensure(queue.length === ids.size, "索引存在循环。");
  const tips = [...ids].filter((x) => !kids.has(x)).sort();
  return {
    ids,
    graph,
    landed,
    queue,
    root,
    managed,
    source,
    staged,
    name,
    tips,
  };
}

// The display name lives in the commit chain. Reading it never opens file
// indexes and cannot substitute for opening and rechecking the chosen vault.
export async function remoteName(store: Store, cache: Cache, report: Report) {
  const plan = await journalPlan(store, [], cache, report);
  ensure(!plan.staged, "迁移候选尚未激活。");
  return plan.name;
}

export async function openIndex(
  store: Store,
  seen: Iterable<string> = [],
  cache?: Cache,
  report?: Report,
) {
  const {
    ids,
    graph,
    landed,
    queue,
    root,
    managed,
    source,
    staged,
    name,
    tips,
  } = await journalPlan(store, seen, cache, report);
  let checkedPages = 0;
  const totalPages = [...graph.values()].reduce(
    (n, j) => n + j.batch.pages.length,
    0,
  );
  if (totalPages) {
    report?.("核对远程索引目录");
    const listed = await store.list("pages");
    for (const j of graph.values())
      for (const page of j.batch.pages)
        ensure(listed.has(page), "已确认的索引缺页，已停止。");
  }
  const versions = new Map<string, Version>(),
    history = new Map<string, Version[]>(),
    heads = new Map<string, Version[]>();
  const used = new Set<string>(),
    pageIds = new Set<string>();
  const retired = new Set<string>();
  const dropped = new Set<string>();
  const discarded = new Set<string>();
  const linked = new Set<string>();
  const pointParents = new Map<string, string>();
  const readers = new Map<string, string>();
  const decisions = new Map<string, string>();
  const step =
    report &&
    (() => report("核对远程索引 " + ++checkedPages + " / " + totalPages));
  for (const commit of queue) {
    const j = graph.get(commit)!;
    if (managed && j.prior.length) {
      const before = j.prior[0]!;
      if (j.point) decisions.set(successor(store.id, before, null), j.point);
      decisions.set(successor(store.id, before, j.point ?? null), commit);
    }
    if (managed && j.point) {
      ensure(!pointParents.has(j.point));
      pointParents.set(j.point, j.prior[0]!);
    }
    if (managed && j.reading) readers.set(commit, j.reading);
    if (managed && j.released) {
      ensure(
        readers.has(j.released) && graph.get(j.released)?.device === j.device,
        "恢复保护记录不匹配。",
      );
      readers.delete(j.released);
    }
    for (const page of j.dropPages ?? []) {
      ensure(!dropped.has(page) && !pageIds.has(page));
      dropped.add(page);
    }
    for (const key of j.discarded ?? []) {
      ensure(!linked.has(key) && !retired.has(key));
      discarded.add(key);
      retired.add(key);
    }
    for (const key of j.retire ?? []) {
      ensure(!retired.has(key));
      retired.add(key);
    }
    for (const page of j.batch.pages) {
      ensure(!dropped.has(page));
      pageIds.add(page);
    }
    for await (const row of readPages(store, j.batch, cache, step)) {
      if (versions.size && versions.size % 512 === 0) await yieldToHost();
      mutation(row);
      ensure(
        !row.importedDeletion || (source && commit === root),
        "旧删除记录不属于迁移来源。",
      );
      ensure(
        !row.content?.parts.some(([id]) => retired.has(id)),
        "远程提交引用了已清退的内容。",
      );
      for (const [key] of row.content?.parts ?? []) linked.add(key);
      const version = versionId(commit, row.path);
      ensure(!versions.has(version), "同一提交包含重复路径。");
      for (const p of row.parents) {
        const parent = versions.get(p);
        ensure(
          parent && parent.path === row.path && parent.commit !== commit,
          "版本父节点缺失或不属于此路径。",
        );
        used.add(p);
      }
      const item = { ...row, version, commit, device: j.device, at: j.at };
      versions.set(version, item);
      const list = history.get(item.path) ?? [];
      list.push(item);
      history.set(item.path, list);
    }
  }
  for (const v of versions.values())
    if (!used.has(v.version)) {
      const list = heads.get(v.path) ?? [];
      list.push(v);
      heads.set(v.path, list);
    }
  for (const list of heads.values())
    list.sort((a, b) => a.version.localeCompare(b.version));
  if (retired.size) {
    for (const list of heads.values())
      for (const v of list)
        ensure(
          !v.content?.parts.some(([id]) => retired.has(id)),
          "当前版本不允许清退。",
        );
    for (const [path, list] of history)
      history.set(
        path,
        list.filter((v) => !v.content?.parts.some(([id]) => retired.has(id))),
      );
  }
  return {
    vault: store.id,
    managed,
    retired,
    dropped,
    discarded,
    landed,
    pointParents,
    readers,
    decisions,
    migration: source,
    staged,
    name,
    tips,
    ids,
    versions,
    heads,
    pages: pageIds,
    history,
  };
}

export interface Guard {
  check: () => Promise<void>;
  remember: (
    kind: "journal" | "checkpoint",
    id: string,
    receipt?: string,
  ) => void;
  retry?: () => string | undefined;
  drafts?: string[];
}
export class ConcurrentCommit extends Failure {
  constructor() {
    super("其他设备刚刚提交，请重新核对。");
  }
}
// Unlike a timeout, another verified winner proves our proposed commit lost.
export class SlotLost extends ConcurrentCommit {}
export async function consistent(store: Store, idx?: Index) {
  const ids = await enumerate(store, idx?.ids);
  if (ids.size !== (idx?.ids.size ?? 0)) throw new ConcurrentCommit();
}
export const successor = (vault: string, tip: string, point: string | null) =>
  hashText(JSON.stringify([vault, tip, point]));
// The first writer of a slot is the only possible successor. The payload
// is a complete, immutable receipt: after a lost acknowledgement another
// writer can finish projecting that exact result, never a new proposal.
export async function decideNext(
  store: Store,
  idx: Index,
  bytes: ArrayBuffer,
  point: string | null,
) {
  ensure(idx.managed && store.fence && idx.tips.length === 1);
  const tip = idx.tips[0]!;
  const parent = successor(store.id, tip, point);
  const winner = await store.fence.claim(parent, bytes);
  if ((await digest(winner)) === (await digest(bytes))) return;
  const value = json(winner);
  ensure(isRecord(value) && value.vault === store.id);
  if (value.schema === "point") {
    ensure(
      !point &&
        value.v === 2 &&
        hashes(value.tips) &&
        value.tips.length === 1 &&
        value.tips[0] === tip &&
        validBundle(value.contents),
    );
    await putChecked(store, "checkpoint", winner);
  } else {
    journal(value, store.id);
    ensure(
      value.v === 3 &&
        (value.point ?? null) === point &&
        value.prior.length === 1 &&
        value.prior[0] === tip,
    );
    await putChecked(store, "journal", winner);
  }
  throw new SlotLost();
}

async function currentPoint(store: Store, idx: Index) {
  const list = await store.list("checkpoint");
  const known = idx.pointParents ?? new Map<string, string>();
  for (const id of known.keys())
    ensure(list.has(id), "缺少已确认恢复点，停止维护。");
  let point: string | undefined;
  for (const id of list.keys()) {
    if (known.has(id)) continue;
    const row = json(await verified(store, "checkpoint", id));
    ensure(
      !point &&
        isRecord(row) &&
        row.vault === store.id &&
        row.schema === "point" &&
        hashes(row.tips) &&
        row.tips.length === 1 &&
        row.tips[0] === idx.tips[0],
      "恢复点与当前远程目录不一致。",
    );
    point = id;
  }
  return point;
}
function savedProtocol(retry: string | undefined, store: Store) {
  if (!retry) return !!store.fence;
  const data = json(utf8(retry).buffer);
  journal(data, store.id);
  return data.v === 3;
}
export async function publish(
  store: Store,
  idx: Index | undefined,
  device: string,
  rows: Mutation[],
  guard: Guard,
  cache?: Cache,
  name?: string,
  at = Date.now(),
  migration?: Migration,
  retire?: string[],
  point?: string | null,
  reader?: { reading: string } | { released: string },
  dropPages?: string[],
) {
  ensure(
    !idx?.staged ||
      (migration &&
        "activate" in migration &&
        idx.tips[0] === migration.activate),
    "候选库尚未激活。",
  );
  ensure(
    !migration ||
      (idx ? idx.staged && "activate" in migration : "candidate" in migration),
  );
  ensure(validId(store.id) && (!idx || idx.vault === store.id));
  const retry = guard.retry?.();
  const managed = idx ? !!idx.managed : savedProtocol(retry, store);
  ensure(
    !retire ||
      (managed &&
        idx &&
        !rows.length &&
        !migration &&
        !name &&
        point !== undefined),
  );
  const paths = new Set<string>();
  for (const row of rows) {
    ensure(
      !row.content?.parts.some(([k]) => idx?.retired?.has(k)),
      "已清退的数据不可再用。",
    );
    mutation(row);
    ensure(!paths.has(row.path));
    paths.add(row.path);
    const heads = idx?.heads.get(row.path) ?? [];
    ensure(
      row.parents.length === heads.length &&
        heads.every((v) => row.parents.includes(v.version)),
      "此文件版本已变化，请重新检查。",
    );
  }
  // Retrying a lost commit must not leave new pages behind. Read the exact
  // original pages and check their complete ordered payload before replay.
  let saved: Journal | undefined;
  const changed = "原提交仍未查明且文件已变化。未重放旧内容，请再次核对。";
  if (retry) {
    const earlier = json(utf8(retry).buffer);
    journal(earlier, store.id);
    ensure(earlier.batch.items === rows.length, changed);
    let n = 0;
    for await (const row of readPages(store, earlier.batch))
      ensure(JSON.stringify(row) === JSON.stringify(rows[n++]), changed);
    saved = earlier;
  }
  const abandoned = new Set(managed && !saved ? guard.drafts : undefined);
  if (abandoned.size) {
    for (const id of idx?.retired ?? []) abandoned.delete(id);
    for (const row of idx?.versions.values() ?? [])
      for (const [id] of row.content?.parts ?? []) abandoned.delete(id);
    for (const row of rows)
      for (const [id] of row.content?.parts ?? []) abandoned.delete(id);
  }
  const j: Journal = {
    v: managed ? 3 : 2,
    retire,
    dropPages,
    discarded:
      saved?.discarded ??
      (abandoned.size ? [...abandoned].sort().slice(0, 8192) : undefined),
    ...reader,
    point:
      managed && idx
        ? point === undefined
          ? await currentPoint(store, idx)
          : (point ?? undefined)
        : undefined,
    vault: store.id,
    device,
    nonce: saved?.nonce ?? uuid(),
    at: saved?.at ?? at,
    prior: idx?.tips ?? [],
    name,
    batch: saved
      ? { pages: saved.batch.pages, items: rows.length }
      : await pages(store, rows, undefined, idx?.dropped),
    migration,
  };
  if (retry) ensure(JSON.stringify(j) === retry, changed);
  journal(j, store.id);
  const bytes = encode(j);
  const id = await digest(bytes);
  await store.preflight?.(
    "journal",
    id,
    bytes.byteLength,
    managed && idx
      ? successor(store.id, idx.tips[0]!, j.point ?? null)
      : undefined,
  );
  await consistent(store, idx);
  await guard.check();
  guard.remember("journal", id, JSON.stringify(j));
  if (idx && managed) await decideNext(store, idx, bytes, j.point ?? null);
  await putChecked(store, "journal", bytes);
  const next = await openIndex(store, [...(idx?.ids ?? []), id], cache);
  const competing = rows
    .filter((r) => {
      const h = next.heads.get(r.path)!;
      return h.length !== 1 || h[0]!.commit !== id;
    })
    .map((r) => r.path);
  return { id, next, competing };
}
