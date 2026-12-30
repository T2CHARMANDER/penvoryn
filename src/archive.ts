import { sha256 } from "@noble/hashes/sha2.js";
import { ensure, MAX, digest, hex, validId, json, type Report } from "./core";
import { isSyncPath } from "./obsidian/vault-preview";

export type ArchiveStore = {
  get(kind: "block" | "root", id: string): Promise<ArrayBuffer>;
  roots(): Promise<string[]>;
  modified?(key: string): number;
};
export const archiveFileMax = 100 * 1024 * 1024;
export type ArchiveSink = (path: string, data: ArrayBuffer) => Promise<void>;
export type ArchiveStreamSink = (
  path: string,
  chunks: AsyncIterable<ArrayBuffer>,
  size: number,
  hash: string,
) => Promise<void>;
export const ARCHIVE_BUDGET = Number.MAX_SAFE_INTEGER;
// Each v1 block or page reference takes 64 hex characters, quotes and a
// separator. The actual encoded page and root are always checked as well.
const referenceBytes = 67;
const maxReferences = Math.floor(MAX / referenceBytes);
const filesPerPage = 512;
export const archiveCountMax = maxReferences * filesPerPage;
// These bounds cover metadata retained while validating a whole namespace;
// they are independent of body bytes and the provider's storage quota.
const metadataBudget = 512 * 1024 ** 2;
const tooMuchMetadata = "存档清单过大，超出本机安全核验范围，已停止。";
const invalid = "存档数据不完整或格式不支持，已停止。";
const isHash = (n: unknown): n is string =>
  typeof n === "string" && /^[0-9a-f]{64}$/.test(n);
type Row = [string, number, string];
type Page = { files: Row[]; blocks: string[] };
type Root = {
  v: 1;
  vault: string;
  count: number;
  bytes: number;
  pages: string[];
  emptyDirs?: string[];
};
// Never let a cloud path name an Obsidian config, recovery tree or executable plugin.
export function archivePath(path: string) {
  return (
    isSyncPath(path) &&
    path.length <= 960 &&
    !/\.(?:pem|key|pfx|p12|kdbx|env|jks|keystore|ovpn)$/i.test(path)
  );
}
function pathChecker(emptyDirs: readonly string[] = []) {
  // Intern each folder once. Storing every full prefix of a deep path would
  // expand a linear-size manifest into a quadratic-size collection of keys.
  const seen = new Map<string, number>();
  const folders = [""];
  let remaining = metadataBudget;
  const check = (path: string) => {
    ensure(archivePath(path), "存档包含不支持的路径或敏感文件，请先排除。");
    const parts = path.split("/");
    let parent = 0;
    for (const [i, part] of parts.entries()) {
      const key =
          parent + "/" + part.normalize("NFC").toLowerCase().normalize("NFC"),
        leaf = i === parts.length - 1,
        prior = seen.get(key);
      if (prior !== undefined) {
        ensure(
          !leaf && prior > 0 && folders[prior] === part,
          "存档路径重复或大小写冲突。",
        );
        parent = prior;
      } else {
        // Charge a fixed entry cost independent of the assigned parent ID.
        remaining -= 48 + part.length * 2;
        ensure(remaining >= 0, tooMuchMetadata);
        parent = leaf ? -1 : folders.push(part) - 1;
        seen.set(key, parent);
      }
    }
  };
  // Empty leaves are appended to the root above the file-only writer. They
  // share collision checks, but must not cut into its file metadata budget.
  for (const dir of emptyDirs) check(dir);
  remaining = metadataBudget;
  return check;
}
function checkTotals(count: number, bytes: number, limit: number) {
  ensure(
    Number.isSafeInteger(count) &&
      count > 0 &&
      count <= archiveCountMax &&
      Number.isSafeInteger(bytes) &&
      bytes >= 0 &&
      Number.isSafeInteger(limit) &&
      limit > 0 &&
      limit <= ARCHIVE_BUDGET &&
      bytes <= limit,
    "存档为空或超过本次预算，已停止。",
  );
}
async function read(store: ArchiveStore, kind: "block" | "root", key: string) {
  ensure(isHash(key), invalid);
  const b = await store.get(kind, key);
  ensure(
    b.byteLength > 0 && b.byteLength <= MAX && (await digest(b)) === key,
    invalid,
  );
  return b;
}
export async function archiveSummary(
  store: ArchiveStore,
  id: string,
  rootId: string,
): Promise<Root> {
  const root = json(await read(store, "root", rootId)) as Root;
  ensure(
    validId(id) &&
      root?.v === 1 &&
      root.vault === id &&
      Array.isArray(root.pages) &&
      root.pages.length > 0 &&
      root.pages.length <= root.count &&
      root.pages.length * filesPerPage >= root.count &&
      root.pages.every(isHash) &&
      new Set(root.pages).size === root.pages.length,
    invalid,
  );
  checkTotals(root.count, root.bytes, ARCHIVE_BUDGET);
  if (root.emptyDirs !== undefined) {
    ensure(
      Array.isArray(root.emptyDirs) && root.emptyDirs.length <= archiveCountMax,
      invalid,
    );
    pathChecker(root.emptyDirs);
  }
  return root;
}

