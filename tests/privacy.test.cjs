const { test } = require("node:test");
const assert = require("node:assert/strict");
const manifest = require("../manifest.json");
const pkg = require("../package.json");
const lock = require("../package-lock.json");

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
});
