const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  fake,
  Http,
  Drive,
  digest,
  utf8,
  uuid,
  MAX,
  uploadId,
  validId,
  ARCHIVE_ROOT_LIMIT,
} = require("./fake.cjs");

const text = (s) => utf8(s).buffer;
const writes = (api) => api.calls.filter((r) => r.method !== "GET");
const bodies = (api) =>
  writes(api)
    .filter((r) => typeof r.body === "string")
    .map((r) => Object.fromEntries(new URLSearchParams(r.body)));

async function fixture() {
  const api = fake();
  api.allowArchive = true;
  const device = uuid();
  const id = await uploadId(device);
  const connect = (send = api.send, session = device) =>
    new Drive(new Http(send, () => {}), {
      root: api.root,
      id: session,
      access: "fake-access",
      name: "test",
    });
  const drive = connect();
  await drive.initialize("test");
  await drive.channel(device, true);
  api.calls.length = 0;
  api.uploads.length = 0;
  return {
    api,
    drive,
    device,
    id,
    connect,
    dir: api.root + "/archives-v1/" + id,
  };
}

test("legacy sync-bound archives remain readable, but even the original device cannot write or retire", async () => {
  const { api, drive, device } = await fixture();
  const dir = api.root + "/archives-v1/" + device;
  const data = text("legacy block"),
    hash = await digest(data);
  const root = text(JSON.stringify({ blocks: [hash] })),
    key = await digest(root);
  const shard = dir + "/blocks/" + hash.slice(0, 2);
  for (const path of [
    api.root + "/archives-v1",
    dir,
    dir + "/roots",
    dir + "/blocks",
    shard,
  ])
    api.add(path);
  api.add(shard + "/" + hash + ".bin", data);
  api.add(dir + "/roots/" + key + ".json", root);
  await assert.rejects(drive.archive(device, true), /上传库与本机不匹配/);
  assert.equal(api.calls.length, 0);
  assert.deepEqual(await drive.archiveSources(), [device]);
  const reader = await drive.archive(device, false);
  assert.deepEqual(await reader.roots(), [key]);
  assert.deepEqual(await reader.get("root", key), root);
  assert.deepEqual(await reader.get("block", hash), data);
  for (const kind of ["block", "root"])
    await assert.rejects(reader.put(kind, hash, data), /只读/);
  assert.equal(reader.retire, undefined);
  assert.equal(writes(api).length, 0);
});

test("archive: same-prefix writes reuse directory metadata and verify server IDs without rescanning; cope with a concurrent put", async () => {
  const { api, drive, id, dir } = await fixture();
  const a = await drive.archive(id, true);
  const seen = new Map();
  let first, second;
  for (let i = 0; i <= 256; i++) {
    second = text("data" + i);
    const prefix = (await digest(second)).slice(0, 2);
    first = seen.get(prefix);
    if (first) break;
    seen.set(prefix, second);
  }
  const hash = await digest(first),
    key = await digest(second);
  assert.equal(await a.put("block", hash, first), true);
  api.calls.length = 0;
  assert.equal(await a.put("block", key, second), true);
  assert.deepEqual(
    api.calls
      .filter((r) => r.url.includes("method=list"))
      .map((r) => new URL(r.url).searchParams.get("dir")),
    [dir + "/roots"],
  );
  assert.equal(
    api.calls.filter((r) => r.url.includes("method=filemetas")).length,
    1,
  );
  assert.equal(bodies(api).filter((f) => f.isdir === "1").length, 0);
  assert.equal(await a.put("root", key, second), true);
  const other = dir + "/roots/" + hash + ".json";
  api.add(other, first);
  assert.equal(await a.put("root", hash, first), false);
  assert.equal(api.uploads.length, 2);
  assert.deepEqual(await a.get("root", hash), first);
});

test("archive: a full-size block works with a minimal create reply; truncated downloads fail", async () => {
  const { api, connect, id } = await fixture();
  const drive = connect(async (req) => {
    const result = await api.send(req);
    if (req.url.includes("method=create"))
      return { status: 200, json: { path: result.json.path } };
    return result;
  });
  const a = await drive.archive(id, true);
  const data = new ArrayBuffer(MAX),
    hash = await digest(data);
  assert.equal(await a.put("block", hash, data), true);
  assert.deepEqual(await a.get("block", hash), data);
  api.nodes.get(api.uploads.at(-1)).data = data.slice(0, -1);
  await assert.rejects(a.get("block", hash), /下载不完整/);
});