// Validate the whole namespace and the declared page layout before any sink
// sees data. Only leaf directories are allowed in the empty-directory list.
async function checkPages(
  store: ArchiveStore,
  root: Root,
  report: Report,
  visit: (page: Page, size: number) => void,
) {
  const path = pathChecker(root.emptyDirs);
  let count = 0,
    bytes = 0,
    metadataBytes = 0;
  for (const key of root.pages) {
    report("核验清单 " + count + " / " + root.count);
    const raw = await read(store, "block", key);
    metadataBytes += raw.byteLength;
    ensure(metadataBytes <= metadataBudget, tooMuchMetadata);
    const page = json(raw) as Page;
    ensure(
      Array.isArray(page?.files) &&
        page.files.length > 0 &&
        page.files.length <= filesPerPage &&
        Array.isArray(page.blocks) &&
        page.blocks.every(isHash),
      invalid,
    );
    let size = 0;
    for (const row of page.files) {
      ensure(Array.isArray(row) && row.length === 3, invalid);
      const [name, n, hash] = row;
      path(name);
      ensure(isHash(hash) && Number.isSafeInteger(n) && n >= 0, invalid);
      ensure(page.files.length === 1 || (size % MAX) + n <= MAX, invalid);
      size += n;
    }
    bytes += size;
    count += page.files.length;
    ensure(
      count <= root.count &&
        bytes <= root.bytes &&
        page.blocks.length === Math.ceil(size / MAX),
      invalid,
    );
    if (size <= MAX || page.files.length === 1) {
      visit(page, size);
      continue;
    }
    // Legacy writers could continue the page after an exact-fill pack.
    // Split only on validated file boundaries; never allocate an entire legacy page.
    let group: Row[] = [],
      used = 0,
      index = 0;
    for (const row of page.files) {
      group.push(row);
      used += row[1];
      if (used === MAX) {
        visit({ files: group, blocks: [page.blocks[index++]!] }, used);
        group = [];
        used = 0;
      }
    }
    if (group.length)
      visit(
        { files: group, blocks: used ? [page.blocks[index++]!] : [] },
        used,
      );
    ensure(index === page.blocks.length, invalid);
  }
  ensure(count === root.count && bytes === root.bytes, invalid);
}

