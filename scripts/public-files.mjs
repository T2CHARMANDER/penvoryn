import {
  readFile,
  realpath,
  lstat,
  readdir,
  mkdir,
  writeFile,
} from "node:fs/promises";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { build } from "esbuild";

const root = fileURLToPath(new URL("..", import.meta.url));
const allowed = [
  ".gitignore",
  "manifest.json",
  "package.json",
  "package-lock.json",
  "tsconfig.json",
  "README.md",
  "README.zh-CN.md",
  "styles.css",
  "scripts/build.mjs",
  "scripts/retired-check.mjs",
  "scripts/public-files.mjs",
  "scripts/check-soak.mjs",
  "scripts/sandbox.mjs",
  "src/archive.ts",
  "src/baidu/auth.ts",
  "src/baidu/drive.ts",
  "src/core.ts",
  "src/history.ts",
  "src/identity.ts",
  "src/main.ts",
  "src/mobile-network.ts",
  "src/obsidian/desktop-archive.ts",
  "src/obsidian/desktop-stream.ts",
  "src/obsidian/image-preview.ts",
  "src/obsidian/rotation-log.ts",
  "src/obsidian/vault-preview.ts",
  "src/residue.ts",
  "src/sync.ts",
  "src/ui/center.ts",
  "src/upload.ts",
  ...[
    "archive-drive",
    "archive",
    "auto",
    "baidu",
    "conflicts",
    "desktop-stream",
    "disk",
    "download",
    "history",
    "inventory",
    "merge-source",
    "plugin",
    "privacy",
    "residue",
    "restart",
    "rotation-log",
    "soak-monitor",
    "sync",
    "upload-mode",
  ].map((name) => "tests/" + name + ".test.cjs"),
  "tests/fake.cjs",
  "tests/desktop-host.cjs",
  "tests/disk.cjs",
  "tests/rotation-fake.cjs",
];

// Never log a match, including in a failing build. This is a regression
// check for common literals, not a replacement for human release review.
export function checkText(name, raw) {
  if (raw.includes("\0")) throw Error("Binary content in " + name);
  const text = raw.replace(/\\u([\da-f]{4})/gi, (_, h) =>
    String.fromCharCode(parseInt(h, 16)),
  );
  const guard = [
    [
      "credential",
      /\b(?:app[ _-]?(?:key|secret)|secret[ _-]?key|client[ _-]?(?:id|secret)|access[ _-]?token|refresh[ _-]?token|device_code|user_code|authorization|secret|access|refresh|key)["']?\s*[:=]\s*["'](?!baidu-vault-sync-binding-v1["'])[a-z0-9./_+=~-]{12,}/i,
    ],
    [
      "query",
      /[?&](?:client_secret|access_token|refresh_token|appkey|device_code)=[a-z0-9_./%-]{8,}/i,
    ],
    [
      "key material",
      /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|(?:github_pat_|ghp_)[a-zA-Z0-9_]{15,}/,
    ],
    [
      "local path",
      /[a-z]:[\\/]+(?:users|project|documents and settings)[\\/]+|\/(?:Users|home|storage\/emulated)\/[^/\s]+\/|\/sdcard\//i,
    ],
    [
      "private address",
      /\b(?:192\.168|172\.(?:1[6-9]|2\d|3[01])|10\.\d{1,3})\.\d{1,3}\.\d{1,3}\b/,
    ],
  ];
  for (const [label, pattern] of guard)
    if (pattern.test(text)) throw Error("Review " + label + " in " + name);
  for (const [, folder] of text.matchAll(
    /\/apps\/([a-z0-9_\-\u4e00-\u9fff]+)/gi,
  )) {
    const examples = ["DemoNotes", "应用目录名", "实际目录名"];
    if (name.startsWith("tests/")) examples.push("t", "测试", "新库", "a");
    if (!examples.includes(folder))
      throw Error("Review application folder in " + name);
  }
}

