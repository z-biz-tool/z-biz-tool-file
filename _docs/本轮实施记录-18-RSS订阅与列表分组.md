# 第 18 轮实施记录 —— RSS 自动订阅 + Files 列表分组/列选择器

> 状态：**已收尾**（2027-01-01）｜总账见 [./能力总账.md](./能力总账.md)
> 本轮接在第 17 轮（能力补齐包）之后，按总账 §三/§四 剩余项逐项清零。

---

## 0. 本轮范围

| # | 能力 | 对标 | 状态 |
|---|------|------|------|
| 18-1 | RSS / Atom 自动订阅下载（订阅管理 + 解析 + 去重 + 规则 + aria2 自动入队 + 后台刷新） | qBittorrent | 已落地 |
| 18-2 | Files 式列表分组（类型/大小/时间）+ 列选择器（隐藏大小/修改时间列，localStorage 持久化） | Files | 已落地 |
| 18-3 | quick access 固定夹 | Files | 已有（侧栏书签 Bookmarks.tsx 即固定夹） |
| 18-4 | 独立取色器（全屏吸色 → HEX 剪贴板 + RGB 读数 + 8x 放大镜） | ShareX Color Picker | 已落地 |
| 18-5 | 屏幕标尺（全屏横/竖刻度 + 拖拽量两点距离） | ShareX Screen Ruler | 已落地 |
| 18-6 | 区域重复截图任务（框选区域 → 定时抓取存 PNG + 张数上限 + 可中断） | ShareX 区域重复截图 | 已落地 |

---

## 1. 18-1 RSS / Atom 自动订阅下载

### 1.1 后端 `src-tauri/src/rss.rs`

- 数据模型：`RssSubscription { id, name, url, auto_download, include_keywords, exclude_keywords, min_size, max_size, last_fetched_ms, last_error }`、`RssItem { guid, title, link, enclosure, size, pub_date, fetched }`、`RssFeed { sub_id, items, last_count }`、`RssStore { subs, feeds }`（`RssState(Mutex<RssStore>)` 托管）
- 解析 `parse_feed(xml)`：quick-xml 0.42（原 dev 依赖升为正式依赖，零传递依赖）
  - RSS 2.0 / RDF / Atom 1.0 通吃；`<item>`/`<entry>` 内直接子字段（按层级深度算，description 里的嵌套标签不会串进来）
  - Text / CData / GeneralRef 三事件统一收集（0.42 默认不展开 `&amp;`，靠 `TextAcc` 拼回）
  - Atom `<link href rel>`：`rel=alternate` 优先，否则取第一个；`<enclosure url length>` 取大小
  - 条目必填 guid 缺失时回退 link，再回退 `title|pubDate`
- 去重 `merge_items(existing, incoming, sub_id)`：按 guid 去重；新条目前插；上限 `MAX_ITEMS_PER_FEED = 100`；旧条目 `fetched` 态保留
- 规则 `matches_rule(sub, item)`：include 关键词（任一命中）/ exclude 关键词（任一命中即跳）/ 大小区间（size=0 未知不受限）；全空 = 全放行
- 抓取 `http_get`：ureq（超时 20s、UA、8MB 上限、只放行 http/https，file/ftp/javascript 拒绝）
- 自动入队 `aria2_add_uri`（JSON-RPC `aria2.addUri` 到 127.0.0.1:6800/jsonrpc，与离线下载同一 daemon；有 token 带 token）
- 刷新 `refresh_sub_locked`：抓取 → 解析 → 合并 → 若 `allow_auto && auto_download` 按规则给新条目入队并标 `fetched=true` → 写回 `subs.last_fetched_ms / last_error`
- 后台循环 `spawn_auto_refresh(app, rpc_url, rpc_secret)`：启动延迟 30s 跑一次，之后每 30 分钟一次；只刷 `auto_download=true` 订阅；有新入队 emit `rss-auto-downloaded`
- 命令（7 个）：`rss_list` / `rss_add`（http/https 校验 + URL 去重 + 默认名取路径末段）/ `rss_remove` / `rss_update` / `rss_refresh`（`spawn_blocking` 包住整段）/ `rss_refresh_all`（返回 `{ok, errors}`）/ `rss_download_item`（手动送 aria2，标 fetched）
- 存储：`data_local_dir()/z-biz-tool-file/rss.json` 原子写；加载时清洗空 id/url 与孤儿 feed，坏 JSON 回退空库

