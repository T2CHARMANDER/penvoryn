import type { Vault } from "obsidian";
import { MAX, ensure, digest, utf8, type Report } from "../core";
import {
  archiveSelection,
  archiveSummary,
  restoreArchive,
  type ArchiveStore,
} from "../archive";

import { desktopStream } from "./desktop-stream";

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
