import { arrayBufferToBase64, FileView, type App } from "obsidian";
import { digest, MAX } from "../core";
import { exclusions } from "./vault-preview";
import { Settings, type LocalState } from "../state";
import type { Row } from "../transfer";
import { readLedger, type Ledger } from "../ledger";

const types = new Map([
  ["svg", "image/svg+xml"],
  ["png", "image/png"],
  ["jpg", "image/jpeg"],
  ["jpeg", "image/jpeg"],
  ["gif", "image/gif"],
  ["webp", "image/webp"],
  ["avif", "image/avif"],
  ["bmp", "image/bmp"],
]);

// The app can keep showing the old image after a same-path replacement.
// Scope this to one standalone image, never an embed in a note or a URL.
function active(app: App) {
  const ws = app.workspace;
  let view = ws.getActiveViewOfType(FileView);
  if (!view) {
    // The file explorer and settings can take focus while the main
    // pane still displays the same image.
    const recent = ws.getMostRecentLeaf?.()?.view;
    if (
      !recent ||
      !(recent instanceof FileView) ||
      !recent.file ||
      recent.file.path !== ws.getActiveFile?.()?.path
    )
      return;
    view = recent;
  }
  if (!view || view.getViewType() !== "image") return;
  const path = view.file?.path;
  if (!path) return;
  const mime = types.get(path.split(".").pop()!.toLowerCase());
  if (!mime) return;
  const file = app.vault.getFileByPath(path);
  const img = view.contentEl.querySelector("img");
  if (!img || !file || file.stat.size > MAX || img.srcset) return;
  return { path, file, img, mime };
}

function localSource(src: string, resource: string) {
  if (!resource || !src) return false;
  const a = new URL(src);
  const b = new URL(resource);
  return (
    a.protocol === b.protocol &&
    a.host === b.host &&
    !a.username &&
    !a.password &&
    (["app:", "file:", "capacitor:"].includes(a.protocol) ||
      (["https:", "http:"].includes(a.protocol) &&
        ["localhost", "127.0.0.1"].includes(a.hostname))) &&
    a.pathname === b.pathname
  );
}

// A rename of the currently visible file can pop the previous note on
// mobile. Reserve only the same leaf immediately before a staged exchange.
// Never create a tab, refocus the UI or follow a user to another file.
export async function keepImageTab(
  app: App,
  path: string,
  original: string,
  expected: string,
  stopped: () => boolean,
) {
  try {
    if (!types.has(path.split(".").pop()!.toLowerCase())) return;
    const ws = app.workspace,
      leaf = ws.getMostRecentLeaf?.(),
      before = app.vault.getFileByPath(path);
    if (
      !leaf ||
      !before ||
      activeDocument.hidden ||
      stopped() ||
      leaf.view.getViewType() !== "image" ||
      (leaf.view as FileView).file !== before ||
      ws.getActiveFile?.() !== before
    )
      return;
    const state = leaf.getViewState();
    await leaf.setViewState({
      type: "empty",
      active: false,
      pinned: state.pinned,
    });
    const reserved = leaf.view;
    if (reserved.getViewType() !== "empty") return;
    return async () => {
      try {
        const available = () =>
          !stopped() &&
          !activeDocument.hidden &&
          ws.getMostRecentLeaf() === leaf &&
          leaf.view === reserved &&
          reserved.getViewType() === "empty";
        const file = app.vault.getFileByPath(path);
        if (!file || !available()) return;
        if (file.stat.size <= MAX) {
          const data = await app.vault.readBinary(file);
          const hash = await digest(data);
          if (hash !== expected && hash !== original) return;
        }
        if (
          available() &&
          file.path === path &&
          app.vault.getFileByPath(path) === file
        )
          await leaf.openFile(file, { active: false });
      } catch {
        // View restoration is best effort and independent from transfer receipts.
      }
    };
  } catch {
    return;
  }
}

export class ImagePreview {
  private generation = 0;
  private timer?: number;
  private checking?: string;
  private last?: { path: string; valid: boolean };
  private rendered = new WeakMap<
    HTMLImageElement,
    {
      hash: string;
      src: string;
      id: string;
      path: string;
      valid: boolean;
    }
  >();

  invalidate(path?: string, old?: string) {
    if (
      this.last &&
      (!path || this.last.path === path || this.last.path === old)
    )
      this.last.valid = false;
    if (
      this.checking &&
      (!path || this.checking === path || this.checking === old)
    )
      this.generation++;
  }

  cancel() {
    this.generation++;
    if (this.timer !== undefined) window.clearTimeout(this.timer);
    this.timer = undefined;
  }

  afterOpen(app: App, path: string) {
    this.cancel();
    if (!types.has(path.split(".").pop()!.toLowerCase())) return;
    // The host may mount the image after the file-open event.
    this.timer = window.setTimeout(() => {
      this.timer = undefined;
      void this.refresh(app);
    }, 350);
  }

  async refresh(
    app: App,
    state?: LocalState,
    rows?: readonly Row[],
    ledger?: Ledger,
  ) {
    const generation = ++this.generation;
    this.checking = undefined;
    try {
      if (activeDocument.hidden) return;
      const current = active(app);
      if (!current) return;
      const { file, img, path, mime } = current;
      const s = state ?? new Settings(app).value;
      if (!s?.ready || !s.receiveFiles || exclusions(s.exclude).matches(path))
        return;
      const row = rows?.find((r) => r.path === path);
      const conflict = row?.kind === "conflict";
      // A pending conflict leaves the sync base unchanged. Verify against
      // the freshly scanned local bytes, never change the baseline here.
      const hash = conflict
        ? row.input?.hash
        : (ledger ?? (await readLedger(app.vault, s))).base.get(path)?.hash;
      const change = hash ? { hash, size: file.stat.size } : undefined;
      const src = img.src;
      const previous = this.rendered.get(img);
      if (!change?.hash || change.size !== file.stat.size) {
        if (previous) previous.valid = false;
        return;
      }
      if (
        previous &&
        previous.id === s.id &&
        previous.path === path &&
        previous.src === src
      ) {
        if (
          previous.valid &&
          this.last === previous &&
          previous.hash === change.hash
        )
          return;
        previous.valid = false;
      } else if (!localSource(src, app.vault.getResourcePath(file))) return;
      this.checking = path;
      const data = await app.vault.readBinary(file);
      if (
        (change.size !== 0 && data.byteLength !== change.size) ||
        data.byteLength > MAX ||
        (await digest(data)) !== change.hash
      )
        return;
      const now = active(app);
      if (
        generation !== this.generation ||
        activeDocument.hidden ||
        now?.img !== img ||
        now.path !== path ||
        now.file !== file ||
        img.src !== src
      )
        return;
      // Never parse SVG into the page. Use verified bytes as an image, not
      // another request to the same cached mobile resource.
      const fresh =
        previous?.src === src && previous.hash === change.hash
          ? src
          : "data:" + mime + ";base64," + arrayBufferToBase64(data);
      if (fresh !== src) img.src = fresh;
      const item = {
        hash: change.hash,
        src: fresh,
        id: s.id,
        path,
        valid: true,
      };
      this.last = item;
      this.rendered.set(img, item);
    } catch {
      // A disappearing view or failed preview is not a failed transfer.
    } finally {
      if (this.generation === generation) this.checking = undefined;
    }
  }
}
