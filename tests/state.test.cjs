const { test } = require("node:test");
const assert = require("node:assert/strict");
const { load, storage } = require("./core-host.cjs");
const { vault } = require("./fake.cjs");
const {
  uuid,
  hashText,
  fresh,
  Settings,
  decode,
  bindingKey,
  change,
  eligible,
  mark,
  emptyStats,
  emptyLedger,
  writeLedger,
  readLedger,
  preserve,
  pruneLedger,
  intents,
  putIntents,
} = load(["core", "state", "ledger"]);
const raw = {
  v: 1,
  id: uuid(),
  device: uuid(),
  name: "Demo",
  last: "",
  auto: true,
  ready: true,
  exclude: "skip/",
  network: "wifi",
  attachments: true,
  controlled: false,
  base: [],
  cache: [],
};
for (const mode of ["both", "push", "pull", "archive"])
  test("upgrade is inert and recoverable: " + mode, async () => {
    const old =
      mode === "archive"
        ? { ...raw, v: 2, purpose: "upload" }
        : { ...raw, mode };
    const app = storage(old),
      v = vault(),
      prefs = new Settings(app),
      s = prefs.value;
    assert.equal(s.mode, mode === "both" ? "sync" : "oneway");
    assert.equal(s.autoSync, mode === "both");
    assert.equal(s.autoUpload, false);
    assert(!eligible(s));
    if (mode !== "archive") {
      assert.equal(s.network, "wifi");
      assert.equal(s.confirmNew, false);
      assert.equal(s.exclude, "skip/");
    }
    assert.throws(() => prefs.save(s));
    assert.deepEqual(app.loadLocalStorage(bindingKey), old);
    await prefs.backup((text, id) => preserve(v, text, id, true));
    prefs.save(s);
    assert.deepEqual(new Settings(app).value, s);
    assert.equal(v.entries.size, 1);
    assert.deepEqual(
      JSON.parse(new TextDecoder().decode([...v.entries.values()][0].data)),
      old,
    );
  });
