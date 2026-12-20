import { mkdir, copyFile, writeFile, lstat, realpath } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import assert from "node:assert/strict";
import { compileBundle, readReleaseManifest } from "./public-files.mjs";

const project = resolve(fileURLToPath(new URL("..", import.meta.url)));
assert.ok((await realpath(".")) === project, "Build from the plugin root");
const manifest = await readReleaseManifest();
const out = "dist/" + manifest.id;
for (const dir of ["dist", out]) {
  await mkdir(dir, { recursive: true });
  assert.ok(
    (await realpath(dir)) === resolve(dir),
    "Unexpected build directory",
  );
}
for (const name of ["main.js", "manifest.json", "styles.css"]) {
  const stat = await lstat(out + "/" + name).catch((e) => {
    if (e.code !== "ENOENT") throw e;
  });
  if (stat && (!stat.isFile() || stat.nlink !== 1))
    throw Error("Unexpected link or file type: " + name);
}
await writeFile(out + "/main.js", await compileBundle(manifest));
for (const name of ["manifest.json", "styles.css"])
  await copyFile(name, out + "/" + name);
await import("./retired-check.mjs");
console.log("Built", manifest.id, manifest.version);
