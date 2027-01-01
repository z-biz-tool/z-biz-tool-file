# 第六轮实施记录：离线 OCR 四件套 + 无损视频剪辑 + 录屏/滚动截屏 + Files 式交互

- 日期：2027-01-01
- 范围：file 仓 `ocr.rs` / `kb_app/ocr.rs` / `video_cut.rs` / `ffmpeg_util.rs` / `screen_record.rs` / `scrollshot.rs` / `lib.rs` / `capabilities/default.json` / `Cargo.toml` + 前端 `OcrTool.tsx` / `VideoCutModal.tsx` / `ScreenRecordModal.tsx` / `ScrollShotResultModal.tsx` / `App.tsx` / `Omnibar.tsx` / `statusBar.ts` / `breadcrumbs.ts` / `screenshot/main.tsx` / `screenshot.html`
- 上一轮：[13_全局截图与图床实施记录](./13_全局截图与图床实施记录.md)

---

## 0. 这一轮要解决什么

CEO 点名的四项（对标四个 GitHub 开源软件）：

1. **[hiroi-sora/Umi-OCR]** 免费离线 OCR：截屏/批量/PDF/去水印/二维码 → **整合进来**；
2. **[files-community/Files]** 现代文件管理器 → **学交互、抄过来、补不足**；
3. **[mg-chao/snow-shot]** 免费截图 + 滚动截屏 + 录屏 → **截图能力升级**；
4. **[mifi/lossless-cut]** 无损视频剪辑瑞士军刀（FFmpeg，3 秒剪 10G）→ **补进 file**。

环境前置：本机原先没有 ffmpeg → 用 `winget install Gyan.FFmpeg` 装好 9.1
（可执行文件在 `%LOCALAPPDATA%\Microsoft\WinGet\Packages\Gyan.FFmpeg_*_8wekyb3d8bbwe\ffmpeg-9.1-full_build\bin\`；
注意 Links 目录里没有 ffmpeg.exe 别名，所以 `ffmpeg_util.rs` 的定位顺序里「扫 Packages 目录」是主路径而不是兜底）。

---

## 1. 离线 OCR 四件套（Umi-OCR 式）

### 1.1 引擎层（`kb_app/ocr.rs` 扩展）

- 原 `ocr_image` 返回纯文本；新增 **`ocr_image_detailed`** 返回 `OcrOutput { text, confidence: Option<f32>, boxes: Vec<OcrBox> }`
  （逐框坐标 + 置信度 0-100），原 `ocr_image` 变成它的薄包装（kb 解析链零改动）。
- 新增 `model_cache_dir()` / `model_cache_ready()`（只查 `~/.oar` 缓存，不联网不建引擎）。

### 1.2 命令层（`ocr.rs` 全量重写）

| 命令 | 作用 |
|------|------|
| `ocr_image(path, language)` | 默认走内嵌 PP-OCRv6（离线）；返回值多带 `boxes`。`language` 为 `auto`/空/`chi_sim+eng` 走内嵌；其它语言且本机有 tesseract 才走外部命令（老路径降级保留） |
| `ocr_pdf(path, language, page)` | **不再是占位 Err**：文字层完整（`text_layer_looks_empty` 判）→ 直接按页切出文字层（`source:"text-layer"`，置信度 100）；扫描件 → `cap_doc::extract_pdf_images_blocking` 抽整页图逐页 OCR（`source:"pp-ocr"`），页间 `--- 第 N 页 ---`，`page>0` 只识别那一页 |
| `ocr_engine_status()` | 返回引擎名 / 模型是否已缓存 / tesseract 是否存在 / 模型目录（前端标题栏提示） |
| `ocr_undress_watermark(path, language, excludes)` | **去水印**：识别后把落在排除矩形里的框丢掉，按阅读顺序重排文本（纯函数 `filter_boxes_excluding` 可单测）；返回 `kept/dropped/text` |
| `ocr_screenshot()` | **截屏取字**：抓主屏 → 离线 OCR → 返回文本（弹窗里的「截屏并识别当前屏幕」） |
| `screenshot_ocr(data_url, language)` | 截图遮罩工具条「取字」：裁剪+标注后的 PNG dataURL 直接 OCR（临时文件即删），文本进剪贴板 |

### 1.3 前端（`OcrTool.tsx` 重写 4 个 tab）

- **图片识别**：选图/语言（默认 `auto` 内嵌引擎）→ 识别 → 逐框叠加层（按置信度着色，可隐藏）+ 结果卡（置信度/耗时/字数/可编辑/复制/导出/清空）。
- **PDF 识别**：选 PDF + 页码（0=全部）→ 显示来源（文字层 / 逐页 OCR）与逐页结果。
- **截屏取字**：一键抓当前屏并识别。
- **去水印**：识别文本块 → 在图上点框或点标签标记要剔除的块 → 生成干净文本。
- 截图遮罩工具条新增 **「取字」**（`#ocr` 按钮 + 快捷键 `O`），走 `screenshot_ocr`，识别文本直接写剪贴板。