test("archive: only the uploader can append; sync cannot discover blocks or roots; restore never writes", async () => {
  const { api, drive, id, device, connect, dir } = await fixture();
  const before = new Map(api.nodes);
  const data = text("block"),
    hash = await digest(data);
  const empty = await drive.archive(id, false);
  assert.deepEqual(await empty.roots(), []);
  assert.equal(empty.incomplete(), false);
  await assert.rejects(empty.get("block", hash));
  await assert.rejects(empty.put("root", hash, data));
  assert.equal(writes(api).length, 0);
  await assert.rejects(
    connect(api.send, uuid()).archive(id, true),
    /上传库与本机不匹配/,
  );
  const a = await drive.archive(id, true);
  assert.equal(await a.put("block", hash, data), true);
  assert.deepEqual(await a.roots(), []);
  const root = text('{"blocks":["' + hash + '"]}'),
    key = await digest(root);
  assert.equal(await a.put("root", key, root), true);
  assert.deepEqual(await a.roots(), [key]);
  for (const f of bodies(api)) {
    assert.equal(f.rtype, "0");
    assert(
      f.path === api.root + "/archives-v1" ||
        f.path === dir ||
        f.path.startsWith(dir + "/"),
    );
  }
  assert.deepEqual(api.uploads, [
    dir + "/blocks/" + hash.slice(0, 2) + "/" + hash + ".bin",
    dir + "/roots/" + key + ".json",
  ]);
  for (const [path, node] of before) assert.equal(api.nodes.get(path), node);
  api.calls.length = 0;
  assert.deepEqual(await drive.sources(), [device]);
  assert.deepEqual(await (await drive.channel(device)).list(), []);
  assert(
    !api.calls.some((c) => decodeURIComponent(c.url).includes("archives-v1")),
  );
  const reader = await drive.archive(id, false);
  assert.deepEqual(await reader.roots(), [key]);
  assert.deepEqual(await reader.get("root", key), root);
  assert.deepEqual(await reader.get("block", hash), data);
  await assert.rejects(reader.put("block", hash, data));
  assert.equal(writes(api).length, 0);
});

test("archive: verify vault, type, object name, size and digest before any write", async () => {
  const { api, drive, id } = await fixture();
  await assert.rejects(drive.archive("../bad", true));
  await assert.rejects(drive.archive(uuid(), true));
  const a = await drive.archive(id, true);
  const data = text("a"),
    key = await digest(data);
  for (const [kind, hash] of [
    ["other", key],
    ["root", "../" + key],
    ["block", key.toUpperCase()],
    ["root", key.slice(1)],
    ["block", [key]],
  ]) {
    await assert.rejects(a.get(kind, hash));
    await assert.rejects(a.put(kind, hash, data));
  }
  await assert.rejects(a.put("block", key, new ArrayBuffer(0)));
  await assert.rejects(a.put("root", key, new ArrayBuffer(MAX + 1)));
  await assert.rejects(a.put("block", key, text("b")));
  for (const mode of [undefined, null, 1, "true"])
    await assert.rejects(drive.archive(id, mode));
  await assert.rejects(drive.archive("../bad", false));
  assert.deepEqual(await (await drive.archive(id, false)).roots(), []);
  assert.equal(writes(api).length, 0);
});

test("archive: same-name objects are downloaded and checked even on dedup; no overwrite on corruption", async () => {
  const { api, drive, id } = await fixture();
  const a = await drive.archive(id, true);
  for (const kind of ["block", "root"]) {
    const data = text(kind),
      key = await digest(data);
    assert.equal(await a.put(kind, key, data), true);
    const item = api.nodes.get(api.uploads.at(-1));
    api.calls.length = 0;
    assert.equal(await a.put(kind, key, data), false);
    item.data = text(kind.toUpperCase());
    await assert.rejects(a.get(kind, key), /校验/);
    await assert.rejects(a.put(kind, key, data), /校验/);
    const retry = await drive.archive(id, true);
    await assert.rejects(retry.put(kind, key, data), /校验/);
    assert.equal(writes(api).length, 0);
    assert.deepEqual(item.data, text(kind.toUpperCase()));
  }
});

