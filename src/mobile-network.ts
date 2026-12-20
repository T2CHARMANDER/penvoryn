import { Platform } from "obsidian";
import { Failure } from "./core";

export type NetworkMode = "all" | "notes" | "wifi";
export const networkLabels = {
  all: "不限制",
  notes: "仅同步笔记",
  wifi: "仅 Wi-Fi",
} as const;

type Link = EventTarget & { type?: string };
export function mobileLink() {
  if (!Platform?.isMobile) return;
  try {
    return (navigator as Navigator & { connection?: Link }).connection;
  } catch {
    return;
  }
}

// effectiveType is an estimate of speed, not the transport. Unknown is
// deliberately treated as non-Wi-Fi under both restrictive policies.
export function networkScope(mode: NetworkMode = "all") {
  if (!Platform?.isMobile || mode === "all") return "all";
  try {
    if (navigator.onLine && mobileLink()?.type === "wifi") return "all";
  } catch {
    // A WebView can expose connection but deny access to its properties.
  }
  return mode === "notes" ? "notes" : "blocked";
}
export class NetworkPause extends Failure {}

// One preview, transfer or cloud-history operation has one scope. Stop
// before issuing a new request even if the old request could not be aborted.
export function networkSession(mode?: NetworkMode) {
  const scope = networkScope(mode);
  const check = () => {
    if (scope === "blocked")
      throw new NetworkPause("仅 Wi-Fi：未确认 Wi-Fi 连接，已暂停同步。");
    if (scope !== networkScope(mode))
      throw new NetworkPause("网络已变化，请重新查看同步差异或打开云端操作。");
  };
  check();
  return { notesOnly: scope === "notes", check };
}
