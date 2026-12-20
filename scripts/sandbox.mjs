import { mkdir, copyFile, readFile, lstat } from "node:fs/promises";
import { join } from "node:path";
import assert from "node:assert/strict";

let folder = "test-vault";
const id = JSON.parse(await readFile("manifest.json", "utf8")).id;
assert.equal(id, "qingzhu-netdisk-private-7c41d8");
for (const segment of ["", ".obsidian", "plugins", id]) {
  folder = join(folder, segment);
  try {
    await mkdir(folder);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  const stat = await lstat(folder);
  assert.ok(stat.isDirectory() && !stat.isSymbolicLink());
}
for (const name of ["main.js", "styles.css", "manifest.json"]) {
  const from = join("dist", id, name);
  const to = join(folder, name);
  try {
    const stat = await lstat(to);
    assert.ok(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  await copyFile(from, to);
  assert.deepEqual(await readFile(to), await readFile(from));
}
console.log("Verified test vault package");
