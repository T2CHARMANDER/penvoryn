import { verifyRelease } from "./public-files.mjs";
import { readFile } from "node:fs/promises";

// Development only. Check both unbundled sources and the actual release inputs.
const source = await verifyRelease();
const { id } = JSON.parse(source.get("manifest.json"));
const dist = "dist/" + id + "/";
const read = async (file) =>
  (
    source.get(file) ?? (await readFile(new URL("../" + file, import.meta.url)))
  ).toString("utf8");
const checks = [
  ["旧展示名", /青竹网盘|青竹已暂停|青竹私测项目/],
  ["旧短码引导", /记下授权码，打开百度页面输入/],
  ["旧文字复制按钮", /text:\s*["']复制授权码["']/],
  ["旧存档写开关", /\buploadOnly\b|\.archive\(\s*id,\s*write,\s*write/],
  [
    "旧容量上限",
    /ARCHIVE_(BYTE|OBJECT)_LIMIT|超过电脑存档 12 GiB|已达到 10 份电脑存档上限/,
  ],
  ["非独占还原", /\.adapter\.writeBinary\(\s*path,\s*data\s*\)/],
  ["绕过宿主删除偏好", /\.trash\s*\(/],
  ["旧跨窗存储引用", /\bglobalThis\.indexedDB\b/],
  ["无基线暂存", /["']\/BVS-History-["']\s*\+/],
  ["旧探针", /旧探针数据|\blarge\s*=\s*initial\.accepted\.filter/],
  ["旧 ZIP 操作", /另存为 ZIP|本地 ZIP 导出|恢复旧备份|旧版 ZIP|备份到网盘/],
];
const failures = [];
for (const file of [
  "README.md",
  "README.zh-CN.md",
  "manifest.json",
  "package.json",
  "package-lock.json",
  "scripts/sandbox.mjs",
  "scripts/build.mjs",
]) {
  if ((await read(file)).includes("qingzhu-netdisk-private-7c41d8"))
    failures.push(file + ": 私测安装目标");
}
const files = [...source.keys()].filter((name) => name.startsWith("src/"));
for (const file of [...files, dist + "main.js", dist + "manifest.json"]) {
  const code = (await read(file)).replace(/\\u([\da-f]{4})/gi, (_, h) =>
    String.fromCharCode(parseInt(h, 16)),
  );
  for (const [label, pattern] of checks)
    if (pattern.test(code)) failures.push(file + ": " + label);
}
for (const file of ["styles.css", dist + "styles.css"]) {
  const css = await read(file);
  if (/\.bvs-summary:empty/.test(css)) failures.push(file + ": 空摘要样式");
  if ([...css.matchAll(/\.bvs-panel\s+\.bvs-note\s*\{/g)].length > 1)
    failures.push(file + ": 重复提示样式");
}
if (failures.length) throw new Error("退役项仍存在：\n" + failures.join("\n"));
console.log("Retired-code checks passed (source and bundle).");
