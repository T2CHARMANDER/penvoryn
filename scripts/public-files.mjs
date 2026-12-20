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

const root = fileURLToPath(new URL("..", import.meta.url));
const allowed = [
  ".gitignore",
  "manifest.json",
  "package.json",
  "package-lock.json",
  "tsconfig.json",
  "README.md",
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

export async function verifyRelease(id) {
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
  for (const name of ["main.js", "manifest.json", "styles.css"])
    await checked("dist/" + id + "/" + name);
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
  const { id, version } = JSON.parse(await checked("manifest.json"));
  if (
    id !== "qingzhu-netdisk-private-7c41d8" ||
    !/^\d+\.\d+\.\d+$/.test(version)
  )
    throw Error("Invalid release");
  const files = await verifyRelease(id);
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
