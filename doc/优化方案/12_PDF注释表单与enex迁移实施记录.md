# 第四轮实施记录：PDF 注释/表单（福昕替代 v1）· .enex 迁移器 · 0.2.7 安装包

- 日期：2026-12-20
- 范围：cap-doc `pdf/annot.rs` + file 的 PdfViewer/PdfEditPanel + note 仓 `enex.rs`/SettingsDialog
- 上一轮：[11 全屏看图器与媒体库扫描优化实施记录](./11_全屏看图器与媒体库扫描优化实施记录.md)

---

## 0. 这一轮要解决什么

全机软件替换清单里第一档还剩两件「都干」：

1. **福昕高级 PDF 编辑器**（🔶部分替代）：日常用得着的是**注释增删、文字修改（涂白重打）、
   表单填写**三类。批量/OCR/云端类明确不追。
2. **Evernote/印象笔记迁移**：仓库里已有的笔记以 `.enex` 导出躺在磁盘上，
   读进来变成 ZenNote 的普通 Markdown 笔记。

顺带：上一轮发现本机装的是 0.2.2 旧版，本轮把 **0.2.7 安装包重新产出成功**
（`z-biz-tool-file_0.2.7_x64-setup.exe`，nsis + msi 双格式都在
`D:\cargo-target\zbt-shared\release\bundle\`）。构建尾部会报
`TAURI_SIGNING_PRIVATE_KEY` 缺失——那只是更新器签名步骤，安装包本体已落盘，忽略即可。

---

## 1. 批次 A · PDF 注释与表单（cap-doc + file）

### cap-doc `pdf/annot.rs`（原语层，9 个公开函数）

| 函数 | 说明 |
| --- | --- |
| `list_pdf_annotations` | 每页 /Annots → 类型/内容/作者/日期/QuadPoints 标志；Popup 不进列表 |
| `delete_pdf_annotations` | 按对象号删：Annots 过滤 + 摘除对象本体 + 连带 /Popup（Parent 指向被删者） |
| `add_pdf_note` | Text 便签（黄色图钉 / F=Print / UTF-16BE 文本串） |
| `add_pdf_free_text` | FreeText 直显批注：**外观流自带 Resources**（字体挂 /Fap），不污染页面 |
| `cover_pdf_region` | 涂白矩形 + 可选重打文字（复用水印的 `append_content`，原内容流字节不动） |
| `list_pdf_form_fields` | /Fields 树递归：点分全名、类型判定（Ff 标志位）、选项显示名、只读位 |
| `fill_pdf_form_fields` | 按 full_name 写 /V + AcroForm /NeedAppearances=true；Sig/只读拒绝 |

三个关键决策（为什么不是别的设计）：

- **文本串一律 UTF-16BE 十六进制串**（BOM 开头）：字面串要转义 `( ) \`，
  PDFDocEncoding 只覆盖拉丁；hex 串无转义坑，自己读回按 BOM 解码，往返零损失。
- **表单外观不自己画**：只置 `/V` + `NeedAppearances`，阅读器重生成外观。
  我们没嵌字体，手画外观中文必然缺字。代价是 MuPDF 一类严格阅读器会全量重排外观。
- **checkbox 勾选值从 /AP /N 的外观状态键里取**：Evernote 导出的表单 on 值可能是
  `/Checked` 而不是习惯的 `/Yes`——写死任何一个都会出现「填了但阅读器不画勾」。
  前端传不带 `/` 的占位值，后端取真实键名。radio 组按组名填（V 在组对象上，
  Kid 的导出名不单独登记也不单独可填）。

### file 仓接线

- `doc_cmd.rs` 7 个命令，全部过 `readable/writable` 双守卫；写命令走 blocking 池。
- 守卫测试留在本仓：`write_commands_refuse_sensitive_destination` 里把 5 个新写命令
  逐个对 `.ssh` 目标断言拦截（新增命令漏守卫是这条链上最容易犯的错）。
- 前端 `PdfEditPanel.tsx`（lazy import，首屏不背编辑器的包）挂进 PdfViewer 的
  Drawer，三个 tab：注释（列表/多选删除）、便签（页码+内容，固定放页面左上角）、
  表单（读取/填写）。**所有写操作一律另存新文件**（默认建议 `原名_edited.pdf`），
  saveDialog 选路径，绝不覆写原件。
- iframe 方案跨域拿不到点击坐标，**可视化高亮选区没有做**——那是 pdf.js 批次的事；
  本轮 FreeText/涂白只有后端 API 与测试，前端不接（需要精确坐标才有意义）。

## 2. 批次 B · .enex 迁移器（note 仓）

- `src-tauri/src/enex.rs`：roxmltree 解析（**外部输入健壮性优先**，不手写 XML 状态机；
  enex 和 ENML 都带 DOCTYPE，必须 `allow_dtd`，roxmltree 默认拒收）+
  md-5 算附件 MD5 与 `en-media hash` 对号。
- 转换口径对齐本仓已有约定：标题 → `# 标题`；Evernote 标签 → YAML frontmatter
  `tags: [..]`（`extract_tags` 优先读 frontmatter，侧栏/搜索/图谱自动可见；
  空格标签换连字符）；图片 → `notes/images/enex/{noteId}/{n}-{文件名}` 落盘，
  正文引用相对路径 `images/...`（read_image/ImageEnhancedExtension 的口径）；
  非图片附件与 `en-crypt` 加密块落占位提示并计数，正文不丢位置。
