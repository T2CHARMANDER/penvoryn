const { buildSync } = require("esbuild");
const path = require("node:path");
exports.load = (entries, obsidian = {}) => {
  const code = buildSync({
    stdin: {
      contents: entries.map((x) => 'export * from "./src/' + x + '"').join(";"),
      resolveDir: path.resolve(__dirname, ".."),
    },
    platform: "browser",
    bundle: true,
    external: ["obsidian"],
    format: "cjs",
    write: false,
  }).outputFiles[0].text;
  const module = { exports: {} };
  new Function("module", "require", code)(module, (name) => {
    if (name === "obsidian") return obsidian;
    throw Error(name);
  });
  return module.exports;
};
exports.storage = (value = null) => {
  const values = new Map([["baidu-vault-sync-binding-v1", value]]);
  return {
    values,
    loadLocalStorage: (k) => structuredClone(values.get(k)),
    saveLocalStorage: (k, v) => values.set(k, structuredClone(v)),
  };
};
exports.memory = (id = globalThis.crypto.randomUUID(), MissingObject) => {
  const data = {
    journal: new Map(),
    pages: new Map(),
    objects: new Map(),
    checkpoint: new Map(),
  };
  const calls = [];
  const store = {
    id,
    data,
    calls,
    // Mimic the provider's path-specific immutable file identity. Changing
    // the backing object must invalidate the metadata cache.
    token(k, id) {
      const bytes = data[k].get(id);
      return bytes
        ? require("node:crypto")
            .createHash("sha256")
            .update(new Uint8Array(bytes))
            .digest("hex")
        : undefined;
    },
    async list(k) {
      calls.push(["list", k]);
      return new Map([...data[k]].map(([id, b]) => [id, b.byteLength]));
    },
    async hasObject(id, size) {
      calls.push(["probe", "objects", id]);
      const bytes = data.objects.get(id);
      if (!bytes) return false;
      if (size !== undefined && bytes.byteLength !== size)
        throw Error("unexpected object size");
      return true;
    },
    async get(k, id, range) {
      calls.push(range ? ["get", k, id, range] : ["get", k, id]);
      const v = data[k].get(id);
      if (!v && k === "objects" && MissingObject) throw new MissingObject(id);
      if (!v) throw Error("missing");
      return range
        ? v.slice(range.start, range.start + range.length)
        : v.slice(0);
    },
    async put(k, id, b) {
      calls.push(["put", k, id]);
      if (data[k].has(id)) {
        require("node:assert/strict").deepEqual(data[k].get(id), b);
        return;
      }
      // Capacity is enforced by the immutable store, only on a real insert.
      if ((await store.available()) < b.byteLength) throw Error("no capacity");
      data[k].set(id, b.slice(0));
    },
    async available() {
      return 1024 ** 4;
    },
  };
  return store;
};
exports.guard = () => ({ check: async () => {}, remember() {} });
exports.harness = async function (
  api,
  files = {},
  mode = "sync",
  s,
  desktop = false,
  existing,
) {
  const { vault } = require("./fake.cjs");
  const store = s ?? exports.memory(undefined, api.MissingObject),
    v = existing ?? vault(files),
    device = api.uuid();
  const state = api.fresh(device, store.id, "Demo", mode);
  state.ready = true;
  state.confirmNew = false;
  state.sendFiles = state.receiveFiles = true;
  const ledger = api.emptyLedger(),
    deletes = new Map();
  const host = {
    vault: v,
    fileManager: {
      trashFile: async (f) => {
        await v.trash(f);
      },
    },
  };
  const local = new api.Local(host, desktop, api.defaults, () => {});
  const opts = {
    origin: "manual",
    cache: new api.Cache(),
    report() {},
    verify: async () => {},
    remember() {},
    commit: async () => {},
  };
  if (!s)
    await api.publish(
      store,
      undefined,
      device,
      [],
      exports.guard(),
      null,
      "Demo",
    );
  const open = () => api.openIndex(store, ledger.seen, opts.cache);
  const scan = async (
    task = mode === "sync" ? "sync" : "upload",
    notes = false,
  ) => api.scan(local, state, task, await open(), ledger, deletes, notes);
  const apply = (p, o = {}) => api.execute(p, store, ledger, { ...opts, ...o });
  const run = async (task, o = {}, notes = false) =>
    apply(await scan(task, notes), o);
  const edit = (path, text) => v.process(v.entries.get(path), () => text);
  const get = (path) => new TextDecoder().decode(v.entries.get(path)?.data);
  const remove = async (path, explicit = true) => {
    if (explicit)
      deletes.set(path, {
        generation: state.generation,
        version: ledger.base.get(path).version,
      });
    await v.trash(v.entries.get(path));
  };
  return {
    store,
    state,
    v,
    ledger,
    deletes,
    local,
    host,
    opts,
    open,
    scan,
    apply,
    run,
    edit,
    get,
    remove,
  };
};
