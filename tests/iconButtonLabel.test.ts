/**
 * 结构性门禁：只有图标、没有文字的按钮必须有可及名称。
 *
 * Tooltip 的标题只是视觉提示，屏幕阅读器念不出按钮；键盘/读屏用户碰到
 * 「一个放大镜图标 + 没名字」就只能点了看。全站扫下来有 44 处这样（PdfViewer 的
 * 放大/缩小/旋转/打印、VideoPlayer 的播放/截帧/全屏、LibraryView 的收藏心形、
 * ImageEditor 的撤销/重做/裁剪应用……），这轮全部补上并把规则钉住。
 *
 * 判定要点（都是踩过的坑）：
 * - 必须区分自闭合 `<Button …/>`（图标唯一）与 `<Button …>文字</Button>`（名字在 children 里）；
 * - 注释与字符串先剥掉，否则文档里写的「用 <Button icon=…> 举例」会被当成违规；
 * - `aria-label={变量}`、条件式、模板串都算有名 —— 名字在调用处给，不在这一行写死。
 */
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("..", import.meta.url)).replace(/\\/g, "/").replace(/\/+$/, "");

function stripComments(s: string): string {
  const out = s.split("");
  let i = 0;
  const blank = (a: number, b: number) => {
    for (let k = a; k < b; k += 1) if (out[k] !== "\n") out[k] = " ";
  };
  while (i < s.length) {
    const two = s.slice(i, i + 2);
    if (two === "//") {
      let j = s.indexOf("\n", i);
      if (j === -1) j = s.length;
      blank(i, j);
      i = j;
      continue;
    }
    if (two === "/*") {
      const e = s.indexOf("*/", i + 2);
      const j = e === -1 ? s.length : e + 2;
      blank(i, j);
      i = j;
      continue;
    }
    if (s[i] === '"' || s[i] === "'" || s[i] === "`") {
      const q = s[i];
      let j = i + 1;
      while (j < s.length && s[j] !== q) j += s[j] === "\\" ? 2 : 1;
      i = j + 1;
      continue;
    }
    i += 1;
  }
  return out.join("");
}

/** 开区间标签的结束 '>'（花括号深度 0 上）；同时给出是否自闭合 */
function tagEnd(src: string, i: number): [number, boolean] {
  let depth = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === "{") depth += 1;
    else if (c === "}") depth -= 1;
    else if (c === ">" && depth === 0) return [i, src[i - 1] === "/"];
    i += 1;
  }
  return [src.length, true];
}