export async function legacyArchive(
  store: ArchiveStore,
  id: string,
  rootId: string,
  report: Report,
) {
  const root = await archiveSummary(store, id, rootId);
  const items: {
    path: string;
    size: number;
    hash: string;
    read: () => AsyncIterable<ArrayBuffer>;
  }[] = [];
  const cache = new Map<string, ArrayBuffer>();
  async function block(id: string) {
    if (!cache.has(id)) {
      cache.clear();
      cache.set(id, await read(store, "block", id));
    }
    return cache.get(id)!;
  }
  await checkPages(store, root, report, (page) => {
    let offset = 0;
    for (const [path, size, hash] of page.files) {
      const start = offset;
      offset += size;
      items.push({
        path,
        size,
        hash,
        async *read() {
          if (size === 0) return;
          if (page.files.length === 1) {
            for (const key of page.blocks) yield await block(key);
          } else
            yield (await block(page.blocks[0]!)).slice(start, start + size);
        },
      });
    }
  });
  return { items, empty: root.emptyDirs ?? [] };
}
// Snapshot user intent before any asynchronous work. Never turn an empty
// selection or a stale path into a request for the entire archive.
export function archiveSelection(selection?: ReadonlySet<string>) {
  if (selection === undefined) return;
  const selected = new Set(selection);
  ensure(
    selected.size > 0 &&
      selected.size <= archiveCountMax &&
      selected.size === selection.size,
    "还原范围为空、重复或超限，请重新选择。",
  );
  for (const path of selected) ensure(archivePath(path), "还原路径无效。");
  return selected;
}

export async function restoreArchive(
  store: ArchiveStore,
  id: string,
  rootId: string,
  sink: ArchiveSink,
  report: Report,
  limit: number,
  selection?: ReadonlySet<string>,
  streamSink?: ArchiveStreamSink,
) {
  const selected = archiveSelection(selection);
  const root = await archiveSummary(store, id, rootId);
  if (!selected) checkTotals(root.count, root.bytes, limit);
  const pages: { page: Page; size: number }[] = [];
  let count = 0,
    bytes = 0;
  await checkPages(store, root, report, (page, size) => {
    const before = count,
      beforeBytes = bytes;
    for (const [name, n] of page.files) {
      if (selected && !selected.has(name)) continue;
      if (n > archiveFileMax)
        ensure(
          typeof streamSink === "function",
          "缺少大文件分块还原能力，未写入。",
        );
      count++;
      bytes += n;
    }
    if (count === before) return;
    if (selected && beforeBytes === bytes) {
      // Empty files have their own digest and require no neighboring data.
      pages.push({
        page: {
          files: page.files.filter(([name]) => selected.has(name)),
          blocks: [],
        },
        size: 0,
      });
    } else pages.push({ page, size });
  });
  ensure(
    !selected || count === selected.size,
    "选中的文件不在此存档中，请重新选择。",
  );
  checkTotals(count, bytes, limit);
  let done = 0;
  for (const { page, size } of pages) {
    if (size > archiveFileMax) {
      ensure(streamSink && page.files.length === 1, invalid);
      const [name, n, hash] = page.files[0]!;
      let complete = false;
      async function* chunks() {
        const actual = sha256.create();
        let remaining = n;
        for (const key of page.blocks) {
          report("核验存档正文 " + done + " / " + count);
          const chunk = await read(store, "block", key);
          ensure(chunk.byteLength === Math.min(MAX, remaining), invalid);
          remaining -= chunk.byteLength;
          actual.update(new Uint8Array(chunk));
          yield chunk;
        }
        ensure(!remaining && hex(actual.digest()) === hash, invalid);
        complete = true;
      }
      const stream = chunks();
      try {
        await streamSink(name, stream, n, hash);
        // Even a sink that catches an iterator error or stops after the last
        // yield must not bypass the file-level digest check.
        ensure(complete, "大文件分块未完整还原，已停止。");
      } finally {
        await stream.return();
      }
      done++;
      continue;
    }
    const packed = new Uint8Array(size);
    let offset = 0;
    for (const hash of page.blocks) {
      report("核验存档正文 " + done + " / " + count);
      const b = await read(store, "block", hash);
      ensure(b.byteLength === Math.min(MAX, size - offset), invalid);
      packed.set(new Uint8Array(b), offset);
      offset += b.byteLength;
    }
    offset = 0;
    for (const [name, n, hash] of page.files) {
      const start = offset;
      offset += n;
      if (selected && !selected.has(name)) continue;
      const data =
        n === size ? packed.buffer : packed.slice(start, offset).buffer;
      ensure((await digest(data)) === hash, invalid);
      report("");
      await sink(name, data);
      done++;
    }
  }
  ensure(done === count, invalid);
  return { count, bytes };
}