---

## 2. 无损视频剪辑（LosslessCut 式）

- 新模块 **`video_cut.rs`**（+ `ffmpeg_util.rs` 统一定位 ffmpeg/ffprobe：`ZBT_FFMPEG` 环境变量 → PATH → winget Links →
  winget Packages 两层扫描 → 常见安装位 → Unix 路径；`-version` 正常退出才算数）。
- 能力：
  - `video_cut_meta(path)`：ffprobe JSON（时长/宽高/编码/帧率/音轨），缺 ffprobe 时回落 `cap_video::info` 容器头直读（新依赖 path 版 cap-video）；
  - `video_cut_keyframes(path)`：ffprobe `-skip_frame nokey` 列出关键帧时间点（前端刻度带 + 吸附）；
  - `video_cut_run(req)`：片段表（`{start, end?, label?}`）→ 逐段 `ffmpeg -ss <start> -i <in> -t <dur> -map 0 -c copy -avoid_negative_ts make_zero`
    （输入侧 seek 快、不重编码；输出从 0 开始避免部分播放器进度条空）；`merge=true` 时 concat demuxer 合并（同编码仍无损；失败退
    libx264 重编码并 `lossless=false` 如实回报）；支持取消（`video_cut_cancel`，协作式 kill 子进程）；
  - `video_cut_available()`：ffmpeg+ffprobe 齐不齐。
- 纯函数单测：段校验/排序/越界、时长解析、文件名清洗、关键帧解析（6 例）。
- 前端 **`VideoCutModal.tsx`**：路径选择 → 内嵌 video 预览 + 时间轴滑块 + 关键帧刻度带（可点跳）→ 播放/暂停 →
  片段表（起点/终点/时长/备注名/删除/加片段）→ 吸附关键帧开关 → 合并开关 → 开始无损剪辑 → 结果（路径可复制 + 大小）。
  入口：右键视频文件「无损剪辑（LosslessCut 式）」+ 工具栏「工具 → 无损视频剪辑」。
- 已知取舍：ffmpeg 缺 `-c copy` 关键帧对齐由用户可见（提示文案写清「实际起点会早于你填的时间」）。

---

## 3. 截图能力升级（snow-shot 式：滚动截屏 + 录屏）

### 3.1 滚动截屏（`scrollshot.rs`）

- 全局快捷键 **Ctrl+Shift+S**（注册失败只告警不阻断启动）→ `scrollshot::capture_and_show`：抓主屏 → 建 `scrollshot` 遮罩窗
  （复用 `screenshot.html?mode=scroll`，capabilities 加 `"scrollshot"` 窗口）→ 用户拖选区域 → `scrollshot_run(x,y,w,h)`（物理坐标；
  前端逻辑坐标 × 自标定 scale，与截图链同口径）。
- Rust 侧：隐藏遮罩窗（`WindowRestore` guard 保证任何提前返回都亮回）→ 隐藏后 350ms 等合成器 → 首帧 → 循环
  「鼠标移到选区中心 → `SendInput` 滚轮 3 格 → 220ms → 抓同区域」→ 相邻帧找重叠带（上一帧尾部 k 行 == 新帧头部 k 行；
  抽样行 + 像素容差 16 + 坏行 ≤5%，最大重叠 = 帧高 − max(帧高/8, 4)，最小 = max(帧高/16, 8)）→ 追加增量行 → 写 PNG 到临时目录。
