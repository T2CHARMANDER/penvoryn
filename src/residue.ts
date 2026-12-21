import { digest, ensure, isList, isRecord, MAX, utf8, validId } from "./core";
import type { Binding } from "./sync";
import type { Drive } from "./baidu/drive";

type Body = { path: string; size: number; hash: string; number?: number };
export type Draft = {
  rev: string;
  retired: number;
  files: Body[];
  proof: string;
};
export const grace = 86400000;
const hex = (v: unknown) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
function validDraft(d: unknown): d is Draft {
  return (
    isRecord(d) &&
    validId(d.rev) &&
    typeof d.retired === "number" &&
    Number.isSafeInteger(d.retired) &&
    d.retired >= 0 &&
    hex(d.proof) &&
    isList(d.files) &&
    d.files.length > 0 &&
    d.files.every(
      (f): f is Body =>
        isRecord(f) &&
        typeof f.path === "string" &&
        hex(f.hash) &&
        typeof f.size === "number" &&
        Number.isSafeInteger(f.size) &&
        f.size > 0 &&
        f.size <= MAX &&
        (f.number === undefined
          ? d.retired === 0
          : typeof f.number === "number" &&
            Number.isSafeInteger(f.number) &&
            f.number > 0),
    ) &&
    new Set(d.files.map((f) => f.path)).size === d.files.length
  );
}
export function validDrafts(value: unknown): value is Draft[] {
  return (
    isList(value) &&
    value.every(validDraft) &&
    new Set(value.map((d) => d.rev)).size === value.length
  );
}
export async function draft(
  s: Binding,
  rev: string,
  retired: number,
  files: Body[],
): Promise<Draft> {
  const proof = await digest(
    utf8(JSON.stringify(["unfinished-v1", s.id, s.device, rev, retired, files]))
      .buffer,
  );
  return { rev, retired, files, proof };
}
export async function verifyDraft(s: Binding, d: Draft) {
  ensure(
    (await draft(s, d.rev, d.retired, d.files)).proof === d.proof,
    "未提交记录与本机绑定不匹配，已停止。",
  );
}
export function usage(drafts: Draft[]) {
  let count = 0,
    bytes = 0;
  for (const d of drafts)
    for (const f of d.files) {
      count++;
      bytes += f.size;
    }
  return { count, bytes };
}
// At most one active batch in addition to the retired allowance. A full
// allowance blocks new uploads, never resumption, downloads or inspection.
export async function nextDrafts(
  s: Binding,
  committed: Set<string>,
  resume: boolean,
  channel: Awaited<ReturnType<Drive["channel"]>>,
) {
  const kept: Draft[] = [];
  for (const d of s.drafts ?? []) {
    if (committed.has(d.rev)) continue;
    if (d.retired) {
      ensure(d.rev !== s.pending?.rev, "批次仍在重试，已停止。");
      kept.push(d);
    } else {
      ensure(d.rev === s.pending?.rev, "未提交记录缺少批次信息。");
      await verifyDraft(s, d);
      if (resume) kept.push(d);
      else {
        const files = await channel.unfinished(d.rev, d.files);
        if (files.length) kept.push(await draft(s, d.rev, Date.now(), files));
      }
    }
  }
  return kept;
}
export function full(drafts: Draft[]) {
  const { count, bytes } = usage(drafts);
  return count >= 512 || bytes >= 64 * 1024 * 1024;
}