### 1.2 前端 `src/components/RssModal.tsx` + `App.tsx` 接线

- 弹窗（980 宽，双栏）：左订阅列表（名称/自动下载 Switch/上次刷新/刷新/删除/红色 last_error）；右选中订阅的条目表（标题+已下载标签/大小/时间/下载+打开链接两枚图标按钮），顶部「规则」编辑行（包含关键词、排除关键词、最小/最大 KB）
- 添加区：URL + 可选名称 + 「新订阅默认开启自动下载」勾选 + 「全部刷新」
- `App.tsx`：`lazyModal(() => import("./components/RssModal"))`、`rssOpen` 状态、Esc 表 `openLayers.rss` + `close.rss`、工具菜单「RSS 订阅（自动下载）」、启动器命令 `rss`（keywords: rss atom feed dingyue）
- 打开条目链接复用 `open_qr_url`（只放行 http/https）

---

## 2. 18-2 Files 式列表分组 + 列选择器

- `src/utils/listGrouping.ts`（纯函数）：
  - `groupFiles(items, by, nowMs)`：`by ∈ none|type|size|date`；组按语义 rank 排序（类型：文件夹→图片→视频→音频→PDF→文档→Markdown→EPUB→MOBI→文本→其他；大小：目录→小→中→大→超大；时间：今天→昨天→近7天→近30天→更早→时间未知）；组内保序；`none` 返回单组原样引用
  - `bucketSizeLabel`：<1KB / 1KB–1MB / 1MB–100MB / ≥100MB，目录直标「目录」
  - `bucketDateLabel`：兼容秒/毫秒时间戳；今天/昨天/近 7 天/近 30 天/更早/时间未知
  - `loadGroupBy/saveGroupBy`、`loadHiddenColumns/saveHiddenColumns`：localStorage 白名单清洗（只认 `size`/`modified`），坏值回退、存取失败静默
- `App.tsx`：
  - `renderFileTable(data, opts)` 抽取表格渲染；分组态沿用同一 `onRow`（点击/双击/右键）、`visibleColumns`、`ResizableHeaderCell`；分组时 `showHeader` 只在第一组显示、每组 `title` 一行「组名（N）」，分组态关闭 virtual（避免 antd 分组表格虚拟滚动兼容问题）
  - 工具栏新增 `Select`「分组方式」（不分组/按类型/按大小/按时间，96 宽）+ `Dropdown`「列」按钮（大小列 / 修改时间列 Checkbox，名称列不可隐藏）
- `tests/listGrouping.test.ts`：8 例（大小/时间分档、none 单组、type/size/date 组序与组内序、持久化白名单与往返）

---

## 2b. 18-4 独立取色器 + 18-5 屏幕标尺（ShareX 式）

### 后端 `src-tauri/src/picker.rs`

- `picker_start` / `ruler_start`（async + `spawn_blocking`）：与 screenshot_app 同款抓主屏管线 —— 主窗非前台焦点先隐藏 250ms → `screenshots::Screen` 主屏抓物理像素 → 临时 PNG → dataURL 写 `PIXEL_SESSION` → 建全屏遮罩窗（label `picker` / `ruler`，`WebviewUrl::App("screenshot.html?mode=picker|ruler")`，无边框/透明/fullscreen/置顶/跳过任务栏）
- `pixel_tools_info`：遮罩窗 boot 时取 `{ path, width, height, scale, dataUrl, mode }`
- `pixel_tools_finish`：清会话 + 关 picker/ruler 窗 + 亮回主窗
- `validate_mode`：只认 `picker` / `ruler`（大小写敏感），单测覆盖
- capabilities `default.json`：`windows` 增 `picker`、`ruler`（复用既有 `core:default` / `clipboard` 权限）
- lib.rs：`mod picker;` + 4 个命令注册

### 前端 `src/screenshot/main.tsx`（复用同一遮罩页，不另开入口）

