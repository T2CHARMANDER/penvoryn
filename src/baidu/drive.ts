import { md5 } from "@noble/hashes/legacy.js";
import type { Store, Kind, ByteRange } from "../protocol";
import { nameOf as vaultName, isHash, hashText } from "../state";
import type { ArchiveStore } from "../archive";
import {
  Failure,
  MissingObject,
  ensure,
  utf8,
  uuid,
  hex,
  validId,
  MAX,
  json,
  digest,
  isRecord,
  isList,
} from "../core";
import {
  ApiError,
  Http,
  ReadFailure,
  ReadResponseError,
  UnavailableLink,
  trusted,
  validateRoot,
} from "./auth";
import { isSyncPath } from "../obsidian/vault-preview";
function checkLength(data: ArrayBuffer | undefined, expected: number) {
  const size = data?.byteLength ?? 0;
  if (size < expected)
    throw new ReadResponseError(
      "网盘读取不完整，收到 " + size + " / " + expected + " 字节。",
    );
  ensure(data && size === expected, "网盘返回的正文长度异常。");
}
type Entry =
  | { path: string; isdir: 1 }
  | {
      path: string;
      isdir: 0;
      size: number;
      fs_id: number | string;
      modified?: number;
      fingerprint?: string;
    };

// Directory rows can omit file metadata. Never coerce unknown values
// (for example [123]) into a file ID or retain the rest of the API payload.
function entry(row: Record<string, unknown>): Entry | undefined {
  const { path, isdir, size, fs_id } = row;
  if (typeof path !== "string") return;
  if (isdir === 1) return { path, isdir };
  if (
    isdir === 0 &&
    typeof size === "number" &&
    (typeof fs_id === "number" || typeof fs_id === "string")
  )
    return {
      path,
      isdir,
      size,
      fs_id,
      fingerprint:
        typeof row.md5 === "string" && row.md5.trim() && row.md5.length <= 256
          ? hashText(row.md5)
          : undefined,
      modified:
        typeof row.server_mtime === "number" &&
        Number.isSafeInteger(row.server_mtime) &&
        row.server_mtime > 0 &&
        row.server_mtime < 8e12
          ? row.server_mtime * 1000
          : undefined,
    };
}
const unstable = "百度目录暂不一致，已保留现有文件，请稍后再检查。";
function checkSubset(small: Map<string, Entry>, large: Map<string, Entry>) {
  for (const [name, x] of small) {
    const y = large.get(name);
    if (
      !y ||
      y.path !== x.path ||
      y.isdir !== x.isdir ||
      (x.isdir === 0 &&
        y.isdir === 0 &&
        (String(x.fs_id) !== String(y.fs_id) ||
          x.size !== y.size ||
          x.modified !== y.modified ||
          x.fingerprint !== y.fingerprint))
    )
      throw new ReadFailure(unstable);
  }
}
type Params = Record<string, string>;
const base = "https://pan.baidu.com/rest/2.0/xpan/";
const knownReceipts = new Map<string, string[]>();
const aliasFile = "display-name.json";
export function vaultNumber(id: string, allIds: string[]) {
  let n = 8;
  while (
    n < id.length &&
    allIds.some((other) => other !== id && other.slice(0, n) === id.slice(0, n))
  )
    n += 4;
  return id.slice(0, n);
}
export function vaultOptions(
  items: { id: string; name: string }[],
  allIds = items.map((i) => i.id),
): [string, string][] {
  const key = (name: string) => name.normalize("NFC").trim().toLowerCase();
  const names = items.map((i) => key(i.name));
  return items.map(({ id, name }, i) => {
    const same = items.filter((_, j) => names[i] === names[j] && i !== j);
    if (!same.length && items.length === allIds.length) return [id, name];
    return [id, vaultNumber(id, allIds) + " · " + name];
  });
}
function info(file: Entry | undefined, path: string) {
  ensure(
    file?.path === path &&
      file.isdir === 0 &&
      Number.isSafeInteger(file.size) &&
      file.size > 0 &&
      file.size <= MAX &&
      /^[1-9]\d*$/.test(String(file.fs_id)) &&
      Number.isSafeInteger(Number(file.fs_id)),
    "百度文件路径、编号或大小异常，已停止传输。",
  );
  return Number(file.fs_id);
}
function multipart(bytes: ArrayBuffer) {
  const boundary = "bvs-" + uuid();
  const begin = utf8(
    "--" +
      boundary +
      '\r\nContent-Disposition: form-data; name="file"; filename="part.bin"\r\nContent-Type: application/octet-stream\r\n\r\n',
  );
  const end = utf8("\r\n--" + boundary + "--\r\n");
  const body = new Uint8Array(begin.length + bytes.byteLength + end.length);
  body.set(begin);
  body.set(new Uint8Array(bytes), begin.length);
  body.set(end, begin.length + bytes.byteLength);
  return {
    body: body.buffer,
    type: "multipart/form-data; boundary=" + boundary,
  };
}
export class Drive {
  private vaults: string;
  private unified: string;
  private readonly archives: string;
  constructor(
    private http: Http,
    private connection: {
      root: string;
      access: string;
      id: string;
      name: string;
    },
  ) {
    const appRoot = validateRoot(connection.root);
    this.unified = appRoot + "/unified-vaults-v2";
    this.vaults = appRoot + "/vaults";
    this.archives = appRoot + "/archives-v1";
    ensure(validId(connection.id));
  }
  get id() {
    return this.connection.id;
  }
  get label() {
    return this.connection.name + " · " + this.connection.root;
  }
  private api(method: string, params: Params = {}, form?: Params) {
    return this.http.call(
      base + (method === "filemetas" ? "multimedia" : "file"),
      { access_token: this.connection.access, method, ...params },
      form ? new URLSearchParams(form).toString() : undefined,
      form ? "application/x-www-form-urlencoded" : undefined,
    );
  }
  // Keep the ordering and stride fixed for a complete pass. A nonce alone
  // does not separate Baidu's snapshots for a particular sort/page shape.
  private async view(
    dir: string,
    missing = false,
    pass: 0 | 1 | 2 = 0,
    reverse = pass === 1,
  ) {
    const jitter = crypto.getRandomValues(new Uint16Array(1))[0]! % 200;
    const limit = 1000 - 200 * pass - jitter;
    const found = new Map<string, Entry>();
    for (let start = 0; Number.isSafeInteger(start); start += limit) {
      let data;
      try {
        data = await this.api("list", {
          dir,
          order: "name",
          desc: reverse ? "1" : "0",
          start: String(start),
          limit: String(limit),
          web: "0",
        });
      } catch (e) {
        if (missing && start === 0 && e instanceof ApiError && e.code === -9)
          return found;
        throw e;
      }
      ensure(
        isList(data.list) && data.list.length <= limit,
        "百度目录响应不完整。",
      );
      for (const row of data.list) {
        const n = isRecord(row) ? row.server_filename : undefined;
        const item = isRecord(row) ? entry(row) : undefined;
        ensure(
          typeof n === "string" &&
            n.length > 0 &&
            !n.includes("/") &&
            item &&
            item.path === dir + "/" + n &&
            !found.has(n),
          "目录内容不一致，请刷新重试。",
        );
        found.set(n, item);
      }
      if (data.list.length < limit) return found;
    }
    throw new Failure("目录项目过多，已停止。");
  }
  private async list(dir: string, missing = false) {
    const a = await this.view(dir, missing);
    const b = await this.view(dir, missing, 1);
    const [small, large] = a.size <= b.size ? [a, b] : [b, a];
    checkSubset(small, large);
    if (small.size === large.size) return large;
    // Never splice lists or accept a majority that drops an observed item.
    const third = await this.view(dir, missing, 2, large === b);
    checkSubset(large, third);
    if (third.size !== large.size) throw new ReadFailure(unstable);
    return third;
  }
  private async mkdir(path: string, exclusive = false) {
    try {
      const r = await this.api("create", {}, { path, isdir: "1", rtype: "0" });
      ensure(
        r.path === undefined || r.path === path,
        "百度返回了不同目录，已停止。",
      );
    } catch (e) {
      if (exclusive || !(e instanceof ApiError && e.code === -8)) throw e;
    }
    return this.view(path);
  }
  private async download(item: Entry, path: string, range?: ByteRange) {
    // Refresh the temporary link once, never its upload. Each read must
    // independently match the listing identity and exact byte boundaries.
    try {
      return await this.readLink(item, path, range);
    } catch (error) {
      if (!(
        error instanceof ReadResponseError || error instanceof UnavailableLink
      ))
        throw error;
      this.http.guard();
      return this.readLink(item, path, range);
    }
  }
  private async readLink(item: Entry, path: string, range?: ByteRange) {
    const id = info(item, path);
    const r = await this.api("filemetas", {
      dlink: "1",
      fsids: JSON.stringify([id]),
    });
    // A successful single-ID lookup can temporarily return no row. Share
    // download's one read refresh; never retry the write or guess an ID.
    if (r.errno === 0 && isList(r.list) && r.list.length === 0)
      throw new UnavailableLink("网盘暂未返回文件信息，请稍后重新核验。");
    const meta = isList(r.list) && r.list.length === 1 ? r.list[0] : undefined;
    ensure(
      isRecord(meta) &&
        meta.error == null &&
        (meta.errno === undefined || meta.errno === 0) &&
        (meta.error_code === undefined || meta.error_code === 0),
      "网盘返回的文件信息异常，已停止核验。",
    );
    ensure(
      item.isdir === 0 &&
        info(entry(meta), path) === id &&
        meta.size === item.size,
      "远端文件已变化，请刷新。",
    );
    const url = trusted(meta.dlink);
    url.searchParams.set("access_token", this.connection.access);
    if (range && !(range.start === 0 && range.length === item.size)) {
      const { start, length } = range;
      const end = start + length - 1;
      ensure(
        Number.isSafeInteger(start) &&
          start >= 0 &&
          Number.isSafeInteger(length) &&
          length > 0 &&
          end < item.size,
      );
      const response = await this.http.download(
        url,
        "bytes=" + start + "-" + end,
      );
      const returned = Object.entries(response.headers ?? {}).find(
        ([k]) => k.toLowerCase() === "content-range",
      )?.[1];
      ensure(
        response.status === 206 &&
          returned === "bytes " + start + "-" + end + "/" + item.size,
        "网盘未按指定范围返回正文，本次读取已停止。",
      );
      checkLength(response.arrayBuffer, length);
      return response.arrayBuffer;
    }
    const res = await this.http.download(url);
    ensure(
      res.status === 200,
      "网盘读取被拒绝或响应异常，状态码 " + res.status + "。",
    );
    checkLength(res.arrayBuffer, item.size);
    return res.arrayBuffer;
  }
  private async upload(path: string, bytes: ArrayBuffer) {
    ensure(bytes.byteLength > 0 && bytes.byteLength <= MAX);
    const md = hex(md5(new Uint8Array(bytes)));
    const spec = {
      path,
      size: String(bytes.byteLength),
      isdir: "0",
      rtype: "0",
      block_list: JSON.stringify([md]),
    };
    const r = await this.api("precreate", {}, { ...spec, autoinit: "1" });
    if (r.return_type === 2) {
      if (r.info === undefined) return;
      ensure(
        isRecord(r.info) && (r.info.path === undefined || r.info.path === path),
      );
      return r.info;
    }
    ensure(
      r.return_type === 1 &&
        typeof r.uploadid === "string" &&
        r.uploadid &&
        isList(r.block_list) &&
        (r.block_list.length === 0 ||
          (r.block_list.length === 1 && r.block_list[0] === 0)),
      "百度返回了无效的分片计划。",
    );
    if (r.block_list.length) {
      const { body, type } = multipart(bytes);
      const slice = await this.http.call(
        "https://d.pcs.baidu.com/rest/2.0/pcs/superfile2",
        {
          method: "upload",
          type: "tmpfile",
          path,
          uploadid: r.uploadid,
          partseq: "0",
          access_token: this.connection.access,
        },
        body,
        type,
      );
      ensure(
        typeof slice.md5 === "string" && slice.md5.toLowerCase() === md,
        "分片校验失败，未提交文件。",
      );
    }

    const result = await this.api(
      "create",
      {},
      { ...spec, uploadid: r.uploadid },
    );
    ensure(
      result.path === undefined || result.path === path,
      "百度返回了不同文件，已停止。",
    );
    return result;
  }
  private async readIdentity(id: string) {
    const dir = this.dir(id);
    const entries = await this.list(dir);
    const item = entries.get("vault.json");
    ensure(item, "未找到远程库身份文件，请检查所选仓库。");
    return {
      raw: await this.download(item, dir + "/vault.json"),
      alias: entries.get(aliasFile),
    };
  }
  private dir(id: string) {
    ensure(validId(id));
    return this.vaults + "/" + id + "/system/v1";
  }
  private async details(id: string) {
    const { raw, alias } = await this.readIdentity(id);
    const meta = json(raw);
    ensure(
      isRecord(meta) &&
        meta.format === "baidu-vault-sync" &&
        meta.layoutVersion === 1 &&
        meta.vaultId === id &&
        typeof meta.displayName === "string" &&
        meta.displayName.trim(),
      "不是有效的远程仓库。",
    );
    if (!alias) return { name: meta.displayName, renamed: false };
    ensure(
      alias.isdir === 0 && alias.size <= 2048,
      "远程库名称文件过大，未改动。",
    );
    const display = json(
      await this.download(alias, this.dir(id) + "/" + aliasFile),
    );
    ensure(
      isRecord(display) &&
        display.format === "bvs-display-1" &&
        display.id === id &&
        typeof display.name === "string" &&
        vaultName(display.name) === display.name,
      "远程库名称文件不匹配，未改动。",
    );
    return { name: display.name, renamed: true };
  }
  async identity(id: string) {
    return (await this.details(id)).name;
  }
  async sources() {
    return [...(await this.list(this.vaults, true))]
      .filter(([id, e]) => validId(id) && e.isdir)
      .map(([id]) => id);
  }
  async archiveSources(): Promise<string[]> {
    return [...(await this.list(this.archives, true))]
      .filter(([id, e]) => validId(id) && e.isdir === 1)
      .map(([id]) => id);
  }
  async available() {
    let quota;
    try {
      quota = await this.http.call("https://pan.baidu.com/api/quota", {
        access_token: this.connection.access,
        checkfree: "1",
        checkexpire: "1",
      });
    } catch (e) {
      this.http.guard();
      if (
        e instanceof ReadFailure ||
        (e instanceof ApiError && [429, 31034].includes(e.code))
      )
        throw e;
      throw new Failure(
        "无法核对百度网盘剩余空间，未新增。请稍后重试。" +
          (e instanceof ApiError ? e.message : ""),
      );
    }
    ensure(
      quota.errno === 0 &&
        typeof quota.total === "number" &&
        Number.isSafeInteger(quota.total) &&
        quota.total >= 0 &&
        typeof quota.used === "number" &&
        Number.isSafeInteger(quota.used) &&
        quota.used >= 0 &&
        quota.used <= quota.total,
      "百度网盘容量信息异常，未新增。请稍后重试。",
    );
    return quota.total - quota.used;
  }

