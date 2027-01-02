import { verifyRelease } from "./public-files.mjs";
import { readFile } from "node:fs/promises";

// Development only. Check both unbundled sources and the actual release inputs.
const source = await verifyRelease();
const { id } = JSON.parse(source.get("manifest.json"));
const dist = "dist/" + id + "/";
const read = async (file) =>
  (
    source.get(file) ?? (await readFile(new URL("../" + file, import.meta.url)))
  ).toString("utf8");
const retiredUpload =
  /保存定时|上传间隔|定时自动上传|定时上传|执行时间（本机）|下次上传检查|每周一次|错过多次只补一次|上传时间已保存|penvoryn-schedule|scheduleAt|uploadSchedule|\.(?:due|minutes|hour)\b|525600|22:00/;
const checks = [
  [
    "旧上传拦截、笼统短读错误及等待页",
    /未确认对象超过维护保护线|已到空间维护保护线|orphanCount\s*>\s*256|下载不完整。请检查网络后重试|本轮结束后自动显示操作选项|finishWait|\.inspectedAt\b|\.maintenance\b|\.blocked\b/,
  ],
  ["旧上传时间表及控件", retiredUpload],
  ["旧页尾返回按钮", /["']返回(?:首页|文件历史)["']|this\.back\(\)/],
  [
    "标题栏旧保存按钮",
    /penvoryn-rule-action|new ButtonComponent\(this\.titleEl\)/,
  ],
  [
    "重复模式和同步按钮",
    /切换工作模式|仅修改本机工作模式|["'](?:工作模式|立即同步)["']/,
  ],
  [
    "旧版控制中心入口",
    /调整规则|传输设置|预览上传|预览下载|查看历史|["']查看差异["']/,
  ],
  [
    "排除路径旧统计与回传",
    /\bunmatched\b|\bexclude:\s*\w+\.exclude\s*,\s*(?:\.\.\.t|total:|contents[, :])/,
  ],
  [
    "旧样式名",
    /\bbvs-(?:panel|center|label|summary|note|warning|field|code|copy|list|setup)\b/,
  ],
  [
    "旧版写入路径",
    /\b(?:uploadBinding|saveUpload|uploadReview|saveArchive|archivePreview|saveBinding|archiveWriters|planResidue|obsoleteObjects|uploadId|rotationLog)\b/,
  ],
  [
    "旧版模式、方向与预算",
    /受控上传|同步方向|确认启用上传|确认停用上传|旧版 ZIP|仅上传模式|仅下载模式|\.cloud \* MiB|已达 5000 条/,
  ],
  ["旧版同步协议写入口", /\brtype:\s*"3"/],
  ["固定保护末两版或过期原地址修复", /\blist\.slice\(-2\)|\bconfirmMissing\(/],
  ["旧固定目录分页或跳过无效行", /\blimit:\s*["']100["']|\bonInvalidRow\b/],
  ["重复预览状态", /当前图片正在刷新预览|当前图片已从本机校验并加载/],
  ["忙碌时拒绝打开控制中心", /正在处理上一项操作，请稍后再试/],
  ["旧展示名", /青竹网盘|青竹已暂停|青竹私测项目/],
  ["旧短码引导", /记下授权码，打开百度页面输入/],
  ["将所有保护项误称恢复稿", /已保护恢复稿/],
  ["旧文字复制按钮", /text:\s*["']复制授权码["']/],
  ["旧存档写开关", /\buploadOnly\b|\.archive\(\s*id,\s*write,\s*write/],
  [
    "旧容量上限",
    /ARCHIVE_(BYTE|OBJECT)_LIMIT|超过电脑存档 12 GiB|已达到 10 份电脑存档上限/,
  ],
  ["非独占还原", /\.adapter\.writeBinary\(\s*path,\s*data\s*\)/],
  ["绕过宿主删除偏好", /\.trash\s*\(/],
  ["跨窗口全局对象引用", /\bglobalThis\b/],
  ["无基线暂存", /["']\/BVS-History-["']\s*\+/],
  ["旧探针", /旧探针数据|\blarge\s*=\s*initial\.accepted\.filter/],
  ["旧 ZIP 操作", /另存为 ZIP|本地 ZIP 导出|恢复旧备份|旧版 ZIP|备份到网盘/],
];
const failures = [];
if (
  /exports\.(?:privateId|packaged)\b|Android-Upgrade-/.test(
    await read("tests/fake.cjs"),
  )
)
  failures.push("Legacy ZIP reader");
for (const file of [
  "README.md",
  "README.zh-CN.md",
  "manifest.json",
  "package.json",
  "package-lock.json",
  "scripts/sandbox.mjs",
  "scripts/build.mjs",
]) {
  if ((await read(file)).includes("qingzhu-netdisk-private-7c41d8"))
    failures.push(file + ": 私测安装目标");
}
for (const file of [
  "README.md",
  "README.zh-CN.md",
  "styles.css",
  dist + "styles.css",
])
  if (retiredUpload.test(await read(file)))
    failures.push(file + ": 旧上传时间表");
const files = [...source.keys()].filter((name) => name.startsWith("src/"));
for (const file of [...files, dist + "main.js", dist + "manifest.json"]) {
  const code = (await read(file)).replace(/\\u([\da-f]{4})/gi, (_, h) =>
    String.fromCharCode(parseInt(h, 16)),
  );
  if (
    (file === "src/catalog.ts" || file === dist + "main.js") &&
    /\.slice\(\s*-2\s*\)/.test(code)
  )
    failures.push(file + ": 已退役的云端两版下限");
  const manager = code.match(/["']filemanager["']/g)?.length ?? 0;
  const adapter = file === "src/baidu/drive.ts" || file === dist + "main.js";
  if (
    manager !== (adapter ? 1 : 0) ||
    (adapter &&
      !/["']filemanager["'],\s*\{\s*opera:\s*"delete",?\s*\},\s*\{\s*async:\s*"0",\s*filelist:\s*JSON\.stringify\(\[\w+\]\)/.test(
        code,
      ))
  )
    failures.push(file + ": 非单对象清退接口");
  for (const [label, pattern] of checks)
    if (pattern.test(code)) failures.push(file + ": " + label);
}
for (const file of ["styles.css", dist + "styles.css"]) {
  const css = await read(file);
  if (/penvoryn-rule-action/.test(css)) failures.push(file + ": 标题保存");
  if (/:has\s*\(|clip-path\s*:/i.test(css))
    failures.push(file + ": 旧布局反查或复制反馈裁剪");
  if (/\.bvs-/.test(css)) failures.push(file + ": 旧版样式");
  if (/penvoryn-rule-save|~\s*\.setting-item\s+textarea/.test(css))
    failures.push(file + ": 旧键盘占位");
  if (/\.penvoryn-summary:empty/.test(css))
    failures.push(file + ": 空摘要样式");
  if ([...css.matchAll(/\.penvoryn-panel\s+\.penvoryn-note\s*\{/g)].length > 1)
    failures.push(file + ": 重复提示样式");
}
if (failures.length) throw new Error("退役项仍存在：\n" + failures.join("\n"));
console.log("Retired-code checks passed (source and bundle).");
