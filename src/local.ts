import type { TFile, Vault, App } from "obsidian";
import { compute, split, collect, type Source } from "./blocks";
import {
  ensure,
  Failure,
  digest,
  utf8,
  type Report,
  json,
  isRecord,
} from "./core";
import {
  archive,
  memoryLimit,
  largeProtection,
  entries,
  staging,
  pinHistory,
  root,
  validPath,
  type Policy,
  retryHistory,
  protectedStage,
} from "./history";
import { desktopStream } from "./obsidian/desktop-stream";
import { inventory } from "./obsidian/vault-preview";
import { archivePath } from "./archive";
import { hashText, isHash, uint } from "./state";
import type { Content } from "./protocol";

export class Changed extends Failure {
  constructor() {
    super("文件已修改、移动或重建，正在等待重新核对。");
  }
}
export type Input = Source & { file: TFile; time: number; valid: () => void };
type Host = {
  vault: Vault;
  fileManager: Pick<App["fileManager"], "trashFile">;
};
export class Local {
  readonly vault: Vault;
  readonly stream: ReturnType<typeof desktopStream>;
  readonly guard: () => void;
  readonly finish: () => void;
  private reuse: ReturnType<typeof retryHistory>;
  writing = new Set<string>();
  private landing = false;
  constructor(
    private host: Host,
    desktop: boolean,
    readonly limits: Policy,
    readonly report: Report,
    check = () => {},
    private checkEditor: (path: string, previous?: string) => void = () => {},
    private reserveImage?: (
      path: string,
      from: string,
      to: string,
    ) => Promise<undefined | (() => Promise<void>)>,
    // Unlike a modal/network guard, this must remain valid through readback.
    identity = check,
  ) {
    this.vault = host.vault;
    this.stream = desktopStream(host.vault, desktop);
    const pinned = pinHistory(this.vault),
      adapter = this.vault.adapter;
    const bound = () => {
      pinned();
      ensure(this.host.vault === this.vault && this.vault.adapter === adapter);
    };
    this.finish = () => {
      bound();
      identity();
    };
    this.guard = () => {
      bound();
      if (this.landing) identity();
      else check();
    };
    this.reuse = retryHistory(this.vault, limits);
  }
  supports(size: number) {
    return size <= memoryLimit || !!this.stream;
  }
  // Android shared storage can keep reporting size=0 after a successful
  // write. Trust two independent byte reads, never mutate TFile.stat.
  async checkedInput(file: TFile) {
    const normal = this.input(file);
    if (this.stream || normal.size !== 0) return normal;
    normal.valid();
    const data = await this.vault.readBinary(file);
    normal.valid();
    if (data.byteLength > memoryLimit) throw new Changed();
    const hash = await digest(data);
    const measured = this.input(file, { size: data.byteLength, hash });
    normal.valid();
    return measured;
  }
  input(file: TFile, measured?: { size: number; hash: string }): Input {
    const v = this.vault,
      guard = this.guard,
      path = file.path,
      { size: reported, mtime: time } = file.stat,
      size = measured?.size ?? reported,
      stream = this.stream;
    const valid = () => {
      guard();
      if (
        file.path !== path ||
        file.stat.size !== reported ||
        file.stat.mtime !== time ||
        v.getFileByPath(path) !== file
      )
        throw new Changed();
    };
    return {
      file,
      path,
      size,
      time,
      valid,
      async *read() {
        valid();
        if (size > memoryLimit) {
          ensure(stream, "本机不支持大文件处理，请用桌面端。");
          yield* stream.read(path, size, time, valid);
        } else {
          const data = await v.readBinary(file);
          valid();
          if (
            data.byteLength !== size ||
            (measured && (await digest(data)) !== measured.hash)
          )
            throw new Changed();
          yield* split(data);
        }
        valid();
      },
    };
  }
  async matches(path: string, input?: Input) {
    this.guard();
    validPath(this.vault, path);
    if (input) {
      input.valid();
      ensure(input.path === path && isHash(input.hash));
      if ((await compute({ ...input, hash: undefined })) !== input.hash)
        throw new Changed();
      input.valid();
    } else if (
      this.vault.getFileByPath(path) ||
      (await this.vault.adapter.exists(path))
    )
      throw new Changed();
    this.guard();
  }
  async parents(path: string) {
    const v = this.vault;
    this.guard();
    validPath(v, path);
    let prefix = "";
    for (const p of path.split("/").slice(0, -1)) {
      prefix += prefix ? "/" + p : p;
      if (!v.getFolderByPath(prefix)) {
        ensure(!(await v.adapter.exists(prefix)), "文件夹路径已占用。");
        this.guard();
        await v.createFolder(prefix);
      }
    }
  }
  async hidden() {
    this.guard();
    if (!(await this.vault.adapter.exists(root))) {
      this.guard();
      await this.vault.adapter.mkdir(root);
    }
  }
  async allowNewStage() {
    this.guard();
    const used = await staging(this.vault);
    this.guard();
    ensure(
      used.count < 20 && used.bytes < this.limits.protectedMiB * 1024 ** 2,
      "本机暂存积压，请先核对本机历史及中断任务。原文件未替换。",
    );
  }
  private async add(path: string, data: ArrayBuffer, hash: string) {
    await this.parents(path);
    await this.matches(path);
    this.landing = true;
    const f = await this.vault.createBinary(path, data);
    this.guard();
    ensure(
      f.path === path &&
        (await digest(await this.vault.readBinary(f))) === hash,
      "新文件回读失败，请核对。",
    );
  }
  async largeData(path: string, size: number, hash: string) {
    const stream = this.stream;
    ensure(stream);
    const src = {
      path,
      size,
      hash,
      read: () => stream.read(path, size, 0, this.guard, true),
    };
    await compute(src);
    return src;
  }
  private async protectLarge(original: Input) {
    ensure(this.stream && original.hash);
    await this.hidden();
    const v = this.vault,
      hash = original.hash,
      file = root + "/large-" + hash + ".bin";
    const meta =
      root + "/large-" + hashText(original.path + "\n" + hash) + ".json";
    const resume = await v.adapter.exists(file);
    if (!resume || (await this.stream.inspectPending(file)) < original.size) {
      const used =
        (await largeProtection(v, file)) +
        (await entries(v)).reduce((n, e) => n + (e.protected ? e.bytes : 0), 0);
      ensure(
        used + original.size <= this.limits.protectedMiB * 1024 ** 2,
        "大文件保护空间不足，未覆盖本机文件。",
      );
      await this.stream.write(
        file,
        original.read(),
        original.size,
        hash,
        this.report,
        resume,
      );
    }
    await this.largeData(file, original.size, hash);
    if (!(await v.adapter.exists(meta))) {
      this.guard();
      await v.adapter.writeBinary(
        meta,
        utf8(
          JSON.stringify({
            path: original.path,
            size: original.size,
            hash,
            time: Date.now(),
          }),
        ).buffer,
      );
    }
    const info = await this.meta(meta);
    ensure(
      info.hash === hash &&
        info.path === original.path &&
        info.size === original.size,
    );
  }
  private async meta(meta: string) {
    const x = json(await this.vault.adapter.readBinary(meta));
    ensure(
      isRecord(x) &&
        typeof x.path === "string" &&
        archivePath(x.path) &&
        uint(x.size) &&
        isHash(x.hash) &&
        uint(x.time) &&
        meta === root + "/large-" + hashText(x.path + "\n" + x.hash) + ".json",
    );
    return {
      path: x.path,
      hash: x.hash,
      size: x.size,
      time: x.time,
      file: root + "/large-" + x.hash + ".bin",
    };
  }
  async largeEntries() {
    const a = this.vault.adapter;
    this.guard();
    if (!(await a.exists(root))) return [];
    const list = [];
    for (const f of (await a.list(root)).files)
      if (
        f.startsWith(root + "/") &&
        /^large-[a-f0-9]{64}\.json$/.test(f.slice(root.length + 1))
      )
        list.push(await this.meta(f));
    return list;
  }