test("archive: a lost commit response is recoverable without another upload; a corrupt first read fails", async () => {
  const { api, connect, id } = await fixture();
  let lost = true;
  const drive = connect(async (req) => {
    const result = await api.send(req);
    if (
      req.url.includes("method=create") &&
      new URLSearchParams(req.body).get("isdir") === "0"
    ) {
      if (lost) {
        lost = false;
        throw Error("lost response");
      }
      result.json.data = text("wrong");
    }
    return result;
  });
  const a = await drive.archive(id, true);
  const data = text("first"),
    hash = await digest(data);
  await assert.rejects(a.put("block", hash, data), /网络/);
  api.calls.length = 0;
  assert.equal(await a.put("block", hash, data), false);
  assert.equal(writes(api).length, 0);
  const root = text("right");
  await assert.rejects(a.put("root", await digest(root), root), /校验/);
  assert.equal(api.uploads.length, 2);
});

test("archive: enumerate every page, reject foreign or malformed roots, reuse positive lookups only", async () => {
  const { api, drive, id, dir } = await fixture();
  const a = await drive.archive(id, true);
  const data = text("first"),
    hash = await digest(data);
  await a.put("root", hash, data);
  const roots = dir + "/roots/";
  for (let n = 0; n < 100; n++) {
    const raw = text(String(n));
    api.add(roots + (await digest(raw)) + ".json", raw);
  }
  api.calls.length = 0;
  assert.equal((await a.roots()).length, 101);
  await a.get("root", hash);
  assert.equal(
    api.calls.filter((r) => r.url.includes("method=list")).length,
    2,
  );
  const other = roots + "a".repeat(64) + ".json";
  const reader = await drive.archive(id, false);
  const next = text("next"),
    nextId = await digest(next);
  for (const [path, bytes] of [
    [roots + "extra", data],
    [other, undefined],
    [other, new ArrayBuffer(0)],
    [other, new ArrayBuffer(MAX + 1)],
  ]) {
    api.add(path, bytes);
    await assert.rejects(a.roots());
    await assert.rejects(a.put("block", nextId, next));
    await assert.rejects(a.put("root", nextId, next));
    assert.equal((await reader.roots()).length, 101);
    assert.equal(reader.incomplete(), true);
    assert.deepEqual(await reader.get("root", hash), data);
    assert.equal(reader.incomplete(), true);
    api.nodes.delete(path);
  }
  assert.equal((await reader.roots()).length, 101);
  assert.equal(reader.incomplete(), false);
  assert.equal(writes(api).length, 0);
});

test("archive: malformed listing rows only allow recovery of verified roots, never new writes", async () => {
  const { api, connect, drive, id, dir } = await fixture();
  const data = text("intact"),
    key = await digest(data);
  await (await drive.archive(id, true)).put("root", key, data);
  api.calls.length = 0;
  const next = text("new"),
    nextId = await digest(next);
  for (const corrupt of [
    () => null,
    (row) => ({ ...row, path: dir + "/outside" }),
    (row) => ({ ...row, isdir: 2 }),
    (row) => ({ ...row }),
    (row) => ({
      ...row,
      server_filename: nextId + ".json",
      path: dir + "/roots/" + nextId + ".json",
      fs_id: [row.fs_id],
    }),
    (row) => ({
      ...row,
      server_filename: nextId + ".json",
      path: dir + "/roots/" + nextId + ".json",
      fs_id: "invalid",
    }),
  ]) {
    const damaged = connect(async (req) => {
      const reply = await api.send(req);
      if (new URL(req.url).searchParams.get("dir") === dir + "/roots")
        reply.json.list.push(corrupt(reply.json.list[0]));
      return reply;
    });
    const reader = await damaged.archive(id, false);
    assert.deepEqual(await reader.roots(), [key]);
    assert.equal(reader.incomplete(), true);
    assert.deepEqual(await reader.get("root", key), data);
    const writer = await damaged.archive(id, true);
    await assert.rejects(writer.roots());
    await assert.rejects(writer.put("block", nextId, next));
    await assert.rejects(writer.put("root", nextId, next));
  }
  assert.equal(writes(api).length, 0);
});

test("archive: an unreadable listing is not an empty list or a complete scan", async () => {
  const { connect, api, dir, id } = await fixture();
  const reader = await connect((req) =>
    new URL(req.url).searchParams.get("dir") === dir + "/roots"
      ? { status: 200, json: { errno: 0, list: null } }
      : api.send(req),
  ).archive(id, false);
  await assert.rejects(reader.roots(), /目录响应不完整/);
  assert.equal(reader.incomplete(), true);
  assert.equal(writes(api).length, 0);
});

