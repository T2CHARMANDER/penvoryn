const { test } = require("node:test");
const assert = require("node:assert/strict");
const { load, memory, guard } = require("./core-host.cjs");
const {
  uuid,
  digest,
  openIndex,
  publish,
  encode,
  hashText,
  putChecked,
  Cache,
} = load(["core", "state", "protocol"]);
const item = (path = "x.md", parents = [], hash = hashText("")) => ({
  path,
  parents,
  content: { size: 0, hash, parts: [] },
});
async function create() {
  const s = memory(),
    device = uuid();
  const { next: i } = await publish(
    s,
    undefined,
    device,
    [],
    guard(),
    null,
    "Demo",
  );
  return { s, i, device };
}
test("immutable publish, rename only, immutable ancestry and no reinitialization", async () => {
  const { s, i, device } = await create();
  const { next: n } = await publish(s, i, device, [item()], guard());
  const v = n.heads.get("x.md")[0];
  await assert.rejects(publish(s, n, device, [item()], guard()));
  await assert.rejects(
    publish(s, undefined, device, [], guard(), null, "Another"),
  );
  const row = { path: "x.md", content: null, parents: [v.version] };
  const { next: k } = await publish(
    s,
    n,
    device,
    [row],
    guard(),
    undefined,
    "Other",
  );
  assert.equal(k.name, "Other");
  assert.equal(k.history.get("x.md").length, 2);
  assert.equal(k.heads.get("x.md")[0].content, null);
  await assert.rejects(publish(s, n, device, [row], guard()));
});
test("two concurrent writers from the same parent preserve both heads", async () => {
  const { s, i, device } = await create();
  let wake;
  const rendezvous = new Promise((r) => {
    wake = r;
  });
  let count = 0;
  const g = {
    ...guard(),
    async check() {
      if (++count === 2) wake();
      await rendezvous;
    },
  };
  await Promise.all([
    publish(s, i, device, [item()], g),
    publish(s, i, uuid(), [item()], g),
  ]);
  const idx = await openIndex(s);
  const heads = idx.heads.get("x.md");
  assert.equal(heads.length, 2);
  assert.equal(idx.tips.length, 2);
  const { next } = await publish(
    s,
    idx,
    device,
    [
      item(
        "x.md",
        heads.map((v) => v.version),
      ),
    ],
    guard(),
  );
  assert.equal(next.heads.get("x.md").length, 1);
  assert.equal(next.history.get("x.md").length, 3);
});
test("lost receipt is verified by ID without publishing again", async () => {
  const { s, i, device } = await create();
  let receipt;
  const put = s.put;
  s.put = async (k, id, b) => {
    await put(k, id, b);
    if (k === "journal") throw Error("lost");
  };
  await assert.rejects(
    publish(s, i, device, [item()], {
      ...guard(),
      remember(k, id) {
        receipt = id;
      },
    }),
  );
  const idx = await openIndex(s, [...i.ids, receipt]);
  assert.equal(idx.ids.size, 2);
  assert.equal(idx.heads.get("x.md")[0].commit, receipt);
  await assert.rejects(publish(s, i, device, [item()], guard()));
  assert.equal(s.data.journal.size, 2);
});
test("wrong vault, missing baseline, parent and tampered pages fail closed", async () => {
  const { s, i, device } = await create();
  const { next: n } = await publish(s, i, device, [item()], guard());
  await assert.rejects(openIndex({ ...s, id: uuid() }));
  await assert.rejects(openIndex(s, [hashText("unknown")]));
  const page = [...s.data.pages.values()][0];
  new Uint8Array(page)[0] ^= 1;
  await assert.rejects(openIndex(s));
  new Uint8Array(page)[0] ^= 1;
  s.data.journal.delete(i.tips[0]);
  await assert.rejects(openIndex(s, n.ids));
  await assert.rejects(openIndex(s));
});
test("a warm index still rejects missing and replaced pages", async () => {
  const { s, i, device } = await create(),
    cache = new Cache();
  const { next: n } = await publish(s, i, device, [item()], guard(), cache);
  const [key, bytes] = [...s.data.pages][0];
  s.data.pages.delete(key);
  await assert.rejects(openIndex(s, n.ids, cache));
  s.data.pages.set(key, new ArrayBuffer(bytes.byteLength));
  await assert.rejects(openIndex(s, n.ids, cache));
  s.data.pages.set(key, bytes);
  assert.equal((await openIndex(s, n.ids, cache)).heads.size, 1);
});
test("unsafe rows, ghost parents, duplicate identity", async () => {
  const { s, i, device } = await create();
  for (const path of [
    "../x",
    "/a",
    "a\\b",
    "config/../a",
    ".obsidian/data.json",
    "BVS-History-x/file.md",
    "file?.md",
  ]) {
    await assert.rejects(publish(s, i, device, [item(path)], guard()));
  }
  await assert.rejects(
    publish(s, i, device, [item("x.md", [hashText("ghost")])], guard()),
  );
  const j = JSON.parse(
    new TextDecoder().decode([...s.data.journal.values()][0]),
  );
  await putChecked(s, "journal", encode({ ...j, nonce: uuid() }));
  await assert.rejects(openIndex(s));
});
test("paged revisions more than 5000, immutable metadata cache", async () => {
  const { s, i, device } = await create();
  const cache = new Cache();
  const rows = Array.from({ length: 10001 }, (_, i) => item(i + ".md"));
  const { next } = await publish(s, i, device, rows, guard(), cache);
  assert.equal(next.pages.size, 2);
  assert.equal(next.heads.size, 10001);
  s.calls.length = 0;
  await openIndex(s, next.ids, cache);
  assert.equal(s.calls.filter(([op]) => op === "get").length, 0);
  const bytes = [...s.data.pages.values()][0];
  assert(s.data.pages.has(await digest(bytes)));
});
test("5,101 individual commits without a recursive stack or a fixed journal cap", async () => {
  const { s, i, device } = await create();
  let id = i.tips[0];
  for (let n = 1; n < 5101; n++) {
    const bytes = encode({
      v: 2,
      vault: s.id,
      device,
      name: "Title " + n,
      nonce: uuid(),
      prior: [id],
      at: n,
      batch: { pages: [], items: 0 },
    });
    id = hashText(new TextDecoder().decode(bytes));
    s.data.journal.set(id, bytes);
  }
  const cache = new Cache(),
    idx = await openIndex(s, i.ids, cache);
  assert.equal(idx.ids.size, 5101);
  assert.equal(idx.name, "Title 5100");
  assert.deepEqual(idx.tips, [id]);
  s.calls.length = 0;
  assert.equal((await openIndex(s, idx.ids, cache)).name, "Title 5100");
  assert.equal(s.calls.filter((c) => c[0] === "get").length, 0);
  s.data.journal.delete(i.tips[0]);
  await assert.rejects(openIndex(s, idx.ids, cache));
});