- `pixelMode()` / `isPickerMode()` / `isRulerMode()`；`boot()` 按模式调 `pixel_tools_info`，加载底图后 `enterPicker()` / `enterRuler()`；`finish()` 走 `pixel_tools_finish`
- **取色器**：底图无暗化（所见即所得）；底色从已抓 PNG 的物理像素 `getImageData` 精确取样；鼠标移动 = 复用 `drawLens` 8x 放大镜 + 顶部色块/HEX/RGB 面板实时刷新；左键 = `navigator.clipboard.writeText(hex)` → toast「已复制 #XXXXXX」→ 350ms 后关窗；右键/Esc 取消
- **标尺**：`#anno` 铺满全屏（物理分辨率）；顶部横尺 + 左侧竖尺（10/50/100 CSS px 三级刻度，标注数字为**物理像素**，带 0 起点蓝标）；左键拖拽 = 起点→终点虚线 + 两端方块 + 读数标签「Δx × Δy px · 直线 N px」；松开保留读数，可继续拖下一段；单击不拖 / 右键 / Esc 退出
- 事件守卫：`app.mousedown` / `window.mousemove` / `window.mouseup` 最前置分支分流到 picker/ruler；`anno.mousedown` 在 `pixelMode()` 下直接返回（防止标尺全屏画布被标注逻辑吃掉）
- App 入口：工具下拉菜单「取色器（屏幕吸色 → HEX 剪贴板）」「屏幕标尺（量像素距离）」+ 启动器命令 `picker` / `ruler`

---

## 3. 门禁与数字

| 项 | 结果 |
|----|------|
| 前端 tsc --noEmit | 0 error |
| 前端门禁测试（iconButtonLabel / escapeClosesTopLayer / modalCloseContract / startupPayload） | 18 passed |
| listGrouping 单测 | 8 passed |
| `TOTAL_ICON_ONLY` 268 → 272（RssModal 订阅行刷新/删除 + 条目行下载/打开链接 4 枚，均带 aria-label） | 已改 |
| Rust `cargo test --lib -- rss::` | **9 passed / 0 failed**（debug 编译 7m20s） |
| Rust `cargo test --lib -- picker::` | **2 passed / 0 failed**（validate_mode 大小写敏感 5 断言 + 会话往返；1m24s） |
| Rust `cargo test --lib -- repeat_shot::` | **5 passed / 0 failed**（clamp_crop / clamp_interval / expand_home / 文件名形状 / validate_region；5m28s） |
| 全量 vitest | **100 文件 / 1165 例全绿**（18-1..5 时 1164 → repeat-shot 登记后 +1） |
| tsc --noEmit | 0 error（含 picker/ruler 改动后复跑通过） |
| vite build | ✓ built in 21.75s；第二轮 picker/ruler 构建 22.47s；startupPayload 门禁（用新 dist 复跑）5 passed |
| release 构建 | 第一轮 `tauri build --no-bundle` 4m24s（RSS+分组）；第二轮 5m19s（+picker/ruler），exe 92,940,288B（21:01） |
| CDP 冒烟（9224 驱动 release exe） | 见 §4 |

---

## 4. 验证（2027-01-01 实跑）

### 4.1 CDP 命令层冒烟（本地 18901 起 RSS2 + Atom 测试源）

| 步骤 | 结果 |
|------|------|
| `rss_list` 初始 | subs 0 / feeds 0 |
| `rss_add` http://127.0.0.1:18901/feed.xml（名「冒烟RSS」） | ✅ 返回 id，auto=false |
| `rss_refresh` | ✅ 2 条：`Ubuntu 26.04 & Friends`（guid smoke-1、enclosure tarrent、size 123456）、`第二篇 <嵌入> 标签`（CDATA 保留、guid 回退 link） |
| 再次 `rss_refresh` | ✅ 仍 2 条（guid 去重） |
| `rss_update` 规则（auto=true / include ubuntu / exclude beta / min 1KB / max 0） | ✅ ok |
| Atom 源刷新 | ✅ 1 条，link `http://127.0.0.1:18901/a/1`（alternate 优先）、guid `urn:uuid:1111` |
| 404 源刷新 | ✅ 报错「订阅源返回 HTTP 404」，`last_error` 落到列表 |
| `rss_list` 终态 | ✅ 3 订阅（冒烟RSS auto=true / 冒烟Atom / 坏源 err=404）/ 2 feeds |

### 4.2 CDP 界面层冒烟（真实鼠标事件 `Input.dispatchMouseEvent`）

