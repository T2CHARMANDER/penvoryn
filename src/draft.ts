import { ensure, isRecord, uuid, validId } from "./core";
import { hashText, isHash, nameOf, type Storage } from "./state";
import { type Guard } from "./protocol";
import type { Drive } from "./baidu/drive";

// Save the destination before preparing any remote directory. A lost reply
// must reuse the same commit bytes and destination on explicit continuation.
const slot = "penvoryn-unified-candidate";
export type Draft = {
  device: string;
  id: string;
  name: string;
  stamp: string;
  root?: string;
  activation?: string;
};
export function readDraft(app: Storage): Draft | undefined {
  const x: unknown = app.loadLocalStorage(slot);
  if (x == null) return;
  ensure(
    isRecord(x) &&
      validId(x.id) &&
      validId(x.device) &&
      typeof x.name === "string" &&
      nameOf(x.name) === x.name &&
      (isHash(x.stamp) || x.stamp === "empty") &&
      (x.root === undefined || typeof x.root === "string") &&
      (x.activation === undefined || typeof x.activation === "string"),
    "本机创建记录未能核对，请保留原数据。",
  );
  return x as Draft;
}
export function recordDraft(app: Storage, before?: Draft, next?: Draft) {
  ensure(
    JSON.stringify(readDraft(app)) === JSON.stringify(before),
    "创建记录已变，请重新打开。",
  );
  app.saveLocalStorage(slot, next ?? null);
  ensure(
    JSON.stringify(readDraft(app)) === JSON.stringify(next),
    "创建记录未保存，未继续操作。",
  );
}
export async function prepareDraft(
  app: Storage,
  d: Drive,
  title: string,
  stamp: string,
  check: () => Promise<void>,
) {
  const previous = readDraft(app);
  let draft = previous ?? { device: d.id, id: uuid(), stamp, name: title };
  ensure(
    draft.device === d.id && draft.stamp === stamp && draft.name === title,
    "已有其他创建记录，请先核对原任务。",
  );
  const current = async () => {
    await check();
    ensure(
      JSON.stringify(readDraft(app)) === JSON.stringify(draft),
      "当前任务已变化。",
    );
  };
  await check();
  if (!previous) recordDraft(app, undefined, draft);
  await current();
  const store = await d.prepare(draft.id, !!previous);
  const guard = (key: "root" | "activation"): Guard => ({
    check: current,
    retry: () => draft[key],
    remember: (kind, id, receipt) => {
      ensure(
        kind === "journal" &&
          receipt &&
          hashText(receipt) === id &&
          (!draft[key] || draft[key] === receipt),
      );
      const next = { ...draft, [key]: receipt };
      recordDraft(app, draft, next);
      draft = next;
    },
  });
  await current();
  return {
    store,
    guard,
    check: current,
    finish: () => recordDraft(app, draft, undefined),
    verify: (ids: Set<string>, key: "root" | "activation") => {
      const value = draft[key];
      ensure(
        value && ids.has(hashText(value)),
        "远程记录和本机创建记录不一致，请先核对。",
      );
    },
  };
}