test("metadata snapshot is bounded, excludes bodies, other vaults, weak tokens and recovers from corrupt hints", async () => {
  const { s, i, device } = await create(),
    cache = new Cache();
  const { next } = await publish(s, i, device, [item()], guard(), cache);
  const bytes = encode({ test: "metadata" });
  const forbidden = await digest(bytes);
  cache.add(s.id + "/objects/" + forbidden + "/in-task", bytes);
  cache.add(uuid() + "/pages/" + forbidden + "/" + forbidden, bytes);
  cache.add(s.id + "/journal/" + forbidden + "/1:2:3:", bytes);
  const rows = cache.snapshot(s.id);
  assert.equal(rows.length, 3);
  assert(!JSON.stringify(rows).includes(forbidden));
  const tampered = structuredClone(rows);
  tampered[0][1] += " ";
  tampered.push(["invalid", {}], null);
  const nextCache = new Cache();
  nextCache.restore(s.id, tampered);
  s.calls.length = 0;
  await openIndex(s, next.ids, nextCache);
  assert.equal(s.calls.filter(([op]) => op === "get").length, 1);
  const large = encode("a".repeat(61000));
  for (let n = 0; n < 80; n++)
    cache.add(s.id + "/pages/" + hashText("" + n) + "/" + forbidden, large);
  const summary = cache.snapshot(s.id);
  assert(summary.length > 5 && summary.length < 80);
  assert(Buffer.byteLength(JSON.stringify(summary)) <= 2097152);
});