  async remotes() {
    const items = await this.list(this.unified, true);
    return [...items]
      .filter(([id, x]) => validId(id) && x.isdir === 1)
      .map(([id]) => id);
  }
  async prepare(id: string, resume = false) {
    ensure(validId(id));
    const base = this.unified + "/" + id;
    await this.mkdir(this.unified);
    const dirs = await this.mkdir(base, !resume);
    const names = ["journal", "pages", "objects", "checkpoint", "sequence"];
    ensure(
      !dirs.size ||
        (resume &&
          [...dirs].every(
            ([name, item]) => item.isdir === 1 && names.includes(name),
          )),
    );
    for (const kind of names)
      if (!dirs.has(kind)) await this.mkdir(base + "/" + kind, true);
    return this.store(id);
  }
  store(id: string): Store {
    ensure(validId(id));
    const base = this.unified + "/" + id;
    const dirs = new Map<string, Map<string, Entry>>();
    // A store lives for one operation. Charge only new immutable addresses,
    // including index pages and receipts, never an existing verified object.
    let balance: number | undefined,
      charged = 0;
    const reserve = async (size: number, preview = false) => {
      if (balance === undefined || charged >= 64 * 1024 ** 2) {
        // A lagging server quota must not restore bytes reserved earlier
        // in this operation. A new operation gets a fresh snapshot.
        balance = Math.min(balance ?? Infinity, await this.available());
        charged = 0;
      }
      ensure(balance >= size, "云端可用空间不足，未写入新数据。");
      if (preview) return;
      balance -= size;
      charged += size;
    };
    const created = new Set<string>();
    const scan = async (dir: string, pass?: 0 | 1) => {
      const list =
        pass === undefined
          ? await this.list(dir)
          : await this.view(dir, false, pass);
      dirs.set(dir, list);
      return list;
    };
    const address = (kind: Kind, key: string) => {
      ensure(
        ["journal", "pages", "objects", "checkpoint"].includes(kind) &&
          isHash(key),
      );
      const parent = base + "/" + kind;
      const dir = kind === "objects" ? parent + "/" + key.slice(0, 2) : parent;
      const name = key + (kind === "objects" ? ".bin" : ".json");
      return { dir, name, path: dir + "/" + name, parent };
    };
    const find = async (kind: Kind, key: string, range?: ByteRange) => {
      ensure(!range || kind === "objects");
      const { dir, name, path } = address(kind, key);
      let item = dirs.get(dir)?.get(name);
      if (!item)
        item = (await scan(dir, 0)).get(name) ?? (await scan(dir, 1)).get(name);
      if (!item && kind === "objects") throw new MissingObject(key);
      ensure(item, "缺少云端对象，请重新核对。");
      const data = await this.download(item, path, range);
      if (range && item.isdir === 0 && range.length === item.size)
        ensure((await digest(data)) === key, "云端数据块不完整。");
      return data;
    };
    const sequence = base + "/sequence";
    const permitted = new Set<string>();
    const readDecision = async (
      entries: Map<string, Entry>,
      parent: string,
    ) => {
      const name = parent + ".json";
      const item = entries.get(name);
      ensure(
        isHash(parent) &&
          item?.isdir === 0 &&
          item.size > 128 &&
          item.size <= MAX,
        "未能核实云端提交。",
      );
      const raw = await this.download(item, sequence + "/" + name);
      ensure(
        new TextDecoder().decode(raw.slice(0, 64)) === parent,
        "顺序记录不一致。",
      );
      const bytes = raw.slice(128);
      ensure(
        new TextDecoder().decode(raw.slice(64, 128)) === (await digest(bytes)),
        "提交证明不完整。",
      );
      return bytes;
    };
    return {
      id,
      available: () => this.available(),
      get: find,
      preflight: async (kind, key, size, parent) => {
        const { dir, name } = address(kind, key);
        if (dirs.get(dir)?.has(name)) return; // putChecked will still verify.
        const full = parent ? size * 2 + 128 : size;
        // On a tight quota the earlier attempt may already own the slot.
        // Do not insist on room for a second copy of the same receipt.
        if (parent && (balance === undefined || balance < full)) {
          const existing = await scan(sequence, 0);
          if (existing.has(parent + ".json")) return reserve(size, true);
        }
        await reserve(full, true);
      },
      fence: {
        created: (key) => created.has(key),
        clock: () => this.http.listedAt,
        committed: (key) => {
          const { dir, name } = address("journal", key);
          const row = dirs.get(dir)?.get(name);
          return row?.isdir === 0 ? row.modified : undefined;
        },
        claim: async (parent, proposal) => {
          ensure(isHash(parent));
          const dir = base + "/sequence",
            name = parent + ".json",
            path = dir + "/" + name;
          const current = dirs.get(dir);
          if (current?.has(name)) return readDecision(current, parent);
          await reserve(128 + proposal.byteLength);
          const claim = new Uint8Array(128 + proposal.byteLength);
          claim.set(utf8(parent + (await digest(proposal))));
          claim.set(new Uint8Array(proposal), 128);
          try {
            await this.upload(path, claim.buffer);
          } catch (e) {
            if (!(e instanceof ApiError && e.code === -8)) throw e;
          }
          return readDecision(await this.list(dir), parent);
        },
        verify: async (receipts, bodies, pages, next) => {
          const vaultId = id;
          permitted.clear();
          const proved = new Set<string>();
          const entries = await this.list(sequence);
          ensure(
            !next || (isHash(next) && !bodies.length && !pages.length),
            "清退步骤无效。",
          );
          ensure(
            entries.size ===
              receipts.size + (next && entries.has(next + ".json") ? 1 : 0),
            "提交顺序尚未核实。",
          );
          for (const [parent, id] of receipts) {
            const bytes = await readDecision(entries, parent);
            ensure((await digest(bytes)) === id, "提交证明不完整。");
            const row = json(bytes);
            ensure(isRecord(row) && row.vault === vaultId);
            if (row.v !== 3) continue;
            for (const list of [row.retire, row.discarded, row.dropPages]) {
              if (!isList(list)) continue;
              for (const key of list)
                if (isHash(key))
                  proved.add(
                    (list === row.dropPages ? "pages" : "objects") + "/" + key,
                  );
            }
          }
          const requested = [
            ...bodies.map((k) => "objects/" + k),
            ...pages.map((k) => "pages/" + k),
          ];
          ensure(
            requested.every((k) => proved.has(k)),
            "未证实待清退对象。",
          );
          for (const k of requested) permitted.add(k);
        },
        remove: async (key, kind) => {
          ensure(
            (kind === "objects" || kind === "pages") &&
              permitted.delete(kind + "/" + key),
            "未核验清退许可。",
          );
          const { dir, name, path } = address(kind, key);
          const item = (await this.list(dir)).get(name);
          if (!item) return false;
          ensure(item.isdir === 0 && item.size > 0 && item.size <= MAX);
          ensure(
            (await digest(await this.download(item, path))) === key,
            "待清退内容身份异常。",
          );
          const current = (await this.list(dir)).get(name);
          ensure(
            current?.isdir === 0 &&
              info(current, path) === info(item, path) &&
              current.size === item.size &&
              current.fingerprint === item.fingerprint,
          );
          const result = await this.api(
            "filemanager",
            { opera: "delete" },
            { async: "0", filelist: JSON.stringify([path]) },
          );
          ensure(
            result.errno === 0 &&
              isList(result.info) &&
              result.info.length === 1 &&
              isRecord(result.info[0]) &&
              result.info[0].errno === 0 &&
              result.info[0].path === path,
            "清退结果待核验。",
          );
          const after = await this.list(dir);
          ensure(!after.has(name), "尚未核实旧数据已移除。");
          dirs.set(dir, after);
          return true;
        },
      },
      hasObject: async (key, size) => {
        // Probe one shard afresh. Historical slices don't imply a pack size.
        // A missing shard is only normal for an interrupted first write.
        const { dir, name, path } = address("objects", key);
        const entries = await this.list(dir, size !== undefined);
        const item = entries.get(name);
        if (!item) {
          if (dirs.get(dir)?.has(name)) throw new ReadFailure(unstable);
          return false;
        }
        info(item, path);
        ensure(
          item.isdir === 0 && (size === undefined || item.size === size),
          "未确认数据块长度异常。",
        );
        dirs.set(dir, entries);
        return true;
      },
      token: (kind, key) => {
        const { dir, name, path } = address(kind, key);
        const v = dirs.get(dir)?.get(name);
        if (v?.isdir !== 0 || !v.fingerprint) return;
        // Provider fingerprint is only a listing revision hint. Every downloaded
        // and reloaded index still has to match the content-addressed SHA-256.
        return [info(v, path), v.size, v.modified ?? "", v.fingerprint].join(
          ":",
        );
      },
      list: async (kind, objects) => {
        ensure(!objects || kind === "objects");
        const parent = address(kind, "0".repeat(64)).parent;
        const result = new Map<string, number>();
        const contents = async (dir: string) => {
          for (const [filename, item] of await scan(dir)) {
            const key = filename.slice(0, -4 - (kind === "objects" ? 0 : 1));
            const { path } = address(kind, key);
            ensure(
              item.isdir === 0 && item.path === path && !result.has(key),
              "远程清单包含重复或无法识别的数据。",
            );
            info(item, path);
            if (!objects || objects.has(key)) result.set(key, item.size);
          }
        };
        if (kind === "objects") {
          // A transfer knows which existing blocks it might supersede.
          // Inventory/collection must still enumerate the entire namespace.
          const shards = new Set<string>();
          if (objects) {
            for (const id of objects) {
              ensure(isHash(id));
              shards.add(id.slice(0, 2));
            }
          } else {
            for (const [shard, x] of await scan(parent)) {
              ensure(x.isdir === 1 && /^[a-f0-9]{2}$/.test(shard));
              shards.add(shard);
            }
          }
          const names = [...shards];
          // Leave a slot for one unresolved read. Never dispatch more work
          // after an error or allow an old listing to spill into the next run.
          for (let i = 0; i < names.length; i += 2) {
            const pair = await Promise.allSettled(
              names
                .slice(i, i + 2)
                .map((shard) => contents(parent + "/" + shard)),
            );
            for (const reply of pair)
              if (reply.status === "rejected") throw reply.reason;
          }
        } else await contents(parent);
        return result;
      },
      put: async (kind, key, data) => {
        ensure(
          (await digest(data)) === key &&
            data.byteLength > 0 &&
            data.byteLength <= MAX,
        );
        const { dir, name, path, parent } = address(kind, key);
        let items = dirs.get(dir);
        if (!items && kind === "objects") {
          const parents = dirs.get(parent) ?? (await scan(parent, 0));
          if (!parents.has(key.slice(0, 2))) items = await this.mkdir(dir);
        }
        items ??= await scan(dir, 0);
        dirs.set(dir, items);
        let fresh: unknown;
        if (!items.has(name)) {
          await reserve(data.byteLength);
          try {
            fresh = await this.upload(path, data);
          } catch (e) {
            if (!(e instanceof ApiError && e.code === -8)) throw e;
          }
          // A put observes one exact path, not the state of the whole vault.
          // A fresh alternative view on a miss is a read, never a retry write.
          items = await scan(dir, 0);
          if (!items.has(name)) items = await scan(dir, 1);
        }
        const item = items.get(name);
        ensure(
          item?.isdir === 0 && item.size === data.byteLength,
          "未能核实云端提交。",
        );
        const fid = info(item, path);
        if (
          kind === "objects" &&
          isRecord(fresh) &&
          fresh.path === path &&
          String(fresh.fs_id) === String(fid)
        )
          created.add(key);
        // putChecked validates the downloaded digest, including preexisting
        // objects, rapid upload, and a concurrent same-address writer.
      },
    };
  }
  async archive(id: string): Promise<ArchiveStore> {
    ensure(validId(id));
    const base = this.archives + "/" + id;
    const cache = new Map<string, Map<string, Entry>>();
    const modified = (key: string) => {
      const item = cache.get(base + "/roots")?.get(key + ".json");
      return item?.isdir === 0 ? (item.modified ?? 0) : 0;
    };
    return {
      modified,
      roots: async () => {
        const dir = base + "/roots",
          items = await this.list(dir);
        cache.set(dir, items);
        return [...items]
          .map(([name, item]) => {
            ensure(item.isdir === 0 && /^[a-f0-9]{64}\.json$/.test(name));
            return name.slice(0, -5);
          })
          .sort((a, b) => modified(b) - modified(a) || a.localeCompare(b));
      },
      get: async (kind, key) => {
        ensure(isHash(key) && (kind === "root" || kind === "block"));
        const dir =
            base + (kind === "root" ? "/roots" : "/blocks/" + key.slice(0, 2)),
          name = key + (kind === "root" ? ".json" : ".bin");
        const list = cache.get(dir) ?? (await this.list(dir));
        cache.set(dir, list);
        const item = list.get(name);
        ensure(item, "旧存档文件缺失。");
        return this.download(item, dir + "/" + name);
      },
    };
  }
  async channel(id: string) {
    const name = await this.identity(id);
    const dir = this.dir(id),
      files = this.vaults + "/" + id + "/files",
      receipts = dir + "/pruned-v1",
      log = dir + "/manifests/incremental-v1";
    const record = (name: string) => {
      ensure(/^[a-f0-9]{64}$/.test(name));
      return name + ".json";
    };
    const object = (rev: string, path: string) => {
      ensure(validId(rev) && isSyncPath(path));
      return files + "/" + rev + "/" + path;
    };
    const read = async (path: string) => {
      const slash = path.lastIndexOf("/");
      const e = (await this.list(path.slice(0, slash))).get(
        path.slice(slash + 1),
      );
      ensure(e, "缺少同步数据，请检查网盘，未覆盖本地内容。");
      return this.download(e, path);
    };
    let index = new Map<string, Entry>();
    return {
      id,
      name,
      device: this.id,
      removed: async () => {
        const removed = new Set<string>();
        for (const [name, item] of await this.list(receipts, true)) {
          ensure(
            item.isdir === 0 && /^[0-9a-f]{64}\.json$/.test(name),
            "云端清理回执目录异常。",
          );
          const key =
            id +
            ":" +
            name +
            ":" +
            info(item, receipts + "/" + name) +
            ":" +
            item.size;
          const known = knownReceipts.get(key);
          if (known) {
            for (const item of known) removed.add(item);
            continue;
          }
          const raw = await this.download(item, receipts + "/" + name);
          ensure(record(await digest(raw)) === name, "清理回执校验失败。");
          const receipt = json(raw);
          ensure(
            isRecord(receipt) &&
              receipt.v === 1 &&
              receipt.vault === id &&
              isList(receipt.items) &&
              receipt.items.length > 0 &&
              receipt.items.length <= 20,
          );
          const verified: string[] = [];
          for (const pair of receipt.items) {
            ensure(isList(pair) && pair.length === 2);
            const [commit, path] = pair;
            ensure(
              typeof commit === "string" &&
                typeof path === "string" &&
                path.length > 0 &&
                path.length <= 1024,
            );
            record(commit);
            verified.push(commit + ":" + path);
            removed.add(commit + ":" + path);
          }
          if (knownReceipts.size >= 256)
            knownReceipts.delete(knownReceipts.keys().next().value!);
          knownReceipts.set(key, verified);
        }
        return removed;
      },
      list: async () => {
        index = await this.list(log);
        return [...index.keys()].map((n) => {
          ensure(/^[a-f0-9]{64}\.json$/.test(n), "同步目录包含未知记录。");
          return n.slice(0, -5);
        });
      },
      entry: async (hash: string) => {
        const n = record(hash),
          e = index.get(n);
        ensure(e);
        return this.download(e, log + "/" + n);
      },
      fetch: async (rev: string, path: string) => read(object(rev, path)),
    };
  }
}