test("upload-only ID is stable, distinct and bound to this device; disaster recovery needs no sync metadata", async () => {
  const { api, drive, connect, device, id: target } = await fixture();
  assert(validId(target));
  assert.notEqual(target, device);
  assert.equal(target, await uploadId(device));
  assert.notEqual(target, await uploadId(uuid()));
  await assert.rejects(uploadId("invalid"));
  assert.deepEqual(await drive.archiveSources(), []);
  await assert.rejects(drive.archive(device, true));
  await assert.rejects(drive.archive(await uploadId(uuid()), true));
  assert.equal(writes(api).length, 0);
  const writer = await drive.archive(target, true);
  const data = text("independent"),
    key = await digest(data);
  await writer.put("block", key, data);
  await writer.put("root", key, data);
  assert(!api.nodes.has(api.root + "/vaults/" + target));
  api.add(api.root + "/archives-v1/non-vault");
  api.add(api.root + "/archives-v1/" + uuid(), data);
  const restore = connect(api.send, uuid());
  const n = writes(api).length;
  assert.deepEqual(await restore.archiveSources(), [target]);
  const read = await restore.archive(target, false);
  assert.deepEqual(await read.roots(), [key]);
  assert.deepEqual(await read.get("root", key), data);
  assert.deepEqual(await read.get("block", key), data);
  await assert.rejects(read.put("block", key, data));
  await assert.rejects(restore.archive(target, true));
  assert.equal(writes(api).length, n);
  assert(
    !api.calls.some((c) => decodeURIComponent(c.url).includes("/vaults/")),
  );
});

test("two stores cannot reuse a stale budget after the other publishes the last version", async () => {
  const { api, drive, id, connect } = await fixture();
  const a = await drive.archive(id, true);
  const b = await connect().archive(id, true);
  const data = text("initial");
  await a.put("block", await digest(data), data);
  for (let i = 0; i < 11; i++) {
    const root = text("snapshot-" + i);
    await b.put("root", await digest(root), root);
  }
  api.calls.length = 0;
  const next = text("extra");
  await assert.rejects(a.put("block", await digest(next), next), /第 11 个/);
  assert.equal(writes(api).length, 0);
});

test("external changes after a commit invalidate the previous budget before uploading a new block", async () => {
  const { api, drive, id, dir } = await fixture();
  const writer = await drive.archive(id, true);
  const saved = text("old");
  assert(await writer.put("root", await digest(saved), saved));
  for (let i = 1; i < 11; i++) {
    const data = text(String(i));
    api.add(dir + "/roots/" + (await digest(data)) + ".json", data);
  }
  api.calls.length = 0;
  const next = text("new");
  await assert.rejects(
    writer.put("block", await digest(next), next),
    /第 11 个/,
  );
  assert.equal(writes(api).length, 0);
});

test("overlapping writers refuse a second operation; a failed upload releases the lock", async () => {
  const { api, id, connect } = await fixture();
  let signal, release;
  const started = new Promise((resolve) => {
    signal = resolve;
  });
  const paused = new Promise((resolve) => {
    release = resolve;
  });
  const a = await connect(async (req) => {
    if (req.url.includes("method=precreate")) {
      signal();
      await paused;
      throw Error("interrupted");
    }
    return api.send(req);
  }).archive(id, true);
  const b = await connect().archive(id, true);
  const data = text("new"),
    key = await digest(data);
  const first = a.put("block", key, data);
  await started;
  try {
    await assert.rejects(b.put("block", key, data), /正在上传/);
  } finally {
    release();
    await assert.rejects(first, /网络/);
  }
  assert(await b.put("block", key, data));
  assert.equal(api.uploads.length, 1);
});

test("a block vanishing before the final manifest cannot produce a new recovery point", async () => {
  const { api, drive, id } = await fixture();
  const a = await drive.archive(id, true);
  const data = text("initial");
  await a.put("block", await digest(data), data);
  api.nodes.delete(api.uploads.at(-1));
  api.calls.length = 0;
  const root = text("root");
  await assert.rejects(a.put("root", await digest(root), root), /变化/);
  assert.equal(writes(api).length, 0);
});

