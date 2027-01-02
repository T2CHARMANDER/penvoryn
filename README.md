# Penvoryn Personal Sync for Baidu Netdisk

English · [简体中文](README.zh-CN.md)

Sync Obsidian notes between your computer and Android phone through your own Baidu Netdisk application. For a vault you only want to keep on Netdisk, use one-way transfer. Penvoryn is independent of Baidu and Obsidian.

**Use a separate test copy of your vault and keep an offline backup.** Penvoryn does not provide end-to-end encryption for file contents, paths or vault names. Do not use Obsidian Sync, Baidu Vault Sync or another sync tool on the same vault at the same time.

## Installation

Desktop and Android use the same release. You need Obsidian 1.11.4 or later.

- In **Settings → Community plugins**, look for **Penvoryn Personal Sync for Baidu Netdisk** if listed. Baidu Vault Sync is a different plugin.
- To install manually, download `main.js`, `manifest.json` and `styles.css` from the same GitHub release. Place them directly in **this vault's** `.obsidian/plugins/penvoryn/` folder. Use your actual configuration folder if you changed it. On Android, show hidden files in your file manager. Do not nest another folder or copy anyone else's settings. If the plugin is missing, refresh the installed list in **Community plugins**, then enable Penvoryn. If the enabled list cannot be verified, check that this is the only sync plugin enabled for this vault. Reopen the control center or restart Obsidian as prompted.

### Switching from a private build (0.8.38 or earlier)

The plugin ID changed to `penvoryn` in 0.8.39. Wait for active tasks to finish, **disable the old plugin first** and install the new one separately. Do not disconnect, uninstall, clear data or overwrite the old plugin directory. Restart Obsidian and enable only the new version.

Retain your existing application and credentials. Review older data and device settings before enabling transfers.

## Usage

The interface is in Chinese. In **Settings → Penvoryn Personal Sync for Baidu Netdisk**, select **打开控制中心** (Open sync center) → **开始连接** (Connect). Expand **这三项在哪里找？** for field help. If already connected, skip to the mode you need.

Use **←** to go back one level or **×** to close the center. On Android, Back dismisses the keyboard first, then goes up one level and closes the center only from its home screen. Returning from a rules review keeps the draft. When leaving unsaved rules, choose **继续编辑** (Keep editing) or **放弃修改** (Discard changes). Back never confirms a transfer or restore.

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

1. Select **获取授权码** to request a short code with the `basic,netdisk` scope.
2. Tap the overlapping squares to copy the code to the system clipboard. A brief check mark confirms success. You can also select or enter it manually. Open **打开百度授权页**, check that it is an official Baidu HTTPS page, sign in and confirm the code there.
3. Return to **检查授权** (Check authorization) before the code expires. Request another code if needed. No callback URL or manually entered access or refresh token is required.
4. Check the account shown as **已连接** (Connected). This step alone does not verify directory permissions or upload notes. Authorize other devices separately using the same app, root and Baidu account.

### Choose a mode and review the device scope

At the top of the control center, select **传输模式** (transfer mode), even before connecting. Choose **创建远程库** on the first device, then **加入远程库** on others. Use the same account, application and root. Choose the short identifier shown in **管理连接** on the original device, or use **读取库名** to load names. Names may change or repeat. **核对远程库** checks just the selected vault. Verify its name and identifier before confirming. If the name is unavailable, do not create a duplicate vault. Changing the mode does not require disconnecting or uploading the vault again. To use a different remote, select **管理连接 → 选择其他库** instead of changing modes or unbinding.