- 结束：前端遮罩窗 emit `scrollshot-done` 给主窗 → 主窗 `ScrollShotResultModal` 弹预览（另存为 / 复制 / 在资源管理器显示）。
- 停止条件：两帧完全相同（到底/没动）或 `max_pages`（默认 40）或取消。
- 纯函数单测（6 例）：相同帧、半屏滚动找到 10 行重叠、无重叠、追加跳过重叠行、容差抖动等。

### 3.2 录屏（`screen_record.rs`）

- 不用 xcap 自带的 `video_recorder`（停止后线程仍持 DXGI duplication，二次录制会失败）→ 用本仓截图同款的 `screenshots` crate
  定时抓主屏（GDI）：
  - `record_start(opts)`：确认能抓首帧 → 起 ffmpeg（`image2pipe` PNG 帧 → `libx264 veryfast crf23 yuv420p +faststart` MP4）→ 录制线程；
  - 线程按 `1/fps` 节拍抓帧：**与上一帧逐字节相同（静止桌面）复用上一帧 PNG**（时间轴照常前进），变了才重新编码；尺寸统一缩到首帧；
  - `record_status()`：轮询（已录时长/帧数/分辨率）；`record_stop()`：置停止 → join 线程 → 关 stdin → 等 ffmpeg 写 moov → 校验成品非空；
  - 可选 `max_width` 等比缩（H.264 要求宽高偶数，已处理）。
- 前端 **`ScreenRecordModal.tsx`**：帧率（1-60）/宽度上限/输出路径 → 开始 → 实时统计 → 停止 → 结果（复制路径/资源管理器显示）。
- 差距（明说）：v1 只录画面、不录系统声音；滚动截屏滚轮注入仅 Windows（macOS/Linux 返回明确错误）。

### 3.3 截图收尾小修

- 截图工具条新增「取字」按钮（`O`）：`screenshot_ocr` 识别当前标注画布成品图，文本进剪贴板。
- `iconButtonLabel` 阈值 253 → 255（VideoCutModal 播放/暂停 + 删除片段 2 个图标按钮，均带 aria-label，注释已写下）。

---

## 4. Files 式文件管理交互补齐

| 交互 | 实现 |
|------|------|
| **底部状态栏**（Files 招牌） | `App.tsx` 主区底：「共 N 项 · 已选 M 项 · 大小」/「显示 3 / 12 项（已过滤）」/「正在读取…」+ 右侧当前路径（`role="status"`、`aria-live`）。文案纯函数 `src/utils/statusBar.ts`（单测 7 例） |
| **Windows 面包屑**（修 bug） | Omnibar 原先只按 `/` 拆 —— Windows 反斜杠路径整条被当成一个巨型段名。抽 `src/utils/breadcrumbs.ts`（单测 6 例）：盘符 `C:` 单独成可点根段，逐级 `C:\Users\…`，正反斜杠混写/尾斜杠/根路径都对 |
| **Shift+方向键** 区间选择 | `moveSelection(delta, extend)` 从 selectionAnchor 扩选；`jumpSelection(toEnd, extend)` |
| **Home / End**（含 Shift 扩选） | 跳列表首/末项 |
| **Backspace** 返回上级 | 无修饰；输入框内被 hook 拦掉 |
| **Ctrl/⌘+Shift+C** 复制选中路径 | 多选逐行拼接 |
| **Alt+Enter** 打开属性 | 复用 `setPropertiesOpen` |

以上快捷键全部进 `shortcutSpecs` 注册表（快捷键面板同源显示、hint 校验门禁通过）。

---

## 5. 门禁与测试

- Rust：新模块单测 **21/21 绿**（scrollshot 6、video_cut 6、screen_record 5、ocr 4）；`cargo check --lib` 0 error、新模块 0 warning。
- 前端：`npx tsc --noEmit` 0 error；`npx vitest run` **90 文件 / 1092 例全绿**
  （新增 `statusBar.test.ts`、`breadcrumbs.test.ts`；`iconButtonLabel` 阈值 253→255 并补理由）。
