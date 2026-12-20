// A minimal async IndexedDB test double for the rolling log. Requests see
// earlier changes in their transaction, but only a completed transaction
// publishes those changes. No filesystem, browser profile or real database.
const assert = require("node:assert/strict");
function fake(control = {}) {
  const entries = new Map();
  const step = (event) => control.step?.(event);
  let created = false;
  function transaction(name, mode) {
    assert.ok(created);
    assert.equal(name, "journals");
    assert.ok(mode === "readonly" || mode === "readwrite");
    const staged = new Map();
    let aborted = false,
      pending = 0;
    const tx = {
      abort() {
        if (aborted) return;
        aborted = true;
        queueMicrotask(() => tx.onabort?.());
      },
      objectStore(store) {
        assert.equal(store, name);
        return {
          get: (key) => request("get", key),
          put: (data, key) => request("put", key, structuredClone(data)),
          delete: (key) => request("delete", key),
        };
      },
    };
    function request(kind, key, data) {
      if (kind !== "get") assert.equal(mode, "readwrite");
      step("request:" + kind);
      const req = {};
      pending++;
      queueMicrotask(() => {
        if (aborted) return;
        if (control.fail === kind) {
          req.onerror?.();
          tx.abort();
          return;
        }
        if (kind === "get") {
          req.result = structuredClone(
            staged.has(key) ? staged.get(key) : entries.get(key),
          );
        } else if (control.ignore !== kind) {
          staged.set(key, data);
          if (kind === "put") req.result = key;
        }
        step("success:" + kind);
        req.onsuccess?.();
        if (--pending || aborted) return;
        if (control.fail === "commit") return tx.abort();
        for (const [k, v] of staged) {
          if (v === undefined) entries.delete(k);
          else entries.set(k, v);
        }
        step("complete");
        tx.oncomplete?.();
      });
      return req;
    }
    step("transaction");
    return tx;
  }
  const indexedDB = {
    open(name, version) {
      assert.equal(name, "qingzhu-rolling-v1");
      assert.equal(version, 1);
      step("open");
      if (control.fail === "throw") throw Error("storage unavailable");
      const req = {};
      queueMicrotask(() => {
        if (control.fail === "open") return req.onerror?.();
        if (control.fail === "blocked") req.onblocked?.();
        let aborted = false;
        req.result = {
          transaction,
          createObjectStore(store) {
            assert.equal(store, "journals");
          },
          close() {
            step("close");
          },
        };
        if (!created) {
          req.transaction = {
            abort() {
              aborted = true;
            },
          };
          step("upgrade");
          req.onupgradeneeded?.();
          if (aborted) return req.onerror?.();
          created = true;
        }
        step("opened");
        req.onsuccess?.();
      });
      return req;
    },
  };
  return { indexedDB, entries };
}
module.exports = fake;
module.exports.fake = fake;