- **Sync (同步)** is always bidirectional. On the home screen, turn **前台自动同步** on for foreground sync. With it off, the desktop status icon or Android note toolbar action saves edits and syncs the vault. Without an open note, use **查看同步差异 → 确认同步** for safe changes. The preview also handles approvals and conflicts.
- **One-way (单向传输)** offers **上传至云端** and **下载至本机**. Review and confirm one direction. Neither automatically transfers in reverse or propagates deletion. Download the current state on a new computer. **自动上传** (automatic upload) is off by default. Once enabled and approved, it checks on vault open and uploads incremental changes after 60 seconds without another in-scope edit. There is no automatic download. The note icon is status-only while automation is on, but one-way actions remain available in the control center.
- **Setup and rules:** Review the scope on first use and after changing modes. For one-way automatic upload, **确认并启用自动上传** approves and enables in one step. In either mode, changing only the automatic switch keeps your approved scope. One-way rule edits take effect after **传输规则 → 保存规则 → 确认保存**. When changing bidirectional rules, review the scope as prompted. An upgrade does not silently approve a pending setup. Changing modes by itself does not transfer files or unlink your vault.
- **新文件上传前确认** is on by default for each device and local vault. Automatic upload can update existing files; new files need batch approval. Turn it off explicitly to include additions automatically. Check this setting when broadening the upload scope.
- **Scope and network:** Markdown by default, with separate attachment upload and download controls. Excluded relative paths are optional, one per line. On Android, **保存规则** stays at the bottom of the rules page. Hidden items, configuration, history and some sensitive extensions (such as `.key` and `.pem`) are skipped. The plugin does not inspect notes or attachments for secrets. Exclude private files yourself. Android offers **不限制** (unrestricted), **仅同步笔记** (notes only) or **仅 Wi-Fi** (Wi-Fi only) on other networks. Unknown links are treated as non-Wi-Fi. Restrictions also apply to manual transfers.
- Keep Obsidian in the foreground. One-way automatic upload can run with the control center home open. Return from settings or previews to the home screen or close the center. For automatic bidirectional sync, close the center. Nothing runs while the app is closed or asleep. Reopening checks current files. Automatic tasks can retry temporary failures. Manual tasks do not replay on reconnect.
- **Status:** During automatic tasks or quick sync, open the center to see progress and read-only rules. Closing this view does not stop the task. Use **停止并关闭** to stop an operation started in the center. An unfinished manual transfer stays **待处理** (Pending); an uncertain commit requires verification first. Verified blocks are not a committed version. **最近传输** shows a verified transfer; expand it to see **最近检查**. An empty check does not replace the last transfer.
- **Troubleshooting:** If files change during a check, **存在修改** (Changes detected) means automatic mode will check again. **等待网络** (Waiting for network) means the device is offline or the network policy blocks transfers. **等待重试** (Waiting to retry) indicates a temporary request failure, such as rate limiting. **部分暂缓** means some files were deferred, for example by a device limit. Check the preview for the reason. This is different from **待处理**, which calls for review.
- **After an interruption:** For an interrupted manual upload choose **继续上传**. The plugin rechecks local and remote versions and verifies reusable blocks. Changed files or choices require a new preview. For an uncertain commit use **重新核验** first. If **百度目录暂不一致** (Baidu listings disagree) appears or a download link returns 404, recheck later instead of uploading again. A failed link does not prove the file was deleted. If a commit is unresolved, use **检查未决提交**. If it is still missing, **隔离原任务** keeps the receipt and local files for review. Check the scope again. Compare versions before choosing how to handle **已保护，待选择** (Protected, awaiting your choice), which can also indicate a restored file. Resolving a single item does not restart an interrupted manual batch. If you no longer want to continue it, **结束上次任务** keeps completed work and lets automatic checks resume according to your settings.

### History, recovery and capacity