- 新增依赖：`cap-video`（path，容器头兜底）；Capabilities 加 `"scrollshot"` 窗口。
- `screenshot_ocr` / `ocr_screenshot` / `ocr_engine_status` 等新命令全部注册进 `invoke_handler`（handler 注册测试可见）。
- 构建后复查修掉两处 serde 字段命名不匹配（前端实际传/读的字段名）：
  - `ScrollSession` 加 `#[serde(rename_all = "camelCase")]` —— 前端遮罩窗 `ShotInfo` 按 `dataUrl` 读底图，snake_case 的 `data_url` 会 MISS；
  - `CutRequest` 加 `#[serde(rename_all = "camelCase")]` —— 前端传 `outputDir` / `outputName`，不加会反序列化直接报 missing field；
  - `CutReport` 保持 snake_case（前端类型就是 `duration_ms`）；`VideoMeta` / `RecordStatus` / `ScrollResult` / `OcrResult` 等两侧本就一致。

## 6. 没做的（差距清单）

- 二维码识别（Umi-OCR 有 QR 解码；本轮没引 QR crate，detector 的框里二维码会被当普通文字）；
- 录屏无系统声音回环；滚动截屏仅 Windows 滚轮注入、单屏；
- 录屏 4K 屏实测（2027-01-01，CDP 驱动 release exe）：3840×2160 @10fps 时 GDI 抓帧+PNG 编码跟不上节拍
  （5 秒墙钟只出 29 帧 ≈ 5.8fps），成品时长比真实时长短、播放偏加速 —— 1080p 以下不受影响，后续可换
  DXGI 抓帧或抓屏线程内降采样；
- 无损剪辑不重编码下不能任意时间精切（关键帧吸附已写进 UI 提示）；合并异编码段会退重编码；
- Files 其余候选：内联重命名（F2 还是弹窗）、分组/列选择器、多分隔条、quick access 固定文件夹 —— 留待下一轮。

## 7. 端到端实测（2027-01-01，CDP 9224 驱动 release exe）

全部通过：

| 项 | 结果 |
|----|------|
| ocr_engine_status / 模型首下 | pp-ocrv6；首次调用 ~2s 内完成 ModelScope 拉取，之后缓存 `~/.oar`（status 转 model_cached=true） |
| ocr_image | 中英混排图（GDI 画「ZBT-OCR-TEST-2027 / 你好世界 无损剪辑」）全对，置信度 100，缓存后 92ms |
| screenshot_ocr（dataURL） | 同图 text/conf 100/99ms |
| ocr_undress_watermark | 排除上半幅 → dropped 1 / kept 1，文本只剩中文行 |
| video_cut_meta / keyframes | 6s 640×360 h264 25fps；关键帧 [0,1,2,3,4,5] |
| video_cut_run | 1→3s 段：lossless=true、147ms、ffprobe 实测成品 2.08s（关键帧对齐） |
| record_start/status/stop | 4K@10fps 录 5s → 29 帧，成品 h264 3840×2160 MP4 可播（4K 帧率见差距清单） |
| scrollshot_info 无会话 | 如实报错「没有进行中的滚动截屏会话」 |
| 状态栏 / 面包屑 DOM | 「共 53 项」与「磁盘 C:」可点根段都在渲染 |
| 键盘 End / Shift+↑ / Home / Backspace | 选中 1 → 扩选 2（·53 B）→ 1；返回上级 53 项 → 9 项 |

未自动化（需真人）：滚动截屏完整流程（会移动真实鼠标+注入滚轮，只测了错误路径）、PDF OCR（需扫描件样本）、
三个新弹窗的滑块/按钮交互（组件门禁已由 vitest 覆盖）、Ctrl+Shift+C（不覆盖用户剪贴板）。
测试坑：PowerShell 5.1 读无 BOM 的 ps1 按 GBK 解码，脚本里的中文画进 PNG 成乱码字形，OCR「识别错误」
实为测试素材错误 —— 加 UTF-8 BOM 后复测即全对。