/** children 去掉嵌套标签后是否还有可见文字 */
function textChild(src: string, close: number): boolean {
  const end = src.indexOf("</Button>", close);
  if (end === -1) return false;
  let inner = src.slice(close + 1, end).replace(/<[^>]*>/g, " ");
  // {cond ? "预览" : "源码"} 这种表达式里显示的就是文字，算有名字；
  // 但 {activeDots.map(...)} 这种纯代码不算 —— 先取出字符串字面量再挖掉表达式
  if (/["'`][^"'`]+["'`]/.test(inner)) return true;
  // {a.name} 这种"就是一个表达式"渲染出来的也是文字；{LABELS[i]} 这类
  // 数组下标取值同理（EPUB 阅读器的行距档位按钮），别把有名字的按钮误判成纯图标
  if (/\{\s*[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*|\[[^\]]*\])*\s*\}/.test(inner)) return true;
  for (;;) {
    const before = inner;
    inner = inner.replace(/\{[^{}]*\}/g, " ");
    if (inner === before) break;
  }
  // u 标志必须带：没有它 \p{L} 不再是"Unicode 字母类"而退成字面量，拉丁文字的
  // children（如终端的 SFTP 按钮）会被误判成纯图标 —— 这条误判在冻结期被豁免挡住，
  // Windows 上豁免又因路径分隔符从未生效，两件事叠出来一个假违规。
  return /[一-鿿]|\p{L}{2,}|\d/u.test(inner);
}

/** 图标唯一（没有可见文字）的按钮总数与被判违规的清单 */
function scanTsxs(dir = "src"): { total: number; bad: string[] } {
  const bad: string[] = [];
  let total = 0;
  const files = readdirSync(`${ROOT}/${dir}`, { withFileTypes: true, recursive: true })
    .filter((d) => d.isFile() && d.name.endsWith(".tsx"))
    // Windows 的 parentPath 是反斜杠：不归一，任何 "/apps/xxx/" 形状的路径判定都会静默失配。
    .map((d) => `${d.parentPath}/${d.name}`.replace(/\\/g, "/"));
  // terminal 板块（src/apps/terminal）2026-11-04 从 z-biz-tool-terminal 仓搬入时
  // 曾整体豁免；2026-12-19 解冻（其实 Windows 上豁免从未生效，terminal 一直在被扫，
  // 且扫描器修好 \p{L} 后全板块合规）—— 门禁全站一个口径。
  for (const file of files) {
    const src = stripComments(readFileSync(file, "utf8"));
    for (const m of src.matchAll(/<(?:Button|button)\b/g)) {
      const start = m.index ?? 0;
      const tag = m[0];
      const [close, selfClosed] = tagEnd(src, start + tag.length);
      const attrs = src.slice(start + tag.length, close);
      // 原生 <button> 没有 icon 属性，图标就是它唯一的 children；
      // antd 的 <Button icon=…> 两种写法都可能出现，所以"没有可见文字"才是唯一判据
      if (!/\bicon=/.test(attrs) && !/<[A-Z][\w.]*\s*\/?><\/button>|<[A-Z][\w.]*\s*\/>/.test(src.slice(close + 1, src.indexOf("</button>", close) === -1 ? close + 40 : src.indexOf("</button>", close)))) {
        if (!/\bicon=/.test(attrs)) continue;
      }
      if (!selfClosed && textChild(src, close)) continue;
      total += 1;
      // aria-label="" 或只写空白等于没有名字；有值（字面量、条件式、变量）都算有名
      const empty = /\baria-label=\{?\s*(""|''|\{""\}|\{''\})/.test(attrs);
      if (!/\baria-label=/.test(attrs) || empty) {
        bad.push(`${file.slice(ROOT.length)}:${src.slice(0, start).split("\n").length}`);
      }
    }
  }
  return { total, bad };
}

/**
 * 全站"只有图标"的按钮数（补完可及名称那轮量出来的）；改这个数要连理由一起说。
 * 84 → 88：归档浏览器那一套新增的（任务面板收起/展开、新建压缩的"浏览保存位置"、
 * 归档浏览器的"更多操作"），四个都带了 aria-label。
 * 88 → 87：工具栏那个「压缩为ZIP」图标按钮删掉了 —— 工具条上已经有一个「压缩」文字按钮
 * 顶同一件事，而且它不靠 `disabled` 表达"没选中"（没选中就退化成开文件选择框）。
 * 同一个动作摆两个按钮，其中一个是灰的，正是这次要收掉的那种噪音。
 * 87 → 88：文件对比面板新增一个「统一视图 / 双栏视图」切换按钮（DiffViewer）。
 * 它只有图标（跟着 tooltip 也只有视觉提示），所以带了 aria-label="切换双栏视图"。
 * 88 → 90：左侧改成活动栏（ActivityBar）后新增两个图标按钮 ——
 * SidebarPanel 的「关闭侧栏」（aria-label="关闭侧栏"）与活动栏底部的「更多工具」
 * （aria-label="更多工具"）。两个都是纯图标，都带了可及名称。
 * 90 → 89：取消 48px 顶栏、把窗口级按钮挪进标签条右端那轮。顶栏里 6 个按钮
 * 走了 5 个图标按钮（后退/前进/刷新/显示隐藏/快捷键，其中「上级」有文字不算），
 * 标签条右端重新落了 4 个（刷新/显示隐藏/快捷键/主题切换）；后退/前进本身就在
 * 下面的路径栏里有一份，没有搬第二份。净减 1，都带了 aria-label。
 * 89 → 94：图书馆 app（src/apps/library）新增 5 个，全部带 aria-label ——
 * ReaderPane 的「在 Finder 中显示 / 用默认应用打开 / 关闭阅读面板」3 个，
 * 工具条的「刷新书目 / 刷新」2 个（「添加目录」带文字，不计入）。
 * 94 → 101：EPUB 阅读器重做成真正的翻页阅读器那轮。新增 7 个纯图标按钮：
 * 目录开关、排版设置、书页主题、切换分页/滚动、全屏，加上页脚的上一页/下一页
 * （两侧点击热区是原生 <button> 且不带 icon，不计入）。七个都带 aria-label，
 * 其中「切换分页/滚动」和「全屏」因为要跟随状态换文案，用的是条件式而非字面量。
 * 101 → 104：漫画阅读器（ComicReader）新增 3 个纯图标按钮 ——
 * 上一页 / 下一页 / 沉浸阅读（沉浸按钮同样按状态换 aria-label）。
 * 「单页」「连续」两个切换按钮带文字，不计入。
 * 104 → 115：数据库板块（src/apps/db）2026-11-06 从 z-biz-tool-db 仓搬入，
 * 带进来 11 个纯图标按钮：连接项的「编辑连接」「删除连接」2 个、连接分组的
 * 「打开」2 个、「刷新表列表」「清空查询历史」2 个、常用查询的「编辑」「删除」2 个、
 * Agent 面板的「发送消息」1 个、图表卡的「导出图表」1 个、报表簿的「移除报表」1 个。
 * 11 个全部带 aria-label（其中 5 个用模板串按名字动态给出，如「删除连接「生产库」」）。
 * 115 → 117：系统监控板块（src/apps/sys）2026-11-06 从 z-biz-tool-sys 仓搬入，
 * 带进来 2 个纯图标按钮（进程详情抽屉与进程表的行内操作）。
 * 这里只调总数、不放松判定 —— 上面那条「每个纯图标按钮都必须有可及名称」
 * 仍然逐个扫、逐个断言，新搬进来的两个也都带了 aria-label。
 * 117 → 119：图片库板块（src/apps/gallery）新增 2 个纯图标按钮 ——
 * 工具条的「上级文件夹」与「刷新」（「选文件夹」「回到主目录」带文字，不计入）。
 * 119 → 135：AI 任务看板板块（src/apps/worker）2026-11-07 从 z-biz-tool-worker 搬入，
 * 带进来 16 个纯图标按钮（项目/Agent 的编辑删除、视图切换、任务行内操作、
 * 侧栏折叠等，散在 WorkerApp 与各 view 组件里）。这 16 个都已带 aria-label，
 * 期间只补过 1 个漏网的（WorkerApp 的侧栏折叠钮）。
 * 135 → 137：词库板块（src/apps/glossary）2026-11-08 新建，带进来 2 个纯图标按钮
 * ——— 词条列表行内的「编辑」「删除」。两个都带了 aria-label（按词名动态给出）。
 * 137 → 140：2026-11-09 左下角账户/设置区 + 紧凑 AI 设置表单。新增 3 个纯图标
 * <Button>：账户卡的「打开设置」、表单里「重新读取服务商列表」与
 * 「删除已保存的密钥」，三个都带 aria-label。同一轮删掉了 db 顶栏那个
 * 「打开 AI 服务设置」齿轮（它也带 aria-label，所以是净 +3 而不是 +4）；
 * dock 里另外两枚是原生 <button> 且带 aria-label，不计入这个数。
 * 150 → 154：本体板块（src/apps/knowledge/ontology + OntologyPage）2026-11-18
 * 新建，带进来 4 个纯图标按钮——类型行/关系行的「编辑」、关系行的「删除」、
 * 属性表的「删除属性」。都带 aria-label（按类型/关系/属性名动态给出）。
 * 154 → 155：本体页视觉统一时，左栏「刷新」从带文字按钮改成图标按钮
 * （aria-label「刷新本体数据」）。
 * 155 → 175：AI 内容工厂（src/apps/aigen）2026-11-19 从 z-biz-tool-aigen 整树
 * 搬入，带进来 20 个纯图标按钮（模式侧栏的主题切换、批量任务的取消/重试/导出、
 * 图片卡的下载/复制链接、PPT 大纲的删页、服务商与模板的增删改收藏等）。
 * 其中 11 个原仓没带可及名称，搬入时逐个补上（都按行/按名字给出语义），
 * 现在 20 个全带 aria-label。
 */
// 2026-12-07：本轮交互优化新增了 2 个纯图标按钮（批量 OCR 的「停止」之外，
// 主要是各板块把裸 <a onClick> / <div onClick> 换成带 aria-label 的可聚焦按钮），
// 阈值跟着实际扫描数走 —— 这条断言的作用是「扫描没失配」，不是「图标按钮不许变多」。
// 222 → 219：解冻 terminal 板块 + 修 textChild 的 \p{L} 缺 u 标志误判。
// 豁免在 Windows 上从未生效（反斜杠路径），terminal 的 19 个按钮其实一直被扫进 222；
// \p{L} 修复让 3 个带拉丁文字 children 的按钮（TerminalApp 的 SFTP 等）不再被算成纯图标。
// 219 → 220：图书馆分栏归拢后工具栏新增「展开筛选面板」图标按钮（带 aria-label）。
// 220 → 222：媒体库卡片化——浏览工具栏「返回文件夹卡片」+ 卡片「移除卡片」。
// 222 → 223：剪贴板历史面板的条目删除按钮。223 → 224：统一搜索的「在资源管理器中显示」。224 → 225：快照面板的删单份按钮。225 → 226：互传页的刷新按钮。
// 215 → 214：2026-12-28 左下角账户卡片整个收进设置页，头像弹出卡里那个
// 223 → 230：PDF 阅读器重写（src/components/pdf/PdfReader.tsx），工具栏 12 个
// 图标按钮全带 aria-label；旧 PdfViewer 的 5 个图标按钮随之退役。
// 230 → 242：2026-12-31 新增在线音乐板块（src/apps/music/MusicApp）—— 播放条
// 7 个（歌词/收藏/模式/上一首/播放/下一首/静音）、歌曲行 3 个（播放/入队/收藏）
// + 队列移除 1 个、榜单刷新 1 个，全部带 aria-label。
// 242 → 245：常驻音乐宿主 playerHost 的迷你播放条 3 个原生图标按钮
// （回到音乐板块 / 播放暂停 / 下一首），都带 aria-label。
// 245 → 253：2026-12-31 新增远程控制板块（src/apps/remote）—— RemoteApp 5 个（复制
// 设备 ID / 显隐密码 / 复制密码 / 刷新密码 / 弹窗换密码）、ControlSurface 1 个（暂停画面）、
// RemoteHost 2 个（全局浮条的锁定输入 / 断开会话），全部带 aria-label。
// 253 → 255：2027-01-01 无损剪辑面板（VideoCutModal）播放/暂停圆按钮 + 删除片段按钮，
// 共 2 个、全部带 aria-label；同批的录屏 / 滚动截屏结果 / OCR 面板没有新增纯图标按钮。
// 255 → 256：mind 板块从独立仓回迁附件面板（TopicInfoDialog 移除附件按钮），带 aria-label。
// 256 → 263：2027-01-01 远程控制对标升级 —— FileTransferPanel 3 个（刷新/关闭/下载行按钮）、
// RemoteApp 2 个（最近连接条目 / 地址簿移除）、RemoteHost 2 个（浮条「同意/拒绝」请求），全部带 aria-label。
// 263 → 265：2027-01-01 OCR 面板加二维码识别结果区 —— 每条一个「复制二维码内容」+ 链接二维码的
// 「在浏览器打开」（两个都带 aria-label；条件渲染但源码都在）。
// 265 → 266：2027-01-01 全局启动器 LauncherModal 的搜索结果行「在资源管理器中显示」图标按钮（带 aria-label）。
// 266 → 268：2027-01-01 快捷键面板「改键 / 恢复默认」两个图标按钮（按行动态 aria-label）。
// 268 → 272：2027-01-01 第 18 轮 RSS 订阅面板（RssModal）：订阅行「刷新 / 删除」2 个 + 条目行
// 「下载 / 打开链接」2 个，全部带 aria-label。
const TOTAL_ICON_ONLY = 272;

describe("图标按钮的可及名称", () => {
  it("确实扫到了全站绝大多数 tsx 与足够多的图标按钮", () => {
    const files = readdirSync(`${ROOT}/src`, { withFileTypes: true, recursive: true })
      .filter((d) => d.isFile() && d.name.endsWith(".tsx")).length;
    expect(files).toBeGreaterThanOrEqual(40);
    const src = stripComments(readFileSync(`${ROOT}/src/components/pdf/PdfReader.tsx`, "utf8"));
    expect(src.match(/<Button\b/g)?.length).toBeGreaterThanOrEqual(10);
    const { total, bad } = scanTsxs();
    // 存在性守卫：图标按钮整体要被扫到（正则失配、少扫一个文件都会让"零违规"变成假绿）
    // 钉住实际扫到的数量：漏扫任何一个文件（正则失配、路径写错、filter 加错）都会让它掉下来
    expect(total, "扫到的图标按钮数变了：要么扫描失配，要么新增/删除了图标按钮（后者要连阈值一起改）").toBe(TOTAL_ICON_ONLY);
    expect(bad).toEqual([]);
    // 2026-11-19 aigen 搬入后多了 47 个 tsx，本例与下一条同样要全量扫 src，
    // 默认 5 秒在 54 worker 并发下会随机翻车（断言没错，只是没跑完）
  }, 30_000);

  it(
    "每一个只有图标的按钮都带 aria-label",
    // 这条要全量扫 src/ 下所有 tsx（约 4 万行），46 个 worker 并发时 CPU 争抢
    // 会把它顶过默认的 5 秒上限 —— 单独跑只要 1 秒，全量跑会随机翻车。
    // 给它一个明确的上限，与 themeTokenColors 同理。
    { timeout: 30_000 },
    () => {
      expect(scanTsxs().bad).toEqual([]);
    },
  );

  it("解析：自闭合才算图标唯一，children 有文字或 aria-label={变量} 都算有名", () => {
    const cases = [
      // [源码, 期望违规]
      [`<Button size="small" icon={<ZoomInOutlined />} onClick={zoomIn} />`, true],
      [`<Button size="small" icon={<X />} aria-label="放大" onClick={zoomIn} />`, false],
      [`<Button icon={icon} aria-label={tooltip} />`, false],
      [`<Button icon={<PlusOutlined />} onClick={onNew}>新建</Button>`, false],
      [`<Button icon={<PlusOutlined />} onClick={onNew}>{"新建"}</Button>`, false],
      // 注释里举例不该算违规（这条是真实踩过的：文档注释里写 JSX 例子）
      [`// <Button icon={<X />} /> 这样是不行的\nconst a = 1;`, false],
      // 有 children 但都是嵌套标签、没有文字 → 仍然是图标唯一，要名字
      [`<Button icon={<X />}><span /></Button>`, true],
      // 拉丁文字也算名字（u 标志修复的回归钉：SFTP 之类的全大写英文按钮）
      [`<Button icon={<FolderOpenOutlined />}>SFTP</Button>`, false],
    ] as const;
    for (const [code, expectBad] of cases) {
      const src = stripComments(code);
      const m = /<Button\b/g.exec(src);
      if (!m) {
        expect(expectBad, code).toBe(false);
        continue;
      }
      const [close, selfClosed] = tagEnd(src, (m.index ?? 0) + "<Button".length);
      const attrs = src.slice((m.index ?? 0) + "<Button".length, close);
      const isIconOnly = /\bicon=/.test(attrs);
      const bad = isIconOnly && (selfClosed || !textChild(src, close)) && !/\baria-label=/.test(attrs);
      expect(bad, code).toBe(expectBad);
    }
  });
});