  // Only a verified identical working copy can retire a complete landing
  // stage. No sweep of unrelated history, changed bytes or partial blocks.
  async reconcileStages(
    files: Iterable<{ path: string; size: number; hash: string }>,
    recovery = false,
  ) {
    const stream = this.stream;
    if (!stream) return;
    const adapter = this.vault.adapter;
    let pending: Set<string> | undefined;
    for (const f of files) {
      if (!recovery && f.size <= memoryLimit) continue;
      if (!pending) {
        this.guard();
        if (!(await adapter.exists(root))) return;
        this.guard();
        pending = new Set(
          (await adapter.list(root)).files.filter((n) =>
            /^\.bvs-history-v1\/incoming-[a-f0-9]{64}\.bin$/.test(n),
          ),
        );
      }
      if (!pending.size) return;
      const name = root + "/incoming-" + f.hash + ".bin";
      if (!pending.has(name)) continue;
      this.guard();
      if (
        await stream.releaseDuplicate(
          f.path,
          f.size,
          f.hash,
          this.guard,
          recovery,
        )
      )
        pending.delete(name);
    }
  }
  async apply(
    path: string,
    before: Input | undefined,
    content: Pick<Content, "size" | "hash"> | null,
    chunks: AsyncIterable<ArrayBuffer> | undefined,
    verify: () => Promise<void>,
    target?: string,
    protectedCopy = false,
  ) {
    const v = this.vault,
      adapter = v.adapter;
    this.guard();
    validPath(v, path);
    ensure(archivePath(path));
    if (!before && protectedCopy) {
      const review = inventory({
        configDir: v.configDir,
        getFiles: () => [
          ...v.getFiles(),
          { path, stat: { size: content?.size ?? 0 } },
        ],
      });
      ensure(
        !review.summary.review && review.accepted.some((f) => f.path === path),
        "同名或冲突路径，未恢复。",
      );
    }
    let data: ArrayBuffer | undefined, stage: string | undefined;
    if (content) {
      ensure(chunks && this.supports(content.size));
      if (content.size > memoryLimit) {
        await this.hidden();
        stage = root + "/incoming-" + content.hash + ".bin";
        const resume = await adapter.exists(stage);
        if (!resume) await this.allowNewStage();
        if (
          !resume ||
          (await this.stream!.inspectPending(stage)) < content.size
        )
          await this.stream!.write(
            stage,
            chunks,
            content.size,
            content.hash,
            this.report,
            resume,
          );
        await this.largeData(stage, content.size, content.hash);
      } else {
        data = await collect(chunks, content.size, memoryLimit);
        ensure((await digest(data)) === content.hash);
      }
    }
    await this.matches(path, before);
    let old: ArrayBuffer | undefined, record: string | undefined;
    if (before) {
      if (before.size > memoryLimit) await this.protectLarge(before);
      else {
        old = await v.readBinary(before.file);
        ensure((await digest(old)) === before.hash);
        const protect = protectedCopy || !content;
        if (
          protect ||
          !target ||
          !(await this.reuse(path, target, before.hash))
        )
          record = await archive(
            v,
            path,
            old,
            protect,
            this.report,
            this.limits,
            target,
          );
      }
    }
    await verify();
    await this.matches(path, before);
    if (/\.md$/i.test(path))
      this.checkEditor(path, old ? new TextDecoder().decode(old) : undefined);
    let reopen: (() => Promise<void>) | undefined;
    this.writing.add(path);
    try {
      if (!content) {
        ensure(
          before && (record || before.size > memoryLimit),
          "删除缺少可核验保护副本。",
        );
        this.landing = true;
        const removed: unknown = await this.host.fileManager.trashFile(
          before.file,
        );
        this.guard();
        ensure(
          (removed === undefined || removed === true) &&
            !(await adapter.exists(path)) &&
            !v.getFileByPath(path),
          "文件仍在，未确认删除。",
        );
        return;
      }
      // Only use the text transaction if both SVG byte strings can roundtrip
      // exactly. This keeps the host's active image view without navigating away.
      const svg =
        !!old &&
        !!data &&
        /\.svg$/i.test(path) &&
        [old, data].every((bytes) => {
          try {
            const str = new TextDecoder("utf-8", {
              fatal: true,
              ignoreBOM: true,
            }).decode(bytes);
            const data = utf8(str),
              raw = new Uint8Array(bytes);
            return (
              !str.includes("\0") &&
              data.length === raw.length &&
              data.every((b, i) => b === raw[i])
            );
          } catch {
            return false;
          }
        });
      if (before && old && data && (svg || /\.md$/i.test(path))) {
        const decode = (b: ArrayBuffer) =>
          new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(b);
        const previous = decode(old),
          next = decode(data);
        await v.process(before.file, (current) => {
          before.valid();
          if (current !== previous) throw new Changed();
          if (!svg) this.checkEditor(path, previous);
          this.landing = true;
          return next;
        });
        this.guard();
        ensure(
          (await digest(await v.readBinary(before.file))) === content.hash,
          "更新回读失败，已保留历史。",
        );
        return;
      }
      let moved: string | undefined;
      if (before) {
        moved =
          protectedCopy && record
            ? protectedStage(record, content.hash)
            : root +
              "/incoming-" +
              hashText(path + "\n" + before.hash + "\n" + content.hash) +
              ".bin";
        ensure(
          !(await adapter.exists(moved)),
          "上次替换未结束，请先核对历史。",
        );
        reopen = await this.reserveImage?.(path, before.hash!, content.hash);
        if (reopen) await this.matches(path, before);
        before.valid();
        // Once the old file leaves its path, do not let closing a modal or
        // losing network strand it. Only finish this already verified item.
        this.landing = true;
        await adapter.rename(path, moved);
      }
      const recheck = async () => {
        if (!moved || !before) return;
        if (before.size > memoryLimit)
          await this.largeData(moved, before.size, before.hash!);
        else
          ensure(
            (await digest(await adapter.readBinary(moved))) === before.hash,
            "原附件刚刚修改，保留两份内容。",
          );
      };
      try {
        await recheck();
        if (data) await this.add(path, data, content.hash);
        else {
          ensure(stage && this.stream);
          await this.parents(path);
          await this.matches(path);
          await this.stream.install(
            stage,
            path,
            content.size,
            content.hash,
            this.guard,
            false,
            this.finish,
          );
        }
      } catch (e) {
        if (moved && !(await adapter.exists(path))) {
          this.guard();
          await adapter.rename(moved, path);
        }
        throw e;
      }
      if (moved) {
        await recheck();
        this.guard();
        await adapter.remove(moved);
      }
    } finally {
      this.landing = false;
      this.writing.delete(path);
      if (reopen) await reopen();
    }
  }
}
