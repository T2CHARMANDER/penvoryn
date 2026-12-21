import { ensure, Failure, validId } from "../core";
import type { RotationLog } from "../upload";

type Journal = NonNullable<Parameters<RotationLog["write"]>[0]>;
const storeName = "journals";
const unavailable = "无法核验本机清理记录，请检查本机存储空间和权限后重试。";
const invalid = "本机清理记录不完整或已变化，操作已停止。";
const hash = (value: unknown) =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

function checked(value: unknown): Journal {
  const entry = value as Journal;
  ensure(
    entry &&
      hash(entry.head) &&
      Array.isArray(entry.candidates) &&
      entry.candidates.length,
    invalid,
  );
  for (const key of entry.candidates) ensure(hash(key), invalid);
  return entry;
}

function open(guard: () => void) {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = window.indexedDB.open("qingzhu-rolling-v1", 1);
    let stopped = false;
    request.onerror = request.onblocked = () => {
      stopped = true;
      reject(new Failure(unavailable));
    };
    request.onupgradeneeded = () => {
      try {
        ensure(!stopped, unavailable);
        guard();
        request.result.createObjectStore(storeName);
      } catch (error) {
        stopped = true;
        reject(error instanceof Error ? error : new Failure(unavailable));
        request.transaction?.abort();
      }
    };
    request.onsuccess = () => {
      // A blocked open can still finish after the caller has stopped.
      if (stopped) request.result.close();
      else resolve(request.result);
    };
  });
}

// A request's success is not a commit. Verify the staged value inside the
// same transaction (so a mismatch can still abort), then wait for completion.
function transaction(
  db: IDBDatabase,
  id: string,
  guard: () => void,
  expected?: Journal | null,
) {
  return new Promise<Journal | null>((resolve, reject) => {
    const tx = db.transaction(
      storeName,
      expected === undefined ? "readonly" : "readwrite",
      { durability: "strict" },
    );
    let result: Journal | null | undefined;
    tx.onabort = tx.onerror = () => reject(new Failure(unavailable));
    const requestFailed = () => {
      // A host error listener might cancel IndexedDB's default abort.
      reject(new Failure(unavailable));
      tx.abort();
    };
    tx.oncomplete = () => {
      if (result === undefined) reject(new Failure(unavailable));
      else resolve(result);
    };
    const run = (action: () => void) => {
      try {
        guard();
        action();
      } catch (error) {
        reject(error instanceof Error ? error : new Failure(unavailable));
        tx.abort();
      }
    };
    const read = () => {
      const request = tx.objectStore(storeName).get(id);
      request.onerror = requestFailed;
      request.onsuccess = () =>
        run(() => {
          result =
            request.result === undefined ? null : checked(request.result);
          if (expected === undefined) return;
          if (expected === null) ensure(result === null, invalid);
          else
            ensure(
              result?.head === expected.head &&
                result.candidates.length === expected.candidates.length &&
                result.candidates.every(
                  (key, i) => key === expected.candidates[i],
                ),
              invalid,
            );
        });
    };
    run(() => {
      if (expected === undefined) return read();
      const store = tx.objectStore(storeName);
      const request =
        expected === null ? store.delete(id) : store.put(expected, id);
      request.onerror = requestFailed;
      request.onsuccess = () => run(read);
    });
  });
}

export function rotationLog(id: string, guard: () => void): RotationLog {
  ensure(validId(id), invalid);
  async function access(value?: Journal | null) {
    guard();
    // Capture mutable input before waiting for the database to open.
    const expected = value
      ? { head: checked(value).head, candidates: value.candidates.slice() }
      : value;
    let db: IDBDatabase | undefined;
    try {
      db = await open(guard);
      guard();
      const result = await transaction(db, id, guard, expected);
      guard();
      return result;
    } catch (error) {
      if (error instanceof Failure) throw error;
      throw new Failure(unavailable);
    } finally {
      db?.close();
    }
  }
  return {
    read: () => access(),
    async write(entry) {
      ensure(entry !== undefined, invalid);
      await access(entry);
    },
  };
}
