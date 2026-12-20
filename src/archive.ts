import { sha256 } from "@noble/hashes/sha2.js";
import {
  ensure,
  MAX,
  digest,
  hex,
  validId,
  utf8,
  json,
  type Report,
} from "./core";
import { portablePart } from "./obsidian/vault-preview";

export type ArchiveStore = {
  put(
    kind: "block" | "root",
    id: string,
    data: ArrayBuffer,
    expectedRoots?: readonly string[],
  ): Promise<boolean>;
  get(kind: "block" | "root", id: string): Promise<ArrayBuffer>;
  roots(): Promise<string[]>;
  incomplete?(): boolean;
  available?(): Promise<number>;
  retire?(
    kind: "root" | "block",
    key: string,
    expectedRoots: readonly string[],
  ): Promise<void>;
};
export const archiveFileMax = 100 * 1024 * 1024;
export type ArchiveInput = {
  path: string;
  size: number;
  read(): Promise<ArrayBuffer>;
  chunks?(): AsyncIterable<ArrayBuffer>;
};
export type ArchiveSource = () => ArchiveInput[];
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
const changed = "存档范围或内容已变化。请停止编辑，重新预检。";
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
function metadata(x: object) {
  const bytes = utf8(JSON.stringify(x));
  ensure(bytes.length <= MAX, "存档清单过大，请缩小范围。");
  return bytes.buffer as ArrayBuffer;
}
// Never let a cloud path name an Obsidian config, recovery tree or executable plugin.
export function archivePath(path: string) {
  return (
    typeof path === "string" &&
    path.length > 0 &&
    path.length <= 960 &&
    !/^bvs-(?:export|restore|conflict|history)-/i.test(path) &&
    !/\.(?:pem|key|pfx|p12|kdbx|env|jks|keystore|ovpn)$/i.test(path) &&
    path.split("/").every((p) => !p.startsWith(".") && portablePart(p))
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
// A page boundary derived from a path keeps most packs stable after inserting a note.
function boundary(name: string) {
  let n = 0;
  for (let i = 0; i < name.length; i++)
    n = (Math.imul(n, 31) + name.charCodeAt(i)) | 0;
  return (n & 511) === 0;
}
function startsPage(f: ArchiveInput, count: number, used: number) {
  return (
    count > 0 &&
    (used >= MAX ||
      used + f.size > MAX ||
      count >= filesPerPage ||
      boundary(f.path))
  );
}
function inspect(files: ArchiveInput[], id: string, limit: number) {
  const path = pathChecker();
  let bytes = 0,
    pages = 1,
    count = 0,
    used = 0;
  for (const f of files) {
    path(f.path);
    ensure(Number.isSafeInteger(f.size) && f.size >= 0, "存档文件大小异常。");
    if (f.size > archiveFileMax) {
      ensure(
        typeof f.chunks === "function",
        "缺少大文件分块读取能力，未保存。",
      );
      // Each large file needs its own v1 page. Reject unrepresentable
      // manifests before opening a potentially enormous body.
      const base = metadata({
        files: [[f.path, f.size, "0".repeat(64)]],
        blocks: [],
      });
      ensure(
        base.byteLength + Math.ceil(f.size / MAX) * referenceBytes - 1 <= MAX,
        "单文件分块清单过大，未保存。",
      );
    }
    if (startsPage(f, count, used)) {
      pages++;
      count = used = 0;
    }
    count++;
    used += f.size;
    bytes += f.size;
  }
  checkTotals(files.length, bytes, limit);
  const root: Root = { v: 1, vault: id, count: files.length, bytes, pages: [] };
  ensure(
    metadata(root).byteLength + pages * referenceBytes - 1 <= MAX,
    tooMuchMetadata,
  );
  return root;
}

// Reopen the source on each pass. No pass may fall back to read() for
// large inputs, including verification after the root has been published.
async function streamInput(
  file: ArchiveInput,
  report: Report,
  write?: (chunk: ArrayBuffer) => Promise<void>,
) {
  ensure(typeof file.chunks === "function", "缺少大文件分块读取能力，未保存。");
  const hash = sha256.create();
  let remaining = file.size;
  for await (const chunk of file.chunks()) {
    ensure(
      remaining > 0 &&
        chunk instanceof ArrayBuffer &&
        chunk.byteLength === Math.min(MAX, remaining),
      changed,
    );
    report(
      "核验大文件分块 " +
        (1 + (file.size - remaining) / MAX) +
        " / " +
        Math.ceil(file.size / MAX),
    );
    remaining -= chunk.byteLength;
    hash.update(new Uint8Array(chunk));
    if (write) await write(chunk);
  }
  ensure(!remaining, changed);
  return hex(hash.digest());
}

const sorted = (source: ArchiveSource) =>
  source()
    .slice()
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
export async function saveArchive(
  source: ArchiveSource,
  store: ArchiveStore,
  id: string,
  report: Report,
  limit: number,
  afterCommit?: (verify: () => Promise<void>) => Promise<void>,
) {
  ensure(validId(id));
  const files = sorted(source),
    root = inspect(files, id, limit);
  const hashes: string[] = [];
  let written = 0,
    reused = 0;
  const put = async (kind: "block" | "root", data: ArrayBuffer) => {
    const key = await digest(data);
    report("正在核验存档对象 " + (written + reused + 1));
    if (await store.put(kind, key, data)) written++;
    else reused++;
    return key;
  };
  let page: Page = { files: [], blocks: [] };
  const pack = new Uint8Array(MAX);
  let used = 0,
    metadataBytes = 0;
  const flush = async () => {
    if (used) page.blocks.push(await put("block", pack.slice(0, used).buffer));
    used = 0;
  };
  const close = async () => {
    if (!page.files.length) return;
    await flush();
    const encoded = metadata(page);
    metadataBytes += encoded.byteLength;
    ensure(metadataBytes <= metadataBudget, tooMuchMetadata);
    root.pages.push(await put("block", encoded));
    page = { files: [], blocks: [] };
  };
  for (const [i, f] of files.entries()) {
    if (i % 128 === 0) report("存档读取 " + i + " / " + files.length);
    if (startsPage(f, page.files.length, used)) await close();
    if (f.size > archiveFileMax) {
      const hash = await streamInput(f, report, async (chunk) => {
        page.blocks.push(await put("block", chunk));
      });
      hashes.push(hash);
      page.files.push([f.path, f.size, hash]);
      await close();
      continue;
    }
    const data = await f.read();
    ensure(data.byteLength === f.size, changed);
    const hash = await digest(data);
    hashes.push(hash);
    page.files.push([f.path, f.size, hash]);
    let pos = 0;
    while (pos < f.size) {
      const take = Math.min(MAX - used, f.size - pos);
      pack.set(new Uint8Array(data, pos, take), used);
      used += take;
      pos += take;
      if (used === MAX) await flush();
    }
    if (page.blocks.length) await close();
  }
  await close();
  // Check names again and re-read bodies, including same-size edits with unchanged mtimes.
  const verifySource = async (stage: string) => {
    const current = sorted(source);
    ensure(current.length === files.length, changed);
    for (const [i, f] of current.entries()) {
      if (i % 128 === 0) report(stage + i + " / " + files.length);
      ensure(f.path === files[i]!.path && f.size === files[i]!.size, changed);
      const hash =
        f.size > archiveFileMax
          ? await streamInput(f, report)
          : await digest(await f.read());
      ensure(hash === hashes[i], changed);
    }
    const last = sorted(source);
    ensure(
      last.length === files.length &&
        last.every(
          (f, i) => f.path === files[i]!.path && f.size === files[i]!.size,
        ),
      changed,
    );
  };
  await verifySource("提交前复核 ");
  const key = await put("root", metadata(root));
  if (afterCommit) await afterCommit(() => verifySource("提交后复核 "));
  return { id: key, written, reused, count: files.length, bytes: root.bytes };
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

export async function archiveItems(
  store: ArchiveStore,
  id: string,
  rootId: string,
  report: Report,
) {
  const root = await archiveSummary(store, id, rootId);
  const items: { path: string; size: number }[] = [];
  await checkPages(store, root, report, (page) => {
    for (const [path, size] of page.files) items.push({ path, size });
  });
  return items;
}

// No partial answer: a missing or malformed page invalidates the entire
// reference set. Roots live in a separate namespace and are never added.
export async function archiveReferences(
  store: ArchiveStore,
  id: string,
  rootId: string,
  report: Report,
): Promise<Set<string>> {
  const root = await archiveSummary(store, id, rootId);
  const references = new Set(root.pages);
  await checkPages(store, root, report, (page) => {
    for (const key of page.blocks) references.add(key);
  });
  return references;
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
