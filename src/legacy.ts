import { archivePath, legacyArchive } from "./archive";
import { type Drive } from "./baidu/drive";
import {
  ensure,
  json,
  digest,
  MAX,
  isRecord,
  validId,
  type Report,
} from "./core";
import { hashText, isHash, uint } from "./state";
import {
  type Store,
  type Index,
  type Guard,
  openIndex,
  publish,
  type Mutation,
} from "./protocol";
import {
  type Source,
  split,
  uploadFiles,
  verifyAll,
  ReadBatch,
} from "./blocks";
import { inventory } from "./obsidian/vault-preview";
export type OldFile = Source & {
  hash: string;
  revision: string;
  time: number;
  deleted?: boolean;
  directory?: boolean;
  removed?: boolean;
};
export type OldSet = {
  source: "sync" | "archive";
  id: string;
  name: string;
  root?: string;
  heads: Map<string, OldFile[]>;
  history: Map<string, OldFile[]>;
  stamp: string;
};
// Checking membership by content-addressed receipt does not download the
// entire old vault during each new incremental transfer.
export async function newerSource(drive: Drive, migration: Index["migration"]) {
  if (!migration) return false;
  if (migration.source) {
    const c = await drive.channel(migration.source);
    const stamp = hashText(
      JSON.stringify([
        migration.source,
        (await c.list()).sort(),
        [...(await c.removed())].sort(),
      ]),
    );
    if (stamp !== migration.syncStamp) return true;
  }
  if (migration.archive) {
    const roots = await (await drive.archive(migration.archive)).roots();
    const stamp = hashText(
      JSON.stringify([migration.archive, migration.root, roots.sort()]),
    );
    if (stamp !== migration.archiveStamp) return true;
  }
  return false;
}
export async function checkSource(drive: Drive, from: OldSet) {
  let stamp: string;
  if (from.source === "sync") {
    const c = await drive.channel(from.id);
    stamp = hashText(
      JSON.stringify([
        from.id,
        (await c.list()).sort(),
        [...(await c.removed())].sort(),
      ]),
    );
    ensure(c.name === from.name, "旧远程库名称发生变化，请重新核对。");
  } else {
    const roots = await (await drive.archive(from.id)).roots();
    ensure(from.root && roots.includes(from.root));
    stamp = hashText(JSON.stringify([from.id, from.root, roots.sort()]));
  }
  ensure(stamp === from.stamp, "旧数据已经改变，未激活。");
}
export async function oldSync(
  drive: Drive,
  id: string,
  report: Report,
): Promise<OldSet> {
  const channel = await drive.channel(id),
    ids = (await channel.list()).sort();
  const removed = await channel.removed();
  const versions = new Map<
    string,
    Map<string, { file: OldFile; parents: string[] }>
  >();
  for (let start = 0; start < ids.length; start += 2) {
    report("只读核验旧同步清单 " + (start + 1) + " / " + ids.length);
    const batch = await Promise.allSettled(
      ids.slice(start, start + 2).map((rev) => channel.entry(rev)),
    );
    for (const [position, response] of batch.entries()) {
      if (response.status === "rejected") throw response.reason;
      const rev = ids[start + position]!;
      const raw = response.value;
      ensure((await digest(raw)) === rev);
      const m = json(raw);
      ensure(
        isRecord(m) &&
          m.v === 1 &&
          m.vault === id &&
          validId(m.rev) &&
          validId(m.device) &&
          uint(m.time) &&
          Array.isArray(m.changes) &&
          m.changes.length > 0,
      );
      const directory = m.rev;
      for (const c of m.changes) {
        ensure(
          isRecord(c) &&
            typeof c.path === "string" &&
            archivePath(c.path) &&
            uint(c.size) &&
            c.size <= MAX &&
            (isHash(c.hash) || (c.hash === null && !c.size)) &&
            Array.isArray(c.parents) &&
            c.parents.every(isHash),
        );
        const { path, size, hash } = c;
        const map =
          versions.get(path) ??
          new Map<string, { file: OldFile; parents: string[] }>();
        ensure(!map.has(rev));
        const pruned = removed.has(rev + ":" + path);
        const file: OldFile = {
          path,
          size,
          revision: rev,
          time: m.time,
          hash: hash ?? "",
          deleted: hash === null,
          removed: pruned,
          async *read() {
            ensure(!pruned && hash !== null, "此旧版本已移除。");
            const bytes = size
              ? await channel.fetch(directory, path)
              : new ArrayBuffer(0);
            ensure(
              bytes.byteLength === size && (await digest(bytes)) === hash,
              "旧同步正文校验失败。",
            );
            yield* split(bytes);
          },
        };
        map.set(rev, { file, parents: c.parents });
        versions.set(path, map);
      }
    }
  }
  const heads = new Map<string, OldFile[]>(),
    history = new Map<string, OldFile[]>();
  for (const [path, map] of versions) {
    const used = new Set<string>();
    for (const { parents } of map.values())
      for (const p of parents) {
        ensure(map.has(p));
        used.add(p);
      }
    const files = [...map.values()]
      .map((x) => x.file)
      .sort((a, b) => b.time - a.time);
    const live = files.filter((x) => !used.has(x.revision));
    ensure(
      live.length && live.every((x) => !x.removed),
      "旧库缺少有效当前版本。",
    );
    heads.set(path, live);
    history.set(path, files);
  }
  return {
    source: "sync",
    id,
    name: channel.name,
    heads,
    history,
    stamp: hashText(JSON.stringify([id, ids, [...removed].sort()])),
  };
}
export async function oldArchive(
  drive: Drive,
  id: string,
  root: string,
  report: Report,
): Promise<OldSet> {
  const store = await drive.archive(id),
    roots = await store.roots();
  ensure(roots.includes(root));
  const { items, empty } = await legacyArchive(store, id, root, report);
  const files = new Map<string, OldFile[]>();
  for (const item of items)
    files.set(item.path, [{ ...item, revision: root, time: 0 }]);
  for (const path of empty)
    files.set(path, [
      {
        path,
        hash: hashText(""),
        time: 0,
        revision: root,
        directory: true,
        size: 0,
        read: () => split(new ArrayBuffer(0)),
      },
    ]);
  return {
    source: "archive",
    id,
    name: "旧存档 · " + id.slice(0, 8),
    root,
    heads: files,
    history: files,
    stamp: hashText(JSON.stringify([id, root, roots.sort()])),
  };
}
export type Difference =
  "same" | "onlySync" | "onlyArchive" | "different" | "deleted" | "conflict";
