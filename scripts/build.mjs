import { build } from "esbuild";
import { mkdir, copyFile, readFile } from "node:fs/promises";
import assert from "node:assert/strict";

const manifest = JSON.parse(await readFile("manifest.json", "utf8"));
const pkg = JSON.parse(await readFile("package.json", "utf8"));
assert.equal(manifest.id, "qingzhu-netdisk-private-7c41d8");
assert.equal(manifest.name, "Penvoryn Personal Sync for Baidu Netdisk");
assert.equal(manifest.id, pkg.name);
assert.equal(manifest.version, pkg.version);
assert.equal(manifest.minAppVersion, pkg.devDependencies.obsidian);
assert.equal(manifest.isDesktopOnly, false);
const out = "dist/" + manifest.id;
await mkdir(out, { recursive: true });
const result = await build({
  entryPoints: ["src/main.ts"],
  platform: "browser",
  target: "es2021",
  format: "cjs",
  bundle: true,
  external: ["obsidian"],
  metafile: true,
  outfile: out + "/main.js",
  legalComments: "inline",
  banner: {
    js:
      "/*! @noble/hashes\n" +
      (await readFile("node_modules/@noble/hashes/LICENSE", "utf8")) +
      "\n*/",
  },
});
for (const input of Object.keys(result.metafile.inputs))
  assert.ok(
    input.startsWith("src/") || input.startsWith("node_modules/@noble/hashes/"),
    input,
  );
for (const output of Object.values(result.metafile.outputs)) {
  for (const ref of output.imports) assert.equal(ref.path, "obsidian");
}
for (const name of ["manifest.json", "styles.css"])
  await copyFile(name, out + "/" + name);
await import("./retired-check.mjs");
console.log("Built", manifest.id, manifest.version);
