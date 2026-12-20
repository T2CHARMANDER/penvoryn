import type { Vault } from "obsidian";
import { MAX, ensure, digest, utf8, type Report } from "../core";
import {
  archiveFileMax,
  archiveCountMax,
  archivePath,
  archiveSelection,
  archiveSummary,
  ARCHIVE_BUDGET,
  restoreArchive,
  type ArchiveStore,
  type ArchiveSource,
} from "../archive";
import { inventory } from "./vault-preview";
import { desktopStream } from "./desktop-stream";

export function archivePreview(vault: Vault, desktop = false) {
  const limit = ARCHIVE_BUDGET;
  const configDir = vault.configDir;
  const select = () => {
    const all = vault.getFiles();
    const { accepted, summary } = inventory({
      configDir,
      getFiles: () => all,
    });
    return {
      accepted,
      review: summary.review,
      excluded: all.length - accepted.length - summary.review,
      bytes: summary.bytes,
    };
  };
  const initial = select(),
    count = initial.accepted.length;
  const snapshot = new Map(
    initial.accepted.map((f) => [
      f.path,
      { file: f, size: f.stat.size, time: f.stat.mtime },
    ]),
  );
  const oversized = initial.accepted.filter(
    (f) => f.stat.size > archiveFileMax,
  );
  const stream = oversized.length ? desktopStream(vault, desktop) : undefined;
  const omitted = stream ? 0 : oversized.length;
  const details = (stream ? [] : oversized)
    .slice(0, 100)
    .map((f) => ({ path: f.path, bytes: f.stat.size }));
  const sensitive = initial.accepted.filter((f) => !archivePath(f.path)).length;
  const blocked =
    initial.review || sensitive
      ? initial.review +
        sensitive +
        " 项路径不兼容、存在冲突或受保护，本次未上传。"
      : count > archiveCountMax || initial.bytes > limit
        ? "存档清单或文件大小超出可安全表示的范围。"
        : "";
  const message =
    blocked ||
    (omitted
      ? omitted +
        " 项超过 100 MiB，当前环境不支持大文件分块。为防止漏存，本次未上传。" +
        (omitted > details.length ? "仅显示前 100 项。" : "")
      : "");
  const stale = "预检后文件或范围已变化，请重新预检。";
  const source: ArchiveSource = () => {
    ensure(!message && count > 0, message || "没有可存档的文件。");
    ensure(configDir === vault.configDir, stale);
    const check = select();
    ensure(!check.review && check.accepted.length === count, stale);
    return check.accepted.map((file) => {
      const path = file.path,
        stamp = snapshot.get(path);
      ensure(
        stamp &&
          stamp.file === file &&
          file.stat.size === stamp.size &&
          file.stat.mtime === stamp.time,
        stale,
      );

      const valid = () =>
        ensure(
          stamp.file === file &&
            file.path === path &&
            file.stat.size === stamp.size &&
            file.stat.mtime === stamp.time,
          stale,
        );
      valid();
      return {
        path,
        size: stamp.size,
        chunks:
          stream && stamp.size > archiveFileMax
            ? () =>
                stream.read(path, stamp.size, stamp.time, () => {
                  valid();
                  ensure(
                    configDir === vault.configDir &&
                      vault.getFileByPath(path) === file,
                    stale,
                  );
                })
            : undefined,
        read: async () => {
          valid();
          ensure(stamp.size <= archiveFileMax, "大文件必须分块读取。");
          ensure(vault.getFileByPath(path) === file, stale);
          const data = await vault.readBinary(file);
          valid();
          ensure(
            data.byteLength === stamp.size &&
              vault.getFileByPath(path) === file,
            stale,
          );
          return data;
        },
      };
    });
  };
  return {
    excluded: initial.excluded,
    limit,
    details,
    count,
    bytes: initial.bytes,
    blocked: message,
    source,
  };
}

const recoveryPrefix = ".qingzhu-recovered-v1-";
export async function recoveryDirectory(
  rootId: string,
  selection?: ReadonlySet<string>,
  total?: number,
) {
  ensure(/^[a-f0-9]{64}$/.test(rootId));
  const selected = archiveSelection(selection);
  if (!selected || selected.size === total)
    return recoveryPrefix + rootId.slice(0, 24);
  // Different orders of the same selection identify the same destination.
  const key = await digest(
    utf8(JSON.stringify([rootId, [...selected].sort()])).buffer,
  );
  return recoveryPrefix + "part-" + key.slice(0, 24);
}

// An explicit restore has no existing destination, and is permanently excluded
// by inventory(). A failed operation never removes a partially recovered file.
export async function restoreDesktop(
  vault: Vault,
  store: ArchiveStore,
  id: string,
  rootId: string,
  report: Report,
  limit: number,
  selection?: ReadonlySet<string>,
  beforeFirstWrite?: () => void,
  desktop = false,
) {
  const stream = desktopStream(vault, desktop);
  ensure(stream, "当前桌面环境无法安全创建还原文件，未写入。");
  const selected = archiveSelection(selection);
  const root = await archiveSummary(store, id, rootId);
  const dest = await recoveryDirectory(
    rootId,
    selected,
    root.emptyDirs?.length ? undefined : root.count,
  );
  const checkTarget = async () => {
    ensure(
      vault.configDir.replace(/\\/g, "/").split("/")[0]?.toLowerCase() !== dest,
      "与配置目录冲突，未还原。",
    );
    const existing = (await vault.adapter.list("/")).folders.filter((name) =>
      name.toLowerCase().startsWith(recoveryPrefix),
    );
    ensure(
      !existing.some((name) => name.toLowerCase() === dest) &&
        !(await vault.adapter.exists(dest)),
      "该存档的还原目录已存在，本次未写入。请先在文件管理器核对已有目录。",
    );
    ensure(
      existing.length < 10,
      "本库已有 10 个还原目录，请先在文件管理器核对并移出旧目录。",
    );
  };
  await checkTarget();
  const folders = new Set<string>();
  const create = async (path: string) => {
    if (folders.has(path)) return;
    if (path === dest) await checkTarget();
    ensure(!(await vault.adapter.exists(path)), "还原目录被占用，已停止。");
    report("");
    if (path === dest) beforeFirstWrite?.();
    await stream.mkdir(path, report);
    folders.add(path);
  };
  const createParents = async (parts: string[]) => {
    let parent = dest;
    await create(parent);
    for (const part of parts) {
      parent += "/" + part;
      await create(parent);
    }
  };
  const prepare = async (name: string) => {
    const path = dest + "/" + name;
    ensure(path.length <= 1024, "还原路径过长。");
    await createParents(name.split("/").slice(0, -1));
    await stream.checkParent(path);
    ensure(!(await vault.adapter.exists(path)), "目标已存在，未覆盖。");
    return path;
  };
  await restoreArchive(
    store,
    id,
    rootId,
    async (name, data) => {
      const path = await prepare(name);
      report("");
      // Empty files have no chunks but still need exclusive creation.
      async function* chunks() {
        for (let i = 0; i < data.byteLength; i += MAX)
          yield data.byteLength <= MAX ? data : data.slice(i, i + MAX);
      }
      return stream.write(
        path,
        chunks(),
        data.byteLength,
        await digest(data),
        report,
      );
    },
    report,
    limit,
    selected,
    async (name, chunks, size, hash) => {
      const path = await prepare(name);
      await stream.write(path, chunks, size, hash, report);
    },
  );
  if (!selected) {
    for (const dir of root.emptyDirs ?? []) await createParents(dir.split("/"));
  }
  return dest;
}
