# Penvoryn Personal Sync for Baidu Netdisk

English · [简体中文](README.zh-CN.md)

Sync Obsidian notes between your computer and Android phone through your own Baidu Netdisk application. For a vault you only want to keep on Netdisk, choose desktop archiving instead. Penvoryn is independent of Baidu and Obsidian.

**Use a separate test copy of your vault and keep an offline backup.** Penvoryn does not provide end-to-end encryption for file contents, paths or vault names. Do not use Obsidian Sync, Baidu Vault Sync or another sync tool on the same vault at the same time.

## Installation

Desktop and Android use the same release. You need Obsidian 1.11.4 or later.

- In **Settings → Community plugins**, look for **Penvoryn Personal Sync for Baidu Netdisk** if listed. Baidu Vault Sync is a different plugin.
- To install manually, download `main.js`, `manifest.json` and `styles.css` from the same GitHub release. Place them directly in **this vault's** `.obsidian/plugins/penvoryn/` folder. Use your actual configuration folder if you changed it. On Android, show hidden files in your file manager. Do not nest another folder or copy anyone else's settings. Reload Obsidian and enable Penvoryn.

### Switching from a private build (0.8.38 or earlier)

The plugin ID changed to `penvoryn` in 0.8.39. Wait for active tasks to finish, **disable the old plugin first** and install the new one separately. Do not disconnect, uninstall, clear data or overwrite the old plugin directory. Restart Obsidian and enable only the new version.

On the same device and vault, previous settings can carry over and automatic sync may resume. Check the mode, account and remote vault. If the expected binding is missing, disable the new version and investigate before creating a remote vault. To roll back, disable the new version, restart Obsidian and enable the old version. Never enable both at once.

## Usage

The interface is in Chinese. In **Settings → Penvoryn Personal Sync for Baidu Netdisk**, select **打开同步中心** (Open sync center) → **开始连接** (Connect). Expand **这三项在哪里找？** for field help. If already connected, skip to the mode you need.

### Get the three connection values

