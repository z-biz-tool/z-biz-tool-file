# 第四轮实施记录：mind 能力追平 · 模板库 · AI 图回读 · 导出门禁

- 日期：2026-12-19
- 范围：思维导图板块（`src/apps/mind/`）+ `tests/`
- 上一轮：[11 全屏看图器与媒体库扫描优化实施记录](./11_全屏看图器与媒体库扫描优化实施记录.md)

---

## 0. 这一轮要解决什么

mind 板块从独立仓搬入后与 XMind / MindMaster 对表，差三件起步能力，作为一个批次补掉：

1. **模板库** —— 三家竞品的开始页都有模板画廊，我们没有（新建只有一张白纸）；
2. **AI 图回读** —— AI 生图落主题只有写侧（会话内可见），存盘再开引用全丢；
3. **导出门禁测试** —— `engine/export/index.ts` 的 FORMATS 表注释点名要一份
   `tests/export.test.ts`（"表里有一项、switch 里没有分支"只有运行时才炸），
   搬入时一直欠着，mind 板块此前没有任何单测。

## 1. 模板库

- `engine/templates.ts`：预置 10 个模板（SWOT / 项目计划 / 会议纪要 / 头脑风暴 /
  读书笔记 / 学习计划 / 旅行攻略 / 产品需求 / 年度总结 / 周报）。
  模板只有三样东西：标题、布局码、缩进大纲；**建文档走 createDocument +
  insertOutline —— 与「Markdown 导入」完全同一条解析路**，不另发明树构造器，
  模板坏了也是导入会坏的那一处，修一处两头都好。
- `templatePreviewSvg`：卡片缩略图是 layout 引擎外的简笔 SVG（根气泡 + 一级分支 +
  二级数量圆点），纯字符串，开始页挂十张卡不跑布局计算；颜色全走既有
  `--zm-*` 变量（第一版用了不存在的 `--zm-primary/--zm-border-2`，
  `cssVarContract` 门禁当场拦下 —— 门禁存在的意义）。
- UI：`StartView` 新增「从模板新建」卡片区（auto-fill 网格）；
  `docStore.newDocFromTemplate` 与 `newDoc` 共用同一套状态复位（干净画布、
  缩放回 100%），`App.tsx` 经 guard 走同一条"新建"授权路径。

## 2. AI 图回读（.emmx 存盘再开不再丢图）

媒体引用约定（`engine/diagram.ts` 注释块是唯一权威）此前只有写侧。缺口有两处：

- **引用丢**：`extras.image` 没有任何 XML 落点，存盘再开只剩空主题。
  落点用自造节点 `<ImageRef Rel W H>`（沿 BranchOffset / TaskInfo 的先例：
  亿图读不懂只会忽略，零格式风险）；读侧在 `parseShape` 接回。
- **字节丢**：AI 图在 `doc.media` 里是裸键（`ai-<shapeId>.png`，即 relId），
  但 zip 的 media/ 容器条目带 `media/` 前缀，此前读侧只收带前缀的条目，
  且裸键落 zip 根目录后再读进来键名对不上。两侧各做一步归一：
  - 存盘：裸键（除 `thumbnail.*`）一律落 `media/<name>`；
  - 读入：被 `extras.image` 引用的条目从 `media/<name>` 重键回裸名
    （没被引用的不动，亿图自己的媒体走 rels 体系）。
- `tests/mindEmmxImage.test.ts`：把"存 → 开"两个方向都钉住
  （zip 里找得到 `media/<relId>`；回读后引用与裸键字节逐个一致）。
- `diagram.ts` 的"读侧暂不实现"TODO 注释同步收口。

## 3. 导出门禁测试 `tests/export.test.ts`（19 例）

- **联合类型全键覆盖**：`Record<ExportFormat, true>` 的写法让"加格式漏登记
  FORMATS"在 tsc 编译期就红，运行时再比集合；
- needsCanvas 只许标在 png/jpg/pdf 三项（其余必须 node 可测）；
- SAVE_AS_FORMATS 必须出现在表里，且 `exportArtifact(page, "emmx")` 要以
  「另存为」文案拒绝（文件数闸门 / 覆盖前备份只在那条路上）；
- 9 个纯函数格式逐个出产物：非空、扩展名与 mime 同表、内容探针命中
  （csv 额外钉 BOM）；画布三格式在 node 里必须 rejects 而非静默出空图。

## 4. 门禁与测试

- 新增 3 份测试共 25 例全绿：`export.test.ts`（19）、`mindTemplates.test.ts`（4）、
  `mindEmmxImage.test.ts`（2）。
