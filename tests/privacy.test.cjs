const { test } = require("node:test");
const assert = require("node:assert/strict");
const manifest = require("../manifest.json");
const pkg = require("../package.json");
const lock = require("../package-lock.json");

test("both standalone guides are linked and included in public source", async () => {
  const { verifyRelease } = await import("../scripts/public-files.mjs");
  const files = await verifyRelease();
  const english = files.get("README.md").toString();
  assert.match(english, /\[简体中文\]\(README\.zh-CN\.md\)/);
  const chinese = files.get("README.zh-CN.md").toString();
  assert.match(chinese, /\[English\]\(README\.md\)/);
  assert.match(english, /^## Installation$/m);
  assert.match(english, /^## Usage$/m);
  assert.match(chinese, /^## 1\. 找到插件$/m);
  assert.doesNotMatch(english, /^## 1\. 找到插件$/m);
  assert.doesNotMatch(chinese, /^## Installation$/m);
  const links = (text) =>
    [...text.matchAll(/\]\((https:\/\/[^)]+)\)/g)].map((m) => m[1]).sort();
  assert.deepEqual(links(english), links(chinese));
  for (const section of [english, chinese]) {
    for (const phrase of [
      "AppKey",
      "SecretKey",
      "/apps/DemoNotes",
      "开始连接",
      "检查授权",
      "创建远程库",
      "加入远程库",
      "传输模式",
      "上传至云端",
      "下载至本机",
      "传输规则",
      "历史与恢复",
      "查看同步差异",
      "前台自动同步",
      "新文件上传前确认",
      "仅同步笔记",
      "仅 Wi-Fi",
      "不限制",
      "4 MiB",
      "100 MiB",
      "自动上传",
      "查看恢复点",
      "检查旧版",
      "选中整个文件夹",
      "打开控制中心",
      "16 MiB",
      "main.js",
      "manifest.json",
      "styles.css",
      ".obsidian/plugins/penvoryn/",
      "pan.baidu.com/union/console/applist",
    ])
      assert.ok(section.includes(phrase), phrase);
    assert.doesNotMatch(
      section,
      /确认停用上传|确认启用上传|受控上传|打开同步中心|开发档案|测试流程|npm (?:run|test)|QINGZHU_|#1-找到插件/,
    );
  }
});

test("community manifest: reject invalid identifiers before checking pinned identity", async () => {
  const { validateManifest } = await import("../scripts/public-files.mjs");
  assert.equal(manifest.id, "penvoryn");
  validateManifest(manifest, pkg, lock);
  for (const id of [
    "qingzhu-netdisk-private-7c41d8",
    "penvoryn2",
    "Penvoryn",
    "penvoryn_sync",
    "../penvoryn",
    "my-obsidian-sync",
    "penvoryn-plugin",
    ["penvoryn"],
    "",
  ])
    assert.throws(
      () => validateManifest({ ...manifest, id }, pkg, lock),
      /Invalid community plugin id/,
    );
  assert.throws(
    () => validateManifest({ ...manifest, id: "another-sync" }, pkg, lock),
    /Unexpected Penvoryn identity/,
  );
});

test("community manifest: display fields, mobile support and release format", async () => {
  const { validateManifest } = await import("../scripts/public-files.mjs");
  const check = (fields) =>
    validateManifest({ ...manifest, ...fields }, pkg, lock);
  check({ description: "a".repeat(249) + "." });
  for (const fields of [
    { name: "Obsidian Notes" },
    { name: "Notes Plugin" },
    { name: "Penvoryn!" },
    { author: " " },
    { description: "No period" },
    { description: "a".repeat(250) + "." },
    { description: "Unsupported 🌐." },
    { isDesktopOnly: true },
  ])
    assert.throws(() => check(fields), /name|author|description|mobile/);
  for (const version of ["v1.0.0", "1.0", "01.0.0", "1.0.0-beta", 1])
    assert.throws(() => check({ version }), /x\.y\.z/);
  assert.throws(() => check({ minAppVersion: "1.11" }), /x\.y\.z/);
});

test("community manifest: package, lockfile and Obsidian API version must agree", async () => {
  const { validateManifest } = await import("../scripts/public-files.mjs");
  for (const mutate of [
    (p) => (p.name = "different"),
    (p) => (p.version += "0"),
    (_, l) => (l.version += "0"),
    (_, l) => (l.packages[""].name = "different"),
    (_, l) => (l.packages[""].version += "0"),
    (_, l) => (l.packages["node_modules/obsidian"].version += "0"),
    (_, l) => (l.packages[""].dependencies = {}),
    (p) => (p.devDependencies.obsidian += "0"),
  ]) {
    const copies = structuredClone([pkg, lock]);
    mutate(...copies);
    assert.throws(() => validateManifest(manifest, ...copies), /lock/);
  }
});

test("release rejects old or altered main.js without writing to disk", async () => {
  const { compileBundle, verifyBundle } =
    await import("../scripts/public-files.mjs");
  const current = await compileBundle(manifest);
  await verifyBundle(manifest, current);
  // Even unchanged source must not allow a bundle from another release.
  const stale = await compileBundle({ ...manifest, version: "0.8.38" });
  const altered = Buffer.from(current);
  altered[altered.length - 1] ^= 1;
  for (const bytes of [stale, altered])
    await assert.rejects(verifyBundle(manifest, bytes), {
      message: "Release main.js differs from the current source build",
    });
});

test("release scan rejects private literals without printing their values", async () => {
  const { checkText } = await import("../scripts/public-files.mjs");
  const synthetic = "fictional" + "A".repeat(24);
  for (const entry of [
    'const appKey = "' + synthetic + '"',
    'const AppSecret = "' + synthetic + '"',
    JSON.stringify({ refresh_token: synthetic }),
    "https://example.invalid/?access_token=" + synthetic,
    "https://example.invalid/?client_secret%3D" + synthetic,
    "https://example.invalid/?user_code=" + "a".repeat(6),
    "Bearer " + synthetic,
    [
      "const token",
      String.fromCharCode(96) + synthetic + String.fromCharCode(96),
    ].join(" = "),
    synthetic + "@example.invalid",
    "13" + "2".repeat(9),
    "/data/" + "user/0/" + synthetic,
    "/apps/" + synthetic,
    "C:" + "\\Users\\" + synthetic,
    ["192", "168", "24", "7"].join("."),
  ]) {
    assert.throws(
      () => checkText("src/demo.ts", entry),
      (e) =>
        e.message.includes("src/demo.ts") &&
        !e.message.includes(synthetic) &&
        !e.message.includes(entry),
    );
  }
  checkText("src/demo.ts", "client_secret: config.secret, access_token: token");
  checkText("README.md", "/apps/DemoNotes");
  checkText("README.zh-CN.md", "/apps/DemoNotes");
});
test("a release overlay must reject obsolete tests as well as source modules and development files", async () => {
  const { verifyRelease, checkPublicTree } =
    await import("../scripts/public-files.mjs");
  const src = await verifyRelease();
  const paths = [...src.keys(), "LICENSE"];
  checkPublicTree(paths);
  for (const path of [
    "src/sync.ts",
    "tests/old.cjs",
    "data.json",
    "src/extra.md",
    ".runtime/probe",
    "main.js",
    "README.md",
    "tests/file.env",
  ]) {
    assert.throws(() => checkPublicTree([...paths, path]), /tree/);
  }
  assert.throws(
    () => checkPublicTree(paths.filter((p) => p !== "styles.css")),
    /tree/,
  );
});
