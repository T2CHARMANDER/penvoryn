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
  "src/draft.ts",
  "src/history.ts",
  "src/identity.ts",
  "src/main.ts",
  "src/mobile-network.ts",
  "src/obsidian/desktop-archive.ts",
  "src/obsidian/desktop-stream.ts",
  "src/obsidian/image-preview.ts",
  "src/obsidian/vault-preview.ts",
  "src/ui/center.ts",
  ...[
    "blocks",
    "catalog",
    "controller",
    "ledger",
    "legacy",
    "local",
    "points",
    "protocol",
    "state",
    "transfer",
    "upload",
  ].map((k) => "src/" + k + ".ts"),
  ...[
    "baidu",
    "expiry",
    "history",
    "inventory",
    "plugin",
    "points",
    "privacy",
    "protocol",
    "soak-monitor",
    "state",
    "stream",
    "transfer",
  ].map((k) => "tests/" + k + ".test.cjs"),
  "tests/core-host.cjs",
  "tests/fake.cjs",
  "tests/desktop-host.cjs",
  "tests/disk.cjs",
];

// Never log a match, including in a failing build. This is a regression
// check for common literals, not a replacement for human release review.
export function checkText(name, raw) {
  if (raw.includes("\0")) throw Error("Binary content in " + name);
  const text = raw.replace(
    /\\u([\da-f]{4})|\\x([\da-f]{2})|%([\da-f]{2})/gi,
    (_, u, x, p) => String.fromCharCode(parseInt(u || x || p, 16)),
  );
  const guard = [
    [
      "credential",
      /\b(?:app[ _-]?(?:key|secret)|secret[ _-]?key|client[ _-]?(?:id|secret)|(?:access|refresh|api)?[ _-]?token|device_code|user_code|authorization|secret|access|refresh|key)["']?\s*[:=]\s*["'\x60](?!baidu-vault-sync-binding-v1["'])[a-z0-9./_+=~-]{12,}/i,
    ],
    [
      "query",
      /[?&](?:client_secret|client_id|access_token|refresh_token|app_?key|device_code|user_code|token|api_key)=[a-z0-9_./%-]{6,}/i,
    ],
    [
      "key material",
      /-----BEGIN (?:RSA |EC |OPENSSH |ENCRYPTED )?PRIVATE KEY-----|(?:github_pat_|gh[pousr]_|glpat-|sk-proj-|Bearer\s+)[a-zA-Z0-9_.-]{15,}/i,
    ],
    [
      "local path",
      /[a-z]:[\\/]+(?:users|project|documents and settings)[\\/]+|\/(?:Users|home|storage\/emulated|data\/user|data\/data)\/[^/\s]+\/|\/sdcard\//i,
    ],
    ["contact", /[\w.%+-]+@[\w-]+(?:\.[\w-]+)+|(?<!\d)1[3-9]\d{9}(?!\d)/],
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

// Compare the complete set of paths proposed for publication, not only
// changed files. A repository license is retained separately from the kit.
export function checkPublicTree(paths) {
  const required = new Set(allowed);
  let license = false;
  for (const name of paths) {
    if (name === "LICENSE" && !license) {
      license = true;
      continue;
    }
    if (!required.delete(name))
      throw Error("Unexpected or duplicate public tree entry");
  }
  if (required.size) throw Error("Incomplete public tree");
}
export async function verifyRelease() {
  const paths = allowed.filter(
    (f) => !f.startsWith("src/") && !f.startsWith("tests/"),
  );
  for (const dir of ["src", "tests"]) {
    const source = await readdir(join(root, dir), {
      recursive: true,
      withFileTypes: true,
    });
    for (const item of source) {
      if (item.isDirectory()) continue;
      const file = allowed.find(
        (f) => join(root, f) === join(item.parentPath, item.name),
      );
      if (!file) throw Error("Review source and test tree before building");
      paths.push(file);
    }
  }
  checkPublicTree(paths);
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