- 附件文件名清洗用本地 `attachment_name`（保留扩展名的点）而不是
  `sanitize_filename`——后者把 `截图.png` 洗成 `截图png`，扩展名没了，
  read_image 和渲染器都认不出类型。
- ENML → Markdown：容器 div 递归（Evernote 正文就是 div 套 div/h1/ul）、
  h1-h6 / b/i/s / 链接 / 行内代码 / 任务清单 / 嵌套列表（子列表按自己的类型缩进）/
  简单表格（首行做表头）/ pre 围栏。文本节点会直接传进行内渲染器
  （li 的裸文本），`render_inline` 必须处理 `is_text()` 分支。
- 入口：设置对话框新增「数据」tab（i18n 中英双语），一键选文件导入，
  结果文本报告（导入数/图片/附件跳过/加密块/失败明细）。
- 导出一律另建笔记（8 位 uuid id，与 `create_note` 同规则），不碰已有笔记。

## 3. 门禁与测试

- cap-doc：`pdf/annot.rs` 单测 15 例（注释读删/便签/FreeText 外观流/涂白/
  表单查填/checkbox on 值/UTF-16 往返），全量 **107/107 绿**。
  本轮起 watermark.rs 的字体/资源机制提为 `pub(crate)` 供 annot 复用
  （模块拓扑注释同步成立：annot 依赖 ops+watermark，仍是自底向上）。
- file：doc_cmd 守卫 3/3；Rust 全量 **1268 绿 / 5 失败为存量**
  （dir_diff mtime 粒度、cleanup symlink、terminal paths×2、tcp_probe——
  全部是与本轮改动零交集的环境类用例，未处理）；vitest **958/958 绿**；
  tsc 绿。0.2.7 安装包产出成功。
- note：Rust **65/65 绿**（enex 4 例：整链导入/坏文件拒绝/坏 ENML 降级/缺图占位）；
  前端 node:test **83/83 绿**；tsc 绿。

## 4. 没做的（差距清单）

- **可视化注释选区**（高亮/下划线框选）：iframe 跨域无法拿选区，需引 pdf.js 渲染层，
  另行立项。做完后 FreeText/涂白才有交互定位。
- 福昕的 OCR / 批量水印 / 云文档：明确不做。
- enex 的非图片附件（PDF/Word 附件）：v1 落占位提示，未迁移。
- enex 的 `created` 原始时间未保留（文件时间 = 导入时间）；
  要保真需要 filetime crate 设 mtime，等有真实迁移需求再加。

---

## 5. 追加：0.2.7 安装实测揪出 NSIS 关联缺陷（2026-12-20）

静默安装 0.2.7（`setup.exe /S`，currentUser 免管理员，注册表
`HKCU\...\Uninstall` DisplayVersion 0.2.7 ✓）后发现 **HKCU\Software\Classes
里一个本应用的 ProgId 都没有**——双击图片仍归 360 看图。

取证链：构建产物 `release/nsis/x64/installer.nsi` 里 grep `RegisterExtension`
**调用数为 0**（`FileAssociation.nsh` 只被 include 从未被调用）——
**Tauri 的 NSIS 模板根本不烧 fileAssociations，只有 MSI/WiX 支持**。
（MSI 数据库实测：Extension/ProgId 表里 7 个扩展齐全，但 perMachine 装到
Program Files 会与 NSIS 版双安装共存，不走。）

修复（产品级，不是装机后手工补）：`bundle.windows.nsis.installerHooks` 挂
`src-tauri/windows/installer-hooks.nsh`——

- `NSIS_HOOK_POSTINSTALL`：用官方 `FileAssociation.nsh` 的 `APP_ASSOCIATE`
  注册 jpg/jpeg/png/gif/webp/bmp/emmx 七个扩展
  （ProgId `z-biz-tool-file.{ext}`，SHELL_CONTEXT 在 currentUser 模式 = HKCU）；
- `NSIS_HOOK_PREUNINSTALL`：`APP_UNASSOCIATE` 还原 `.ext` 的 `_backup` 键
  （360 等旧软件的原关联），卸载不破坏现场。

注意点：APP_ASSOCIATE 会把 `.ext` 的默认关联直接指到本应用（含备份还原机制）。
这正合"替换旧看图器"的目标；Windows 的 UserChoice 哈希保护不拦这条
安装器写入路径（拦截的是外部程序写 HKCU\...\FileExts\UserChoice）。