- 全量 `tests/` 941 例中 936 绿；5 处失败为**基线存量**（与本轮一致：
  dbThemeContract、iconButtonLabel×2、staticAntdApiContract、
  themeTokenColors——均为搬入期板块欠账）。
- `tsc --noEmit` 干净；`npm run build` 成功。
- Rust 侧本轮零改动，未跑 cargo。

## 5. 没做的（与 XMind / MindMaster 的差距清单）

- LaTeX 公式主题、Zen 免打扰模式、实时协作：另批评估。
- 模板库目前是内置静态清单，未做"用户模板另存"（亿图的我的模板）。
- AI 三件套（生图/改图/看图）已有，但生图落图依赖 cap-llm 钥匙在后端，
  浏览器模式下不可用。
- 开始页模板画廊未在真机 Tauri 窗口里点过（内置浏览器视口本轮不可用），
  交互验证依赖门禁 + 类型 + 构建；首次真机打开如遇样式意外，先查 `--zm-*` 变量。

---

## 6. 追加：五处基线红门禁清零（2026-12-19 同日第二轮）

上一节记录的"5 处失败为基线存量"全部还清，全量 941/941 首次全绿。
根因不是一个板块欠账，而是**四个结构性门禁在 Windows 上全部静默失配**：

- `readdirSync(recursive)` 的 `parentPath` 在 Windows 是反斜杠，而四个门禁的
  路径判定全写的是 `/apps/xxx/` 正斜杠形状 —— themeTokenColors 的板块豁免、
  iconButtonLabel 的 terminal 豁免从未命中；staticAntdApiContract 的
  "板块确实被扫进来"拿到 0；dbThemeContract 的 `file === PALETTE` 调色板豁免
  永不相等（图表预设色被当硬编码语义色误报）。统一修法：文件路径一律
  `.replace(/\\/g, "/")` 归一后再比。
- iconButtonLabel 还叠着第二个真 bug：`textChild` 的 `\p{L}{2,}` 缺 `u` 标志，
  不再是 Unicode 字母类 —— 拉丁文字 children（TerminalApp 的 SFTP 按钮等
  3 处）被误判成纯图标。补 `u` 标志 + 解析用例回归钉。
- 按 2026-12-07 staticAntdApiContract 已把四板块解冻的既定方向，
  themeTokenColors / iconButtonLabel 的板块豁免一并删除（豁免在 Windows
  上从未生效，板块其实一直被扫，且修完扫描器后本就合规）——门禁全站一个口径。
- 产品代码只动了 2 行：WorkerApp 的 CLI 兜底灰 `#666` → antd 预设 `default`；
  ImportModal 说明文字 `#888` → `var(--ant-color-text-secondary)`。
- `TOTAL_ICON_ONLY` 222 → 219（\p{L} 修复让 3 个带拉丁文字的按钮不再算纯图标；
  terminal 的 19 个此前就在这 222 里）。

教训收口：**"零违规"的门禁必须先自证扫描到了该扫的东西**。这四条各自的
存在性守卫（钉数量 / 钉板块文件数）本可以更早暴露失配——钉值恰好是在
失配状态下量出来的，守卫就成了失配的固化器。跨平台路径归一以后是硬规矩。

---

## 7. 追加：能力追平第二批——Zen 免打扰 + 我的模板（2026-12-19 同日第三轮）

对表 XMind / MindMaster 的差距清单里挑了两件可本地落地的（LaTeX 与实时协作
另评估，见 §5）：

### Zen 免打扰模式

- `uiStore.zen`：会话态不落盘（XMind 同口径）——重开应用回到完整外壳，
  而不是一扇"看不见 UI"的空窗。
- 入口三处一致：工具条「免打扰」钮（激活态 primary）、应用菜单
  视图 →「Zen 免打扰模式」（勾选态）、快捷键 **F9**（`shortcuts.ts` 新命令，
  进 TYPING_SAFE——F 键不产文字，改主题名改到一半也能进出）。
- `AppShell` 走独立 zen 分支而不是把各槽位传 undefined：那只藏了内容，
  槽位容器的边距和分隔线还在，画布四周留一圈空框。zen 态画布铺满整窗，
  右上角一枚半透明「退出免打扰」浮标（悬停实心）。
- Esc 退层级：对话框 / 搜索 / AI 浮层永远浮在 Zen 之上，先关它们；
  都没得关时才退 Zen（`closeDialog` 注册处收口，对话框自身的 onClose 不受影响）。
- 只在 `hasDoc && !startPage` 时生效：开始页与 Zen 并存没有意义。

### 我的模板（用户模板另存）

