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

## 3. 门禁与数字

| 项 | 结果 |
|----|------|
| 前端 tsc --noEmit | 0 error |
| 前端门禁测试（iconButtonLabel / escapeClosesTopLayer / modalCloseContract / startupPayload） | 18 passed |
| listGrouping 单测 | 8 passed |
| `TOTAL_ICON_ONLY` 268 → 272（RssModal 订阅行刷新/删除 + 条目行下载/打开链接 4 枚，均带 aria-label） | 已改 |
| Rust `cargo test --lib -- rss::` | **9 passed / 0 failed**（debug 编译 7m20s） |
| 全量 vitest | **100 文件 / 1164 例全绿**（上轮 99/1155 → +1 文件 9 例：listGrouping 8 例） |
| tsc --noEmit | 0 error |
| vite build | ✓ built in 21.75s；startupPayload 门禁（用新 dist 复跑）5 passed |
| release 构建 | `npx tauri build --no-bundle` → BUILD_EXIT=0，4m24s，exe 92,749,312B（20:08） |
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

---

## 5. 遗留（如实）

| 项 | 原因 |
|----|------|
| 做种管理（seed ratio / 暂停做种） | aria2 daemon 默认 `--seed-ratio=1.0`，面板未暴露调节，单独做 |
| 分类保存规则（按类别分目录） | 需类别映射表（`CAT` 规则），v1 未做 |
| RSS 的 OPML 导入/导出 | 未做 |
| 录屏系统声音回环 / 滚动截屏多屏 / 动态壁纸 / RAW+ICC / AI 整理与标注 / 云存储 | 仍挂总账（需凭据、大依赖或平台 API 差异） |
