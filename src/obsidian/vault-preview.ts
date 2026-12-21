import { ensure, hasControl } from "../core";
const reserved = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
function key(path: string) {
  return path.normalize("NFC").toLowerCase().normalize("NFC");
}

function configKey(dir: string) {
  const config = key(dir.replace(/\\/g, "/").replace(/\/+$/, ""));
  if (!config.split("/").every(portablePart))
    throw Error("invalid config directory");
  return config;
}

// A preview is valid only for the configuration scope it was made in.
export function pinConfig(vault: { configDir: string }): () => void {
  const configDir = vault.configDir;
  configKey(configDir);
  return () =>
    ensure(vault.configDir === configDir, "配置目录已变化，请重新检查。");
}

export function portablePart(p: string) {
  return (
    !!p &&
    !reserved.test(p) &&
    !/[. ]$/.test(p) &&
    p.trim() === p &&
    p.length <= 255 &&
    !hasControl(p) &&
    !/[\\:*?"<>|\u007f\u202a-\u202e\u2066-\u2069]/.test(p)
  );
}

function excludedPath(path: string, parts: string[]) {
  return (
    parts.some((p) => p.startsWith(".")) ||
    /^bvs-(?:export|restore|conflict|history)-/i.test(path)
  );
}

// Remote object names have no local config directory. The local inventory
// additionally applies the actual vault's config path and collision checks.
export function isSyncPath(path: string) {
  if (typeof path !== "string" || path.length > 1024) return false;
  const parts = path.split("/");
  return !excludedPath(path, parts) && parts.every(portablePart);
}

// Compare path segments using inventory's collision key; never rewrite file names.
export function exclusions(raw: string) {
  const lines = new Map<string, number>();
  for (const [i, line] of raw.split(/\r\n?|\n/).entries()) {
    if (!line.trim()) continue;
    const path = line.trim().replace(/\\/g, "/").replace(/\/+$/, "");
    ensure(
      path.length <= 1024 && path.split("/").every(portablePart),
      "排除路径第 " +
        (i + 1) +
        " 行无效。请在同步设置填写库内相对路径，不支持通配符或上级目录。",
    );
    const folded = key(path);
    if (!lines.has(folded)) lines.set(folded, i + 1);
  }
  const unmatched = new Set(lines.values());
  return {
    unmatched,
    matches(path: string) {
      if (!lines.size) return false;
      let prefix = "",
        found = false;
      for (const part of key(path).split("/")) {
        prefix += prefix ? "/" + part : part;
        const line = lines.get(prefix);
        if (line !== undefined) {
          unmatched.delete(line);
          found = true;
        }
      }
      return found;
    },
  };
}

// Preserve original names.
export function inventory<
  T extends { path: string; stat: { size: number } },
>(vault: { configDir: string; getFiles(): T[] }) {
  const accepted: T[] = [];
  const summary = { bytes: 0, excluded: 0, review: 0 };
  const config = configKey(vault.configDir);
  const seen = new Map<string, string>();
  const ambiguous = new Set<string>();
  const entries: { file: T; size: number; parts: string[] }[] = [];
  for (const file of vault.getFiles()) {
    const path = file.path;
    const parts = path.split("/");
    if (
      parts.some(
        (p) =>
          !p ||
          p === "." ||
          p === ".." ||
          hasControl(p) ||
          /[\\:*?"<>|]/.test(p),
      )
    ) {
      summary.review++;
      continue;
    }
    const folded = key(path);
    if (
      excludedPath(path, parts) ||
      folded === config ||
      folded.startsWith(config + "/")
    ) {
      summary.excluded++;
      continue;
    }
    const size = file.stat.size;
    if (
      !Number.isSafeInteger(size) ||
      size < 0 ||
      !parts.every(portablePart) ||
      path.length > 1024
    ) {
      summary.review++;
      continue;
    }
    let prefix = "";
    const keys: string[] = [];
    for (const [index, part] of parts.entries()) {
      prefix += prefix ? "/" + part : part;
      const foldedPrefix = key(prefix);
      const isFile = index === parts.length - 1;
      const original = prefix + (isFile ? "" : "/");
      const previous = seen.get(foldedPrefix);
      if (previous !== undefined && (previous !== original || isFile))
        ambiguous.add(foldedPrefix);
      seen.set(foldedPrefix, original);
      keys.push(foldedPrefix);
    }
    entries.push({ file, size, parts: keys });
  }
  for (const entry of entries) {
    if (entry.parts.some((k) => ambiguous.has(k))) {
      summary.review++;
      continue;
    }
    summary.bytes += entry.size;
    accepted.push(entry.file);
  }
  if (!Number.isSafeInteger(summary.bytes)) throw Error("invalid total");
  return { summary, accepted };
}
