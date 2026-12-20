const { test } = require("node:test");
const assert = require("node:assert/strict");
const { vault, inventory, MAX } = require("./fake.cjs");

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