- `pageToTemplate(page)`（templates.ts）：当前页 → 模板。大纲**整树直走**而
  不是 outlineRows/toMarkdown——那两个走"大纲行"，折叠分支不出行，存模板会把
  折叠内容静默丢掉。多行主题文字压成一行；浮动主题不入模板（含其子树）：
  模板是结构起步，浮动件（AI 图、便签）跟着文档走才有意义。
- 顺带修了个真缺口：`buildTemplateDoc` 此前只把模板标题落在 Page.name 上，
  根主题文字还是 factory 默认"中心主题"——「SWOT 分析」开出来根节点写的是
  "中心主题"，模板名成了摆设，pageToTemplate 读根文字的往返也对不上。现在
  标题既当页名也当根文字（updateText）。
- 存储：settings 新节 `templates.custom`（Rust config_set 是泛型按节合并，
  无白名单，theme 库同款通路）；`sanitizeUserTemplates` 与 themes.custom 同口径
  ——配置是用户能碰的地方，一条坏大纲进来就是开始页一张点不开的卡片，入口一次滤净。
  上限 50 套（settings 是整份 JSON 落盘，无节制会拖慢启动载入）。
- 入口：工具条「存为模板」；开始页「我的模板」卡片（删除走确认框，
  只摘列表不动文档）；预览缩略图与内置模板共用同一支简笔 SVG。

### 验证与没验证的

- 新增 3 例（往返 / 浮动排除 / sanitize），全量 944/944 绿；tsc / build 干净。
- Zen 与模板的实机点击没做成：内置浏览器无可见视口，授权的点击通道在
  hidden 页面上不生效（快照可见但 React 收不到）。dev 页面启动无新增控制台
  错误；交互逻辑全部走 store 与注册表，门禁+类型+构建覆盖了能覆盖的部分。
  首次真机走查时重点看：F9 进出、Esc 层级、存模板后的开始页卡片。

### 没做的

- LaTeX 公式主题：要引 KaTeX 且画布 fillText / SVG / PDF 三条绘制路径各接一次，
  单独一批评估。
- Zen 的打字机滚动 / 聚焦淡化非当前分支：XMind Zen 的进阶项，先落"减法"版本。

---

## 8. 追加：Zen 进阶——聚焦当前枝 + 打字机滚动（2026-12-19 同日第四轮）

上一节"没做的"里 Zen 进阶两项，本轮落地：

### 聚焦当前枝（聚焦淡化）

- **判定在 paintPage 一处**：`RenderOptions.focus`（主题 id）→ 算后代闭包
  （与折叠徽标同一份 `descendants`）→ 落到 `ShapePaint.dim`。四条介质各自表达
  低强调，谁都不许自己算"哪些该暗"——那是绕过 paint 的第二条判定路径（P-2）：
  - 画布 / SVG：`opacity="0.15"` 罩整只盒子（框+图+字+角标+标签条一个 `<g>`），
    连线跟着它指向的主题暗，关系线跟着两端暗；
  - 矢量 PDF：ops 没有透明度通道（引 ExtGState 是另一档工程），往纸色洗 85%，
    视觉等价；连线换浅灰。
- 压暗的形状**还在原位**：命中测试、右键、拖拽、就地改字全不丢——这是它与
  `only`（下钻，直接不画）的本质区别。
- 开关：`uiStore.zenFocus`，工具条「聚焦」钮（仅 Zen 激活时可用）+
  应用菜单视图组勾选项。**只在 zen 生效**：离开免打扰自动失效但开关保留，
  再进 Zen 不用重开。多选不聚焦——"聚焦"的语义是单枝。
- focus 指向根 = 整页全亮；指向不存在的 id = 等于没传（不崩不暗）。

### 打字机滚动

- Zen + 聚焦档开着时，焦点主题换人就把画布竖直居中到它（水平不动——横跳
  比竖移晃眼得多）。用户手动拖过 pan 也没关系，下一次换焦点仍然拉回来，
  这正是"打字机"该有的固执。

### 验证

- `tests/mindPaintFocus.test.ts` 6 例：dim 判定的正反例（子树亮/其余暗/根亮/
  幽灵 id 不崩）、SVG opacity 分组、矢量 PDF 洗色。全量 950/950 绿；
  tsc / build 干净。实机点击同前（内置浏览器无可见视口），首次真机走查
  重点：Zen 里开聚焦后点选不同枝的压暗切换、Esc 层级不受影响。

### 没做的（不变）

- LaTeX 公式主题、实时协作：理由见 §5/§7。
- 打字机滚动的平滑动画（rAF 插值）：现版是瞬时跳，先看手感再决定要不要动。

---

