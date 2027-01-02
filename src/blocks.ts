import { sha256 } from "@noble/hashes/sha2.js";
import { hashText, isHash, uint, type LocalState, type Storage } from "./state";
import { checkSources, due, type replacementGuard } from "./catalog";
import {
  ensure,
  hex,
  digest,
  MAX,
  utf8,
  TransmissionFailure,
  isList,
  type Report,
} from "./core";
import {
  type Store,
  type ByteRange,
  type Content,
  type Index,
  Cache,
  putChecked,
  verified,
  validContent,
} from "./protocol";
export type Source = {
  path: string;
  size: number;
  read: () => AsyncIterable<ArrayBuffer>;
  hash?: string;
};
export async function* split(data: ArrayBuffer) {
  for (let i = 0; i < data.byteLength; i += MAX) yield data.slice(i, i + MAX);
}
export async function compute(
  file: Source,
  emit?: (b: ArrayBuffer) => Promise<void>,
) {
  const sha = sha256.create();
  let n = 0;
  for await (const b of file.read()) {
    ensure(
      b.byteLength > 0 && b.byteLength === Math.min(MAX, file.size - n),
      "分块长度不符。",
    );
    n += b.byteLength;
    sha.update(new Uint8Array(b));
    await emit?.(b);
  }
  const hash = hex(sha.digest());
  ensure(
    n === file.size && (!file.hash || file.hash === hash),
    "源内容已变化，请重新核对。",
  );
  return hash;
}
// A batch belongs to one operation only. Merge adjacent requested slices, never
// bridge gaps (which may contain an excluded note or an unselected version).
function packed(c: Content) {
  return (
    c.parts.length === 1 && (c.parts[0]![1] !== 0 || c.parts[0]![0] !== c.hash)
  );
}
export class ReadBatch extends Cache {
  private windows = new Map<string, Map<number, ByteRange>>();
  constructor(selected: Iterable<Content | null | undefined> = []) {
    super();
    for (const c of selected) {
      if (!c || !packed(c)) continue;
      const [id, start, length] = c.parts[0]!;
      let offsets = this.windows.get(id);
      if (!offsets) {
        offsets = new Map<number, ByteRange>();
        this.windows.set(id, offsets);
      }
      offsets.set(start, { start, length });
    }
    for (const offsets of this.windows.values()) {
      let last: ByteRange | undefined;
      for (const part of [...offsets.values()].sort(
        (a, b) => a.start - b.start,
      )) {
        if (last && last.start + last.length === part.start) {
          last.length += part.length;
          offsets.set(part.start, last);
        } else last = part;
      }
    }
  }
  async slice(store: Store, id: string, start: number, length: number) {
    const range = this.windows.get(id)?.get(start) ?? { start, length };
    const key = [store.id, "range", id, range.start, range.length].join("/");
    const hit = this.get(key);
    const data = hit ?? (await store.get("objects", id, range));
    ensure(
      data.byteLength === range.length &&
        start >= range.start &&
        start + length <= range.start + range.length,
      "网盘未返回指定的文件范围。",
    );
    // Several paths may reference exactly the same slice. Keep only this
    // task's bounded copy, and check it against each file's digest on use.
    if (!hit) this.add(key, data);
    return data.slice(start - range.start, start - range.start + length);
  }
}
export async function* receive(store: Store, c: Content, cache?: ReadBatch) {
  ensure(validContent(c));
  if (packed(c)) {
    const [id, start, length] = c.parts[0]!;
    const bytes = await (cache ?? new ReadBatch()).slice(
      store,
      id,
      start,
      length,
    );
    // A range cannot be checked against the entire pack. Authenticate this
    // file against its committed digest before exposing a single byte.
    ensure((await digest(bytes)) === c.hash, "文件整体校验失败。");
    yield bytes;
    return;
  }
  // A re-issued full block may span two physical slices. Preserve the
  // desktop stream's logical block boundaries and the whole-file digest.
  const sha = sha256.create();
  let pending: Uint8Array<ArrayBuffer> | undefined,
    offset = 0,
    remaining = c.size;
  for (const [id, pos, len] of c.parts) {
    const bytes = await verified(store, "objects", id, cache);
    ensure(pos + len <= bytes.byteLength, "分片范围异常。");
    let start = pos;
    while (start < pos + len) {
      const count = Math.min(MAX, remaining);
      if (!pending && pos + len - start === count) {
        const piece = bytes.slice(start, start + count);
        sha.update(new Uint8Array(piece));
        remaining -= count;
        start += count;
        yield piece;
      } else {
        pending ??= new Uint8Array(count);
        const n = Math.min(count - offset, pos + len - start);
        pending.set(new Uint8Array(bytes, start, n), offset);
        offset += n;
        start += n;
        if (offset === count) {
          sha.update(pending);
          remaining -= count;
          yield pending.buffer;
          pending = undefined;
          offset = 0;
        }
      }
    }
  }
  ensure(!remaining && hex(sha.digest()) === c.hash, "文件整体校验失败。");
}
export async function collect(
  chunks: AsyncIterable<ArrayBuffer>,
  size: number,
  limit: number,
) {
  ensure(size <= limit, "请使用桌面大文件通道。");
  const result = new Uint8Array(size);
  let pos = 0;
  for await (const piece of chunks) {
    result.set(new Uint8Array(piece), pos);
    pos += piece.byteLength;
  }
  ensure(pos === size);
  return result.buffer;
}
export async function verifyAll(store: Store, c: Content, cache?: ReadBatch) {
  // Drain the iterator through its final whole-file digest without buffering it.
  const stream = receive(store, c, cache);
  while (!(await stream.next()).done) {
    /* checked by receive */
  }
}
const small = 128 * 1024;
const key = (path: string, hash: string) =>
  (/\.md$/i.test(path) ? "note/" : "file/") + hash;

