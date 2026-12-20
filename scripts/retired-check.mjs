import assert from "node:assert/strict";
import { verifyRelease } from "./public-files.mjs";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Development only. Check both unbundled sources and the actual release inputs.
const project = fileURLToPath(new URL("../", import.meta.url));
const read = (file) => readFile(join(project, file), "utf8");
const { id } = JSON.parse(await read("manifest.json"));
const dist = join("dist", id);
assert.deepEqual((await readdir(dist)).sort(), [
  "main.js",
  "manifest.json",
  "styles.css",
]);
for (const file of ["styles.css", "manifest.json"])
  assert.ok(
    (await read(join(dist, file))) === (await read(file)),
    "成品与源码不一致：" + file,
  );
const checks = [
  ["旧展示名", /青竹网盘|青竹已暂停|青竹私测项目/],
  ["旧存档写开关", /\buploadOnly\b|\.archive\(\s*id,\s*write,\s*write/],
  [
    "旧容量上限",
    /ARCHIVE_(BYTE|OBJECT)_LIMIT|超过电脑存档 12 GiB|已达到 10 份电脑存档上限/,
  ],
  ["非独占还原", /\.adapter\.writeBinary\(\s*path,\s*data\s*\)/],
  ["无基线暂存", /["']\/BVS-History-["']\s*\+/],
  ["旧探针", /旧探针数据|\blarge\s*=\s*initial\.accepted\.filter/],
  ["旧 ZIP 操作", /另存为 ZIP|本地 ZIP 导出|恢复旧备份|旧版 ZIP|备份到网盘/],
];
const failures = [];
const files = (await readdir(join(project, "src"), { recursive: true }))
  .filter((name) => name.endsWith(".ts"))
  .map((name) => join("src", name));
for (const file of [
  ...files,
  join(dist, "main.js"),
  join(dist, "manifest.json"),
]) {
  const code = (await read(file)).replace(/\\u([\da-f]{4})/gi, (_, h) =>
    String.fromCharCode(parseInt(h, 16)),
  );
  for (const [label, pattern] of checks)
    if (pattern.test(code)) failures.push(file + ": " + label);
}
for (const file of ["styles.css", join(dist, "styles.css")]) {
  const css = await read(file);
  if (/\.bvs-summary:empty/.test(css)) failures.push(file + ": 空摘要样式");
  if ([...css.matchAll(/\.bvs-panel\s+\.bvs-note\s*\{/g)].length > 1)
    failures.push(file + ": 重复提示样式");
}
if (failures.length) throw new Error("退役项仍存在：\n" + failures.join("\n"));
await verifyRelease(id);
console.log("Retired-code checks passed (source and bundle).");
