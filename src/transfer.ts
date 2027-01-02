import type { TFile } from "obsidian";
import { replacementGuard } from "./catalog";
import { ensure, type Report, yieldToHost } from "./core";
import {
  type LocalState,
  type Stats,
  type Task,
  type Origin,
  emptyStats,
  hashText,
  uint,
} from "./state";
import { archivePath } from "./archive";
import { inventory, exclusions, inConfigDir } from "./obsidian/vault-preview";
import { type Base, type Intent, type Ledger } from "./ledger";
import { type Input, Local, Changed } from "./local";
import {
  compute,
  uploadFiles,
  receive,
  verifyAll,
  ReadBatch,
  type DraftSlices,
} from "./blocks";
import {
  Cache,
  type Store,
  type Version,
  type Mutation,
  type Guard,
  type Index,
  publish,
  consistent,
} from "./protocol";

export type Action =
  | "upload"
  | "download"
  | "equal"
  | "confirm"
  | "defer"
  | "skip"
  | "exclude"
  | "conflict"
  | "held"
  | "check"
  | "deleteLocal"
  | "deleteRemote"
  | "mkdir"
  | "folder";
export type Row = {
  path: string;
  kind: Action;
  input?: Input;
  heads: Version[];
  base?: Base;
  detail?: string;
  unstable?: true;
  warning?: string;
  move?: string;
};
export type Plan = {
  state: LocalState;
  generation: string;
  task: Task;
  index: Index;
  local: Local;
  rows: Row[];
  stats: Stats;
  signature: string;
  notesOnly: boolean;
  excluded: number;
  review: number;
};
export type Decision = "local" | "remote" | "remove";
export type Choice = { decision: Decision; version?: string };
export function decide(
  task: Task,
  hash: string | undefined,
  h: Version[],
  b: Base | undefined,
  intent: Intent | undefined,
  confirmNew: boolean,
): Action {
  if (h.length > 1) return "conflict";
  const current = h[0];
  if (!current) {
    if (b) return "check";
    if (!hash) return "skip";
    return task === "download" ? "skip" : confirmNew ? "confirm" : "upload";
  }
  const remote = current.content?.hash ?? null;
  if (intent?.again && hash) return "conflict";
  if (hash && hash === remote) return "equal";
  if (b && b.version === current.version && b.hash !== remote) return "check";
  if (remote === null) {
    if (!hash) return b && b.hash !== null && !intent ? "skip" : "equal";
    if (!b || hash !== b.hash || !current.parents.includes(b.version))
      return "conflict";
    return task === "sync" ? "deleteLocal" : "skip";
  }
  if (!hash) {
    if (!b || b.hash === null) return task === "upload" ? "skip" : "download";
    if (intent && b.version !== current.version) return "conflict";
    if (task !== "sync") return "skip";
    return intent && intent.version === b.version && !intent.again
      ? "deleteRemote"
      : "check";
  }
  if (!b || b.hash === null) return "conflict";
  if (b.version === current.version)
    return task === "download" ? "skip" : "upload";
  if (hash === b.hash) return task === "upload" ? "skip" : "download";
  return "conflict";
}
export function accounting(rows: Row[], excluded = 0, preview = false) {
  const a = emptyStats();
  a.excluded = excluded;
  for (const r of rows)
    switch (r.kind) {
      case "download":
      case "mkdir":
        if (preview) a.down++;
        break;
      case "upload":
      case "folder":
        if (preview) a.up++;
        break;
      case "deleteRemote":
      case "deleteLocal":
        if (preview) a.removed++;
        break;
      case "equal":
        a.unchanged++;
        break;
      case "exclude":
        a.excluded++;
        break;
      case "defer":
        a.deferred++;
        break;
      case "skip":
        a.skipped++;
        break;
      default:
        a.pending++;
    }
  return a;
}
export function allowed(s: LocalState, task: Task) {
  return (s.mode === "sync") === (task === "sync");
}
function allowedFile(s: LocalState, path: string, task: Task) {
  return (
    /\.md$/i.test(path) || (task === "download" ? s.receiveFiles : s.sendFiles)
  );
}
export function uploadEvent(
  s: LocalState,
  path: string,
  dir: string,
  folder: boolean,
) {
  return (
    archivePath(path) &&
    !inConfigDir(path, dir) &&
    (folder || allowedFile(s, path, "upload")) &&
    !exclusions(s.exclude).matches(path)
  );
}
export function fileScope(s: LocalState, path: string) {
  return (
    archivePath(path) &&
    !exclusions(s.exclude).matches(path) &&
    (/\.md$/i.test(path) || (s.sendFiles && s.receiveFiles))
  );
}
function preventCollisions(paths: Iterable<string>) {
  const seen = new Map<string, string>();
  const bad = new Set<string>();
  for (const path of paths) {
    const components = path.split("/");
    let p = "";
    for (let i = 0; i < components.length; i++) {
      p += (i ? "/" : "") + components[i];
      const key = p.normalize("NFC").toLowerCase().normalize("NFC");
      const value = i === components.length - 1 ? p : p + "/";
      if (seen.has(key) && seen.get(key) !== value) bad.add(key);
      seen.set(key, value);
    }
  }
  return (path: string) => {
    let prefix = "";
    for (const part of path.split("/")) {
      prefix += (prefix ? "/" : "") + part;
      if (bad.has(prefix.normalize("NFC").toLowerCase().normalize("NFC")))
        return true;
    }
    return false;
  };
}
export class Fingerprints {
  private cursor = 0;
  // Spend a bounded part of an edit-triggered pass auditing older hashes.
  // File events and changed remote heads always bypass this budget.
  audit(count: number) {
    const start = this.cursor % Math.max(1, count);
    const width = Math.min(256, Math.ceil(count / 16));
    this.cursor = start + width;
    return (offset: number) => (offset + count - start) % count < width;
  }
  private table = new WeakMap<
    TFile,
    { time: number; size: number; hash: string; path: string; since: number }
  >();
  private seq = 0;
  invalidate(file?: TFile) {
    this.seq++;
    if (file) this.table.delete(file);
    else this.table = new WeakMap();
  }
  async hash(input: Input, base?: Base, audit = true) {
    const item = this.table.get(input.file),
      seq = this.seq;
    if (
      item &&
      item.hash === base?.hash &&
      item.path === input.path &&
      item.size === input.size &&
      item.time === input.time &&
      Date.now() >= item.since &&
      (!audit || Date.now() < item.since + 15 * 60000)
    )
      return item.hash;
    const hash = await compute(input);
    if (seq === this.seq)
      this.table.set(input.file, {
        path: input.path,
        hash,
        time: input.time,
        size: input.size,
        since: Date.now(),
      });
    return hash;
  }
}