test("0.8.43 sync creator used the device UUID as the old remote ID", async () => {
  for (const mode of ["both", "push", "pull"]) {
    const old = { ...raw, id: raw.device, mode };
    const app = storage(old);
    const prefs = new Settings(app);
    const s = prefs.value;
    assert.equal(s.device, old.device);
    assert.equal(s.id, old.id);
    assert.equal(s.old.id, old.id);
    assert.equal(s.old.source, "sync");
    assert.equal(s.mode, mode === "both" ? "sync" : "oneway");
    assert.equal(s.autoSync, mode === "both");
    assert(!s.autoUpload && !s.ready && !eligible(s));
    assert.throws(() => change(s, { ...s, autoUpload: true }));
    assert.deepEqual(app.loadLocalStorage(bindingKey), old);
    assert.throws(() => prefs.save(s));
    const v = vault();
    await prefs.backup((text, id) => preserve(v, text, id, true));
    prefs.save(s);
    assert.deepEqual(new Settings(app).value, s);
    assert.throws(() => decode({ ...s, ready: true }));
    assert.throws(() => decode({ ...s, old: undefined }));
    assert.throws(() => decode({ ...s, old: { ...s.old, id: uuid() } }));
    assert.throws(() => decode({ ...s, old: { ...s.old, source: "archive" } }));
    assert.throws(() => decode({ ...s, ledger: hashText("unexpected") }));
    assert.throws(() => decode({ ...s, autoUpload: true }));
    assert.throws(() => fresh(old.device, old.id, old.name));
    assert.throws(() => decode({ ...old, v: 2, purpose: "upload" }));
  }
});
test("two settings windows, invalid settings, in-flight and generation change", () => {
  const s = fresh(uuid(), uuid(), "Name");
  s.autoUpload = s.autoSync = s.ready = true;
  s.ledger = hashText("ledger");
  const app = storage(s),
    a = new Settings(app),
    b = new Settings(app);
  const next = change(s, { ...s, mode: "oneway" });
  assert.notEqual(s.generation, next.generation);
  assert.equal(next.ledger, s.ledger);
  assert(!eligible(next));
  a.save(next);
  assert.throws(() => b.save(s));
  assert.throws(() => decode({ ...s, network: "random" }));
  assert.throws(() => decode({}));
  assert.throws(() => change({ ...s, inFlight: "manual" }, s));
  assert.throws(() => change(s, { ...s, exclude: "../config" }));
});
test("no-op and equivalent exclusion rules preserve authority, and pauses", () => {
  const s = fresh(uuid(), uuid(), "Example", "oneway");
  Object.assign(s, {
    ready: true,
    autoUpload: true,
    confirmNew: false,
    exclude: "Folder\\Docs/\nOther",
  });
  for (const rule of [
    s.exclude,
    "other/\nfolder/docs\nOTHER",
    "other\nfolder/docs/\nfolder/docs/child",
  ]) {
    assert.equal(change(s, { ...s, exclude: rule }), s);
  }
  const t = change(s, { ...s, exclude: "other" });
  assert(t.ready && !t.review && t.confirmNew);
  assert.equal(change(s, { ...s, exclude: "other" }, true).confirmNew, false);
  assert.notEqual(t.generation, s.generation);
  assert.equal(change(s, { ...s, exclude: "Folder\nOther" }).confirmNew, false);
  assert.equal(change(s, { ...s, sendFiles: true }).confirmNew, true);
  assert.equal(change(s, { ...s, network: "wifi" }).confirmNew, false);
  const pause = { ...s, pause: "wait", review: "held", ready: false };
  assert.equal(change(pause, { ...pause }), pause);
  assert(!eligible(pause));
});
test("sync automation reuses only the same approved scope, never an unsafe state", () => {
  const first = fresh(uuid(), uuid(), "Example");
  const s = { ...first, ready: true, exclude: "Private/" };
  const enable = (base) => change(base, { ...base, autoSync: true });
  const on = enable(s);
  assert(eligible(on));
  assert(on.confirmNew && !on.review);
  assert.equal(on.generation, s.generation);
  const off = change(on, { ...on, autoSync: false });
  assert(off.ready && !eligible(off));
  assert.deepEqual(enable(off), on);
  for (const other of [
    first,
    { ...s, ready: false, review: "scope" },
    { ...s, pause: "verify" },
    { ...s, manualResume: "sync" },
  ]) {
    assert(!eligible(enable(other)));
  }
  for (const edits of [
    { mode: "oneway", autoUpload: true },
    { network: "wifi" },
    { exclude: "" },
    { sendFiles: true },
    { receiveFiles: true },
    { confirmNew: false },
  ]) {
    const next = change(s, { ...s, ...edits, autoSync: true }, true);
    assert(!next.ready && next.review && !eligible(next));
    assert.notEqual(next.generation, s.generation);
  }
  for (const flag of ["old", "pending", "inFlight", "retryJournal"])
    assert.throws(() => enable({ ...s, [flag]: true }));
});
test("one-way upgrade discards retired fields, never grants new authority", () => {
  const s = fresh(uuid(), uuid(), "Example", "oneway");
  Object.assign(s, { autoUpload: true, ready: true });
  const old = { ...s, minutes: 10080, hour: "22:00", due: 12345 };
  const app = storage(old),
    settings = new Settings(app);
  assert.equal(JSON.stringify(settings.value), JSON.stringify(s));
  assert(eligible(settings.value));
  settings.save(settings.value);
  assert.deepEqual(app.loadLocalStorage(bindingKey), s);
  app.saveLocalStorage("penvoryn-paused-" + s.device + "-" + s.id, {
    ...old,
    ready: false,
  });
  assert.deepEqual(settings.previous(s.device, s.id), { ...s, ready: false });
  assert(!eligible(decode({ ...old, pause: "stop" })));
  assert(!eligible(decode({ ...old, manualResume: "download" })));
  assert(!eligible(decode({ ...old, ready: false, review: "scope" })));
  assert(!eligible(decode({ ...old, autoUpload: false })));
  const off = change(s, { ...s, autoUpload: false });
  assert(off.ready && off.generation === s.generation && !eligible(off));
  const on = change(off, { ...off, autoUpload: true });
  assert(on.ready && !on.review && eligible(on));
  assert.equal(on.generation, off.generation);
  mark(s, {
    ...emptyStats(),
    up: 1,
    at: 10,
    task: "upload",
    origin: "automatic",
  });
  mark(s, { ...emptyStats(), at: 11, task: "upload", origin: "manual" });
  assert.equal(s.last.at, 10);
  assert.equal(s.checked, 11);
});
test("filtered scopes neither persist nor restore optional remote path hints", async () => {
  const v = vault(),
    s = fresh(uuid(), uuid(), "Demo"),
    l = emptyLedger();
  const cache = {
    snapshot: () => [["unused", "omitted-path.md"]],
    restore: () => assert.fail("should not restore"),
  };
  s.ledger = await writeLedger(v, s, l, cache);
  const old = s.ledger;
  s.exclude = "private";
  assert.deepEqual(await readLedger(v, s, cache), l);
  s.ledger = await writeLedger(v, s, l, cache);
  assert.notEqual(s.ledger, old);
  await pruneLedger(v, old, s, () => {});
  for (const entry of v.entries.values())
    assert(!new TextDecoder().decode(entry.data).includes("omitted-path.md"));
});
test("verified out-of-slot ledger, mismatched device and missing/changed bytes", async () => {
  const v = vault(),
    s = fresh(uuid(), uuid(), "Demo"),
    l = emptyLedger(),
    app = storage();
  for (let i = 0; i < 10000; i++)
    l.base.set(i + ".md", {
      hash: hashText("content"),
      version: hashText("v"),
    });
  const old = (s.ledger = await writeLedger(v, s, l));
  assert.deepEqual(await readLedger(v, s), l);
  await assert.rejects(readLedger(v, { ...s, device: uuid() }));
  const intent = { generation: s.generation, version: hashText("v") };
  putIntents(app, s, new Map([["file.md", intent]]));
  assert.deepEqual(intents(app, s).get("file.md"), intent);
  assert.equal(intents(app, { ...s, id: uuid() }).size, 0);
  l.held.add("x.md");
  s.ledger = await writeLedger(v, s, l);
  await pruneLedger(v, old, s, () => {});
  assert.equal(v.entries.size, 1);
  new Uint8Array([...v.entries.values()][0].data)[0] ^= 1;
  await assert.rejects(readLedger(v, s));
});
test("task names are exact strings, never array or object coercions", () => {
  const s = fresh(uuid(), uuid(), "Demo");
  const receipt = {
    id: hashText("id"),
    kind: "journal",
    origin: "manual",
    task: "sync",
  };
  assert.doesNotThrow(() => decode({ ...s, pending: receipt }));
  for (const task of [["sync"], ["upload"], {}, true]) {
    assert.throws(() => decode({ ...s, pending: { ...receipt, task } }));
    for (const key of ["last", "recent"])
      assert.throws(() =>
        decode({
          ...s,
          [key]: { ...emptyStats(), at: 123, origin: "manual", task },
        }),
      );
  }
});
test("ambiguous or malformed delete intent cannot replace verified device evidence", () => {
  const app = storage(),
    s = fresh(uuid(), uuid(), "Demo");
  const ok = ["a.md", { generation: s.generation, version: hashText("a") }];
  for (const items of [
    [ok, ok],
    [[...ok, 0]],
    [[ok[0], { ...ok[1], again: "false" }]],
    [[["a.md"], ok[1]]],
  ]) {
    app.saveLocalStorage("penvoryn-delete-intents", { id: s.id, items });
    assert.throws(() => intents(app, s));
  }
});
