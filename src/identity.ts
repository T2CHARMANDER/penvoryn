import type { Vault } from "obsidian";
import { ensure, Failure } from "./core";

export const brand = "Penvoryn";

// Only inspect the vault's enabled IDs, never the other plugin's settings.
export async function checkExclusive(vault: Vault) {
  let ids: unknown;
  try {
    ids = JSON.parse(
      await vault.adapter.read(vault.configDir + "/community-plugins.json"),
    );
    if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string"))
      throw Error();
  } catch {
    throw new Failure(
      "无法核对已启用的插件，" +
        brand +
        " 已暂停。请检查插件列表并重启 Obsidian。",
    );
  }
  ensure(
    !ids.includes("baidu-vault-sync"),
    brand +
      " 已暂停。请先在第三方插件中关闭 Baidu Vault Sync，再重新打开本插件。",
  );
}