export async function scan(
  local: Local,
  state: LocalState,
  task: Task,
  index: Index,
  ledger: Ledger,
  deletes: Map<string, Intent>,
  notesOnly = false,
  cache?: Fingerprints,
) {
  ensure(
    allowed(state, task) &&
      state.id === index.vault &&
      !state.old &&
      !index.staged,
  );
  const v = local.vault,
    scope = exclusions(state.exclude);
  local.guard();
  const { accepted, summary, isConfig } = inventory(v),
    files = new Map(accepted.map((f) => [f.path, f]));
  const dirs = new Set(
    (v.getAllFolders?.(false) ?? [])
      .filter((f) => f.children.length === 0 && archivePath(f.path))
      .map((f) => f.path),
  );
  const paths = new Set([
    ...files.keys(),
    ...index.heads.keys(),
    ...ledger.base.keys(),
    ...dirs,
  ]);
  const ambiguous = preventCollisions(
    [...paths].filter(
      (path) => !dirs.has(path) && !index.heads.get(path)?.[0]?.directory,
    ),
  );
  const rows: Row[] = [];
  const audit = task === "upload" ? cache?.audit(paths.size) : undefined;
  for (const path of [...paths].sort()) {
    if (rows.length % 256 === 0) {
      local.report("核对文件 " + rows.length + " / " + paths.size);
      if (rows.length && rows.length % 512 === 0) await yieldToHost();
      local.guard();
    }
    const file = files.get(path),
      heads = index.heads.get(path) ?? [],
      head = heads[0],
      base = ledger.base.get(path);
    const row: Row = { path, heads, base, kind: "skip" };
    rows.push(row);
    if (!archivePath(path) || scope.matches(path) || isConfig(path)) {
      row.kind = "exclude";
      continue;
    }
    if (
      ambiguous(path) ||
      heads.some((x) => !!x.directory !== !!head?.directory)
    ) {
      row.kind = "check";
      row.detail = "路径大小写或类型冲突";
      continue;
    }
    if (head?.directory || dirs.has(path)) {
      const folder = v.getFolderByPath(path);
      if (file || (head && !head.directory) || heads.length > 1) {
        row.kind = "check";
        continue;
      }
      if (notesOnly) {
        row.kind = "defer";
        continue;
      }
      row.kind = head
        ? folder
          ? "equal"
          : task === "upload"
            ? "skip"
            : "mkdir"
        : task === "download"
          ? "skip"
          : state.confirmNew
            ? "confirm"
            : "folder";
      continue;
    }
    const note = /\.md$/i.test(path);
    if (!note) {
      if (!state.receiveFiles && !state.sendFiles) {
        row.kind = "exclude";
        continue;
      }
      if (notesOnly) {
        row.kind = "defer";
        row.detail = "当前网络仅传笔记";
        continue;
      }
    }
    if (
      (file && !local.supports(file.stat.size)) ||
      heads.some((x) => x.content && !local.supports(x.content.size))
    ) {
      row.kind = "defer";
      row.detail = file
        ? "本机无法完整核验，请用桌面端"
        : "本机暂不支持，云端保留";
      continue;
    }
    if (file) {
      try {
        const input = await local.checkedInput(file);
        // Metadata is not evidence for a destructive operation. Only reuse
        // the digest of the same, already verified, still-current version.
        const trusted =
          base &&
          heads.length === 1 &&
          head?.version === base.version &&
          base.hash === head.content?.hash &&
          !deletes.has(path) &&
          !ledger.held.has(path) &&
          !state.returning;
        input.hash =
          cache && file.stat.size !== 0
            ? await cache.hash(
                input,
                trusted ? base : undefined,
                audit?.(rows.length - 1),
              )
            : await compute(input);
        row.input = input;
      } catch (e) {
        if (e instanceof Changed) {
          local.guard();
          row.unstable = true;
          row.kind = "check";
          row.detail = "文件正在变化或长度不符，请稍后重试";
          continue;
        }
        throw e;
      }
    }
    if (
      ledger.held.has(path) ||
      (state.returning &&
        row.input &&
        head &&
        (heads.length !== 1 || row.input.hash !== head.content?.hash))
    ) {
      row.kind = "held";
      continue;
    }
    const event = deletes.get(path);
    const intent = event?.generation === state.generation ? event : undefined;
    row.kind = decide(
      task,
      row.input?.hash,
      heads,
      base,
      intent,
      state.confirmNew,
    );
    if (
      (row.kind === "upload" && row.input?.size === 0 && head?.content?.size) ||
      (row.kind === "download" && row.input?.size && head?.content?.size === 0)
    ) {
      row.kind = "conflict";
      row.warning =
        row.input?.size === 0
          ? "本机变为空文件，请核对后选择版本"
          : "云端变为空文件，请核对后选择版本";
    }
    if (row.kind === "deleteRemote") row.move = intent?.to;
    if (
      row.kind === "deleteLocal" &&
      head &&
      (ledger.ignored.has(head.version) || !state.ready)
    ) {
      row.kind = "conflict";
      // A tombstone observed across a scope or mode transition is not a fresh delete.
    }
    if (
      (["upload", "confirm"].includes(row.kind) &&
        !allowedFile(state, path, "upload")) ||
      (row.kind === "download" && !allowedFile(state, path, "download")) ||
      (["deleteLocal", "deleteRemote"].includes(row.kind) &&
        !fileScope(state, path)) ||
      (row.kind === "equal" &&
        !note &&
        !(state.sendFiles && state.receiveFiles) &&
        !allowedFile(state, path, task))
    ) {
      row.kind = "exclude";
      continue;
    }
    if (!file && row.kind === "download" && v.getFolderByPath(path)) {
      row.kind = "check";
      row.detail = "同名目录已存在";
    }
  }
  const byPath = new Map(rows.map((r) => [r.path, r]));
  const lost = rows.filter(
    (r) =>
      r.kind === "deleteLocal" ||
      r.kind === "deleteRemote" ||
      (r.kind === "check" && !files.has(r.path) && !r.input && r.base?.hash),
  );
  const suspect =
    summary.review > 0 ||
    lost.length >= 10 ||
    (lost.length >= 3 && lost.length * 4 >= ledger.base.size);
  for (const row of lost) {
    if (suspect) {
      row.kind = "check";
      row.detail = "大批缺失或清单异常，已拦截删除";
      continue;
    }
    if (row.move) {
      const destination = byPath.get(row.move);
      if (
        !destination ||
        !["equal", "upload"].includes(destination.kind) ||
        destination.input?.hash !== row.base?.hash
      ) {
        row.kind = "check";
        row.detail = "移动目标尚未确认，已保留原路径";
      }
    }
  }
  local.guard();
  const signature = hashText(
    JSON.stringify([
      state.id,
      state.generation,
      index.tips,
      task,
      notesOnly,
      summary.review,
      rows.map((r) => [
        r.path,
        r.kind,
        r.input?.hash,
        r.heads.map((x) => x.version),
        r.base?.version,
        r.move,
      ]),
    ]),
  );
  const stats = accounting(rows, summary.excluded, true);
  stats.pending += summary.review;
  return {
    state,
    generation: state.generation,
    task,
    index,
    local,
    rows,
    stats,
    signature,
    notesOnly,
    excluded: summary.excluded,
    review: summary.review,
  };
}