async function checked(name) {
  const path = join(root, name);
  const info = await lstat(path);
  if (!info.isFile() || info.nlink !== 1 || (await realpath(path)) !== path)
    throw Error("Unexpected link or file type: " + name);
  const bytes = await readFile(path);
  checkText(name, new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  return bytes;
}

// Offline checks only. Check the live directory for name/ID conflicts separately.
// Validate the published rules before pinning this project's installation ID.
export function validateManifest(manifest, pkg, lock) {
  const {
    id,
    name,
    author,
    description,
    version,
    minAppVersion,
    isDesktopOnly,
  } = manifest ?? {};
  if (
    typeof id !== "string" ||
    !/^[a-z]+(?:-[a-z]+)*$/.test(id) ||
    id.includes("obsidian") ||
    id.endsWith("plugin")
  )
    throw Error(
      "Invalid community plugin id: use lowercase letters and hyphens, no obsidian or plugin suffix",
    );
  if (
    typeof name !== "string" ||
    !/^[a-zA-Z0-9 ()+-]+$/.test(name) ||
    /obsidian|obsi-|-sidian|plugin/i.test(name)
  )
    throw Error("Invalid community plugin name");
  if (id !== "penvoryn" || name !== "Penvoryn Personal Sync for Baidu Netdisk")
    throw Error("Unexpected Penvoryn identity");
  if (typeof author !== "string" || !author.trim())
    throw Error("Missing manifest author");
  if (
    typeof description !== "string" ||
    description.length > 250 ||
    description.trim() !== description ||
    !/^[ -~]+\.$/.test(description)
  )
    throw Error("Expected a short English description ending with a period");
  const validVersion = (v) =>
    typeof v === "string" && /^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/.test(v);
  if (!validVersion(version) || !validVersion(minAppVersion))
    throw Error("Expected x.y.z for version and minAppVersion");
  if (isDesktopOnly !== false) throw Error("Penvoryn requires mobile support");
  const entry = lock?.packages?.[""];
  for (const meta of [pkg, lock, entry])
    if (meta?.name !== id || meta.version !== version)
      throw Error("Package or lockfile identity differs from manifest");
  if (
    pkg.devDependencies?.obsidian !== minAppVersion ||
    lock.packages["node_modules/obsidian"]?.version !== minAppVersion ||
    !isDeepStrictEqual(pkg.devDependencies, entry.devDependencies) ||
    !isDeepStrictEqual(pkg.dependencies, entry.dependencies)
  )
    throw Error("Check dependency lock and minimum Obsidian version");
}

export async function readReleaseManifest(content = new Map()) {
  const metadata = [];
  for (const name of ["manifest.json", "package.json", "package-lock.json"]) {
    const bytes = content.get(name) ?? (await checked(name));
    try {
      metadata.push(JSON.parse(bytes));
    } catch {
      throw Error("Invalid JSON in " + name);
    }
  }
  validateManifest(...metadata);
  return metadata[0];
}

// A version-only change must also invalidate an older main.js. The verifier
// recompiles in memory so it never repairs (and thereby hides) a mixed kit.
export async function compileBundle({ id, version }) {
  const license = await readFile(
    join(root, "node_modules/@noble/hashes/LICENSE"),
    "utf8",
  );
  const result = await build({
    absWorkingDir: root,
    entryPoints: ["src/main.ts"],
    platform: "browser",
    target: "es2021",
    format: "cjs",
    bundle: true,
    external: ["obsidian"],
    metafile: true,
    outfile: "main.js",
    write: false,
    legalComments: "inline",
    banner: {
      js:
        "/*! " +
        id +
        " " +
        version +
        " */\n/*! @noble/hashes\n" +
        license +
        "\n*/",
    },
  });
  for (const input of Object.keys(result.metafile.inputs))
    if (
      !(input.startsWith("src/") && allowed.includes(input)) &&
      !input.startsWith("node_modules/@noble/hashes/")
    )
      throw Error("Unexpected bundle input");
  for (const output of Object.values(result.metafile.outputs))
    if (output.imports.some((ref) => ref.path !== "obsidian"))
      throw Error("Unexpected external import");
  if (result.outputFiles.length !== 1) throw Error("Expected a single bundle");
  const bytes = Buffer.from(result.outputFiles[0].contents);
  checkText("main.js", bytes.toString("utf8"));
  return bytes;
}

export async function verifyBundle(manifest, bytes) {
  if (!bytes.equals(await compileBundle(manifest)))
    throw Error("Release main.js differs from the current source build");
}

export async function verifyRelease() {
  const source = await readdir(join(root, "src"), {
    recursive: true,
    withFileTypes: true,
  });
  for (const item of source) {
    if (item.isDirectory()) continue;
    const filename = join(item.parentPath, item.name);
    if (!allowed.some((f) => join(root, f) === filename))
      throw Error("Review source allowlist before building");
  }
  const content = new Map();
  for (const name of allowed) content.set(name, await checked(name));
  const manifest = await readReleaseManifest(content);
  const { id } = manifest;
  const dist = join(root, "dist", id);
  const assets = ["main.js", "manifest.json", "styles.css"];
  if (
    (await realpath(dist)) !== dist ||
    !isDeepStrictEqual((await readdir(dist)).sort(), assets)
  )
    throw Error(
      "Expected exactly three release assets in the plugin directory",
    );
  for (const name of assets) {
    const bytes = await checked("dist/" + id + "/" + name);
    if (name === "main.js") await verifyBundle(manifest, bytes);
    else if (!bytes.length || !bytes.equals(content.get(name)))
      throw Error("Missing or stale release asset: " + name);
  }
  if ((await readdir(root)).includes("android-demo"))
    for (const note of ["ANDROID-START.md", "START.md", "Sample/Note.md"])
      await checked("android-demo/" + note);
  console.log(
    "Privacy checks passed for " +
      content.size +
      " source files and 3 release files.",
  );
  return content;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const files = await verifyRelease();
  const { version } = JSON.parse(files.get("manifest.json"));
  const dist = join(root, "dist");
  if ((await realpath(dist)) !== dist)
    throw Error("Unexpected distribution directory");
  const output = join(dist, "Penvoryn-Source-" + version);
  await mkdir(output);
  for (const [file, bytes] of files) {
    const next = join(output, file);
    await mkdir(dirname(next), { recursive: true });
    await writeFile(next, bytes, { flag: "wx" });
  }
  console.log("Created a clean review copy, no publication.");
}
