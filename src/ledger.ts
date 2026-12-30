import type { Vault } from "obsidian";
import type { Cache } from "./protocol";
import { ensure, digest, utf8, json, isList, isRecord, validId } from "./core";
import { pinHistory, root } from "./history";
import { isSyncPath } from "./obsidian/vault-preview";
import { isHash, type Storage, type LocalState } from "./state";

export type Base = { hash: string | null; version: string };
export type Ledger = {
  base: Map<string, Base>;
  seen: Set<string>;
  checkpoints: Set<string>;
  held: Set<string>;
  ignored: Set<string>;
  kept: Set<string>;
};
export const emptyLedger = (): Ledger => ({
  base: new Map(),
  seen: new Set(),
  checkpoints: new Set(),
  held: new Set(),
  ignored: new Set(),
  kept: new Set(),
});
const broken = "本机核验记录不完整，已暂停。请检查本机资料，勿重置基线。";
export async function preserve(
  v: Vault,
  raw: string,
  id: string,
  backup = false,
) {
  const guard = pinHistory(v);
  const bytes = utf8(raw).buffer;
  ensure(isHash(id) && (await digest(bytes)) === id);
  guard();
  if (!(await v.adapter.exists(root))) {
    guard();
    await v.adapter.mkdir(root);
  }
  const file = root + "/" + (backup ? "migration-" : "ledger-") + id + ".json";
  guard();
  if (!(await v.adapter.exists(file))) {
    guard();
    await v.adapter.writeBinary(file, bytes);
  }
  guard();
  ensure((await digest(await v.adapter.readBinary(file))) === id, broken);
  guard();
}
export async function writeLedger(
  v: Vault,
  s: LocalState,
  l: Ledger,
  cache?: Cache,
) {
  const bytes = JSON.stringify({
    v: 1,
    previousInvalid: s.replacedLedger,
    device: s.device,
    id: s.id,
    seen: [...l.seen],
    checkpoints: [...l.checkpoints],
    base: [...l.base],
    held: [...l.held],
    ignored: [...l.ignored],
    kept: [...l.kept],
    // A signed page cannot be redacted without breaking verification.
    // Don't persist optional remote path hints when exclusions are set.
    indexCache: s.exclude.trim() ? undefined : cache?.snapshot(s.id),
  });
  const hash = await digest(utf8(bytes).buffer);
  if (hash !== s.ledger) await preserve(v, bytes, hash);
  return hash;
}
function setOf(a: unknown, pred: (x: string) => boolean) {
  ensure(
    Array.isArray(a) &&
      a.every((x) => typeof x === "string" && pred(x)) &&
      new Set(a).size === a.length,
    broken,
  );
  return new Set<string>(a);
}
export async function verifyLedger(v: Vault, s: LocalState) {
  if (!s.ledger) return;
  const pin = pinHistory(v);
  pin();
  ensure(isHash(s.ledger), broken);
  ensure(
    (await digest(
      await v.adapter.readBinary(root + "/ledger-" + s.ledger + ".json"),
    )) === s.ledger,
    broken,
  );
  pin();
}
export async function readLedger(
  v: Vault,
  s: LocalState,
  cache?: Cache,
): Promise<Ledger> {
  if (!s.ledger) return emptyLedger();
  const guard = pinHistory(v);
  guard();
  ensure(isHash(s.ledger), broken);
  const data = await v.adapter.readBinary(
    root + "/ledger-" + s.ledger + ".json",
  );
  guard();
  ensure((await digest(data)) === s.ledger, broken);
  const x = json(data);
  ensure(
    isRecord(x) &&
      x.v === 1 &&
      x.device === s.device &&
      x.id === s.id &&
      isList(x.base),
    broken,
  );
  const base = new Map<string, Base>();
  for (const pair of x.base) {
    ensure(
      isList(pair) &&
        pair.length === 2 &&
        isSyncPath(pair[0]) &&
        !base.has(pair[0]) &&
        isRecord(pair[1]) &&
        isHash(pair[1].version) &&
        (pair[1].hash === null || isHash(pair[1].hash)),
      broken,
    );
    base.set(pair[0], { hash: pair[1].hash, version: pair[1].version });
  }
  if (!s.exclude.trim()) cache?.restore(s.id, x.indexCache);
  return {
    base,
    seen: setOf(x.seen, isHash),
    checkpoints: setOf(x.checkpoints, isHash),
    held: setOf(x.held, isSyncPath),
    ignored: setOf(x.ignored, isHash),
    kept: setOf(x.kept === undefined ? [] : x.kept, isHash),
  };
}
// Delete intents are separate from large checkpoints: a crash while offline must
// not convert a missing file into an inferred delete or erase newer events.
const slot = "penvoryn-delete-intents";
export type Intent = {
  generation: string;
  version: string;
  to?: string;
  again?: boolean;
};
export function intents(app: Storage, s: LocalState) {
  const value: unknown = app.loadLocalStorage(slot);
  const out = new Map<string, Intent>();
  if (value == null) return out;
  ensure(isRecord(value) && validId(value.id) && isList(value.items), broken);
  if (value.id !== s.id) return out;
  for (const pair of value.items) {
    ensure(
      isList(pair) &&
        pair.length === 2 &&
        isSyncPath(pair[0]) &&
        !out.has(pair[0]) &&
        isRecord(pair[1]) &&
        (pair[1].again === undefined || typeof pair[1].again === "boolean") &&
        validId(pair[1].generation) &&
        isHash(pair[1].version) &&
        (pair[1].to === undefined || isSyncPath(pair[1].to)),
      broken,
    );
    const { generation, version, to, again } = pair[1];
    out.set(pair[0], {
      generation,
      version,
      ...(to === undefined ? {} : { to }),
      ...(again === undefined ? {} : { again }),
    });
  }
  return out;
}
export function putIntents(
  app: Storage,
  s: LocalState,
  m: Map<string, Intent>,
) {
  const x = { id: s.id, items: [...m] };
  app.saveLocalStorage(slot, x);
  ensure(
    JSON.stringify(app.loadLocalStorage(slot)) === JSON.stringify(x),
    broken,
  );
}

export async function pruneLedger(
  v: Vault,
  old: string,
  s: LocalState,
  check: () => void,
) {
  if (!isHash(old) || old === s.ledger) return;
  const guard = pinHistory(v);
  const file = root + "/ledger-" + old + ".json";
  try {
    const bytes = await v.adapter.readBinary(file);
    const x = json(bytes);
    if (
      isRecord(x) &&
      x.id === s.id &&
      x.device === s.device &&
      (await digest(bytes)) === old
    ) {
      guard();
      check();
      await v.adapter.remove(file);
    }
  } catch {
    /* Unverified or inaccessible local evidence stays in place. */
  }
}