export type Actions = {
  origin: Origin;
  choices?: Map<string, Choice>;
  acceptNew?: boolean;
  verify: () => Promise<void>;
  remember: Guard["remember"];
  retry?: Guard["retry"];
  drafts?: DraftSlices;
  session?: import("./upload").UploadSession;
  receipt?: ReadonlyMap<string, Mutation>;
  commit: () => Promise<void>;
  report: Report;
  cache?: Cache;
  progress?: (stats: Stats) => void;
};
// The review UI and the final re-scan must agree, including per-direction
// attachment rules. A warning needs an explicit choice; a blocker never does.
export function cloudOnly(r: Row) {
  return (
    r.kind === "skip" &&
    !r.input &&
    r.heads.length === 1 &&
    !!r.heads[0]?.content &&
    !r.heads[0].directory
  );
}
export function canChoose(plan: Plan, r: Row, c: Choice): boolean {
  const { state: s, task } = plan;
  if (
    r.detail ||
    !["conflict", "held", "skip", "check", "confirm"].includes(r.kind) ||
    r.heads.some((v) => v.directory) ||
    (plan.notesOnly && !/\.md$/i.test(r.path))
  )
    return false;
  const h = r.heads[0];
  if (c.decision === "remove")
    return !!(
      task === "upload" &&
      cloudOnly(r) &&
      h?.content &&
      r.base?.version === h.version &&
      r.base.hash === h.content.hash &&
      allowedFile(s, r.path, "upload")
    );
  if (c.decision === "local")
    return (
      task !== "download" &&
      r.kind !== "skip" &&
      (r.input
        ? allowedFile(s, r.path, "upload")
        : r.kind === "confirm" && !h && !plan.notesOnly)
    );
  if (
    c.decision !== "remote" ||
    task === "upload" ||
    !allowedFile(s, r.path, "download")
  )
    return false;
  const version = r.heads.find((v) => v.version === c.version);
  if (!version) return false;
  if (!version.content)
    return (
      task === "sync" &&
      !!r.input &&
      r.kind === "conflict" &&
      fileScope(s, r.path)
    );
  return (
    r.kind !== "skip" ||
    (task === "download" && !r.input && r.heads.length === 1)
  );
}
function classify(plan: Plan, a: Actions) {
  const { state: s, task } = plan;
  ensure(
    s.ready &&
      !s.old &&
      !s.pause &&
      !s.review &&
      s.generation === plan.generation &&
      allowed(s, task),
    "请先核对本机范围及差异。",
  );
  ensure(
    a.origin !== "automatic" ||
      (task !== "download" && !a.acceptNew && !a.choices?.size),
  );
  if (a.choices?.size) {
    ensure(
      !a.acceptNew &&
        plan.rows.filter((r) => a.choices!.has(r.path)).length ===
          a.choices.size,
      "待处理项目已变化，请重新检查。",
    );
  }
  return plan.rows.map((r) => {
    const c = a.choices?.get(r.path);
    const row = { ...r, choice: c };
    if (!c) {
      if (
        a.choices?.size &&
        [
          "upload",
          "folder",
          "download",
          "mkdir",
          "deleteLocal",
          "deleteRemote",
        ].includes(r.kind)
      )
        row.kind = "skip";
      if (r.kind === "confirm" && a.acceptNew)
        row.kind = r.input ? "upload" : "folder";
      return row;
    }
    ensure(
      a.origin === "manual" && canChoose(plan, r, c),
      "此操作不符合当前范围或保护规则，请重新核对。",
    );
    if (c.decision === "remove") row.kind = "deleteRemote";
    else if (c.decision === "local") row.kind = r.input ? "upload" : "folder";
    else
      row.kind = r.heads.find((v) => v.version === c.version)!.content
        ? "download"
        : "deleteLocal";
    return row;
  });
}
// A normal transfer is not a space audit. Check every branch the chosen
// operation would supersede, including packed slices and conflict parents.
// The provider lists only the affected directories, never a filtered
// inventory for retention. Deletes still require a complete body read.
async function checkPredecessors(store: Store, rows: Row[], ledger: Ledger) {
  const bounds = new Map<string, number>();
  for (const row of rows)
    for (const head of row.heads)
      for (const [id, start, length] of head.content?.parts ?? [])
        bounds.set(id, Math.max(bounds.get(id) ?? 0, start + length));
  if (bounds.size) {
    const sizes = await store.list("objects", new Set(bounds.keys()));
    for (const [id, end] of bounds) {
      const size = sizes.get(id);
      ensure(uint(size) && size >= end, "云端原版本不完整，已阻止替换。");
    }
  }
  if (ledger.checkpoints.size) {
    const known = await store.list("checkpoint");
    for (const id of ledger.checkpoints)
      ensure(known.has(id), "缺少已确认恢复点，已阻止提交。");
  }
}