test("rolling limit guards fresh stores before mkdir but never prevents another upload vault", async () => {
  assert.equal(ARCHIVE_ROOT_LIMIT, 10);
  const { api, drive, connect, target, block, data } = await rolling(11);
  const retry = await drive.archive(target, true);
  const extra = text("new"),
    key = await digest(extra);
  for (const kind of ["block", "root"])
    await assert.rejects(retry.put(kind, key, extra), /第 11 个/);
  assert.equal(await retry.put("block", block, data), false);
  assert.equal(writes(api).length, 0);
  const other = uuid();
  const b = await connect(api.send, other).archive(await uploadId(other), true);
  assert(await b.put("block", block, data));
});

test("reject malformed or unexpectedly missing shards before any new object; do not probe nonexistent siblings", async () => {
  const { api, drive, id, dir, connect } = await fixture();
  const writer = await drive.archive(id, true);
  const data = text("content"),
    hash = await digest(data);
  await writer.put("root", hash, data);
  api.add(dir + "/blocks");
  const prefix = dir + "/blocks/" + hash.slice(0, 2);
  api.add(prefix);
  const bad =
    prefix + "/" + (hash.startsWith("bb") ? "a" : "b").repeat(64) + ".bin";
  api.add(bad, data);
  api.calls.length = 0;
  const retry = await drive.archive(id, true);
  await assert.rejects(retry.put("block", hash, data));
  assert(api.calls.some((c) => decodeURIComponent(c.url).includes(prefix)));
  assert.equal(writes(api).length, 0);
  const reader = await drive.archive(id, false);
  assert.deepEqual(await reader.get("root", hash), data);
  const broken = await connect((req) =>
    new URL(req.url).searchParams.get("dir") === prefix
      ? { status: 200, json: { errno: -9 } }
      : api.send(req),
  ).archive(id, true);
  await assert.rejects(broken.put("block", hash, data));
  assert.equal(writes(api).length, 0);
});

const quotaCalls = (api) =>
  api.calls.filter((r) => new URL(r.url).pathname === "/api/quota");
const removals = (api) =>
  bodies(api)
    .filter((f) => f.filelist)
    .map((f) => JSON.parse(f.filelist));
async function rolling(count = 0) {
  const f = await fixture();
  const target = f.id;
  const writer = await f.drive.archive(target, true);
  const dir = f.api.root + "/archives-v1/" + target;
  const data = text("payload"),
    block = await digest(data);
  const roots = [];
  const rootPath = (key) => dir + "/roots/" + key + ".json";
  const blockPath = dir + "/blocks/" + block.slice(0, 2) + "/" + block + ".bin";
  if (count) {
    await writer.put("block", block, data);
    for (let i = 0; i < count; i++) {
      const body = text("version-" + i);
      const id = await digest(body);
      await writer.put("root", id, body, roots);
      roots.push(id);
    }
    f.api.calls.length = 0;
  }
  return { ...f, dir, writer, target, data, block, roots, rootPath, blockPath };
}

test("upload quota: preview is optional; missing or invalid capacity fails closed before any mkdir", async () => {
  const { drive, target, api, writer, block, data } = await rolling();
  const read = await drive.archive(target, false);
  api.quota = { errno: 0, total: 200, used: 50, expire: true };
  assert.equal(await read.available(), 150);
  for (const bad of [
    { errno: 111 },
    { used: undefined },
    { total: undefined },
    { used: "20" },
    { used: -5 },
    { total: 0.2 },
    { total: 2 ** 54 },
    { used: 201 },
  ]) {
    api.quota = { errno: 0, total: 200, used: 0, ...bad };
    await assert.rejects(writer.put("block", block, data), /容量|空间/);
    assert.deepEqual(await read.roots(), []);
  }
  api.quota = { errno: 0, total: 200, used: 200 };
  assert.equal(await read.available(), 0);
  await assert.rejects(writer.put("block", block, data), /不足/);
  assert.equal(writes(api).length, 0);
});
test("upload quota: use free bytes once per new object even with delayed server accounting", async () => {
  const { writer, api, block, data } = await rolling();
  api.quota = { errno: 0, total: 100, used: 100 - data.byteLength * 2 };
  await writer.put("block", block, data);
  assert.equal(await writer.put("block", block, data), false);
  const second = text("1234567");
  assert(await writer.put("block", await digest(second), second));
  assert.equal(quotaCalls(api).length, 1);
  api.calls.length = 0;
  const third = text("x");
  await assert.rejects(
    writer.put("root", await digest(third), third, []),
    /不足/,
  );
  assert.equal(quotaCalls(api).length, 1);
  assert.equal(writes(api).length, 0);
});
test("quota refresh at commit blocks new root, never prevents dedup or read-only recovery", async () => {
  const { writer, api, target, drive, block, data, roots } = await rolling(1);
  const extra = text("extra");
  await writer.put("block", await digest(extra), extra);
  api.quota.used = api.quota.total;
  await assert.rejects(writer.put("root", block, data, roots), /不足/);
  assert.equal(quotaCalls(api).length, 2);
  api.calls.length = 0;
  api.quota = { errno: 429 };
  assert.equal(await writer.put("block", block, data), false);
  assert.equal(
    await writer.put("root", roots[0], text("version-0"), roots),
    false,
  );
  const read = await drive.archive(target, false);
  assert.deepEqual(await read.roots(), roots);
  assert.deepEqual(await read.get("block", block), data);
  assert.equal(quotaCalls(api).length, 0);
  assert.equal(writes(api).length, 0);
});