// Only positions and expected lengths, no plaintext, filenames or queue.
// Never serialize a hint into a receipt or use it as proof of a transfer.
type Draft = {
  content: Content;
  uncertainSize?: number;
  length?: number;
  restored?: true;
};
const hintSlot = "penvoryn-upload-slices-v1";
const hintLimit = 512 * 1024;
const hintScope = (s: LocalState) =>
  hashText([s.device, s.id, s.generation].join("/"));
export class DraftSlices {
  private scope = "";
  private items = new Map<string, Draft>();
  private sent = new Set<string>();
  private savedCount = 0;
  // One replaceable, vault-local hint. Do not persist ownership: a hint
  // can locate bytes for re-verification, never authorize their removal.
  checkpoint(app: Storage, s: LocalState) {
    if (
      !s.upload ||
      this.scope !== s.id + "/" + s.generation ||
      this.items.size === this.savedCount
    )
      return;
    const rows: string[] = [];
    let remaining = hintLimit - 256;
    for (const [k, { content, uncertainSize, length }] of this.items) {
      if (!length || uncertainSize !== undefined || content.parts.length !== 1)
        continue;
      const line = JSON.stringify([k, ...content.parts[0]!, length]);
      remaining -= line.length + 1;
      if (remaining < 0) break;
      rows.push(line);
    }
    if (!rows.length) return;
    const text = "[" + rows.join(",") + "]";
    const scope = hintScope(s);
    app.saveLocalStorage(hintSlot, [scope, hashText(scope + text), text]);
    this.savedCount = this.items.size;
  }
  forget(app: Storage) {
    this.clear();
    app.saveLocalStorage(hintSlot, null);
  }
  restore(app: Storage, s: LocalState) {
    if (!s.upload || s.mode !== "oneway" || !s.ready || s.review || s.returning)
      return;
    const saved: unknown = app.loadLocalStorage(hintSlot);
    if (!isList(saved) || saved.length !== 3) return;
    const [scope, checksum, text] = saved;
    if (
      scope !== hintScope(s) ||
      typeof text !== "string" ||
      text.length > hintLimit ||
      checksum !== hashText(scope + text)
    )
      return;
    const rows: unknown = JSON.parse(text);
    if (!isList(rows) || rows.length > 8192) return;
    const hints = new Map<string, Draft>();
    for (const row of rows) {
      if (!isList(row) || row.length !== 5) return;
      const [key, id, offset, size, length] = row;
      if (
        typeof key !== "string" ||
        !/^(note|file)\/[a-f0-9]{64}$/.test(key) ||
        !isHash(id) ||
        !uint(offset) ||
        !uint(size) ||
        !size ||
        size > small ||
        !uint(length) ||
        offset + size > length ||
        length > MAX ||
        hints.has(key)
      )
        return;
      hints.set(key, {
        content: { hash: key.slice(5), size, parts: [[id, offset, size]] },
        length,
        restored: true,
      });
    }
    this.scope = s.id + "/" + s.generation;
    this.items = hints;
    this.savedCount = hints.size;
  }
  abandoned() {
    return [...this.sent];
  }
  written(id: string) {
    this.sent.add(id);
  }
  forScope(store: Store, generation: string) {
    const id = store.id + "/" + generation;
    if (this.scope !== id) {
      this.scope = id;
      this.clear();
    }
    return this.items;
  }
  clear() {
    this.savedCount = 0;
    this.items = new Map();
    this.sent.clear();
  }
}
// Never pack notes and attachments together: a notes-only cellular read must
// not fetch an attachment as a side effect of opening the note's object.
export async function uploadFiles(
  store: Store,
  files: Source[],
  report: Report,
  index?: Index,
  drafts?: Map<string, Draft>,
  receipt?: ReadonlyMap<string, { content: Content | null }>,
  guard?: ReturnType<typeof replacementGuard>,
  owner?: DraftSlices,
  session?: import("./upload").UploadSession,
) {
  const out = new Map<string, Content>();
  const elapsed =
    guard?.elapsed ??
    (index
      ? due(
          index,
          { days: 30, attachmentDays: 14 },
          Math.max(Date.now(), store.fence?.clock() ?? 0),
        )
      : new Set<string>());
  // Reconcile a lost publication by path, not just by file digest: identical
  // files in an old receipt can have different confirmed slice locations.
  if (receipt) {
    for (const file of files) {
      const saved = receipt.get(file.path)?.content;
      ensure(
        saved &&
          !out.has(file.path) &&
          validContent(saved) &&
          saved.size === file.size &&
          saved.hash === file.hash,
        "原提交仍未查明且文件已变化。未重放旧内容，请再次核对。",
      );
      out.set(file.path, saved);
    }
    if (index) checkSources(index, elapsed, out.values());
    const batch = new ReadBatch(out.values());
    for (const file of files) {
      report("核对上传内容");
      await compute(file);
      await verifyAll(store, out.get(file.path)!, batch);
      session?.verified(file.size);
    }
    return out;
  }
  const checked = new Set<string>();
  const whole = new Set<string>();
  const reusable = new Map<string, Content>();
  const wanted = new Set(
    files.flatMap((f) => (f.size && f.hash ? [key(f.path, f.hash)] : [])),
  );
  const current = new Set<string>();
  const retired = new Set<string>(index?.retired);
  const oldFiles = new Map<string, Set<string>>();
  for (const v of index?.versions.values() ?? []) {
    const { path, content: c } = v;
    if (!c || !c.size) continue;
    const k = key(path, c.hash);
    if (
      elapsed.has(v.version) ||
      c.parts.some(([id]) => index?.retired?.has(id))
    ) {
      for (const [id] of c.parts) retired.add(id);
      if (wanted.has(k)) {
        const prior = oldFiles.get(k) ?? new Set<string>();
        for (const [id] of c.parts) prior.add(id);
        oldFiles.set(k, prior);
      }
      continue;
    }
    if (wanted.has(k) && !current.has(k)) {
      if (index?.heads.get(path)?.includes(v)) current.add(k);
      reusable.set(k, c);
    }
    for (const [id, start, length] of c.parts)
      if (start === 0 && (length > small || c.parts.length > 1) && !packed(c))
        whole.add(id);
  }
  for (const [k, ids] of oldFiles)
    if (!reusable.has(k)) for (const id of ids) await guard?.retiring(id);
  const probes = new Map<string, boolean>();
  for (const f of files) {
    if (!f.size || !f.hash) continue;
    const k = key(f.path, f.hash);
    if (f.size <= small && !reusable.has(k)) {
      const hint = drafts?.get(k);
      if (!hint || hint.content.parts.some(([id]) => retired.has(id))) continue;
      if (hint.restored || hint.uncertainSize !== undefined) {
        const id = hint.content.parts[0]![0];
        if (!probes.has(id))
          probes.set(
            id,
            await store.hasObject(id, hint.uncertainSize ?? hint.length),
          );
        if (!probes.get(id)) {
          drafts?.delete(k);
          continue;
        }
      }
      reusable.set(k, hint.content);
    }
  }
  const reuseBatch = new ReadBatch(reusable.values());
  async function send(bytes: ArrayBuffer, uncertain?: (id: string) => void) {
    report("核验数据块");
    const id = await digest(bytes);
    ensure(!retired.has(id));
    if (checked.has(id)) return id;
    try {
      await putChecked(store, "objects", bytes, () =>
        session?.stored(bytes.byteLength),
      );
      if (store.fence?.created(id)) owner?.written(id);
    } catch (error) {
      // Only the missing response to a write can leave a new hint. Never
      // reuse a pack whose read-back failed an integrity check.
      if (error instanceof TransmissionFailure) uncertain?.(id);
      throw error;
    }
    checked.add(id);
    session?.verified(bytes.byteLength);
    return id;
  }

  // Preserve immutable addresses and the original file digest. If a
  // previous generation used this exact address, write a new framed
  // object. A full block is represented by two slices, never re-created
  // under the old key. Retrying the same layout gives the same IDs.
  async function frame(bytes: ArrayBuffer) {
    const old = await digest(bytes);
    for (let attempt = 0; attempt <= retired.size; attempt++) {
      const prefix = sha256(utf8(store.id + "/" + old + "/" + attempt));
      const data = new Uint8Array(prefix.length + bytes.byteLength);
      data.set(prefix);
      data.set(new Uint8Array(bytes), prefix.length);
      if (!retired.has(await digest(data.buffer))) return data;
    }
    throw new Error("无法安全替换过期地址。");
  }
  async function fresh(bytes: ArrayBuffer, target: Content) {
    ensure(
      !store.fence || index?.managed || bytes.byteLength <= MAX - 32,
      "旧协议无法安全换址此满块，已保留本机文件。",
    );
    for (let i = 0; i < bytes.byteLength; i += MAX - 32) {
      const b = await frame(bytes.slice(i, i + MAX - 32));
      const id = await send(b.buffer);
      guard?.track(id);
      target.parts.push([id, 32, b.byteLength - 32]);
    }
  }

  for (const isNote of [true, false]) {
    const duplicate = new Map<string, Content>();
    let pack: Uint8Array | undefined,
      offset = 0;
    let slices: Content[] = [];
    const locate = (id: string, pos = 0, uncertainSize?: number) => {
      const length = pos + offset;
      for (const item of slices) {
        item.parts.push([id, pos, item.size]);
        // A single-file upload may be retried as part of a larger batch.
        // Recheck its bytes instead of packing it into a second object.
        if (drafts && drafts.size < 8192)
          drafts.set((isNote ? "note/" : "file/") + item.hash, {
            content: item,
            length,
            uncertainSize,
          });
        pos += item.size;
      }
    };
    const flush = async () => {
      if (!pack || !offset) return;
      const raw = pack.slice(0, offset).buffer;
      const id = await digest(raw);
      if (retired.has(id)) {
        await guard?.retiring(id);
        if (offset > MAX - 32) {
          let p = 0;
          for (const item of slices) {
            await fresh(raw.slice(p, p + item.size), item);
            p += item.size;
          }
        } else {
          const data = await frame(raw);
          const next = await send(data.buffer, (key) =>
            locate(key, 32, data.byteLength),
          );
          guard?.track(next);
          locate(next, 32);
        }
      } else {
        const next = await send(raw, (key) => locate(key, 0, offset));
        if (guard?.elapsed.size) guard.track(next);
        locate(next);
      }
      session?.packed();
      slices = [];
      offset = 0;
      pack = undefined;
    };
    for (const file of files) {
      if (isNote !== /\.md$/i.test(file.path)) continue;
      report("核对上传内容");
      const c: Content = { size: file.size, hash: "", parts: [] };
      const known = file.hash
        ? reusable.get(key(file.path, file.hash))
        : undefined;
      if (
        known &&
        file.size > small &&
        known.parts.length > 1 &&
        known.parts.some(([, start]) => start > 0)
      ) {
        ensure(known.size === file.size);
        await compute(file);
        await verifyAll(store, known, reuseBatch);
        session?.verified(known.size);
        c.hash = known.hash;
        c.parts = known.parts;
      } else if (file.size <= small || (known && packed(known))) {
        let data: ArrayBuffer | undefined;
        c.hash = await compute(file, async (b) => {
          data = b;
        });
        const prior = duplicate.get(c.hash);
        if (prior) {
          out.set(file.path, prior);
          continue;
        }
        const k = key(file.path, c.hash);
        const existing = known ?? reusable.get(k);
        if (existing) {
          ensure(existing.size === file.size);
          await verifyAll(store, existing, reuseBatch);
          session?.verified(existing.size);
          c.parts = existing.parts;
        } else if (data) {
          if (offset + file.size > MAX) await flush();
          pack ??= new Uint8Array(MAX);
          pack.set(new Uint8Array(data), offset);
          offset += file.size;
          slices.push(c);
        }
        duplicate.set(c.hash, c);
      } else {
        c.hash = await compute(file, async (b) => {
          const id = await digest(b);
          if (whole.has(id)) {
            if (!checked.has(id)) {
              await verified(store, "objects", id);
              session?.verified(b.byteLength);
            }
            checked.add(id);
          } else if (retired.has(id)) {
            await guard?.retiring(id);
            await fresh(b, c);
            return;
          } else await send(b);
          c.parts.push([id, 0, b.byteLength]);
        });
      }
      ensure(!out.has(file.path));
      out.set(file.path, c);
    }
    await flush();
  }
  return out;
}
