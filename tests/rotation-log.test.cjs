const test = require("node:test");
const assert = require("node:assert/strict");
const { buildSync } = require("esbuild");
const fake = require("./rotation-fake.cjs");

const code = buildSync({
  entryPoints: ["src/obsidian/rotation-log.ts"],
  bundle: true,
  format: "cjs",
  platform: "browser",
  write: false,
}).outputFiles[0].text;
const id = "00000000-0000-4000-8000-000000000001";
const other = "00000000-0000-4000-8000-000000000002";
const first = { head: "1".repeat(64), candidates: ["2".repeat(64)] };
const next = { head: "3".repeat(64), candidates: ["4".repeat(64)] };
const noop = () => {};
function load(indexedDB) {
  const mod = { exports: {} };
  new Function("module", "window", code)(mod, { indexedDB });
  return mod.exports.rotationLog;
}
test("rolling log: 50,001 candidates, reopen, replace and clear only this upload id", async () => {
  const { indexedDB, entries } = fake();
  const open = load(indexedDB);
  const a = open(id, noop),
    b = open(other, noop);
  assert.equal(await a.read(), null);
  await b.write(first);
  const candidates = Array.from({ length: 50001 }, (_, i) =>
    i.toString(16).padStart(64, "0"),
  );
  const entry = { head: next.head, candidates: [...candidates] };
  const write = a.write(entry);
  entry.candidates.pop();
  await write;
  const again = load(indexedDB)(id, noop);
  const saved = await again.read();
  assert.deepEqual(saved, { head: next.head, candidates });
  saved.candidates.shift();
  assert.deepEqual(entries.get(id).candidates, candidates);
  await again.write(next);
  assert.deepEqual(await a.read(), next);
  assert.equal(entries.size, 2);
  await a.write(null);
  assert.equal(await again.read(), null);
  assert.equal(entries.has(id), false);
  assert.deepEqual(await b.read(), first);
});
test("rolling log: unavailable storage, damaged values, rejected or silently ignored writes fail closed", async () => {
  const noStore = load(undefined)(id, noop);
  await assert.rejects(noStore.read());
  await assert.rejects(noStore.write(first));
  const control = {};
  const { indexedDB, entries } = fake(control);
  const log = load(indexedDB)(id, noop);
  await log.write(first);
  for (const fail of [
    "open",
    "blocked",
    "throw",
    "get",
    "put",
    "delete",
    "commit",
  ]) {
    control.fail = fail;
    await assert.rejects(log.write(fail === "delete" ? null : next));
    if (fail === "get") await assert.rejects(log.read());
    assert.deepEqual(entries.get(id), first);
  }
  control.fail = "";
  for (const ignore of ["put", "delete"]) {
    control.ignore = ignore;
    await assert.rejects(log.write(ignore === "delete" ? null : next));
    assert.deepEqual(entries.get(id), first);
  }
  for (const damaged of [
    null,
    {},
    { ...first, candidates: [] },
    { ...next, candidates: ["bad"] },
  ]) {
    entries.set(id, damaged);
    await assert.rejects(log.read());
  }
});
test("rolling log: non-Error callback failures never leak host text or commit", async () => {
  for (const phase of ["upgrade", "success:put"]) {
    let stop = false;
    const { indexedDB, entries } = fake({
      step(event) {
        if (event === phase) stop = true;
      },
    });
    const log = load(indexedDB)(id, () => {
      if (stop) throw "private-host-message";
    });
    await assert.rejects(
      log.write(first),
      (error) =>
        error instanceof Error &&
        /清理记录/.test(error.message) &&
        !error.message.includes("private-host-message"),
    );
    assert.equal(entries.size, 0);
  }
});

test("rolling log: stale read and stale deletion never consume a pending recovery", async () => {
  for (const when of ["success:get", "success:delete"]) {
    let attached = true;
    const { indexedDB, entries } = fake({
      step(event) {
        if (event === when) attached = false;
      },
    });
    entries.set(id, first);
    const open = load(indexedDB);
    assert.throws(() => open("", noop));
    const log = open(id, () => {
      if (!attached) throw Error("detached");
    });
    await assert.rejects(when === "success:get" ? log.read() : log.write(null));
    assert.deepEqual(entries.get(id), first);
  }
});
test("rolling log: guard before open, upgrade, transaction request, verification and after commit", async () => {
  for (const when of [
    "start",
    "upgrade",
    "opened",
    "transaction",
    "success:put",
    "success:get",
    "complete",
  ]) {
    let active = when !== "start";
    const events = [];
    const { indexedDB, entries } = fake({
      step(e) {
        events.push(e);
        if (e === when) active = false;
      },
    });
    const log = load(indexedDB)(id, () => {
      if (!active) throw Error("detached");
    });
    await assert.rejects(log.write(first));
    if (when === "start") assert.deepEqual(events, []);
    if (when === "opened") assert.ok(!events.includes("transaction"));
    if (when === "transaction") assert.ok(!events.includes("request:put"));
    if (when === "success:put") assert.ok(!events.includes("request:get"));
    // Losing authority after commit rejects the operation, never erases the
    // already durable journal another session may need to resume safely.
    if (when === "complete") assert.deepEqual(entries.get(id), first);
    else assert.equal(entries.size, 0);
  }
});