test("independent uploads cannot reuse a stale budget spent by another local writer", async () => {
  const { api, target, drive, writer, block, data } = await rolling();
  const other = await drive.archive(target, true);
  api.quota = { errno: 0, total: 14, used: 0 };
  assert(await writer.put("block", block, data));
  api.quota.used = 7;
  const second = text("1234567");
  assert(await other.put("block", await digest(second), second));
  api.quota.used = 14;
  api.calls.length = 0;
  const extra = text("x");
  await assert.rejects(writer.put("block", await digest(extra), extra), /不足/);
  assert.equal(writes(api).length, 0);
});
test("independent writes: retrying a lost create response verifies the object without respending bytes", async () => {
  const { api, target, connect, block, data } = await rolling();
  api.quota = { errno: 0, total: 7, used: 0 };
  let lost = false;
  const writer = await connect(async (req) => {
    const res = await api.send(req);
    if (
      !lost &&
      req.url.includes("method=create") &&
      new URLSearchParams(req.body).get("isdir") === "0"
    ) {
      lost = true;
      throw Error("lost create response");
    }
    return res;
  }).archive(target, true);
  await assert.rejects(writer.put("block", block, data), /网络/);
  api.calls.length = 0;
  assert.equal(await writer.put("block", block, data), false);
  const extra = text("x");
  await assert.rejects(writer.put("block", await digest(extra), extra), /不足/);
  assert.equal(writes(api).length, 0);
});
test("upload-only 11th point allows verified reuse only; read-only handles have no retirement", async () => {
  const { api, drive, target, writer, roots, block, data } = await rolling(11);
  assert.equal((await drive.archive(target, false)).retire, undefined);
  assert.deepEqual(await writer.roots(), roots);
  const extra = text("extra");
  for (const kind of ["block", "root"])
    await assert.rejects(
      writer.put(kind, await digest(extra), extra),
      /上限|清理|保留/,
    );
  assert.equal(await writer.put("block", block, data), false);
  assert.equal(
    await writer.put("root", roots[0], text("version-0"), roots),
    false,
  );
  assert.equal(writes(api).length, 0);
});
test("upload-only: one shard beyond 50,000 objects and 12 GiB is paged and deduplicated without probing untouched siblings", async () => {
  const { api, target, dir, connect, data, block, blockPath } =
    await rolling(1);
  const shard = blockPath.slice(0, blockPath.lastIndexOf("/"));
  const untouched = dir + "/blocks/" + (block.startsWith("ff") ? "00" : "ff");
  api.add(untouched);
  let lastStart = 0;
  const drive = connect((req) => {
    const q = new URL(req.url).searchParams;
    if (q.get("dir") === untouched) assert.fail("unexpected shard listing");
    if (q.get("dir") !== shard) return api.send(req);
    const start = Number(q.get("start"));
    lastStart = Math.max(start, lastStart);
    const list = [];
    for (let n = start; n < start + Number(q.get("limit")) && n <= 50000; n++) {
      if (n === 50000) list.push(api.nodes.get(blockPath));
      else {
        const name =
          block.slice(0, 2) + n.toString(16).padStart(62, "0") + ".bin";
        list.push({
          server_filename: name,
          path: shard + "/" + name,
          fs_id: 1000 + n,
          isdir: 0,
          size: MAX,
        });
      }
    }
    return { status: 200, json: { errno: 0, list } };
  });
  const writer = await drive.archive(target, true);
  assert.equal(await writer.put("block", block, data), false);
  assert.equal(lastStart, 50000);
  assert.equal(writes(api).length, 0);
  const root = text("fresh root");
  assert(await writer.put("root", await digest(root), root));
  const reader = await drive.archive(target, false);
  assert.deepEqual(await reader.get("block", block), data);
});
test("quota is refreshed before the first new byte beyond 64 MiB", async () => {
  const { connect, target, api } = await rolling();
  let current;
  const writer = await connect((req) => {
    if (new URL(req.url).searchParams.get("method") === "precreate") {
      const path = new URLSearchParams(req.body).get("path");
      return {
        status: 200,
        json: { return_type: 2, info: api.add(path, current) },
      };
    }
    return api.send(req);
  }).archive(target, true);
  for (let i = 0; i < 16; i++) {
    const data = new Uint8Array(MAX);
    data[0] = i;
    current = data.buffer;
    assert(await writer.put("block", await digest(current), current));
  }
  assert.equal(quotaCalls(api).length, 1);
  api.quota.used = api.quota.total;
  const extra = text("x");
  await assert.rejects(writer.put("block", await digest(extra), extra), /不足/);
  assert.equal(quotaCalls(api).length, 2);
  assert.equal(
    [...api.nodes.keys()].filter((p) => p.endsWith(".bin")).length,
    16,
  );
});
test("concurrent 11th point must stop another block or root before write", async () => {
  for (const kind of ["block", "root"]) {
    const { api, target, roots, rootPath, connect } = await rolling(10);
    const writer = await connect(async (req) => {
      const res = await api.send(req);
      if (new URL(req.url).pathname === "/api/quota") {
        const other = text("another upload");
        api.add(rootPath(await digest(other)), other);
      }
      return res;
    }).archive(target, true);
    const data = text("new");
    await assert.rejects(
      writer.put(
        kind,
        await digest(data),
        data,
        kind === "root" ? roots : undefined,
      ),
    );
    assert.equal(writes(api).length, 0);
  }
});
test("concurrent 11th point during slice upload must stop root publication", async () => {
  const { api, target, roots, rootPath, connect } = await rolling(10);
  const writer = await connect(async (req) => {
    const res = await api.send(req);
    if (new URL(req.url).searchParams.get("method") === "upload") {
      const other = text("different root");
      api.add(rootPath(await digest(other)), other);
    }
    return res;
  }).archive(target, true);
  const body = text("new root"),
    key = await digest(body);
  await assert.rejects(writer.put("root", key, body, roots), /变化/);
  assert(!api.nodes.has(rootPath(key)));
  assert.equal((await writer.roots()).length, 11);
});
test("retire block: a new reference during final shard pagination aborts before delete", async () => {
  const { api, connect, target, roots, block, blockPath, rootPath } =
    await rolling(10);
  let reads = 0;
  const writer = await connect(async (req) => {
    const q = new URL(req.url).searchParams;
    const result = await api.send(req);
    if (
      q.get("dir") === blockPath.slice(0, blockPath.lastIndexOf("/")) &&
      ++reads === 3
    )
      api.add(rootPath(block), text("payload"));
    return result;
  }).archive(target, true);
  await assert.rejects(writer.retire("block", block, roots));
  assert.equal(removals(api).length, 0);
  assert(api.nodes.has(blockPath));
});
for (const change of [
  "retained id",
  "retained size",
  "oldest id",
  "between retirements",
  "mid-download",
]) {
  test(
    "verified roots remain pinned before retirement: " + change,
    async () => {
      const { api, connect, target, roots, rootPath, block, blockPath } =
        await rolling(11);
      const key = roots[change === "oldest id" ? 0 : 1];
      const path = rootPath(key);
      const writer = await connect(async (req) => {
        const result = await api.send(req);
        if (
          change === "mid-download" &&
          new URL(req.url).searchParams.get("path") === path
        )
          api.nodes.get(path).fs_id += 10000;
        return result;
      }).archive(target, true);
      await writer.get("root", key);
      const second = change === "between retirements";
      if (second) await writer.retire("root", roots[0], roots);
      if (change === "retained size") api.nodes.get(path).size++;
      else if (change !== "mid-download") api.nodes.get(path).fs_id += 10000;
      api.calls.length = 0;
      await writer.roots();
      if (second)
        await assert.rejects(
          writer.retire("block", block, roots.slice(1)),
          /变化/,
        );
      else await assert.rejects(writer.retire("root", roots[0], roots), /变化/);
      assert.equal(removals(api).length, 0);
      assert(api.nodes.has(second ? blockPath : rootPath(roots[0])));
    },
  );
}
test("a changed root cannot overwrite the writer's original receipt via another get", async () => {
  const { api, writer, roots, rootPath, block } = await rolling(10);
  await writer.get("root", roots[0]);
  api.nodes.get(rootPath(roots[0])).fs_id += 10000;
  await writer.roots();
  await assert.rejects(writer.get("root", roots[0]), /变化/);
  await assert.rejects(writer.retire("block", block, roots), /变化/);
  assert.equal(removals(api).length, 0);
});
test("rolling retire: only the exact expected 11 roots then 10 permit one file each; a missing block is idempotent", async () => {
  const { api, writer, roots, block, rootPath, blockPath, dir } =
    await rolling(11);
  const keep = roots.slice(1);
  for (const [kind, key, bad] of [
    ["root", roots[0], keep],
    ["root", roots[0], [...keep, keep[1]]],
    ["root", roots[0], [...keep, block]],
    ["root", block, roots],
    ["block", block, roots],
    ["block", block, keep],
    ["root", "../" + roots[0], roots],
    ["block", block.toUpperCase(), keep],
    ["other", roots[0], roots],
  ])
    await assert.rejects(writer.retire(kind, key, bad));
  assert.equal(removals(api).length, 0);
  await writer.retire("root", roots[0], [...roots].reverse());
  assert.deepEqual(await writer.roots(), keep);
  await assert.rejects(writer.retire("root", roots[1], keep));
  await writer.retire("block", block, keep);
  await writer.retire("block", block, keep);
  assert.deepEqual(removals(api), [[rootPath(roots[0])], [blockPath]]);
  assert(api.nodes.has(dir + "/roots"));
  const prefix = blockPath.slice(0, blockPath.lastIndexOf("/"));
  assert(api.nodes.has(prefix));
  api.nodes.delete(prefix);
  await assert.rejects(writer.retire("block", block, keep));
  assert.equal(removals(api).length, 2);
});
for (const change of [
  "same-size bytes",
  "id",
  "directory",
  "new root",
  "changed root",
  "path",
]) {
  test(
    "retire aborts if " + change + " changes during validation",
    async () => {
      const { api, connect, target, roots, block, blockPath, rootPath } =
        await rolling(10);
      let changed = false;
      const writer = await connect(async (req) => {
        const res = await api.send(req);
        if (
          !changed &&
          new URL(req.url).searchParams.get("path") === blockPath
        ) {
          changed = true;
          const item = api.nodes.get(blockPath);
          if (change === "same-size bytes") item.data = text("PAYLOAD");
          if (change === "id") item.fs_id += 10000;
          if (change === "directory") item.isdir = 1;
          if (change === "new root") api.add(rootPath(block), text("payload"));
          if (change === "changed root")
            api.nodes.get(rootPath(roots[3])).fs_id += 10000;
          if (change === "path") item.path = blockPath + "x";
        }
        return res;
      }).archive(target, true);
      await assert.rejects(writer.retire("block", block, roots));
      assert(changed);
      assert(api.nodes.has(blockPath));
      assert.equal(removals(api).length, 0);
    },
  );
}
for (const issue of [
  "lost",
  "wrong reply",
  "no delete",
  "changed roots",
  "null item",
  "async reply",
]) {
  test("retire stops on uncertain delete: " + issue, async () => {
    const { api, connect, target, roots, block, rootPath } = await rolling(10);
    const writer = await connect(async (req) => {
      if (!req.url.includes("method=filemanager")) return api.send(req);
      if (issue === "no delete") return { status: 200, json: { errno: 0 } };
      const reply = await api.send(req);
      if (issue === "lost") throw Error("lost");
      if (issue === "wrong reply") reply.json.info[0].path = rootPath(roots[0]);
      if (issue === "null item") reply.json.info[0] = null;
      if (issue === "async reply") reply.json.taskid = "task";
      if (issue === "changed roots") api.add(rootPath(block), text("payload"));
      return reply;
    }).archive(target, true);
    await assert.rejects(
      writer.retire("block", block, roots),
      issue === "null item" || issue === "async reply"
        ? /网盘未确认/
        : undefined,
    );
    if (issue === "lost") {
      await writer.retire("block", block, roots);
      assert.equal(removals(api).length, 1);
    }
    assert(roots.every((key) => api.nodes.has(rootPath(key))));
  });
}
