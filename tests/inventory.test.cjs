const { test } = require("node:test");
const assert = require("node:assert/strict");
const { vault, inventory, MAX, isSyncPath, hasControl } = require("./fake.cjs");

test("remote path rules match local portability, never substitute a default config folder", () => {
  for (let n = 0; n < 32; ++n) {
    const path = "work/" + String.fromCharCode(n) + "a.md";
    assert(hasControl(path));
    assert(!isSyncPath(path));
    assert.equal(inventory(vault({ [path]: "x" })).summary.review, 1);
  }
  for (const path of [
    "",
    "x/../y",
    "a//b",
    ".settings/x",
    "a/.x",
    "BVS-History-old/x",
    "nul.txt",
    "x/" + "x".repeat(256),
    "a/".repeat(512) + "b",
  ]) {
    assert.equal(isSyncPath(path), false, path);
  }
  const v = vault({
    "My Settings/docs.md": "private",
    "my settings/private.md": "private",
    "笔记/😀 内容.md": "ok",
  });
  v.configDir = "My Settings";
  assert(isSyncPath("笔记/😀 内容.md"));
  assert.deepEqual(
    inventory(v).accepted.map((f) => f.path),
    ["笔记/😀 内容.md"],
  );
});

test("reject ambiguous configuration aliases before enumerating any file", () => {
  const { pinConfig } = require("./fake.cjs");
  for (const configDir of [
    "Settings.",
    "Settings /nested",
    "Settings/..",
    "Settings/.",
    ".bvs-history-v1.",
    "/root",
    "A//B",
    "CON",
    "A:B",
  ]) {
    const v = { configDir, getFiles: () => assert.fail("must not list") };
    assert.throws(() => inventory(v), /invalid config/);
    assert.throws(() => pinConfig(v), /invalid config/);
  }
  const v = vault({
    "work/My Settings/note.md": "private",
    "work/todo.md": "ok",
  });
  v.configDir = "Work\\My Settings/";
  assert.deepEqual(
    inventory(v).accepted.map((x) => x.path),
    ["work/todo.md"],
  );
  const check = pinConfig(v);
  check();
  v.configDir = "work";
  assert.throws(check, /配置目录/);
});

test("old export and restore folders remain excluded without disabling normal attachments", () => {
  const v = vault({
    "folder/note.md": "n",
    "folder/p.png": "png",
    "folder/empty.md": "",
    "other.md": "o",
    "config/data.md": "secret",
    ".hidden.md": "s",
    "BVS-Export-x/part-0001.zip": "x",
    "BVS-Restore-旧备份/old/b.md": "b",
    "huge.md": new ArrayBuffer(MAX),
    "folder/user.zip": "attachment",
  });
  const { accepted, summary } = inventory(v);
  assert.equal(summary.excluded, 4);
  assert.equal(accepted.length, 6);
  assert(accepted.some((f) => f.path === "folder/user.zip"));
  assert(!accepted.some((f) => f.path.startsWith("BVS-")));
  assert.equal(v.entries.size, 10);
});

test("reject ambiguous and unsafe sync paths independently of archive support", () => {
  for (const paths of [
    ["../a"],
    ["x\\y"],
    ["a", "A"],
    [".obsidian/data"],
    ["config/secrets"],
    ["NUL.txt"],
    ["a/b", "A/c"],
    ["a/../b"],
    ["a."],
    ["a", "a/b"],
  ]) {
    const v = vault(Object.fromEntries(paths.map((p) => [p, "test"])));
    assert.equal(inventory(v).accepted.length, 0, paths.join(","));
  }
});