| 步骤 | 结果 |
|------|------|
| 切回文件管理板块 → 点工具栏「工具」 | ✅ 下拉菜单 23 项，含「RSS 订阅（自动下载）」 |
| 点「RSS 订阅（自动下载）」 | ✅ 弹窗标题「RSS 订阅（自动下载 · qBittorrent 式）」，订阅（3）：「冒烟RSS / 冒烟Atom / 坏源（上次失败：订阅源返回 HTTP 404）」可见 |
| 点「冒烟RSS」的刷新按钮 | ✅ 右侧条目表出现 `Ubuntu 26.04` 与 `第二篇`，上次刷新时间更新 |
| Esc | ✅ 弹窗关闭（openLayers.rss → close.rss 生效） |

> 冒烟结束后已把 3 条测试订阅从 `rss.json` 删净（`rss_list` 回到 0）。

### 4.3 踩坑

- **quick-xml 0.42 `trim_text(true)` 会裁掉 GeneralRef 实体两侧空格**（`"26.04 &amp; Friends"` → `"26.04&Friends"`，Atom 标题同理）→ 改为不开 trim，`TextAcc` 拼完统一 `.trim()`。2 个解析单测由红转绿。
- **Git Bash heredoc 写 bat 把 `>nul` 变 `/dev/null`**（老坑，第 17 轮记录过）→ 用 Write 工具写 `_raw.txt` 再 `sed 's/$/\r/'`。
- **合成 MouseEvent 点不开 antd Dropdown**（radix/rc 触发链不认）→ 冒烟脚本改用 CDP `Input.dispatchMouseEvent` 真实坐标点击。
- **`PixelShotInfo` 缺 `PartialEq`** → 单测 `assert_eq!` 编译失败；补 derive 后绿。

---

## 4c. 取色器 / 屏幕标尺 验证（2027-01-01 实跑，release exe + CDP 9224）

| 步骤 | 结果 |
|------|------|
| `picker_start`（主窗调） | ✅ 主窗隐藏后新开 page `http://tauri.localhost/screenshot.html?mode=picker`，title `zbt-screenshot`；`#hint` 隐藏（`hintDisplay: none`） |
| 取色遮罩 boot | ✅ `#lensHex` 显示实际像素色（如 `#E7E0D7` / `#090B1E`，随抓屏时刻屏幕内容变化） |
| 鼠标移动（CDP Input） | ✅ 放大镜读数与顶部面板同步刷新（`#FFFFFF` → `#000000` 等） |
| 左键点击（CDP Input） | ✅ toast「已复制 #FFFFFF」与实际读数一致；picker 遮罩页关闭，只剩主窗（`afterClickTargets: ["http://tauri.localhost/"]`）；系统剪贴板 `Get-Clipboard` = `#FFFFFF`（实测确有写入） |
| `ruler_start`（主窗调） | ✅ 新开 `screenshot.html?mode=ruler`；`#anno` 铺满物理分辨率 `3840×2160`（`annoDisplay: block`） |
| 标尺绘制 | ✅ 顶部刻度带已绘制（`topBandNonEmpty: 127611` 物理像素非透明） |
| 标尺拖拽（200,200 → 520,360） | ✅ 测量线/读数绘制，不报错 |
| Esc | ✅ 遮罩页关闭，只剩主窗 |
| 踩坑/环境 | 测试机 3840×2160 @ scale 2；CDP 的 `navigator.clipboard.readText()` 在无焦点文档上会被 WebView2 拒（`Document is not focused`），剪贴板以 PowerShell `Get-Clipboard` 为准 |

---

## 2c. 18-6 区域重复截图任务（ShareX 式）

### 后端 `src-tauri/src/repeat_shot.rs`

- 状态：`RegionInfo { x, y, w, h, logicalW, logicalH }`、`RepeatStatus { running, shots, lastPath, lastError, region, destDir, intervalSecs, maxShots }`；全局 `JOB: Mutex<Option<JobState>>`（含 `cancel: Arc<AtomicBool>`）
- 命令（7 个）：`repeat_shot_pick_region`（藏主窗 250ms → 抓主屏 → 全屏遮罩 `screenshot.html?mode=region`，label `repeat-sel`，失败亮回主窗）、`repeat_shot_pick_info`、`repeat_shot_pick_cancel`、`repeat_shot_region_commit`（区域被 `clamp_crop` 夹进抓屏图边界 → 存区域 → 关遮罩亮主窗 → emit `repeat-shot-region`）、`repeat_shot_start`（校验区域、建目录（留空 → `图片/zbt-repeat-shots`；`~` 展开）、间隔夹到 [1, 86400]s、起后台线程）、`repeat_shot_stop`（置取消位）、`repeat_shot_status`
- 后台线程 `run_job`：每轮 `capture_once`（主屏抓帧 → `image::imageops::crop_imm` 裁区域 → 存 `repeat-<yyyyMMdd-HHmmss>-<序号>.png`）→ emit `repeat-shot-progress`；间隔等待按 200ms 粒度看取消位；达到 `max_shots`（0=不限）或取消即退，emit `repeat-shot-done`
- capabilities：`default.json` 窗口表增 `repeat-sel`
- lib.rs：`mod repeat_shot;` + 7 命令注册

