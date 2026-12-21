import { md5 } from "@noble/hashes/legacy.js";
import type { ArchiveStore } from "../archive";
import {
  Failure,
  ensure,
  utf8,
  uuid,
  hex,
  validId,
  MAX,
  json,
  digest,
  hasControl,
  isRecord,
  isList,
} from "../core";
import { ApiError, Http, trusted, validateRoot } from "./auth";
import { isSyncPath } from "../obsidian/vault-preview";
type Entry =
  | { path: string; isdir: 1 }
  | { path: string; isdir: 0; size: number; fs_id: number | string };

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
    return { path, isdir, size, fs_id };
}
function confirmedDelete(response: Record<string, unknown>, path: string) {
  const { errno, taskid, info } = response;
  if (errno !== 0 || taskid) return false;
  if (info === undefined) return true;
  return (
    isList(info) &&
    info.length === 1 &&
    isRecord(info[0]) &&
    info[0].errno === 0 &&
    (info[0].path === undefined || info[0].path === path)
  );
}
type Params = Record<string, string>;
const base = "https://pan.baidu.com/rest/2.0/xpan/";
export const ARCHIVE_ROOT_LIMIT = 10;
const quotaInterval = 64 * 1024 ** 2;
export async function uploadId(device: string) {
  ensure(validId(device), "上传设备编号无效。");
  const hex = await digest(utf8("qingzhu-upload-v1:" + device).buffer);
  const variant = ((parseInt(hex[16]!, 16) & 3) | 8).toString(16);
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    "4" + hex.slice(13, 16),
    variant + hex.slice(17, 20),
    hex.slice(20, 32),
  ].join("-");
}
// Prevent overlapping local stores from spending the same allowance. An
// external client is not covered: recheck the directory tree before commit.
const archiveWriters = new Set<string>();
let archiveGeneration = 0;
// Only cache verified, content-addressed receipts, never the directory listing.
const knownReceipts = new Map<string, string[]>();
const aliasFile = "display-name.json";
export function vaultName(value: string) {
  const name = value.trim().normalize("NFC");
  ensure(
    name.length &&
      Array.from(name).length <= 80 &&
      !hasControl(name) &&
      !/[\x7f-\x9f\u2028-\u202e\u2066-\u2069]/.test(name),
    "请填写 1 至 80 个字符的远程库名称，不能含控制字符。",
  );
  return name;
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
    let n = 8;
    while (
      n < id.length &&
      allIds.some(
        (other) => other !== id && other.slice(0, n) === id.slice(0, n),
      )
    )
      n += 4;
    return [id, id.slice(0, n) + " · " + name];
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
  private async page(dir: string, start: number) {
    const data = await this.api("list", {
      dir,
      order: "name",
      desc: "0",
      start: String(start),
      limit: "100",
      web: "0",
    });
    ensure(
      isList(data.list) && data.list.length <= 100,
      "百度目录响应不完整。",
    );
    return data.list;
  }
  private async list(dir: string, missing = false, onInvalidRow?: () => void) {
    const found = new Map<string, Entry>();
    const shard =
      dir.startsWith(this.archives + "/") && /\/blocks\/[0-9a-f]{2}$/.test(dir);
    for (
      let start = 0;
      shard ? Number.isSafeInteger(start) : start < 20000;
      start += 100
    ) {
      let page;
      try {
        page = await this.page(dir, start);
      } catch (e) {
        if (missing && start === 0 && e instanceof ApiError && e.code === -9)
          return found;
        throw e;
      }
      for (const row of page) {
        const n = isRecord(row) ? row.server_filename : undefined;
        const item = isRecord(row) ? entry(row) : undefined;
        const valid =
          typeof n === "string" &&
          n.length > 0 &&
          !n.includes("/") &&
          item &&
          item.path === dir + "/" + n &&
          !found.has(n);
        // Only read-only archive recovery may salvage individual listing rows.
        if (!valid && onInvalidRow) {
          onInvalidRow();
          continue;
        }
        ensure(valid, "目录内容不一致，请刷新重试。");
        found.set(n, item);
      }
      if (page.length < 100) return found;
    }
    throw new Failure("目录项目过多，已停止。");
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
    return this.list(path);
  }
  private async download(item: Entry, path: string) {
    const id = info(item, path);
    const r = await this.api("filemetas", {
      dlink: "1",
      fsids: JSON.stringify([id]),
    });
    ensure(isList(r.list) && r.list.length === 1);
    const meta = r.list[0];
    ensure(isRecord(meta));
    ensure(
      item.isdir === 0 &&
        info(entry(meta), path) === id &&
        meta.size === item.size,
      "远端文件已变化，请刷新。",
    );
    const url = trusted(meta.dlink);
    url.searchParams.set("access_token", this.connection.access);
    const res = await this.http.download(url);
    ensure(
      res.status === 200 && res.arrayBuffer?.byteLength === item.size,
      "下载不完整。请检查网络后重试。",
    );
    return res.arrayBuffer;
  }
  private async upload(
    path: string,
    bytes: ArrayBuffer,
    replaceNameOf?: string,
    beforeCommit?: () => Promise<void>,
  ) {
    ensure(bytes.byteLength > 0 && bytes.byteLength <= MAX);
    if (replaceNameOf !== undefined)
      ensure(path === this.dir(replaceNameOf) + "/" + aliasFile);
    const md = hex(md5(new Uint8Array(bytes)));
    const spec = {
      path,
      size: String(bytes.byteLength),
      isdir: "0",
      rtype: replaceNameOf === undefined ? "0" : "3",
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
    if (beforeCommit) await beforeCommit();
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
  async rename(id: string, expected: string, value: string) {
    const name = vaultName(value);
    const current = await this.details(id);
    if (current.name === name) return name;
    ensure(current.name === expected, "其他设备已更改库名，请重新核对。");
    const raw = utf8(
      JSON.stringify({ format: "bvs-display-1", id, name }),
    ).buffer;
    await this.upload(
      this.dir(id) + "/" + aliasFile,
      raw,
      current.renamed ? id : undefined,
    );
    ensure(
      (await this.identity(id)) === name,
      "新库名未通过回读校验，请刷新核对。",
    );
    return name;
  }
  async sources() {
    return [...(await this.list(this.vaults, true))]
      .filter(([id, e]) => validId(id) && e.isdir)
      .map(([id]) => id);
  }
  async initialize(displayName: string) {
    displayName = vaultName(displayName);
    const id = this.id,
      root = this.vaults + "/" + id,
      dir = this.dir(id);
    // Retry only the known, empty scaffolding of an interrupted vault initialization.
    await this.mkdir(this.vaults);
    let entries = await this.list(this.vaults);
    let initializing = false;
    for (const path of [root, root + "/system", dir]) {
      const segment = path.slice(path.lastIndexOf("/") + 1);
      const node = entries.get(segment);
      if (node) ensure(node.isdir === 1, "远程目录被同名文件占用。");
      else {
        if (path !== root)
          ensure(!entries.size, "远程仓库结构不完整，请断开后重新授权。");
        await this.mkdir(path, true);
        initializing = true;
      }
      entries = await this.list(path);
    }
    if (entries.has("vault.json"))
      ensure(
        (await this.identity(id)) === displayName,
        "此设备已创建过其他名称的远程库，请返回并选择加入远程库。",
      );
    else {
      ensure(!entries.size, "远程仓库身份缺失，不能续写。");
      if (!initializing) {
        ensure(
          (await this.list(root)).size === 1 &&
            (await this.list(root + "/system")).size === 1,
          "目标已有其他数据，不能初始化。",
        );
      }
      const bytes = utf8(
        JSON.stringify({
          format: "baidu-vault-sync",
          layoutVersion: 1,
          vaultId: id,
          displayName,
          createdAt: new Date().toISOString(),
          createdByDeviceId: uuid(),
        }),
      ).buffer;
      ensure(!(await this.list(dir)).has("vault.json"), "目标已存在，未覆盖。");
      await this.upload(dir + "/vault.json", bytes);
      const { raw: saved } = await this.readIdentity(id);
      ensure(
        (await digest(saved)) === (await digest(bytes)),
        "仓库身份回读校验失败。",
      );
    }
  }
  // A negative hint suppresses only an extra check, never the periodic scan.
  // One page maximum. No identity, baseline or body is trusted from a hint.
  async indexChanged(id: string, known: ReadonlySet<string>) {
    const dir = this.dir(id) + "/manifests/incremental-v1";
    // An append increases the length of the last page regardless of sort key.
    const start = known.size - (known.size % 100);
    const page = await this.page(dir, start);
    if (page.length !== known.size - start) return true;
    const seen = new Set<string>();
    for (const e of page) {
      if (!isRecord(e)) return true;
      const name = e.server_filename;
      if (
        typeof name !== "string" ||
        !/^[a-f0-9]{64}\.json$/.test(name) ||
        e.path !== dir + "/" + name ||
        e.isdir !== 0 ||
        seen.has(name) ||
        !known.has(name.slice(0, -5))
      )
        return true;
      seen.add(name);
    }
    return false;
  }
  async archiveSources(): Promise<string[]> {
    return [...(await this.list(this.archives, true))]
      .filter(([id, e]) => validId(id) && e.isdir === 1)
      .map(([id]) => id);
  }
  private async available() {
    let quota;
    try {
      quota = await this.http.call("https://pan.baidu.com/api/quota", {
        access_token: this.connection.access,
        checkfree: "1",
        checkexpire: "1",
      });
    } catch (e) {
      this.http.guard();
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
  async archive(vaultId: string, write: boolean): Promise<ArchiveStore> {
    ensure(validId(vaultId), "电脑存档库编号无效。");
    ensure(typeof write === "boolean", "电脑存档访问模式无效。");
    // Recovery may read legacy or other devices' archives. Only this
    // device's own upload namespace can publish or retire objects.
    if (write)
      ensure(vaultId === (await uploadId(this.id)), "上传库与本机不匹配。");
    const base = this.archives;
    const folder = base + "/" + vaultId;
    const root = folder + "/roots";
    const blocks = folder + "/blocks";
    const address = (kind: "block" | "root", id: string) => {
      ensure(
        (kind === "block" || kind === "root") &&
          typeof id === "string" &&
          /^[a-f0-9]{64}$/.test(id),
        "电脑存档对象编号不正确。",
      );
      const dirs =
        kind === "root"
          ? [vaultId, "roots"]
          : [vaultId, "blocks", id.slice(0, 2)];
      const dir = base + "/" + dirs.join("/");
      const file = id + (kind === "root" ? ".json" : ".bin");
      return { dirs, dir, file, full: dir + "/" + file };
    };
    // Per-operation directory metadata only. Every hit still requires a
    // matching filemetas response and a fresh download of the addressed bytes.
    const cache = new Map<string, Map<string, Entry>>();
    const scan = async (dir: string) => {
      const entries = await this.list(dir);
      cache.set(dir, entries);
      return entries;
    };
    const malformed = "电脑存档目录异常，已停止新增。";
    const rootName = /^[a-f0-9]{64}\.json$/;
    const staleRoots = "云端恢复点已变化，请重新核对。";
    const checkCurrentRoots = async () => {
      const previous = cache.get(root);
      const current = await this.list(root, previous === undefined);
      ensure(current.size === (previous?.size ?? 0), staleRoots);
      for (const [name, item] of current) {
        const old = previous?.get(name);
        ensure(
          old?.isdir === 0 &&
            item.isdir === 0 &&
            old.size === item.size &&
            info(old, old.path) === info(item, root + "/" + name),
          staleRoots,
        );
      }
    };
    const shardEntries = async (path: string) => {
      const prefix = path.slice(-2);
      const entries = await this.list(path);
      for (const [name, item] of entries) {
        ensure(
          /^[a-f0-9]{64}\.bin$/.test(name) && name.startsWith(prefix),
          malformed,
        );
        info(item, path + "/" + name);
      }
      return entries;
    };
    const lookup = async (addr: ReturnType<typeof address>) => {
      let entries = cache.get(addr.dir);
      // Uploads only need the touched shards. Never treat an
      // advertised shard with an unreadable listing as an empty directory.
      if (
        !entries &&
        addr.dir !== root &&
        cache.get(blocks)?.has(addr.dir.slice(-2))
      ) {
        entries = await shardEntries(addr.dir);
        cache.set(addr.dir, entries);
      }
      return entries?.get(addr.file);
    };
    const scanArchive = async () => {
      cache.clear();
      // Missing top-level collection is normal. A missing advertised child
      // is not: treating it as empty could bypass retention checks.
      let vaults;
      try {
        vaults = await scan(base);
      } catch (error) {
        if (error instanceof ApiError && error.code === -9) return 0;
        throw error;
      }
      const vault = vaults.get(vaultId);
      if (!vault) return 0;
      ensure(vault.isdir === 1, malformed);
      const dirs = await scan(folder);
      for (const [name, item] of dirs)
        ensure(
          (name === "blocks" || name === "roots") && item.isdir === 1,
          malformed,
        );
      let count = 0;
      if (dirs.has("roots")) {
        const roots = await scan(root);
        for (const [name, item] of roots) {
          ensure(rootName.test(name), malformed);
          info(item, root + "/" + name);
        }
        count = roots.size;
      }
      if (dirs.has("blocks")) {
        for (const [prefix, sub] of await scan(blocks))
          ensure(/^[a-f0-9]{2}$/.test(prefix) && sub.isdir === 1, malformed);
      }
      return count;
    };
    let rootCount: number | undefined;
    let generation = -1;
    // The quota endpoint may lag a completed upload. While a save is active,
    // a refresh can reduce its budget, but cannot credit the same bytes twice.
    let remaining: number | undefined;
    let sinceQuota = 0;
    const checkCapacity = async (size: number, commit: boolean) => {
      if (
        remaining === undefined ||
        commit ||
        sinceQuota + size > quotaInterval ||
        size > remaining
      ) {
        const available = await this.available();
        remaining = Math.min(remaining ?? available, available);
        sinceQuota = 0;
      }
      ensure(
        remaining >= size,
        "百度网盘剩余空间不足，未新增。请先核对可用容量。",
      );
    };
    const acknowledged = new Map<string, { number: number; size: number }>();
    const remember = (kind: "block" | "root", id: string, item: Entry) => {
      ensure(item.isdir === 0);
      if (kind === "root") acknowledged.clear();
      else
        acknowledged.set(id, { number: Number(item.fs_id), size: item.size });
    };
    const prepare = async (dirs: string[]) => {
      let path = base;
      for (const name of ["", ...dirs]) {
        if (name) path += "/" + name;
        if (cache.has(path)) continue;
        const entries = await this.mkdir(path, true);
        ensure(!entries.size, malformed);
        cache.set(path, entries);
      }
      return cache.get(path)!;
    };
    const verified = async (
      item: Entry | undefined,
      path: string,
      id: string,
    ) => {
      ensure(item, "未找到电脑存档对象，请重新检查。");
      const bytes = await this.download(item, path);
      ensure((await digest(bytes)) === id, "电脑存档内容校验失败，已停止。");
      return bytes;
    };
    // Keep the identity verified by the reference walk across relists and
    // successive deletions. A refreshed directory alone is not a new proof.
    const verifiedRoots = new Map<string, string>();
    const signature = (item: Entry, path: string) => {
      ensure(item.isdir === 0);
      return info(item, path) + ":" + item.size;
    };
    // The caller has already proved the retained chain and non-reachability.
    // Baidu deletes by path, not fs_id. Never act on cached listings or on a
    // changed candidate, and never batch, retry or recursively delete here.
    const retire: NonNullable<ArchiveStore["retire"]> = async (
      kind,
      id,
      expectedRoots,
    ) => {
      const { dir, file, full } = address(kind, id);
      const stale = "存档对象或恢复点已变化，请停止清理并重新核对。";
      const removingRoot = kind === "root";
      ensure(
        write &&
          isList(expectedRoots) &&
          expectedRoots.length === ARCHIVE_ROOT_LIMIT + Number(removingRoot),
        stale,
      );
      const expected = new Set<string>();
      for (const key of expectedRoots) {
        ensure(typeof key === "string", stale);
        address("root", key);
        expected.add(key);
      }
      ensure(
        expected.size === expectedRoots.length &&
          (!removingRoot || expected.has(id)),
        stale,
      );
      ensure(!archiveWriters.has(folder), "已有存档正在上传，稍后重试。");
      archiveWriters.add(folder);
      const known = new Map<string, string>();
      const checkRoots = async () => {
        const entries = await this.list(root);
        ensure(entries.size === expected.size, stale);
        for (const key of expected) {
          const name = key + ".json",
            item = entries.get(name);
          ensure(item, stale);
          const sig = signature(item, root + "/" + name);
          ensure(
            !verifiedRoots.has(key) || verifiedRoots.get(key) === sig,
            stale,
          );
          ensure(!known.has(key) || known.get(key) === sig, stale);
          known.set(key, sig);
        }
        return entries;
      };
      const locate = async () => {
        if (removingRoot) return (await checkRoots()).get(file);
        const item = (await shardEntries(dir)).get(file);
        // A shard can be many pages long. Recheck the small set of roots
        // *after* enumerating it, not just before the slow lookup.
        await checkRoots();
        return item;
      };
      try {
        const first = await locate();
        if (!first) {
          // A previous request may have succeeded without returning its reply.
          // Both listings must succeed; a missing shard is never an empty one.
          ensure(!removingRoot && !(await locate()), stale);
          return;
        }
        const sig = signature(first, full);
        const same = async () => {
          const entry = await locate();
          ensure(entry && signature(entry, full) === sig, stale);
          return entry;
        };
        await verified(first, full, id);
        await verified(await same(), full, id);
        await same();
        const r = await this.api(
          "filemanager",
          { opera: "delete" },
          { async: "0", filelist: JSON.stringify([full]) },
        );
        ensure(confirmedDelete(r, full), "网盘未确认存档清理，请重新检查。");
        if (removingRoot) expected.delete(id);
        ensure(!(await locate()), "存档对象仍可见，请重新检查。");
      } finally {
        archiveGeneration++;
        rootCount = undefined;
        cache.clear();
        archiveWriters.delete(folder);
      }
    };
    let incomplete = false;
    return {
      incomplete: () => incomplete,
      available: () => this.available(),
      ...(write ? { retire } : {}),
      roots: async () => {
        ensure(
          !write || !archiveWriters.has(folder),
          "已有存档正在上传，稍后重试。",
        );
        rootCount = undefined;
        cache.delete(root);
        // A failed scan must not leave the previous scan's "complete" state.
        incomplete = true;
        let skipped = false;
        const list = await this.list(
          root,
          true,
          write
            ? undefined
            : () => {
                skipped = true;
              },
        );
        const ids: string[] = [];
        for (const [file, item] of list) {
          try {
            ensure(rootName.test(file), "电脑存档清单目录异常。");
            info(item, root + "/" + file);
          } catch (error) {
            if (write || !(error instanceof Failure)) throw error;
            // A foreign or damaged entry must not hide intact recovery points.
            skipped = true;
            continue;
          }
          ids.push(file.slice(0, -5));
        }
        if (ids.length) cache.set(root, list);
        incomplete = skipped;
        return ids;
      },
      get: async (kind, id) => {
        const { dir, file, full } = address(kind, id);
        const item =
          cache.get(dir)?.get(file) ??
          (await (write ? this.list(dir) : scan(dir))).get(file);
        if (!write || kind !== "root" || !item) return verified(item, full, id);
        const sig = signature(item, full);
        const data = await verified(item, full, id);
        ensure(
          !verifiedRoots.has(id) || verifiedRoots.get(id) === sig,
          staleRoots,
        );
        verifiedRoots.set(id, sig);
        return data;
      },
      put: async (kind, id, data, expectedRoots) => {
        ensure(write, "只读模式不能写入电脑存档。");
        const addr = address(kind, id);
        const { dirs, dir, file, full } = addr;
        const expected = expectedRoots && [...expectedRoots];
        ensure(
          data.byteLength > 0 && data.byteLength <= MAX,
          "电脑存档对象大小不符。",
        );
        const bytes = data.slice(0);
        ensure((await digest(bytes)) === id, "电脑存档对象摘要不符。");
        ensure(!archiveWriters.has(folder), "已有存档正在上传，稍后重试。");
        archiveWriters.add(folder);
        try {
          if (
            rootCount === undefined ||
            generation !== archiveGeneration ||
            kind === "root"
          ) {
            if (generation !== archiveGeneration) sinceQuota = quotaInterval;
            rootCount = await scanArchive();
            generation = archiveGeneration;
            // Never publish a manifest if a previously acknowledged block
            // disappeared or was replaced while uploading the rest of it.
            for (const [key, receipt] of acknowledged) {
              const addr = address("block", key);
              const entry = await lookup(addr);
              ensure(
                entry?.isdir === 0 &&
                  info(entry, addr.full) === receipt.number &&
                  entry.size === receipt.size,
                "已核验的电脑存档对象发生变化，请重新检查。",
              );
            }
          }
          if (expected)
            ensure(
              kind === "root" &&
                expected.length === rootCount &&
                new Set(expected).size === expected.length &&
                expected.every(
                  (key) =>
                    typeof key === "string" &&
                    cache.get(root)?.has(key + ".json"),
                ),
              staleRoots,
            );
          const prior = await lookup(addr);
          if (prior) {
            await verified(prior, full, id);
            remember(kind, id, prior);
            return false;
          }
          ensure(
            rootCount <= ARCHIVE_ROOT_LIMIT,
            "有待核验的第 11 个恢复点，请先完成历史清理。",
          );
          await checkCapacity(bytes.byteLength, kind === "root");
          await checkCurrentRoots();
          generation = ++archiveGeneration;
          const creatingDir = !cache.has(dir);
          const entries = await prepare(dirs);
          if (creatingDir) await checkCurrentRoots();
          // Never replace. A concurrent writer can win after the listing.
          let added = true;
          let reply: Record<string, unknown> | undefined;
          // A lost precreate/create response can still mean bytes were
          // written. Reserve first; only a definite collision refunds it.
          remaining = remaining! - bytes.byteLength;
          sinceQuota += bytes.byteLength;
          try {
            reply = await this.upload(
              full,
              bytes,
              undefined,
              kind === "root" ? checkCurrentRoots : undefined,
            );
          } catch (error) {
            if (!(error instanceof ApiError && error.code === -8)) throw error;
            added = false;
            remaining += bytes.byteLength;
            sinceQuota = quotaInterval;
          }
          // A full create reply can identify the object directly. It is not
          // evidence of success until filemetas and the downloaded bytes agree.
          const created = reply && entry(reply);
          if (created?.path === full && created.isdir === 0) {
            await verified(created, full, id);
            entries.set(file, created);
            remember(kind, id, created);
          } else {
            const refreshed = await scan(dir);
            const item = refreshed.get(file);
            ensure(item, "未找到刚上传的电脑存档对象。");
            await verified(item, full, id);
            remember(kind, id, item);
            // A minimal reply requires a fresh listing, not a scan of all
            // shards if it only adds the expected file.
            if (
              !added ||
              refreshed.size !== entries.size + 1 ||
              [...entries].some(([key, old]) => {
                const current = refreshed.get(key);
                return (
                  current?.isdir !== 0 ||
                  old.isdir !== 0 ||
                  current.fs_id !== old.fs_id ||
                  current.size !== old.size
                );
              })
            )
              rootCount = undefined;
          }
          return added;
        } catch (error) {
          // A lost commit response or failed readback means the remote
          // directory and quota must be checked again before writing.
          rootCount = undefined;
          sinceQuota = quotaInterval;
          cache.clear();
          throw error;
        } finally {
          // A manifest ends this upload. Never carry a previous batch's
          // budget into another save, even if the same store is reused.
          if (kind === "root") {
            rootCount = undefined;
            remaining = undefined;
          }
          archiveWriters.delete(folder);
        }
      },
    };
  }
  async channel(id: string, create = false) {
    const name = await this.identity(id);
    const dir = this.dir(id),
      files = this.vaults + "/" + id + "/files",
      receipts = dir + "/pruned-v1",
      log = dir + "/manifests/incremental-v1";
    if (create) {
      ensure(id === this.id);
      for (const path of [files, dir + "/manifests", log])
        await this.mkdir(path);
    }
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
    const made = new Set<string>();
    const locate = async (full: string) => {
      const slash = full.lastIndexOf("/");
      const item = (await this.list(full.slice(0, slash), true)).get(
        full.slice(slash + 1),
      );
      if (item) info(item, full);
      return item;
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
      remember: async (items: [string, string][]) => {
        ensure(items.length > 0 && items.length <= 20);
        const bytes = utf8(JSON.stringify({ v: 1, vault: id, items })).buffer;
        const key = await digest(bytes),
          path = receipts + "/" + record(key);
        await this.mkdir(receipts);
        if (!(await locate(path))) await this.upload(path, bytes);
        ensure(
          (await digest(await read(path))) === key,
          "清理回执未核实，请重新检查。",
        );
      },
      // Limit lookup to this device's previous upload plan. One LIST per
      // parent, never enumerate other devices' version directories.
      unfinished: async (
        rev: string,
        files: { path: string; size: number; hash: string }[],
      ) => {
        const found: {
          path: string;
          size: number;
          hash: string;
          number: number;
        }[] = [];
        const dirs = new Map<string, Map<string, Entry>>();
        for (const f of files) {
          const full = object(rev, f.path),
            slash = full.lastIndexOf("/"),
            dir = full.slice(0, slash);
          let entries = dirs.get(dir);
          if (!entries) {
            entries = await this.list(dir, true);
            dirs.set(dir, entries);
          }
          const item = entries.get(full.slice(slash + 1));
          if (item?.isdir === 0 && item.size === f.size)
            found.push({ ...f, number: info(item, full) });
        }
        return found;
      },
      inspectOld: async (
        rev: string,
        path: string,
        hash: string,
        size: number,
        expectedNumber?: number,
      ): Promise<number | null | "changed"> => {
        const full = object(rev, path);
        const item = await locate(full);
        if (!item) return null;
        ensure(item.isdir === 0);
        const number = info(item, full);
        // A verified mismatch is neither a missing object nor a transport
        // failure. Never downgrade a failed lookup or partial read to either.
        if (
          (expectedNumber !== undefined && number !== expectedNumber) ||
          item.size !== size ||
          (await digest(await this.download(item, full))) !== hash
        )
          return "changed";
        return number;
      },
      removeOld: async (
        rev: string,
        path: string,
        expected: number,
        guard: () => void,
        beforeDelete: () => Promise<void>,
        body: { size: number; hash: string },
        checkIndex: () => Promise<void>,
      ) => {
        const full = object(rev, path);
        // The API deletes by path, not by fs_id. Do not carry an old
        // lookup across a slow local read or an index refresh.
        const sameObject = async () => {
          const item = await locate(full);
          ensure(
            item?.isdir === 0 &&
              info(item, full) === expected &&
              item.size === body.size,
            "旧文件已变化，未清理。",
          );
          return item;
        };
        await beforeDelete();
        const item = await sameObject();
        ensure(
          (await digest(await this.download(item, full))) === body.hash,
          "旧文件已变化，未清理。",
        );
        await checkIndex();
        await sameObject();
        guard();
        const r = await this.api(
          "filemanager",
          { opera: "delete" },
          { async: "0", filelist: JSON.stringify([full]) },
        );
        ensure(confirmedDelete(r, full), "网盘未确认清理，请重新检查。");
        ensure(!(await locate(full)), "文件仍可见，停止清理并请稍后复查。");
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
      commit: async (bytes: ArrayBuffer) => {
        const hash = await digest(bytes),
          path = log + "/" + record(hash);
        await this.upload(path, bytes);
        ensure(
          (await digest(await read(path))) === hash,
          "远程版本索引回读失败。",
        );
        return hash;
      },
      fetch: async (rev: string, path: string) => read(object(rev, path)),
      send: async (
        rev: string,
        path: string,
        data: ArrayBuffer,
        resume = false,
      ) => {
        const full = object(rev, path);
        let parent = files;
        for (const segment of [rev, ...path.split("/").slice(0, -1)]) {
          parent += "/" + segment;
          if (!made.has(parent)) {
            if (!resume) await this.mkdir(parent, true);
            else {
              // A lost create reply may have left any prefix in place.
              // Probe only this batch, never enumerate the whole files tree.
              try {
                await this.list(parent);
              } catch (e) {
                if (!(e instanceof ApiError && e.code === -9)) throw e;
                await this.mkdir(parent, true);
              }
            }
            made.add(parent);
          }
        }
        const prior = resume ? await locate(full) : undefined;
        if (!prior) await this.upload(full, data);
        const stored = prior
          ? await this.download(prior, full)
          : await read(full);
        ensure(
          stored.byteLength === data.byteLength &&
            (await digest(stored)) === (await digest(data)),
          "原文件上传回读不一致。",
        );
      },
    };
  }
}