export function compare(sync?: OldSet, archive?: OldSet) {
  const rows = new Map<
    string,
    { kind: Difference; sync?: OldFile; archive?: OldFile }
  >();
  const paths = new Set([
    ...(sync?.heads.keys() ?? []),
    ...(archive?.heads.keys() ?? []),
  ]);
  for (const path of [...paths].sort()) {
    const a = sync?.heads.get(path),
      b = archive?.heads.get(path),
      x = a?.[0],
      y = b?.[0];
    const kind: Difference =
      (a?.length ?? 0) > 1
        ? "conflict"
        : x?.deleted
          ? "deleted"
          : x && y
            ? x.hash === y.hash && !!x.directory === !!y.directory
              ? "same"
              : "different"
            : x
              ? "onlySync"
              : "onlyArchive";
    rows.set(path, { kind, sync: x, archive: y });
  }
  return rows;
}

export function selected(
  sync: OldSet | undefined,
  archive: OldSet | undefined,
  choice: ReadonlyMap<string, string>,
  configDir: string,
) {
  ensure(sync || archive);
  const files: OldFile[] = [],
    deleted: string[] = [];
  for (const [path, row] of compare(sync, archive)) {
    let item = row.sync ?? row.archive;
    if (
      row.kind === "different" ||
      row.kind === "conflict" ||
      (row.kind === "deleted" && row.archive)
    ) {
      const pick = choice.get(path);
      ensure(pick, "请选择每个差异或冲突的来源。");
      item = [
        ...(sync?.heads.get(path) ?? []),
        ...(archive?.heads.get(path) ?? []),
      ].find((f) => f.revision === pick);
      ensure(item);
    }
    if (item?.deleted) deleted.push(path);
    else if (item) files.push(item);
  }
  const inv = inventory({
    configDir,
    getFiles: () =>
      files.map((x) => ({
        path: x.directory ? x.path + "/folder-marker" : x.path,
        stat: { size: x.size },
      })),
  });
  ensure(
    inv.accepted.length === files.length && files.length > 0,
    "旧库为空或文件路径冲突，未迁移。",
  );
  return {
    files,
    deleted,
    source: sync?.id,
    archive: archive?.id,
    syncStamp: sync?.stamp,
    archiveStamp: archive?.stamp,
    root: archive?.root,
    stamp: hashText(
      JSON.stringify([
        sync?.stamp,
        archive?.stamp,
        files.map((x) => [x.path, x.revision]),
        deleted,
      ]),
    ),
  };
}
export type Selection = ReturnType<typeof selected>;
export async function migrate(
  store: Store,
  device: string,
  name: string,
  selection: Selection,
  guard: Guard,
  report: Report,
) {
  await guard.check();
  let index: Index;
  if ((await store.list("journal")).size === 0) {
    const contents = await uploadFiles(
      store,
      selection.files.filter((x) => !x.directory),
      report,
    );
    const rows: Mutation[] = selection.files.map((x) => ({
      path: x.path,
      directory: x.directory,
      parents: [],
      content: x.directory
        ? { hash: hashText(""), size: 0, parts: [] }
        : contents.get(x.path)!,
    }));
    for (const path of selection.deleted)
      rows.push({ path, parents: [], content: null, importedDeletion: true });
    await guard.check();
    const { source, archive, root, syncStamp, archiveStamp } = selection;
    index = (
      await publish(
        store,
        undefined,
        device,
        rows,
        guard,
        undefined,
        name,
        Date.now(),
        {
          candidate: selection.stamp,
          source,
          archive,
          root,
          syncStamp,
          archiveStamp,
        },
      )
    ).next;
  } else index = await openIndex(store);
  ensure(
    index.name === name &&
      index.migration?.candidate === selection.stamp &&
      index.ids.size === (index.staged ? 1 : 2) &&
      selection.deleted.every(
        (path) => index.heads.get(path)?.[0]?.importedDeletion,
      ) &&
      index.heads.size === selection.files.length + selection.deleted.length,
    "候选已有其他修改，未激活。",
  );
  const cache = new ReadBatch(
    selection.files.map((f) => index.heads.get(f.path)?.[0]?.content),
  );
  for (const file of selection.files) {
    const list = index.heads.get(file.path),
      v = list?.[0];
    ensure(
      list?.length === 1 &&
        v?.content &&
        v.device === device &&
        !!file.directory === !!v.directory &&
        v.content.hash === file.hash &&
        v.content.size === file.size,
    );
    report("核验候选数据");
    await verifyAll(store, v.content, cache);
  }
  await guard.check();
  return index;
}