If you already have an application, sign in to [My applications](https://pan.baidu.com/union/console/applist) and open its details. Recover the original application rather than creating a replacement. If the direct link fails, go through the [developer portal](https://yun.baidu.com/union/home).

For a new application, follow Baidu's [verification](https://pan.baidu.com/union/doc/ll0g1s7jb) and [application creation](https://pan.baidu.com/union/doc/fl0hhnulu) instructions. Choose **软件** (Software) if asked for the category. Make sure the app has Netdisk API and [device authorization](https://pan.baidu.com/union/doc/ol0rsap9s) access.

| Field | Use this value from the same application | Do not use |
| --- | --- | --- |
| App Key | `AppKey` (API Key, OAuth `client_id`) | Numeric AppID or app name |
| App Secret | `SecretKey` (OAuth `client_secret`) | Account password, short code or token |
| 应用根目录 (Application root) | `/apps/` followed by the single directory name assigned by Baidu | Local path, share link or vault name |

Use `/apps/DemoNotes` only if Baidu actually assigned `DemoNotes`. Match the case, use forward slashes, and do not repeat the prefix, append a vault name or add a trailing slash. If the console only shows a product name, confirm the assigned directory with Baidu. Creating a folder with that name does not grant access.

### Authorize each device

1. Select **确认测试库并获取授权码** to request a short code with the `basic,netdisk` scope.
2. Tap the overlapping squares to copy the code to the system clipboard. A brief check mark confirms success. You can also select or enter it manually. Open **打开百度授权页**, check that it is an official Baidu HTTPS page, sign in and confirm the code there.
3. Return to **检查授权** (Check authorization) before the code expires. Request another code if needed. No callback URL or manually entered access or refresh token is required.
4. Check the account shown as **已连接** (Connected). This step alone does not verify directory permissions or upload notes. Authorize other devices separately using the same app, root and Baidu account.

### Sync notes between desktop and Android

1. On desktop choose **选择同步模式 → 创建远程库**. Keep the local vault name or edit it, then choose **确认创建**. Review **查看同步差异** (Review changes) and choose **确认同步** only if the file list is correct.
2. In the target vault on Android choose **加入远程库**, select that same remote vault, then **核对远程库 → 确认加入**. Review both upload and download lists before confirming sync. **Do not create a second vault with the same name.** Android offers sync only.
3. Set direction and attachments in **同步设置**. The default is Markdown only. The sync limit is 4 MiB per file. **排除路径** is optional: enter one vault-relative path per line, such as `Drafts/Temp`, without wildcards. Configuration and plugin files are excluded automatically.
4. To sync automatically, enable **启用前台自动同步** on each device and choose **保存规则**. Confirm the rules or the first sync when prompted, including after changing the scope. Close the sync center and keep Obsidian in the foreground. With **受控上传** enabled, new files require manual confirmation. Conflicts always need a decision.
5. Android's **移动数据同步** applies to manual and automatic sync. **不限制** allows all selected files, **仅同步笔记** allows Markdown and required indexes but defers attachments, and **仅 Wi-Fi** pauses sync off Wi-Fi. Unknown networks count as non-Wi-Fi. Use Wi-Fi to confirm an initial scope that includes attachments.
6. Deletions are deferred by default. When you explicitly accept a deletion on this device, Penvoryn saves local history first and follows Obsidian's deletion preference. Permanent deletion may leave no trash copy. After cancellation or failure, review changes again.

### Archive a desktop vault without syncing it to a phone

1. In an unbound desktop vault, choose **选择上传模式**, check the name and select **确认启用上传**. This does not upload anything yet. It is separate from the upload-only direction within sync.
2. Pause editing. Choose **立即上传 → 核对云端**. Review the file list and any paths no longer included. If prompted, check for unintended deletions before choosing **已核对变动**. Select **确认上传** to save. Repeat to update the archive. Older versions never overwrite the working vault automatically.
3. The archive includes verifiable regular files, attachments and empty folders. It omits hidden entries, configuration, plugins and history folders. It is not a disk image. Files over 100 MiB require desktop streaming support. Netdisk free space, manifest and memory limits still apply. Do not edit stored objects in Netdisk.
4. Up to 10 recovery points are kept, including the current one. Unchanged content does not add a point. Only after verifying a new point can the oldest point and its exclusive data be removed. If prompted, **核验并继续清理** finishes the previous operation only. Upload your current changes separately afterwards.
5. On the original computer choose **查看云端存档**. On another authorized computer choose **找回存档 → 查看恢复点**. Select the version and **查看摘要**. Choose **确认还原到新目录** for the whole archive, including empty folders. For selected files use **选择部分恢复**, enter a filter and use **筛选 → 选中此项**. For an entire folder enter its vault-relative path ending in a slash, such as `Notes/`, and choose **筛选 → 选中整个文件夹**. Review **预览选中内容 → 确认恢复所选**. Partial recovery restores files only.
6. Show hidden files in your file manager to check the new `.qingzhu-recovered-v1-…` folder inside your vault. Existing targets are not overwritten. Each vault can hold up to 10 recovery folders. If interrupted, inspect the partial result before taking further action.

### Switch modes on desktop

Review pending changes and wait for tasks to finish. Switching does not convert an archive to a sync vault or delete local files or remote data.

- **Sync to archive:** choose **管理连接 → 解除绑定 → 确认解绑**, then **选择上传模式**. Unbinding turns off automatic sync.
- **Archive to sync:** choose **切换模式 → 确认停用上传**, then **选择同步模式**. This clears the local mode and verification record. The old archive is still accessible through **找回存档**.

## Troubleshooting and privacy

- **No remote vault listed:** check the account, app and root on both devices. Create the sync vault once on the first device. Desktop archives do not appear in the phone's sync list.
- **Permission or folder error:** check app access, prefix and capitalization. Review unsynced changes and the binding before disconnecting. Disconnecting removes the local connection and binding, not Netdisk files.
- **Automatic sync is idle:** check rule confirmation, network limits and pending decisions, close the sync center and keep Obsidian in the foreground. File history is available in the file menu. Unlike archive recovery, restoring a file version can replace the current file.
- **File access:** Penvoryn lists vault paths to determine what to transfer. Listing does not upload everything. Desktop archiving uses direct filesystem access to stream files over 100 MiB and to create and verify new recovery files inside the vault without overwriting. Android sync does not use these desktop APIs.
- **Data and services:** Authorization, account checks and transfers contact Baidu. The selected content, paths, vault names and version metadata are sent to Baidu. App credentials, tokens and account identifiers use Obsidian's secret storage. Bindings, rules, local history and interrupted transfer records stay on the device. Never include keys, codes, tokens or signed download URLs in notes, screenshots, reports, source code or installation packages.
