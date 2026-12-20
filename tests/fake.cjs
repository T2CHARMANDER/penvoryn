const { createHash } = require("node:crypto");
const assert = require("node:assert/strict");
if (!process.versions.electron) {
  const { buildSync } = require("esbuild");
  const code = buildSync({
    stdin: {
      contents:
        'export * from "./src/obsidian/vault-preview";export * from "./src/core";export * from "./src/baidu/auth";export * from "./src/baidu/drive";export * from "./src/archive";export * from "./src/sync";export * from "./src/history";export * as residue from "./src/residue"',
      resolveDir: require("node:path").resolve(__dirname, ".."),
    },
    format: "cjs",
    bundle: true,
    platform: "browser",
    write: false,
  }).outputFiles[0].text;
  const bundle = { exports: {} };
  new Function("module", code)(bundle);
  Object.assign(exports, bundle.exports);
}

exports.privateId = "qingzhu-netdisk-private-7c41d8";
exports.packaged = function packaged(version) {
  const patch = version.startsWith("0.8.")
    ? Number(version.split(".")[2])
    : Infinity;
  const id = patch < 39 ? exports.privateId : require("../manifest.json").id;
  const prefix = patch < 38 ? "Qingzhu-Android-Upgrade-" : "Penvoryn-Upgrade-";
  const read = (name) =>
    require("node:child_process").execFileSync(
      "tar",
      [
        "-xOf",
        "dist/" + prefix + version + ".zip",
        ".obsidian/plugins/" + id + "/" + name,
      ],
      { windowsHide: true, encoding: "utf8" },
    );
  const manifest = JSON.parse(read("manifest.json"));
  assert.equal(manifest.version, version);
  assert.equal(manifest.id, id);
  return { manifest, code: read("main.js") };
};
exports.vault = function vault(files = {}) {
  const entries = new Map(),
    dirs = new Set();
  function put(path, data) {
    if (typeof data === "string") data = new TextEncoder().encode(data).buffer;
    const f = {
      path,
      data,
      name: path.split("/").at(-1),
      parent: { path: path.split("/").slice(0, -1).join("/") },
      stat: { size: data.byteLength, mtime: 123 },
    };
    entries.set(path, f);
    return f;
  }
  for (const [path, data] of Object.entries(files)) put(path, data);
  return {
    entries,
    dirs,
    configDir: "config",
    getFiles: () => [...entries.values()],
    getFileByPath: (p) => entries.get(p),
    readBinary: async (f) => f.data,
    adapter: {
      read: async (p) => {
        assert.equal(p, "config/community-plugins.json");
        return JSON.stringify([require("../manifest.json").id]);
      },
      exists: async (p) => entries.has(p) || dirs.has(p),
      stat: async (p) =>
        entries.has(p)
          ? { type: "file", size: entries.get(p).data.byteLength }
          : null,
      mkdir: async (p) => dirs.add(p),
      list: async (p) => {
        const child = (k) =>
          k.split("/").slice(0, -1).join("/") === (p === "/" ? "" : p);
        return {
          files: [...entries.keys()].filter(child),
          folders: [...dirs].filter(child),
        };
      },
      writeBinary: async (p, data) => put(p, data),
      readBinary: async (p) => entries.get(p).data,
      remove: async (p) => assert(entries.delete(p)),
      rename: async (from, to) => {
        assert(!entries.has(to) && !dirs.has(to));
        if (dirs.delete(from)) dirs.add(to);
        for (const [k, f] of [...entries])
          if (k === from || k.startsWith(from + "/")) {
            entries.delete(k);
            put(to + k.slice(from.length), f.data);
          }
      },
    },
    getFolderByPath: (p) => dirs.has(p),
    async process(f, fn) {
      const data = fn(new TextDecoder().decode(f.data));
      f.data = new TextEncoder().encode(data).buffer;
      f.stat.size = f.data.byteLength;
      return data;
    },
    async trash(f) {
      entries.delete(f.path);
    },
    async rename(f, path) {
      entries.delete(f.path);
      f.path = path;
      entries.set(path, f);
    },
    async createFolder(p) {
      assert(!dirs.has(p));
      dirs.add(p);
    },
    async createBinary(p, data) {
      assert(!entries.has(p));
      return put(p, data);
    },
  };
};
exports.fake = function fake() {
  const root = "/apps/测试",
    nodes = new Map(),
    parts = new Map(),
    calls = [],
    uploads = [];
  let count = 1;
  const md5 = (b) => createHash("md5").update(Buffer.from(b)).digest("hex");
  function add(path, data) {
    assert(!nodes.has(path));
    const row = {
      path,
      server_filename: path.split("/").at(-1),
      fs_id: count++,
      isdir: data ? 0 : 1,
      size: data?.byteLength ?? 0,
      data,
    };
    nodes.set(path, row);
    return row;
  }
  add(root);
  const ok = (json) => ({ json, status: 200 });
  const api = {
    nodes,
    uploads,
    calls,
    add,
    root,
    quota: { errno: 0, total: 2 * 1024 ** 4, used: 0, expire: false },
    async send(req) {
      calls.push(req);
      const u = new URL(req.url),
        q = Object.fromEntries(u.searchParams),
        f =
          typeof req.body === "string"
            ? Object.fromEntries(new URLSearchParams(req.body))
            : {};
      assert.equal(req.throw, false);
      assert.equal(req.headers["User-Agent"], "pan.baidu.com");
      if (u.pathname.endsWith("/device/code"))
        return ok({
          device_code: "device",
          user_code: "ABCD",
          interval: 1,
          verification_url: "https://openapi.baidu.com/device",
          expires_in: 300,
        });
      if (u.pathname.endsWith("/token")) {
        assert.equal(q.client_secret, "fake-secret");
        assert(q.code === "device" || q.refresh_token === "refresh");
        return ok({
          access_token: "fake-access",
          refresh_token: "refresh",
          expires_in: 7200,
          scope: "basic netdisk",
        });
      }
      assert.equal(q.access_token, "fake-access");
      if (u.pathname === "/api/quota") {
        assert.equal(u.origin, "https://pan.baidu.com");
        assert.equal(req.method, "GET");
        assert.equal(q.checkfree, "1");
        assert.equal(q.checkexpire, "1");
        return ok({ ...api.quota });
      }
      if (u.pathname === "/download")
        return { status: 200, arrayBuffer: nodes.get(q.path).data };
      if (q.method === "uinfo") return ok({ uk: 11, netdisk_name: "test" });
      if (q.method === "list") {
        if (!nodes.has(q.dir)) return ok({ errno: -9 });
        return ok({
          errno: 0,
          list: [...nodes.values()]
            .filter((n) => n.path.slice(0, n.path.lastIndexOf("/")) === q.dir)
            .slice(+q.start, +q.start + +q.limit),
        });
      }
      if (q.method === "filemetas") {
        const item = [...nodes.values()].find(
          (n) => n.fs_id === JSON.parse(q.fsids)[0],
        );
        return ok({
          errno: 0,
          list: [
            {
              ...item,
              dlink:
                "https://pan.baidu.com/download?path=" +
                encodeURIComponent(item.path),
            },
          ],
        });
      }
      if (q.method === "upload") {
        const buf = Buffer.from(req.body),
          boundary = req.contentType.split("boundary=")[1];
        const start = buf.indexOf("\r\n\r\n") + 4,
          end = buf.lastIndexOf("\r\n--" + boundary + "--\r\n");
        assert(start > 3 && end > start);
        const content = Uint8Array.from(buf.subarray(start, end)).buffer;
        parts.set(q.path, content);
        uploads.push(q.path);
        return ok({ md5: api.badMD5 ? "bad" : md5(content) });
      }
      if (q.method === "filemanager") {
        assert.equal(q.opera, "delete");
        assert.equal(f.async, "0");
        const paths = JSON.parse(f.filelist);
        assert.equal(paths.length, 1);
        const p = paths[0];
        assert.equal(nodes.get(p)?.isdir, 0);
        if (api.allowArchive === true && p.startsWith(root + "/archives-v1/"))
          assert.match(
            p.slice((root + "/archives-v1/").length),
            /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\/(?:roots\/[a-f0-9]{64}\.json|blocks\/([a-f0-9]{2})\/\1[a-f0-9]{62}\.bin)$/,
          );
        else assert(p.startsWith(root + "/vaults/") && p.includes("/files/"));
        nodes.delete(p);
        return ok({ errno: 0, info: [{ errno: 0, path: p }] });
      }
      assert(["precreate", "create"].includes(q.method));
      assert(
        f.path.startsWith(root + "/vaults/") ||
          f.path === root + "/vaults" ||
          (api.allowArchive === true &&
            (f.path.startsWith(root + "/archives-v1/") ||
              f.path === root + "/archives-v1")),
      );
      const replace = f.rtype === "3";
      if (replace) {
        assert.match(f.path, /\/system\/v1\/display-name\.json$/);
        assert.equal(f.isdir, "0");
        assert(nodes.has(f.path));
      } else assert.equal(f.rtype, "0");
      assert(nodes.has(f.path.slice(0, f.path.lastIndexOf("/"))));
      if (!replace && nodes.has(f.path)) return ok({ errno: -8 });
      if (f.isdir === "1") return ok(add(f.path));
      if (q.method === "precreate") {
        const existing = [...nodes.values()].find(
          (n) => n.data && md5(n.data) === JSON.parse(f.block_list)[0],
        );
        if (existing && replace) nodes.delete(f.path);
        if (existing)
          return ok({ return_type: 2, info: add(f.path, existing.data) });
        return ok({ return_type: 1, uploadid: "upload", block_list: [0] });
      }
      const data = parts.get(f.path);
      assert.equal(md5(data), JSON.parse(f.block_list)[0]);
      assert.equal(data.byteLength, +f.size);
      if (replace) nodes.delete(f.path);
      return ok(add(f.path, data));
    },
  };
  return api;
};
