# z-biz-tool-file

> 万能文件管理器 — 文件管理 / 媒体预览 / 播放 / 电子书阅读 / 全盘搜索

![tech](https://img.shields.io/badge/Tauri-2-FFC131?logo=tauri)
![tech](https://img.shields.io/badge/React-19-61DAFB?logo=react)
![tech](https://img.shields.io/badge/AntD-6-0170FE?logo=antdesign)
![tech](https://img.shields.io/badge/TypeScript-5-3178C6?logo=typescript)
![tech](https://img.shields.io/badge/Rust-stable-DEA584?logo=rust)
![tech](https://img.shields.io/badge/Zustand-5-433931)

---

## 概览

**万能文件管理器** — 单一应用聚合 4 个原项目的功能 + 全盘搜索：

| 原项目 | 模块 |
|--------|------|
| z-biz-tool-media-cos | 图片 / 视频预览 |
| z-biz-tool-ebook-reader | epub / txt / PDF 阅读 |
| z-biz-tool-music-player-cos | 音频播放 |
| z-biz-tool-file-manager-cos | 文件管理 |
| （新增） | 全盘搜索 / 重复文件 / 哈希 / 批量重命名 / Git 状态 / 内置终端 / 压缩包浏览 等高级工具 |

**核心定位**：替代 macOS Finder / Windows Explorer + 一个媒体中心 + 一个 dev 工具集，三合一。

---

## 功能

### 📁 文件管理（多视图）

| 视图 | 说明 |
|------|------|
| 文件树 (FileTree) | 经典侧边栏树形视图，展开/折叠，右键操作 |
| 列视图 (ColumnView) | macOS Finder 风格多列浏览 |
| 网格视图 (GridView) | 缩略图网格，适合图片浏览 |
| 双面板 (DualPanelView) | 左右双窗口，便于文件移动/复制 |

### 🖼️ 媒体预览

| 类型 | 功能 |
|------|------|
| 图片 | **全屏看图器**（对标 360 看图：滚轮以光标为中心缩放 + 比例胶囊、拖拽平移、左右悬停箭头、胶片条、幻灯片、双击全屏、EXIF 面板、回收站删除、设为桌面壁纸、打印、整列导出 PDF、方向键/快捷键全键盘操作） |
| 图片编辑 | **PS 风格编辑器**（亮度/对比度/饱和度/曝光/色调/锐化 等 18+ 调整项，11 种滤镜，几何变换，标注/文字/箭头，EXIF 查看） |
| 视频 | 视频播放器，支持 MP4/MOV/AVI/MKV |
| 音频 | 音频播放器（播放列表/歌词/迷你模式） |
| 在线音乐 | **在线音乐板块**（活动栏「在线音乐」：网易云/酷我 双源搜索、排行榜、播放直链、歌词、收藏与播放队列，对标 lx-music-desktop；播放引擎常驻，切到其它板块歌不断并在右下角挂迷你播放条） |
| 远程控制 | **远程控制板块**（活动栏「远程控制」，对标 RustDesk：本机 9 位数字 ID + 8 位连接密码，打开「允许被控」即注册到自建中继 `wss://relay.zopc.top`；对端输入 ID+密码即可看到画面并用鼠标/键盘/滚轮操作。屏幕采集走 `screenshots` + `cap-img` JPEG 编码，Windows 输入注入走 `SendInput`（物理键位 → 虚拟键码，Ctrl+C 等组合键可用；剪贴板粘贴走 Unicode 注入），macOS/Linux 走 enigo。支持多显示器切换、流畅/均衡/清晰三档画质、暂停画面、取远端剪贴板/粘贴到远端；**配对后自动协商端到端加密**（ECDH P-256 + HKDF + AES-256-GCM，中继只见密文，两端显示一致的 9 位校验码）；**双向文件传输**（浏览远端目录/下载/上传/新建文件夹/进度）；**连接前需本机同意**（60 秒超时自动拒绝）+ 分级权限（键鼠/剪贴板/文件传输可随时开关立即生效）；**地址簿与最近连接**；**开机自启**（配合允许被控+固定密码实现无人值守）。会话与被控引擎常驻：切到其它板块不断连，右下角挂状态浮条并可一键断开） |
| PDF | PDF 阅读器 |
| Markdown | Markdown 实时预览 |
| epub | 电子书阅读器（书签/笔记/进度/夜间模式） |

### 🔍 搜索 & 分析

| 工具 | 说明 |
|------|------|
| 搜索栏 (SearchBar) | 当前目录下文件名模糊搜索 |
| 全盘秒搜 | 文件名 + 内容搜索（基于索引） |
| 重复文件查找 (DuplicateFinder) | 基于内容哈希找出重复文件 |
| 哈希计算器 (HashCalculator) | MD5/SHA-1/SHA-256 等 |
| Git 状态 (GitStatus) | 目录作为 Git 仓库时显示修改状态 |

### 🔧 工具

| 工具 | 说明 |
|------|------|
| 内置终端 (BuiltInTerminal) | 当前目录直接打开终端 |
| 归档管理器 (ArchiveManager) | **压缩/解压** zip / tar / tar.gz / tar.bz2 / 7z / gz |
| 压缩包浏览 (ZipBrowser) | 不解压浏览 zip 压缩包（保留原功能） |
| 批量重命名 (BatchRename) | 正则/序号/替换批量重命名 |
| 文本转换 (TextConverter) | 编码转换（GBK/UTF-8 等）/ 行尾符转换 |
| 新建文件模板 (NewFileTemplate) | 按模板快速新建文件 |
| 目录同步 (DirectorySync) | 两个目录差异对比 + 同步 |

### 🏷️ 组织

| 功能 | 说明 |
|------|------|
| 文件标签 (FileTagsPanel) | 给文件/文件夹打彩色标签 |
| 书签 (Bookmarks) | 快速跳转到常用目录 |
| 传输队列 (TransferQueue) | 复制/移动/上传/下载的进度跟踪 |
| 拖放堆 (DropStack) | 暂存拖入的文件/文件夹，二次操作 |
| 拖放移动 (DragDropMove) | 直接拖动文件到目标目录 |

### 📋 元信息

| 功能 | 说明 |
|------|------|
| 文件属性 (FileProperties) | 完整元信息（大小/权限/修改时间/哈希等） |
| 工作区管理 (WorkspaceManager) | 多工作区切换（每个工作区是一组常用目录） |

---

## 技术栈

| 层 | 技术 |
|---|---|
| 桌面运行时 | Tauri 2 (Rust + 系统 WebView) |
| 前端框架 | React 19 + TypeScript 5 |
| UI 组件 | Ant Design 6 |
| 状态管理 | Zustand 5 |
| 文件系统 | `@tauri-apps/plugin-fs` + `@tauri-apps/plugin-dialog` |
| 系统能力 | `@tauri-apps/plugin-shell`、`@tauri-apps/plugin-clipboard-manager` |
| 构建 | Vite 6 |

---

## 项目结构

```
src/
├─ App.tsx                  顶层布局 + 视图切换
├─ main.tsx                 React 入口
├─ stores/
│  ├─ fileStore.ts           Zustand 状态（当前目录/选中/历史）
│  └─ transferStore.ts       Zustand 状态（传输队列）
├─ components/              35+ 个功能组件
│  ├─ FileTree.tsx           树形视图
│  ├─ ColumnView.tsx         列视图
│  ├─ GridView.tsx           网格视图
│  ├─ DualPanelView.tsx      双面板
│  ├─ PreviewPane.tsx        预览容器
│  ├─ ImageEditor.tsx        图片编辑器
│  ├─ VideoPlayer.tsx        视频播放器
│  ├─ AudioPlayer.tsx        音频播放器
│  ├─ PdfViewer.tsx          PDF 阅读器
│  ├─ EpubReader.tsx         电子书阅读器
│  ├─ MarkdownPreview.tsx    Markdown 预览
│  ├─ SearchBar.tsx          搜索栏
│  ├─ DuplicateFinder.tsx    重复文件查找
│  ├─ HashCalculator.tsx     哈希计算
│  ├─ GitStatus.tsx          Git 状态
│  ├─ BuiltInTerminal.tsx    内置终端
│  ├─ ZipBrowser.tsx         压缩包浏览
│  ├─ BatchRename.tsx        批量重命名
│  ├─ TextConverter.tsx      文本编码转换
│  ├─ NewFileTemplate.tsx    新建文件模板
│  ├─ DirectorySync.tsx      目录同步
│  ├─ FileProperties.tsx     文件属性
│  ├─ WorkspaceManager.tsx   工作区管理
│  ├─ TransferQueue.tsx      传输队列
│  ├─ DropStack.tsx          拖放堆
│  ├─ DragDropMove.tsx       拖放移动
│  ├─ FileTagsPanel.tsx      文件标签
│  ├─ Bookmarks.tsx          书签
│  └─ ...                    更多
└─ _shared/                  通用 UI
src-tauri/
└─ src/                      Rust 后端（文件系统访问）
```

---

## 开发

```bash
# 装依赖
npm install

# 前端开发（HMR）
npm run dev

# 类型检查
npm run typecheck

# 生产构建（前端）
npm run build

# 桌面应用开发（启动 Tauri 原生窗口）
npm run tauri dev

# 桌面应用打包
npm run tauri build
```

---

## 平台支持

- **macOS** — Apple Silicon + Intel
- **Windows** — x86_64
- **Linux** — deb / AppImage / rpm

---

## 路线图

- [ ] 完整全盘搜索索引（SQLite FTS5）
- [ ] 云存储后端（S3 / OneDrive / iCloud）
- [ ] AI 辅助文件整理（自动重命名/分类）
- [ ] 视频转码/压缩
- [ ] 图片 AI 标注
- [ ] 高级过滤（按日期/大小/类型组合）

---

## 借鉴源 / 抄袭源

做新板块前先翻这些「老师傅」的作业；后续迭代继续照着抄思路（只借鉴交互流程与公开 HTTP 协议，不整段拷源码——许可证以各自原文为准，若要拷代码需保留其版权声明）。

| 项目 | ★ | 协议 | 抄了什么 | 落地位置 |
|------|---|------|----------|----------|
| [lyswhut/lx-music-desktop](https://github.com/lyswhut/lx-music-desktop) | 57k | Apache-2.0 | **在线音乐板块**：多音源架构（搜索 / 播放直链 / 歌词 / 榜单四件套）、酷我歌词的 zlib+base64+XOR 私有解码、网易云公开 API 路径、播放队列与双语歌词面板的交互 | [src/apps/music/](src/apps/music/) + [src-tauri/src/music_online.rs](src-tauri/src/music_online.rs) |
| [mpv-player/mpv](https://github.com/mpv-player/mpv) | 38.9k | GPL-2.0+ | 视频全格式播放的兜底引擎：浏览器不认的格式（MKV/AVI/FLV/RMVB…）外挂 mpv 播放，记住进度、播完不关窗 | [src-tauri/src/commands.rs](src-tauri/src/commands.rs) `spawn_mpv` / `open_video_mpv` |
| [aria2/aria2](https://github.com/aria2/aria2) | 43.9k | GPL-2.0 | 离线下载：RPC 管理 + BT 引擎面（磁力/种子/DHT/做种），顶替 uTorrent；`aria2.addTorrent` 的参数是纯 base64 字符串而非数组（踩过的坑） | [src-tauri/src/aria2.rs](src-tauri/src/aria2.rs) |
| [rustdesk/rustdesk](https://github.com/rustdesk/rustdesk) | 84k | AGPL-3.0 | **远程控制板块**：双角色单应用（同一界面既被控又控制）、纯数字设备 ID + 连接密码的「免账号直连」模型、自建中继（rendezvous + relay）思路（本项目写了自己的中继 [services/remote-relay/](services/remote-relay/)，部署在阿里云 `relay.zopc.top`：ID+密码配对后转发消息）、比例坐标/物理键位（KeyboardEvent.code）传输入、三档画质档位、剪贴板双向同步、端到端加密（ECDH + AES-GCM + SAS 校验码）、双向文件传输、连接前确认与分级权限、地址簿/最近连接、开机自启无人值守 | [src/apps/remote/](src/apps/remote/) + [src-tauri/src/remote.rs](src-tauri/src/remote.rs) + [services/remote-relay/](services/remote-relay/) |
| [hiroi-sora/Umi-OCR](https://github.com/hiroi-sora/Umi-OCR) | 50k | MIT | **离线 OCR 四件套**：单图识别（带文本框叠加）/ 批量 / PDF 逐页（文字层优先、扫描件逐页 OCR）/ 截屏取字 / 去水印（按框剔除水印文字）；引擎用内嵌 PP-OCRv6（oar-ocr，模型缓存 ~/.oar），不再依赖系统 tesseract（旧 tesseract 路径保留为显式外语降级） | [src-tauri/src/ocr.rs](src-tauri/src/ocr.rs) + [src-tauri/src/kb_app/ocr.rs](src-tauri/src/kb_app/ocr.rs) + [src/components/OcrTool.tsx](src/components/OcrTool.tsx) |
| [files-community/Files](https://github.com/files-community/Files) | 48k | MIT | **文件管理交互补齐**：底部状态栏（共 N 项 · 已选 M 项 · 大小）+ 当前路径、Shift+方向键/Home/End 区间与首尾选择、Backspace 返回上级、Ctrl+Shift+C 复制选中路径、Alt+Enter 打开属性、Windows 盘符面包屑（C:\ 逐级可点） | [src/App.tsx](src/App.tsx) + [src/utils/statusBar.ts](src/utils/statusBar.ts) + [src/utils/breadcrumbs.ts](src/utils/breadcrumbs.ts) + [src/_shared/Omnibar.tsx](src/_shared/Omnibar.tsx) |
| [mg-chao/snow-shot](https://github.com/mg-chao/snow-shot) | 10k | MIT | **截图能力升级**：滚动截屏（Ctrl+Shift+S 框选 → 自动滚轮翻页 → 相邻帧重叠带拼接长图）与录屏（抓主屏帧 → ffmpeg 编码 MP4）、截图工具条「取字」（选区识别文字进剪贴板） | [src-tauri/src/scrollshot.rs](src-tauri/src/scrollshot.rs) + [src-tauri/src/screen_record.rs](src-tauri/src/screen_record.rs) + [src-tauri/src/screenshot_app.rs](src-tauri/src/screenshot_app.rs) + [src/components/ScreenRecordModal.tsx](src/components/ScreenRecordModal.tsx) + [src/components/ScrollShotResultModal.tsx](src/components/ScrollShotResultModal.tsx) |
| [mifi/lossless-cut](https://github.com/mifi/lossless-cut) | 35k+ | GPL-2.0 | **无损视频剪辑**：时间轴选段 → ffmpeg `-c copy` 按关键帧下刀（关键帧列表来自 ffprobe、刀口自动吸附）、多段（去中间段 = 头尾两段）、可选合并输出（concat demuxer，同编码仍无损、否则退重编码并如实标记）、不重编码大文件秒出 | [src-tauri/src/video_cut.rs](src-tauri/src/video_cut.rs) + [src-tauri/src/ffmpeg_util.rs](src-tauri/src/ffmpeg_util.rs) + [src/components/VideoCutModal.tsx](src/components/VideoCutModal.tsx) |
| [Flow-Launcher/Flow.Launcher](https://github.com/Flow-Launcher/Flow.Launcher) | 27k+ | MIT | **全局启动器 v1**：Alt+Space 全局热键唤起 → 应用 / 命令 / 多路搜索一屏直达（↑↓ Enter、Esc 关）；v1 未做窗口搜索/系统命令/插件生态 | [src/components/LauncherModal.tsx](src/components/LauncherModal.tsx) + [src-tauri/src/lib.rs](src-tauri/src/lib.rs)（`launcher-toggle`） |
| [ShareX/ShareX](https://github.com/ShareX/ShareX) | 32k+ | GPL-3.0 | **GIF 录屏**：录屏输出 `.gif` 走 ffmpeg palettegen/paletteuse 管线（与 MP4 同一套抓帧管线）；录屏 4K 差距修正为 rawvideo 直通 + 墙钟补帧；**独立取色器**（全屏吸色：8x 放大镜 + HEX/RGB，左键复制 HEX 进剪贴板）与**屏幕标尺**（全屏横/竖刻度 + 拖拽量两点距离，物理像素）；**区域重复截图任务**（框选区域 → 每 N 秒抓一次存 PNG，张数上限可中断） | [src-tauri/src/screen_record.rs](src-tauri/src/screen_record.rs) + [src/components/ScreenRecordModal.tsx](src/components/ScreenRecordModal.tsx) + [src-tauri/src/picker.rs](src-tauri/src/picker.rs) + [src-tauri/src/repeat_shot.rs](src-tauri/src/repeat_shot.rs) + [src/components/RepeatShotModal.tsx](src/components/RepeatShotModal.tsx) + [src/screenshot/main.tsx](src/screenshot/main.tsx) |
| [HandBrake/HandBrake](https://github.com/HandBrake/HandBrake) | 10k+ | GPL-2.0 | **视频转码 / 压缩**：7 预设（压缩 / 1080p / 720p / 480p / GIF / 抽 MP3 / 自定义 CRF+宽度）→ ffmpeg H.264/AAC/libmp3lame | [src-tauri/src/video_cut.rs](src-tauri/src/video_cut.rs)（`transcode_*`） + [src/components/VideoTranscodeModal.tsx](src/components/VideoTranscodeModal.tsx) |
| [qbittorrent/qBittorrent](https://github.com/qbittorrent/qBittorrent) | 31k+ | GPL-2.0 | **RSS 自动订阅下载 v1**：RSS 2.0 / RDF / Atom 订阅管理（含去重/默认名/错误回显）；条目按 guid 去重 + 上限 100；自动下载规则（标题 include/exclude 关键词、大小区间 KB）；新条目按规则自动入队 aria2（`aria2.addUri` JSON-RPC）；后台每 30 分钟刷新 auto_download 订阅；v1 未做做种管理/分类保存规则/OPML | [src-tauri/src/rss.rs](src-tauri/src/rss.rs) + [src/components/RssModal.tsx](src/components/RssModal.tsx) |

> 待抄清单见上一轮 GitHub 盘点（Lively Wallpaper、ImageGlass 等），抄新板块时把条目补进上表。
> 17 轮另补：Umi-OCR 的二维码识别（`ocr.rs` `ocr_qr_codes`，rqrr 纯 Rust 解码）、Files 式快速过滤高级语法（`utils/advancedFilter.ts`）。
> 18 轮另补：qBittorrent 的 RSS 自动订阅下载（`rss.rs` + `RssModal.tsx`，规则过滤 + aria2 自动入队）、Files 式列表分组与列选择器（`utils/listGrouping.ts`）、ShareX 式的独立取色器/屏幕标尺/区域重复截图（`picker.rs` / `repeat_shot.rs` + `screenshot.html?mode=picker|ruler|region`）。

---

## License

MIT