## 9. 追加：放映上系统全屏（2026-12-19 同日第五轮）

幻灯片投影的「放映」此前只是 `position:fixed` 的窗口内覆盖层——盖不住操作系统
的其它窗口，与 XMind/亿图的"演示模式"差最后一口气。本轮补上：

- `native.setFullscreen(on)`：桌面端走窗口 API（`core:window:allow-set-fullscreen`
  capability 全局已开，看图器双击全屏同一条路）；浏览器端退到 DOM Fullscreen API
  （网页里唯一能盖住工具栏的招）。两条失败都降级窗口模式，不打断演示。
- 进出都走同一开关：放映钮 / Esc / 退出钮各自收口在 `startPlaying`/`stopPlaying`；
  组件卸载时若还压着全屏必须退出，否则主窗口卡在全屏出不来（看图器同一条教训）。
- 无新增测试面（纯窗口 API 接线，逻辑全在既有 playing 态里）；全量 950/950 绿。

至此 mind 对表 XMind/MindMaster 的可本地落地清单已清空；剩余差距只有两类：
**LaTeX 公式**（KaTeX 依赖 + 导出链路设计未定：PNG 走 `<img>` 解码 SVG，
foreignObject 自包含性、canvas 污染判定、矢量 PDF 的字形嵌入都是待验证项，
需要一次真机 spike 才能开写）与**实时协作**（需要后端，另立项）。

---

## 10. 追加：主题标记 + LaTeX 导出链路实证（2026-12-19 同日第六轮）

### LaTeX：spike 拿到实证，集成仍另批

用内置浏览器在真实 Chromium 里跑了 foreignObject 实验（`file://` 页面 +
evaluateScript）：SVG-as-image 里自包含的 `<foreignObject>` HTML——
**img 可解码、drawImage 可画（采样像素确系内容色）、`toDataURL` 不污染 canvas**。
这钉死了 PNG/JPG/位图 PDF 那条 `buildSvg → <img> → canvas` 链路对公式的可行性。
剩下的集成成本在别处：模型里 `extras.formula` 早已预留（零消费端），
但主题文字的折行系统（`lines: string[]`）是纯文本假设，公式是"不可折行原子"，
布局测量、三条绘制路径、KaTeX CSS+字体的自包含内联都是结构改动——
按批次立项，不塞进本轮。

### 主题标记（markers）

XMind/亿图 的优先级旗、星标、对勾那类图标，此前完全没有：

- **几何 path 而非 emoji**：矢量 PDF 的标准字体（Adobe-GB1）没有 emoji，
  字形路线到导出必缺字。首批 10 枚（优先级 1/2/3、星、旗、完成、取消、待定、
  注意、喜欢）全部是 16×16 局部坐标里的 path+数字，四条介质（画布/SVG/PNG/
  矢量 PDF）平移各画，形状只定义一次（P-2）。落位右上角一排，`markerAnchors`
  是唯一的排位函数。
- 数据：`extras.markers: string[]`，白名单+去重+上限 6 在 `sanitizeMarkers`
  一处收口（配置是用户能碰的，与主题库/模板同口径）；挂/摘走 `toggleMarker`。
- 存储：emmx 自造 `<Markers V="a;b"/>` 节点（BranchOffset/TaskInfo 先例，
  V 走**属性**——第一版读侧误用 Labels 的子节点 `<V>` 形式，往返当场红）。
- 入口：主题信息面板（右键「附注与标记」）新增标记选择器，点选即时生效
  （一次一枚撤销步，语义正好是"挂上/摘下"）；不做成右键子菜单——扁平菜单
  加飞出层是另一个工程，先验证有没有人用。
- **顺带修了一个上一批埋下的真 bug**：`ImageRef` 没登记进 `SHAPE_OWN_TAGS`，
  改过一次的主题会把 carryUntouched 带回的原始节点与 keep() 重建的节点同时
  留在 children 里（读侧只认第一条，写侧越攒越多）。`ImageRef`/`Markers`
  一起补登记，回归测试钉死"改后存盘只许出现一次"。

### 验证

`tests/mindMarkers.test.ts` 8 例（注册表完整性、sanitize、toggle 语义含
"满列表摘一枚放行"、锚点排位、paint 映射、.emmx 往返、ImageRef/Markers
重复回归）。全量 957/957 绿；tsc/build 干净。

### 没做的

- LaTeX 公式集成（spike 已过，集成另批）；实时协作（需后端）。
- 大纲视图/文本类导出（md/txt/csv）不展示标记：文本格式保持纯文本，
  标记是视觉资产；要带出去走 SVG/PNG/PDF。