### 前端 `src/components/RepeatShotModal.tsx` + `src/screenshot/main.tsx`

- 弹窗：框选/重新框选区域（显示逻辑+物理尺寸与坐标）、间隔秒、张数上限、保存目录（可留空，带「选择…」目录对话框）、开始/停止/刷新状态、状态与已截图数统计、最新一张路径 + 「在资源管理器中显示」（`reveal_in_finder`）
- 监听 `repeat-shot-region` / `repeat-shot-progress` / `repeat-shot-done` 三个事件；重开面板先从 `repeat_shot_status` 对齐
- 遮罩 `?mode=region`：`boot()` 调 `repeat_shot_pick_info` 取底图，提示「拖选要定时重复截取的区域 · 松开即确认」；松开（选区 ≥4px）→ `runRegionCommit()` 调 `repeat_shot_region_commit` 交物理坐标 + 逻辑宽高；Esc/右键 → `repeat_shot_pick_cancel`
- App 入口：工具下拉「区域重复截图（定时区域留档）」+ 启动器命令 `repeat-shot`；Esc 层表登记 `repeatShot`

---

## 4d. 区域重复截图 验证（2027-01-01 实跑，release exe + CDP 9224）

| 步骤 | 结果 |
|------|------|
| `repeat_shot_pick_region`（主窗调） | ✅ 新开遮罩页 `screenshot.html?mode=region`（label `repeat-sel`），视口 2560×1440（物理 3840×2160 的 1.5 倍缩放机） |
| 真实鼠标拖选（CDP Input：200,200 → 520,400） | ✅ `repeat_shot_region_commit` 回调成功，遮罩关闭只剩主窗；`repeat_shot_status.region = {x:300, y:300, w:480, h:300, logicalW:320, logicalH:200}`（逻辑 × 1.5 = 物理，口径正确） |
| `repeat_shot_start(destDir=D:\cargo-tmp\repeat_shot_smoke_out, 1s, 2 张)` | ✅ 返回 running=true；4.5s 后 `repeat_shot_status` → `running=false, shots=2`，`lastPath=repeat-20270101-213401-002.png`，`lastError=null` |
| 落盘校验 | ✅ 2 个 PNG（`repeat-…-001.png` / `-002.png`），PNG 头读出尺寸均 **480×300**（= 区域物理尺寸），24,439B |
| UI 层（真实鼠标）：工具 → 区域重复截图 | ✅ 弹窗标题「区域重复截图（ShareX 式定时区域截图）」，含「框选区域」「开始」控件；Esc 关闭正常 |
| 顺带重构 | `default_dest_dir()` 抽出、`repeat_shot_start` 复用；改完 cargo test 5/5 重跑仍绿 |

---

## 5. 遗留（如实）

| 项 | 原因 |
|----|------|
| 做种管理（seed ratio / 暂停做种） | aria2 daemon 默认 `--seed-ratio=1.0`，面板未暴露调节，单独做 |
| 分类保存规则（按类别分目录） | 需类别映射表（`CAT` 规则），v1 未做 |
| RSS 的 OPML 导入/导出 | 未做 |
| 取色器：抓屏是一帧快照（点开遮罩后屏幕变化不跟随） | 与截图/滚动截屏同一管线，实时取色需逐帧抓屏循环，单独做 |
| 标尺：仅主屏 | 多屏需跨显示器坐标系，同滚动截屏差距一并处理 |
| 录屏系统声音回环 / 滚动截屏多屏 / 动态壁纸 / RAW+ICC / AI 整理与标注 / 云存储 | 仍挂总账（需凭据、大依赖或平台 API 差异） |
