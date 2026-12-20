const assert = require("node:assert/strict"),
  fs = require("node:fs"),
  path = require("node:path");
const { root } = require("./fake.cjs");
// Filesystem-backed Vault subset. Never point this at an existing vault.
function disk(existing) {
  fs.mkdirSync(".runtime", { recursive: true });
  const base =
    existing ?? fs.mkdtempSync(path.resolve(".runtime", "disk-060-"));
  const resolve = (p) => {
    const full = path.resolve(base, p);
    assert(full.startsWith(base + path.sep));
    return full;
  };
  const indexed = new Map();
  if (existing)
    for (const p of fs.readdirSync(base).filter((p) => !p.startsWith(".")))
      indexed.set(p, { path: p, stat: { size: fs.statSync(resolve(p)).size } });
  const read = async (p) => Uint8Array.from(fs.readFileSync(resolve(p))).buffer;
  const write = async (p, data) =>
    fs.writeFileSync(resolve(p), Buffer.from(data), { flag: "wx" });
  const adapter = {
    exists: async (p) => fs.existsSync(resolve(p)),
    stat: async (p) => ({ type: "file", size: fs.statSync(resolve(p)).size }),
    mkdir: async (p) => fs.mkdirSync(resolve(p)),
    list: async (p) => ({
      files: fs.readdirSync(resolve(p)).map((n) => p + "/" + n),
      folders: [],
    }),
    writeBinary: write,
    readBinary: read,
    rename: async (p, to) => {
      assert(!fs.existsSync(resolve(to)));
      fs.renameSync(resolve(p), resolve(to));
      indexed.delete(p);
    },
    remove: async (p) => {
      assert(p.startsWith(root + "/"));
      fs.unlinkSync(resolve(p));
    },
  };
  return {
    base,
    adapter,
    configDir: ".obsidian",
    getFiles: () => [...indexed.values()],
    getFileByPath: (p) => indexed.get(p),
    readBinary: (f) => read(f.path),
    createBinary: async (p, data) => {
      await write(p, data);
      const f = { path: p, stat: await adapter.stat(p) };
      indexed.set(p, f);
      return f;
    },
    process: async (f, update) => {
      const next = update(fs.readFileSync(resolve(f.path), "utf8"));
      fs.writeFileSync(resolve(f.path), next);
      f.stat = await adapter.stat(f.path);
      return next;
    },
  };
}
module.exports = disk;
