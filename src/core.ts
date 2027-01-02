export class Failure extends Error {}
// Never conflate a confirmed directory miss with errors reading a listed object.
export class MissingObject extends Failure {
  constructor(readonly id: string) {
    super("缺少云端对象，请重新核对。");
  }
}
export class TransmissionFailure extends Failure {}
export class UserStop extends Failure {
  constructor() {
    super("已停止本次操作。已完成的项目保留，未完成的手动任务不会自动继续。");
  }
}
export function ensure(
  test: unknown,
  msg = "数据格式不正确，操作已停止。",
): asserts test {
  if (!test) throw new Failure(msg);
}
export const MAX = 4 * 1024 * 1024;
export const utf8 = (s: string) => new TextEncoder().encode(s);
export function hex(a: Uint8Array) {
  return Array.from(a, (n) => n.toString(16).padStart(2, "0")).join("");
}
export function uuid() {
  const a = crypto.getRandomValues(new Uint8Array(16));
  a[6] = (a[6]! & 15) | 64;
  a[8] = (a[8]! & 63) | 128;
  const s = hex(a);
  return [
    s.slice(0, 8),
    s.slice(8, 12),
    s.slice(12, 16),
    s.slice(16, 20),
    s.slice(20),
  ].join("-");
}
export const validId = (id: unknown): id is string =>
  typeof id === "string" &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
    id,
  );
export async function digest(data: ArrayBuffer) {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", data)));
}
export function isList(value: unknown): value is unknown[] {
  return Array.isArray(value);
}
export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !isList(value);
}
export function hasControl(text: string) {
  for (let i = 0; i < text.length; i++)
    if (text.charCodeAt(i) < 32) return true;
  return false;
}
export function json(data: ArrayBuffer): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data));
  } catch {
    throw new Failure("清单不可读。请检查文件是否完整。");
  }
}
export type Report = (status: string) => void;

// Resolved promises alone do not let the WebView paint or dispatch input.
// This is a continuation of the current batch, not an automation timer.
function canYield(value: unknown): value is { yield(): Promise<void> } {
  return isRecord(value) && typeof value.yield === "function";
}
export async function yieldToHost() {
  if (typeof window === "undefined") return;
  if ("scheduler" in window && canYield(window.scheduler)) {
    await window.scheduler.yield();
  } else {
    await new Promise<void>((resolve) => window.setTimeout(resolve, 1));
  }
}
