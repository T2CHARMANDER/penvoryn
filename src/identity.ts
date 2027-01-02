import type { Vault } from "obsidian";
import { ensure, Failure } from "./core";

export const brand = "Penvoryn";
// App storage belongs to the vault. Changing the installation ID must not
// rotate the device's SecretStorage slot or split its sync baseline.
export const instanceKey = "baidu-vault-sync-instance-v1";

// Only inspect the vault's enabled IDs, never the other plugin's settings.
export async function checkExclusive(
  vault: Vault,
  phase: "restore" | "action" = "action",
) {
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
    !ids.includes("qingzhu-netdisk-private-7c41d8"),
    brand +
      " 已暂停。请在第三方插件中停用旧版（0.8.38 及以前），保留原授权，只启用新版后重启 Obsidian。",
  );
  ensure(
    !ids.includes("baidu-vault-sync"),
    brand +
      " 已暂停。请先在第三方插件中关闭 Baidu Vault Sync，再重新打开本插件。",
  );
  // During re-enable the persisted list can still describe the previous
  // state. Only restoring a local binding can use that list, never an action.
  ensure(
    phase === "restore" || ids.includes("penvoryn"),
    "启用列表中未找到 " + brand + "，请核对后重新打开控制中心。",
  );
}