export async function execute(
  plan: Plan,
  store: Store,
  ledger: Ledger,
  a: Actions,
) {
  const { local, index, state: s } = plan;
  ensure(store.id === s.id);
  const rows = classify(plan, a);
  const stats = accounting(rows, plan.excluded);
  stats.pending += plan.review;
  a.progress?.(stats);
  let active = index;
  const pending = new Set<string>();
  const settled = new Set<string>();
  const remembered = (r: Row, v: Version) => {
    ledger.base.set(r.path, {
      hash: v.content?.hash ?? null,
      version: v.version,
    });
    ledger.held.delete(r.path);
    settled.add(r.path);
  };
  const updates = rows.filter((r) =>
    ["upload", "folder", "deleteRemote"].includes(r.kind),
  );
  const incoming = rows.filter(
    (r) =>
      r.kind === "download" || r.kind === "deleteLocal" || r.kind === "mkdir",
  );
  const check = async () => {
    await a.verify();
    local.guard();
    await consistent(store, active);
  };
  a.report("核对云端版本");
  await check();
  const outgoing = updates.concat(
    incoming.filter(
      (r) => plan.task === "sync" && r.choice && r.heads.length > 1,
    ),
  );
  if (outgoing.length) {
    a.report("核对待更新的云端版本");
    await checkPredecessors(store, outgoing, ledger);
    await a.verify();
    local.guard();
  }
  if (plan.task !== "upload" && local.stream) {
    await local.reconcileStages(
      (function* () {
        for (const r of rows)
          if (
            r.kind === "equal" &&
            r.input?.hash &&
            r.input.hash === r.heads[0]?.content?.hash
          )
            yield { path: r.path, hash: r.input.hash, size: r.input.size };
      })(),
    );
  }
  for (const r of rows)
    if (r.kind === "equal") {
      const head = r.heads[0]!;
      if (head.content && r.input && head.content.hash === r.input.hash)
        remembered(r, head);
      else if (!head.content && !r.input) remembered(r, head);
    }
  if (plan.task !== "sync")
    for (const r of rows)
      if (r.kind === "skip" && r.heads[0]?.content === null && r.input)
        ledger.ignored.add(r.heads[0].version);
  ledger.seen = new Set(index.ids);
  // A keep decision applies to a specific remote head, not a future edit.
  const live = new Set<string>();
  for (const list of index.heads.values())
    for (const v of list) if (v.content) live.add(v.version);
  for (const id of ledger.kept) if (!live.has(id)) ledger.kept.delete(id);
  if (updates.length) {
    a.session?.begin(updates.length);
    const candidates: typeof updates = [];
    const dataCache = new ReadBatch(
      updates
        .filter((r) => r.kind === "deleteRemote")
        .map((r) => r.heads[0]?.content),
    );
    for (const r of updates) {
      if (r.kind === "deleteRemote") {
        a.report("核对移除前的版本");
        const old = r.heads[0]?.content;
        ensure(old && r.heads.length === 1);
        await verifyAll(store, old, dataCache);
      }
      if (r.kind === "deleteRemote") await local.matches(r.path);
      candidates.push(r);
    }
    const replacements = replacementGuard(store, index, local.limits, ledger);
    const newFiles = await uploadFiles(
      store,
      candidates.flatMap((r) => (r.input ? [r.input] : [])),
      a.report,
      index,
      a.drafts?.forScope(store, s.generation),
      a.receipt,
      replacements,
      a.drafts,
      a.session,
    );
    // A batch can change while its last block is in flight. Reject obvious
    // stale inputs before creating a journal page. The full byte comparison
    // and remote check in the publication guard are still mandatory.
    await a.verify();
    local.guard();
    for (const r of candidates) r.input?.valid();
    const changes: Mutation[] = candidates.map((r) => ({
      path: r.path,
      parents: r.heads.map((v) => v.version),
      directory: r.kind === "folder" ? true : undefined,
      content:
        r.kind === "deleteRemote"
          ? null
          : r.kind === "folder"
            ? { hash: hashText(""), size: 0, parts: [] }
            : newFiles.get(r.path)!,
    }));
    const guard = {
      remember: a.remember,
      drafts: a.drafts?.abandoned(),
      retry: a.retry,
      check: async () => {
        await replacements.check(newFiles.values());
        for (const r of candidates) {
          if (r.kind === "folder")
            ensure(local.vault.getFolderByPath(r.path), "空目录已变化。");
          else await local.matches(r.path, r.input);
        }
        await check();
      },
    };
    a.report("提交并核验云端版本");
    const { next, id } = await publish(
      store,
      index,
      s.device,
      changes,
      guard,
      a.cache,
    );
    a.drafts?.clear();
    active = next;
    ledger.seen = new Set(next.ids);
    for (const r of candidates) {
      const heads = active.heads.get(r.path)!;
      if (heads.length !== 1 || heads[0]!.commit !== id) {
        pending.add(r.path);
        stats.pending++;
        continue;
      }
      if (r.kind === "folder") {
        stats.up++;
        continue;
      }
      if (r.kind === "deleteRemote") stats.removed++;
      else stats.up++;
      // The bytes uploaded were held by this device even if another edit has
      // already superseded them. Preserve that ancestry, never mark clean.
      remembered(r, heads[0]!);
      try {
        await local.matches(r.path, r.input);
      } catch (e) {
        if (!(e instanceof Changed)) throw e;
        stats.pending++;
        pending.add(r.path);
      }
    }
    await a.commit();
  }

  const dataCache = new ReadBatch(
    incoming.map(
      (r) =>
        (r.heads.find((h) => h.version === r.choice?.version) ?? r.heads[0])
          ?.content,
    ),
  );
  let count = 0;
  // Only create-only writes can share a listing. Overwrites, removals and
  // resolutions always check the latest head immediately before applying.
  let sinceList = 0,
    lastList = 0;
  const beforeCreate = async () => {
    await a.verify();
    local.guard();
    const now = Date.now();
    if (
      !lastList ||
      now < lastList ||
      now - lastList >= 2000 ||
      sinceList >= 32
    ) {
      await check();
      lastList = Date.now();
      sinceList = 0;
    }
    sinceList++;
  };
  for (const r of incoming) {
    const latest = active.heads.get(r.path) ?? [];
    if (
      latest.length !== r.heads.length ||
      latest.some((h, i) => h.version !== r.heads[i]?.version)
    ) {
      stats.pending++;
      continue;
    }
    const selected =
      latest.find((v) => v.version === r.choice?.version) ?? latest[0];
    ensure(selected);
    a.report(selected.content ? "正在下载" : "核对移除前的版本");
    if (r.kind === "mkdir") {
      await beforeCreate();
      await local.parents(r.path + "/child.md");
      stats.down++;
      continue;
    }
    if (!selected.content) {
      const old = r.base && active.versions.get(r.base.version)?.content;
      if (!r.choice) {
        ensure(
          old && r.input && r.input.hash === old.hash,
          "删除依据不完整，已阻止。",
        );
        if (
          active.managed &&
          old.parts.some(([id]) => active.retired?.has(id))
        ) {
          // A returning peer still has the authenticated original. The
          // normal apply path must protect and recheck it before trashing.
          ensure(
            r.base &&
              selected.parents.includes(r.base.version) &&
              r.base.hash === old.hash &&
              r.input.size === old.size,
          );
          await local.matches(r.path, r.input);
        } else await verifyAll(store, old, dataCache);
      }
    }
    try {
      if (selected.content?.hash !== r.input?.hash || !selected.content) {
        await local.apply(
          r.path,
          r.input,
          selected.content,
          selected.content
            ? receive(store, selected.content, dataCache)
            : undefined,
          !r.input && !r.choice && selected.content ? beforeCreate : check,
          selected.version,
          !!r.choice,
        );
        if (!selected.content) stats.removed++;
        else stats.down++;
      } else await local.matches(r.path, r.input);
      if (r.heads.length > 1) {
        // Only a two-way resolution can publish a merge. A download is a
        // local choice only and must not silently choose for other devices.
        if (plan.task === "sync" && r.choice) {
          const file = local.vault.getFileByPath(r.path);
          const expected = file ? await local.checkedInput(file) : undefined;
          if (expected) expected.hash = selected.content!.hash;
          const { next, id } = await publish(
            store,
            active,
            s.device,
            [
              {
                path: r.path,
                parents: r.heads.map((x) => x.version),
                content: selected.content,
              },
            ],
            {
              remember: a.remember,
              retry: a.retry,
              check: async () => {
                await local.matches(r.path, expected);
                await check();
              },
            },
            a.cache,
          );
          active = next;
          ledger.seen = new Set(next.ids);
          const h = next.heads.get(r.path)!;
          if (h.length === 1 && h[0]!.commit === id) remembered(r, h[0]!);
          else stats.pending++;
        } else stats.pending++;
      } else remembered(r, selected);
    } catch (e) {
      if (!(e instanceof Changed)) throw e;
      stats.pending++;
      pending.add(r.path);
    }
    if (++count % 100 === 0) await a.commit();
  }
  if (incoming.length) await check();
  else await a.verify();
  await a.commit();
  const unstable = plan.rows.filter((r) => r.unstable).length;
  return { stats, index: active, pending, settled, unstable };
}