- Normal verified deletions propagate in sync mode without a second prompt when the peer is unchanged and recovery is available. To undo, use **历史与恢复 → 查看文件** and select the pre-deletion version. Deleted content is protected for at least 30 days. Inspect conflicts, recreated names and unusual bulk loss before proceeding. Do not move internal Netdisk objects.
- **版本历史** in the file menu compares local and remote versions. Restoring in place requires confirmation and protects the previous file. To republish an older draft explicitly choose the local version on the differences page. Ordinary local history defaults to 30 days for notes, 14 for attachments, 10 versions per path and a device space budget. Protected copies do not automatically expire.
- For full coverage, enable both attachment directions and **完整性核对设备** on desktop. After a verified complete upload or a due idle check in automatic sync with full verification, at most one automatic recovery point is kept per UTC day, not one per sync. An automatic one-way check with nothing to upload does not backfill recovery points. It can finish verifying its own interrupted upload. Manual points are also available. Identical content adds no point. The latest 10 valid points represent the verified remote scope, not unsent data or all application settings.
- In **查看恢复点**, choose **选择部分**, or filter by a folder ending with a slash and choose **选中整个文件夹**. Desktop restores to a separate hidden `.qingzhu-recovered-v1-…` folder inside the vault. Show hidden files in the file manager. Check partial output before continuing; existing files are not overwritten.
- 4 MiB is the transfer block size. Desktop uses filesystem streaming for large files, including files over 100 MiB. Android defers individual files over 16 MiB; use desktop for full recovery.
- **What expires?** Current files never age out. From replacement, keep superseded notes for at least 30 days and attachments for at least 14 days. Keep the last content of a deleted file for at least 30 days after deletion. Longer protection periods take precedence. There is no two-version minimum. An expired revision cannot supply a new upload. If no other valid copy exists, uploading the same content reads it from the device and uses a new location.
- An incremental upload checks the affected versions, not the entire backup. **历史与恢复 → 检查空间** inspects the remote inventory. It is a read-only estimate, not a billing report. After a successful sync or upload with no unresolved risks, new-format remotes automatically remove unreferenced expired blocks, confirmed abandoned uploads and obsolete recovery manifest pages, then verify removal. Download-only runs, space checks and closing the plugin do not run cleanup. If network or device limits prevent verification, cleanup waits for an eligible device. Baidu controls recycling and quota updates. Do not remove internal Netdisk files. Unlinked blocks may belong to another device. Their count alone cannot block uploads or authorize deletion. New data needs enough free space.
- The most recent 10 valid recovery points remain available. Shared data, active restores, conflicts and uncertain items stay protected. Ordering receipts, point roots and necessary indexes remain in use. New recovery points pause when exclusive retired metadata reaches 10% of remaining space (threshold between 64 MiB and 1 GiB). This does not cap vault size.
- Update all devices before using a newly created remote. Older clients cannot join new-format remotes. Existing older formats are not automatically converted or physically cleaned. If an expired full block cannot be reissued in a format readable by older clients, the upload stops and the original file is preserved.

- **历史与恢复 → 查看本机** lists interrupted staging. Retry the original operation to validate and resume. New staging pauses at 20 pending items or when prior staging reaches your local protection budget. Review and preserve needed files; do not empty the hidden folder.

## Upgrades and privacy

An upgrade from 0.8.43 does not convert existing cloud data. Back up independently and stop older writers. From the old binding choose **查看旧版数据**, or under **历史与恢复 → 选择来源 → 检查旧版**, select the old sync vault, an archive or both to compare. Review on desktop, create a separate candidate, then verify it before confirming the switch. The old data remains read-only, so additional space may be required. Use **加入已迁移的库** on other devices still bound to the old vault; do not migrate again. For independent desktop recovery use **历史与恢复 → 选择来源 → 按远程库找回** and choose a point. After new edits, save and compare them before considering a rollback.

Authorization, account checks and transfers use Baidu over HTTPS. Device-code requests, token exchanges and refreshes use form bodies. Netdisk requests and download URLs may include access tokens. Obsidian secret storage holds app credentials, tokens and account identifiers. Never share these, short codes, signed links, network logs or authorization screenshots.

Selected files, paths, version metadata and vault names go to Baidu. Local exclusions limit normal transfers; they do not retract uploads or hide names in the shared index. New recovery points omit the exclusion text. Older manifests may retain it. When retrieving part of a small-file pack, the plugin requests the selected ranges and rejects incorrect responses rather than using the entire pack.

Bindings, rules, local history and task progress remain on the device. The verification ledger includes required paths, sizes and version references. With no custom exclusions it may also cache up to 2 MiB of verified index records across restarts, without bodies or credentials. Custom exclusions disable reading and writing this optional cache. One-way upload can keep one additional hint of up to 512 KiB for small-file packs. It contains digests and block locations, not raw paths, bodies or credentials, and only helps reverify content. Keep local records and history folders private.
