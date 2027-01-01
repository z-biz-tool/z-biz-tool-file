// 全屏截图遮罩层：拖选 → 标注（矩形/椭圆/画笔/箭头/文字/马赛克，多色多粗细，
// 撤销重做）→ 复制/保存/传图床 → 收尾关窗。
// 独立入口（screenshot.html），不加载主 SPA —— 这个窗口要在 300ms 内可见。
//
// 坐标口径：交互事件是**逻辑坐标**（CSS 像素），落画布统一乘 scale 转物理坐标；
// 标注画在一张物理分辨率的 canvas 上（与底图裁剪同尺寸），成品直接由
// canvas.toBlob 产出 —— 裁剪和标注合成一步到位，复制走前端剪贴板，
// 保存/上传经 screenshot_commit 把 dataURL 落盘再走文件链路。
import { invoke } from "@tauri-apps/api/core";

interface ShotInfo {
  path: string;
  width: number;
  height: number;
  scale: number;
  // 底图走 dataURL：asset 协议跨源会把 canvas 污染，toBlob 直接 SecurityError
  dataUrl: string;
}

type Tool = "rect" | "ellipse" | "brush" | "arrow" | "text" | "mosaic";

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`缺元素 #${id}`);
  return el as T;
};

const app = $("app");
const shot = $<HTMLImageElement>("shot");
const anno = $<HTMLCanvasElement>("anno");
const sel = $("sel");
const mask = $("mask");
const sizeLabel = $("size");
const bar = $("bar");
const textInput = $<HTMLInputElement>("textinput");
const toast = $("toast");
const undoBtn = $<HTMLButtonElement>("undo");
const redoBtn = $<HTMLButtonElement>("redo");
const hint = $("hint");
const gx = $("gx");
const gy = $("gy");
const lensWrap = $("lensWrap");
const lens = $<HTMLCanvasElement>("lens");
const lensHex = $("lensHex");

let info: ShotInfo | null = null;
// 逻辑 → 物理的换算系数。boot 时用 PNG 物理宽 / 视口逻辑宽自标定；
// crate 报的 scale_factor 在 Tauri 进程里不可信（150% 屏实测报 1）
let scale = 1;
// 拖选阶段（逻辑坐标）
let startX = 0;
let startY = 0;
let dragging = false;
let rect: { x: number; y: number; w: number; h: number } | null = null;

// 标注阶段状态
let tool: Tool = "rect";
let color = "#ff4646";
let lineWidth = 4;
let drawing = false;
let drawStart = { x: 0, y: 0 }; // 物理
const undoStack: string[] = [];
const redoStack: string[] = [];
let baseCanvas: HTMLCanvasElement | null = null; // 物理分辨率的底图裁剪（马赛克源）
let snapImg = new Image(); // 最近一次快照的位图缓存，形状预览用它擦掉重画
let busy = false;

function isDemo(): boolean {
  return new URLSearchParams(window.location.search).has("demo");
}

/** 滚动截屏模式（?mode=scroll）：遮罩窗只负责框选，确认后交 Rust 滚轮翻页拼接。 */
function isScrollMode(): boolean {
  return new URLSearchParams(window.location.search).get("mode") === "scroll";
}

/** 独立取色器（?mode=picker，ShareX Color Picker）：鼠标处吸色，点击复制后关窗。 */
function isPickerMode(): boolean {
  return new URLSearchParams(window.location.search).get("mode") === "picker";
}

/** 屏幕标尺（?mode=ruler，ShareX Screen Ruler）：全屏刻度 + 拖拽量两点距离。 */
function isRulerMode(): boolean {
  return new URLSearchParams(window.location.search).get("mode") === "ruler";
}

/** 区域重复截图的框选遮罩（?mode=region）：拖选一块区域 → 交 Rust 存下 → 关窗。 */
function isRegionMode(): boolean {
  return new URLSearchParams(window.location.search).get("mode") === "region";
}

/** 取色/标尺模式的收尾走 pixel_tools_finish（关 picker/ruler 窗、亮回主窗）。 */
function pixelMode(): boolean {
  return isPickerMode() || isRulerMode();
}

function toastMsg(text: string, stay = false): void {
  toast.textContent = text;
  toast.style.display = "block";
  if (!stay) {
    setTimeout(() => {
      toast.style.display = "none";
    }, 1600);
  }
}

function finish(): void {
  if (pixelMode()) {
    void invoke("pixel_tools_finish");
    return;
  }
  if (isRegionMode()) {
    void invoke("repeat_shot_pick_cancel");
    return;
  }
  void invoke(isScrollMode() ? "scrollshot_finish" : "screenshot_finish");
}

// ───────────────────────── 取色器 / 屏幕标尺（?mode=picker|ruler） ─────────────────────────
//
// 与截图共用同一套「抓主屏 PNG → 全屏遮罩」：底图就是按下入口那一刻的整屏画面，
// 所以吸色/量距都在**已抓到的 PNG** 上做，不跟实时屏幕抢鼠标。
// 取色：鼠标处 8x 放大镜（drawLens 复用）+ HEX/RGB 面板，左键点击 = 复制 HEX 并关窗。
// 标尺：四边刻度（10/50/100 CSS px 三级，刻度数字是物理像素）+ 拖拽量两点距离
//      （Δx × Δy + 直线距离，全是物理像素）；单击不拖 = 退出。

let pickerCanvas: CanvasRenderingContext2D | null = null;
let pickerPanel: HTMLDivElement | null = null;
let pickerSwatch: HTMLDivElement | null = null;
let pickerText: HTMLDivElement | null = null;

function ensurePickerCanvas(): CanvasRenderingContext2D | null {
  if (pickerCanvas || !info) return pickerCanvas;
  const c = document.createElement("canvas");
  c.width = info.width;
  c.height = info.height;
  const ctx = c.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(shot, 0, 0);
  pickerCanvas = ctx;
  return ctx;
}

/** 读物理像素颜色（坐标先夹到图内，越界不报错） */
function sampleColorAt(cx: number, cy: number): { hex: string; rgb: string } | null {
  const ctx = ensurePickerCanvas();
  if (!ctx || !info) return null;
  const px = Math.max(0, Math.min(info.width - 1, Math.round(cx * scale)));
  const py = Math.max(0, Math.min(info.height - 1, Math.round(cy * scale)));
  try {
    const d = ctx.getImageData(px, py, 1, 1).data;
    const hex = `#${[d[0], d[1], d[2]]
      .map((v) => v.toString(16).padStart(2, "0"))
      .join("")
      .toUpperCase()}`;
    return { hex, rgb: `rgb(${d[0]}, ${d[1]}, ${d[2]})` };
  } catch {
    return null;
  }
}

async function copyPickerColor(cx: number, cy: number): Promise<void> {
  const s = sampleColorAt(cx, cy);
  if (!s) {
    finish();
    return;
  }
  try {
    await navigator.clipboard.writeText(s.hex);
    toastMsg(`已复制 ${s.hex}`);
  } catch {
    toastMsg(`复制失败，颜色是 ${s.hex}`, true);
    return;
  }
  setTimeout(finish, 350);
}

function enterPicker(): void {
  if (!info) return;
  mask.style.background = "none";
  hint.style.display = "none";
  // 信息面板：色块 + HEX + RGB，贴着视口顶部居中
  pickerPanel = document.createElement("div");
  pickerPanel.style.cssText =
    "position:fixed;top:14px;left:50%;transform:translateX(-50%);display:flex;align-items:center;gap:12px;" +
    "background:rgba(17,24,39,0.9);color:#fff;font:13px/1.5 Consolas,monospace;padding:8px 14px;border-radius:10px;" +
    "border:1px solid #3b4559;z-index:50;pointer-events:none;white-space:nowrap;";
  pickerSwatch = document.createElement("div");
  pickerSwatch.style.cssText = "width:42px;height:42px;border-radius:6px;border:2px solid #fff;background:#000;";
  pickerText = document.createElement("div");
  pickerText.innerHTML = "移动鼠标取色 · 左键点击 <b>复制 HEX</b> · Esc / 右键 取消";
  pickerPanel.appendChild(pickerSwatch);
  pickerPanel.appendChild(pickerText);
  app.appendChild(pickerPanel);
}

function onPickerMove(e: MouseEvent): void {
  drawLens(e.clientX, e.clientY);
  const s = sampleColorAt(e.clientX, e.clientY);
  if (!s) return;
  lensHex.textContent = s.hex;
  if (pickerSwatch) pickerSwatch.style.background = s.hex;
  if (pickerText) pickerText.innerHTML = `<b style="font-size:16px">${s.hex}</b> · ${s.rgb} · 左键点击复制`;
}

// ── 标尺 ──

let rulerStart: { x: number; y: number } | null = null;
let rulerCur: { x: number; y: number } | null = null;
let rulerDragging = false;

function drawRulers(): void {
  if (!info) return;
  const ctx = anno.getContext("2d");
  if (!ctx) return;
  const W = anno.width;
  const H = anno.height;
  ctx.clearRect(0, 0, W, H);
  const dpr = window.devicePixelRatio || 1;
  // 顶部横尺 + 左侧竖尺：每 10 CSS px 短刻度、50 中刻度、100 长刻度带数字（数字=物理像素）
  const drawAxis = (horizontal: boolean) => {
    const lenCss = horizontal ? window.innerWidth : window.innerHeight;
    ctx.fillStyle = "rgba(17,24,39,0.86)";
    const band = Math.round(22 * dpr);
    if (horizontal) ctx.fillRect(0, 0, W, band);
    else ctx.fillRect(0, 0, band, H);
    ctx.strokeStyle = "rgba(255,255,255,0.85)";
    ctx.fillStyle = "rgba(255,255,255,0.9)";
    ctx.font = `${Math.round(10 * dpr)}px Consolas, monospace`;
    ctx.textBaseline = "middle";
    ctx.lineWidth = Math.max(1, Math.round(dpr));
    for (let css = 0; css <= lenCss; css += 10) {
      const phys = css * scale;
      const major = css % 100 === 0;
      const mid = css % 50 === 0;
      const tickCss = major ? 16 : mid ? 10 : 5;
      const tickPhys = tickCss * dpr;
      ctx.beginPath();
      if (horizontal) {
        ctx.moveTo(phys, 0);
        ctx.lineTo(phys, tickPhys);
      } else {
        ctx.moveTo(0, phys);
        ctx.lineTo(tickPhys, phys);
      }
      ctx.stroke();
      if (major && css > 0) {
        const label = String(Math.round(phys));
        if (horizontal) ctx.fillText(label, phys + 3 * dpr, 9 * dpr);
        else {
          ctx.save();
          ctx.translate(9 * dpr, phys + 3 * dpr);
          ctx.rotate(Math.PI / 2);
          ctx.fillText(label, 0, 0);
          ctx.restore();
        }
      }
    }
    // 0 起点小三角
    ctx.fillStyle = "#2f88ff";
    if (horizontal) ctx.fillRect(0, 0, Math.round(4 * dpr), band);
    else ctx.fillRect(0, 0, band, Math.round(4 * dpr));
  };
  drawAxis(true);
  drawAxis(false);
  // 测量线
  if (rulerStart && rulerCur) {
    const x1 = rulerStart.x * scale;
    const y1 = rulerStart.y * scale;
    const x2 = rulerCur.x * scale;
    const y2 = rulerCur.y * scale;
    ctx.strokeStyle = "#2f88ff";
    ctx.lineWidth = Math.max(2, Math.round(1.5 * dpr));
    ctx.setLineDash([Math.round(6 * dpr), Math.round(4 * dpr)]);
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
    ctx.setLineDash([]);
    // 端点小方块
    for (const [px, py] of [
      [x1, y1],
      [x2, y2],
    ]) {
      ctx.fillStyle = "#2f88ff";
      ctx.fillRect(px - 4 * dpr, py - 4 * dpr, 8 * dpr, 8 * dpr);
      ctx.strokeStyle = "#fff";
      ctx.strokeRect(px - 4 * dpr, py - 4 * dpr, 8 * dpr, 8 * dpr);
    }
    const dx = Math.abs(Math.round(x2 - x1));
    const dy = Math.abs(Math.round(y2 - y1));
    const dist = Math.round(Math.hypot(dx, dy));
    const label = `${dx} × ${dy} px · 直线 ${dist} px`;
    ctx.font = `bold ${Math.round(13 * dpr)}px Consolas, monospace`;
    const tw = ctx.measureText(label).width;
    const lx = Math.min(W - tw - 16 * dpr, Math.max(8 * dpr, (x1 + x2) / 2 - tw / 2));
    const ly = Math.min(H - 34 * dpr, Math.max(30 * dpr, (y1 + y2) / 2 - 30 * dpr));
    ctx.fillStyle = "rgba(17,24,39,0.92)";
    ctx.fillRect(lx - 8 * dpr, ly - 11 * dpr, tw + 16 * dpr, 24 * dpr);
    ctx.fillStyle = "#fff";
    ctx.textBaseline = "middle";
    ctx.fillText(label, lx, ly + 1 * dpr);
  }
}

function enterRuler(): void {
  if (!info) return;
  mask.style.background = "rgba(0,0,0,0.16)";
  hint.style.display = "none";
  anno.width = info.width;
  anno.height = info.height;
  anno.style.display = "block";
  anno.style.left = "0px";
  anno.style.top = "0px";
  anno.style.width = "100vw";
  anno.style.height = "100vh";
  drawRulers();
  toastMsg(
    `屏幕标尺：左键拖拽量两点距离（物理像素 ${info.width}×${info.height}）· 单击 / Esc 取消`,
    true,
  );
  setTimeout(() => {
    toast.style.display = "none";
  }, 2600);
}

function onRulerDown(e: MouseEvent): void {
  if (e.button === 2) {
    finish();
    return;
  }
  if (e.button !== 0) return;
  rulerDragging = true;
  rulerStart = { x: e.clientX, y: e.clientY };
  rulerCur = { x: e.clientX, y: e.clientY };
  drawRulers();
}

function onRulerMove(e: MouseEvent): void {
  if (!rulerDragging || !rulerStart) return;
  rulerCur = { x: e.clientX, y: e.clientY };
  drawRulers();
}

function onRulerUp(e: MouseEvent): void {
  if (!rulerDragging || !rulerStart) return;
  rulerDragging = false;
  const dx = Math.abs(e.clientX - rulerStart.x);
  const dy = Math.abs(e.clientY - rulerStart.y);
  if (dx < 3 && dy < 3) {
    // 单击不拖 = 退出（与 ShareX Ruler 单击关闭一致）
    finish();
    return;
  }
  rulerCur = { x: e.clientX, y: e.clientY };
  drawRulers();
}

// ───────────────────────── 拖选 ─────────────────────────

function drawSelection(x: number, y: number, w: number, h: number): void {
  sel.style.display = "block";
  sel.style.left = `${x}px`;
  sel.style.top = `${y}px`;
  sel.style.width = `${w}px`;
  sel.style.height = `${h}px`;
  drawSizeLabel(x, y, w, h);
}

/** 尺寸徽标：贴在选区上沿，太靠顶则翻到选区内侧 */
function drawSizeLabel(x: number, y: number, w: number, h: number): void {
  sizeLabel.style.display = "block";
  sizeLabel.textContent = `${Math.round(w * scale)} × ${Math.round(h * scale)}`;
  const labelY = y - 26 < 0 ? y + 4 : y - 26;
  sizeLabel.style.left = `${x}px`;
  sizeLabel.style.top = `${labelY}px`;
}

// ───────────────────────── 放大镜（8x 逐像素 + 取色） ─────────────────────────

const LENS_CSS = 144;
const LENS_ZOOM = 8;

function drawLens(cx: number, cy: number): void {
  const dpr = window.devicePixelRatio || 1;
  const backing = Math.round(LENS_CSS * dpr);
  if (lens.width !== backing) {
    lens.width = backing;
    lens.height = backing;
  }
  const ctx = lens.getContext("2d");
  if (!ctx) return;
  ctx.imageSmoothingEnabled = false;
  // 1 物理像素 = LENS_ZOOM 个 CSS 像素 → 源窗口按 backing 反推
  const win = Math.max(2, Math.round(backing / (LENS_ZOOM * dpr)));
  const px = cx * scale;
  const py = cy * scale;
  const sx = Math.max(0, Math.min(shot.naturalWidth - win, Math.round(px - win / 2)));
  const sy = Math.max(0, Math.min(shot.naturalHeight - win, Math.round(py - win / 2)));
  ctx.clearRect(0, 0, backing, backing);
  ctx.drawImage(shot, sx, sy, win, win, 0, 0, backing, backing);
  const cell = backing / win; // 单个物理像素占的 backing 像素
  const half = backing / 2;
  let hex = "#------";
  try {
    const d = ctx.getImageData(Math.round(half), Math.round(half), 1, 1).data;
    hex = `#${[d[0], d[1], d[2]].map((v) => v.toString(16).padStart(2, "0")).join("").toUpperCase()}`;
  } catch {
    // 读像素失败就只当纯放大镜
  }
  // 中心像素红框高亮
  ctx.strokeStyle = "#ff4646";
  ctx.lineWidth = Math.max(1, Math.round(dpr));
  ctx.strokeRect(half - cell / 2, half - cell / 2, cell, cell);
  lensHex.textContent = hex;
  // 贴着光标，出屏时翻到另一侧
  const off = 18;
  let lx = cx + off;
  let ly = cy + off;
  if (lx + LENS_CSS > window.innerWidth - 4) lx = cx - LENS_CSS - off;
  if (ly + LENS_CSS + 26 > window.innerHeight - 4) ly = cy - LENS_CSS - 26 - off;
  lensWrap.style.left = `${lx}px`;
  lensWrap.style.top = `${ly}px`;
}

function hideAimAids(): void {
  lensWrap.style.display = "none";
  gx.style.display = "none";
  gy.style.display = "none";
}

window.addEventListener("contextmenu", (e) => e.preventDefault());

/** 标注中点选区外 = 推倒重来 */
function resetToSelect(): void {
  anno.style.display = "none";
  bar.style.display = "none";
  textInput.style.display = "none";
  textPhys = null;
  drawing = false;
  rect = null;
}

app.addEventListener("mousedown", (e) => {
  if (isPickerMode()) {
    if (e.button === 2) {
      finish();
      return;
    }
    if (e.button === 0) {
      void copyPickerColor(e.clientX, e.clientY);
    }
    return;
  }
  if (isRulerMode()) {
    onRulerDown(e);
    return;
  }
  if (busy) return;
  const target = e.target instanceof Element ? e.target : null;
  if (target?.closest("#bar, #textinput, #anno")) return;
  if (isAnnotating()) {
    // 标注中选区外左键 = 重新框选；右键不作为（Esc 是退路）
    if (e.button !== 0) return;
    resetToSelect();
  } else if (e.button === 2) {
    // 框选前右键 = 取消（此时工具条未出，Esc/右键是唯一退路）
    finish();
    return;
  } else if (e.button !== 0) {
    return;
  }
  dragging = true;
  rect = null;
  bar.style.display = "none";
  anno.style.display = "none";
  hint.style.display = "none";
  // 整屏暗化交棒给 #sel 的巨型投影（选区内亮、外暗）
  mask.style.background = "none";
  gx.style.display = "block";
  gy.style.display = "block";
  lensWrap.style.display = "block";
  startX = e.clientX;
  startY = e.clientY;
  drawSelection(startX, startY, 0, 0);
  drawLens(e.clientX, e.clientY);
});

window.addEventListener("mousemove", (e) => {
  if (isPickerMode()) {
    onPickerMove(e);
    return;
  }
  if (isRulerMode()) {
    onRulerMove(e);
    return;
  }
  if (!dragging) return;
  const x = Math.min(startX, e.clientX);
  const y = Math.min(startY, e.clientY);
  const w = Math.abs(e.clientX - startX);
  const h = Math.abs(e.clientY - startY);
  rect = { x, y, w, h };
  drawSelection(x, y, w, h);
  gx.style.top = `${e.clientY}px`;
  gy.style.left = `${e.clientX}px`;
  drawLens(e.clientX, e.clientY);
});

window.addEventListener("mouseup", (e) => {
  if (isRulerMode()) {
    onRulerUp(e);
    return;
  }
  if (isPickerMode()) return;
  if (!dragging) return;
  dragging = false;
  hideAimAids();
  if (!rect || rect.w < 4 || rect.h < 4) {
    rect = null;
    sel.style.display = "none";
    sizeLabel.style.display = "none";
    // 没选成 → 回到整屏暗化的待选态
    mask.style.background = "rgba(0, 0, 0, 0.35)";
    hint.style.display = "block";
    return;
  }
  if (isScrollMode()) {
    void runScrollShot();
    return;
  }
  if (isRegionMode()) {
    void runRegionCommit();
    return;
  }
  enterAnnotate();
});

// ───────────────────────── 滚动截屏（?mode=scroll） ─────────────────────────

let scrollBusy = false;

async function runScrollShot(): Promise<void> {
  if (scrollBusy || !rect) return;
  scrollBusy = true;
  const selection = rect;
  busy = true;
  toastMsg("滚动截屏中…请在目标窗口保持内容区域可见", true);
  try {
    const pw = Math.round(selection.x * scale);
    const py = Math.round(selection.y * scale);
    const pwW = Math.round(selection.w * scale);
    const pwH = Math.round(selection.h * scale);
    const result = await invoke<{
      path: string;
      width: number;
      height: number;
      pages: number;
      duration_ms: number;
    }>("scrollshot_run", { x: pw, y: py, w: pwW, h: pwH });
    toastMsg(
      `滚动截屏完成：${result.pages} 屏拼接 · ${result.width}×${result.height}（${result.duration_ms}ms）`,
      true,
    );
    // 把成品路径交给主窗弹出预览（主窗可能还藏着，由 Rust 收尾时亮回）
    try {
      const { emit } = await import("@tauri-apps/api/event");
      await emit("scrollshot-done", result);
    } catch {
      // emit 失败不影响成品文件本身
    }
    setTimeout(() => finish(), 1200);
  } catch (err) {
    toastMsg("滚动截屏失败: " + String(err), true);
    scrollBusy = false;
    busy = false;
  }
}

// ───────────────────────── 区域重复截图的框选（?mode=region） ─────────────────────────

let regionBusy = false;

async function runRegionCommit(): Promise<void> {
  if (regionBusy || !rect) return;
  regionBusy = true;
  try {
    await invoke("repeat_shot_region_commit", {
      x: Math.round(rect.x * scale),
      y: Math.round(rect.y * scale),
      w: Math.round(rect.w * scale),
      h: Math.round(rect.h * scale),
      logicalW: Math.round(rect.w),
      logicalH: Math.round(rect.h),
    });
  } catch (err) {
    toastMsg("区域提交失败: " + String(err), true);
    regionBusy = false;
  }
}

// ───────────────────────── 标注模式 ─────────────────────────

function isAnnotating(): boolean {
  return anno.style.display === "block";
}

/** 选区确定：建标注画布（物理分辨率），底图裁剪画进去作为第 0 层 */
function enterAnnotate(): void {
  if (!rect || !info) return;
  const pw = Math.round(rect.w * scale);
  const ph = Math.round(rect.h * scale);
  anno.width = pw;
  anno.height = ph;
  anno.style.display = "block";
  anno.style.left = `${rect.x}px`;
  anno.style.top = `${rect.y}px`;
  anno.style.width = `${rect.w}px`;
  anno.style.height = `${rect.h}px`;
  const ctx = anno.getContext("2d");
  if (!ctx) return;
  ctx.drawImage(shot, rect.x * scale, rect.y * scale, pw, ph, 0, 0, pw, ph);
  // 马赛克的像素化源
  baseCanvas = document.createElement("canvas");
  baseCanvas.width = pw;
  baseCanvas.height = ph;
  baseCanvas.getContext("2d")?.drawImage(shot, rect.x * scale, rect.y * scale, pw, ph, 0, 0, pw, ph);
  undoStack.length = 0;
  redoStack.length = 0;
  snapImg.src = anno.toDataURL("image/png");
  updateUndoButtons();
  // 关键：#sel（选区外暗化 + 边框）保持显示 —— 标注画布的像素和底图一模一样，
  // 没有这层边界，用户根本看不出裁剪区在哪。尺寸徽标也留着。
  drawSizeLabel(rect.x, rect.y, rect.w, rect.h);
  bar.style.display = "flex";
  setTool(tool);
  moveBar();
}

function moveBar(): void {
  if (!rect) return;
  const barW = bar.offsetWidth || 420;
  const barH = bar.offsetHeight || 44;
  const by = rect.y + rect.h + 10;
  const finalY =
    by + barH <= window.innerHeight ? by : Math.max(4, rect.y + rect.h - barH - 10);
  const finalX = Math.max(4, Math.min(rect.x + rect.w - barW, window.innerWidth - barW - 4));
  bar.style.left = `${finalX}px`;
  bar.style.top = `${finalY}px`;
}

function setTool(next: Tool): void {
  tool = next;
  bar.querySelectorAll<HTMLButtonElement>("#tools button").forEach((b) => {
    b.classList.toggle("active", b.dataset.tool === tool);
  });
  anno.style.cursor = tool === "text" ? "text" : "crosshair";
}

function pushUndo(): void {
  if (!anno.getContext("2d")) return;
  const dataUrl = anno.toDataURL("image/png");
  undoStack.push(dataUrl);
  snapImg.src = dataUrl;
  if (undoStack.length > 20) undoStack.shift();
  redoStack.length = 0;
  updateUndoButtons();
}

function updateUndoButtons(): void {
  undoBtn.style.opacity = undoStack.length ? "1" : "0.4";
  redoBtn.style.opacity = redoStack.length ? "1" : "0.4";
}

function doUndo(): void {
  const prev = undoStack.pop();
  if (!prev) return;
  redoStack.push(anno.toDataURL("image/png"));
  restore(prev);
}

function doRedo(): void {
  const next = redoStack.pop();
  if (!next) return;
  undoStack.push(anno.toDataURL("image/png"));
  restore(next);
}

function restore(dataUrl: string): void {
  const ctx = anno.getContext("2d");
  if (!ctx) return;
  const img = new Image();
  img.onload = () => {
    ctx.clearRect(0, 0, anno.width, anno.height);
    ctx.drawImage(img, 0, 0);
  };
  img.src = dataUrl;
  updateUndoButtons();
}

// 事件坐标 → 物理画布坐标
function physPoint(e: MouseEvent): { x: number; y: number } {
  const r = anno.getBoundingClientRect();
    return {
    x: Math.round((e.clientX - r.left) * scale),
    y: Math.round((e.clientY - r.top) * scale),
  };
}

function applyStyle(ctx: CanvasRenderingContext2D): void {
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = lineWidth * scale;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
}

anno.addEventListener("mousedown", (e) => {
  // 标尺模式整屏压着 #anno：别让标注画布把测量拖拽当成画形状
  if (pixelMode() || busy || e.button !== 0) return;
  const p = physPoint(e);
  const ctx = anno.getContext("2d");
  if (!ctx) return;
  if (tool === "text") {
    // 拦掉 mousedown 的默认焦点转移：blur 会把刚开的新输入框当成"失焦"立刻关掉
    e.preventDefault();
    openTextInput(e.clientX, e.clientY, p);
    return;
  }
  drawing = true;
  drawStart = p;
  pushUndo();
  applyStyle(ctx);
  if (tool === "brush") {
    ctx.beginPath();
    ctx.moveTo(p.x, p.y);
  }
  if (tool === "mosaic") {
    mosaicAt(p);
  }
});

anno.addEventListener("mousemove", (e) => {
  if (!drawing) return;
  const p = physPoint(e);
  const ctx = anno.getContext("2d");
  if (!ctx) return;
  applyStyle(ctx);
  if (tool === "brush") {
    ctx.lineTo(p.x, p.y);
    ctx.stroke();
  } else if (tool === "mosaic") {
    mosaicAt(p);
  } else {
    // rect/ellipse/arrow：实时重绘预览（恢复到 pushUndo 的快照再画新形状）
    const ctx0 = anno.getContext("2d");
    if (!ctx0) return;
    const repaint = () => {
      const c = anno.getContext("2d");
      if (!c) return;
      c.clearRect(0, 0, anno.width, anno.height);
      c.drawImage(snapImg, 0, 0);
      drawShape(c, drawStart, p);
    };
    if (snapImg.complete && snapImg.naturalWidth > 0) repaint();
    else snapImg.onload = repaint;
  }
});

window.addEventListener("mouseup", () => {
  drawing = false;
});

function drawShape(ctx: CanvasRenderingContext2D, from: { x: number; y: number }, to: { x: number; y: number }): void {
  applyStyle(ctx);
  if (tool === "rect") {
    ctx.strokeRect(
      Math.min(from.x, to.x),
      Math.min(from.y, to.y),
      Math.abs(to.x - from.x),
      Math.abs(to.y - from.y),
    );
  } else if (tool === "ellipse") {
    ctx.beginPath();
    ctx.ellipse(
      (from.x + to.x) / 2,
      (from.y + to.y) / 2,
      Math.abs(to.x - from.x) / 2,
      Math.abs(to.y - from.y) / 2,
      0,
      0,
      Math.PI * 2,
    );
    ctx.stroke();
  } else if (tool === "arrow") {
    const head = 12 * scale;
    const angle = Math.atan2(to.y - from.y, to.x - from.x);
    ctx.beginPath();
    ctx.moveTo(from.x, from.y);
    ctx.lineTo(to.x, to.y);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(to.x, to.y);
    ctx.lineTo(to.x - head * Math.cos(angle - Math.PI / 7), to.y - head * Math.sin(angle - Math.PI / 7));
    ctx.lineTo(to.x - head * Math.cos(angle + Math.PI / 7), to.y - head * Math.sin(angle + Math.PI / 7));
    ctx.closePath();
    ctx.fill();
  }
}

/** 拖动刷马赛克：以 p 为中心的方块区域刷成像素化底图 */
function mosaicAt(p: { x: number; y: number }): void {
  const ctx = anno.getContext("2d");
  if (!ctx || !baseCanvas) return;
    const size = 24 * scale;
  const pixel = 8 * scale;
  const sx = Math.max(0, p.x - size / 2);
  const sy = Math.max(0, p.y - size / 2);
  const sw = Math.min(size, anno.width - sx);
  const sh = Math.min(size, anno.height - sy);
  if (sw <= 0 || sh <= 0) return;
  // 先像素化：小图再无平滑放大
  const small = document.createElement("canvas");
  small.width = Math.max(1, Math.round(sw / pixel));
  small.height = Math.max(1, Math.round(sh / pixel));
  const sctx = small.getContext("2d");
  if (!sctx) return;
  sctx.drawImage(baseCanvas, sx, sy, sw, sh, 0, 0, small.width, small.height);
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(small, 0, 0, small.width, small.height, sx, sy, sw, sh);
  ctx.imageSmoothingEnabled = true;
}

// ───────────────────────── 文字标注 ─────────────────────────

let textPhys: { x: number; y: number } | null = null;

function openTextInput(clientX: number, clientY: number, p: { x: number; y: number }): void {
  // 换位置输入时旧文字先落盘（组词中的半截拼音除外）
  if (textInput.value.trim() && !composing) commitText();
  textPhys = p;
  textInput.value = "";
  // 输入框所见即所得：字号/颜色与 commitText 画到画布上的一致
  textInput.style.font = `bold ${Math.round(16 * scale)}px system-ui, sans-serif`;
  textInput.style.color = color;
  textInput.style.display = "block";
  textInput.style.left = `${clientX}px`;
  textInput.style.top = `${clientY + 4}px`;
  textInput.focus();
}

function commitText(): void {
  const ctx = anno.getContext("2d");
  const value = textInput.value.trim();
  if (!ctx || !textPhys || !value) {
    textInput.style.display = "none";
    textPhys = null;
    return;
  }
  pushUndo();
  applyStyle(ctx);
  ctx.font = `bold ${Math.round(16 * scale)}px system-ui, sans-serif`;
  ctx.fillText(value, textPhys.x, textPhys.y + Math.round(14 * scale));
  textInput.value = "";
  textInput.style.display = "none";
  textPhys = null;
}

// 中文输入法组词期间 Enter 是"选字上屏"，不是确认；keyCode 229 是所有 IME 按键的统一占位码
let composing = false;
textInput.addEventListener("compositionstart", () => {
  composing = true;
});
textInput.addEventListener("compositionend", () => {
  composing = false;
});
textInput.addEventListener("keydown", (e) => {
  e.stopPropagation();
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === "Enter") commitText();
  if (e.key === "Escape") {
    textInput.style.display = "none";
    textPhys = null;
  }
});
textInput.addEventListener("blur", () => {
  // Chrome 在失焦时先发 blur 再补发 compositionend，此时 composing 仍为 true：
  // 组词中被点走 = 取消，绝不能把半截拼音画上画布。Firefox/Safari 则已先结束组词，
  // 值里是正式文本，照常提交。
  if (composing) {
    textInput.style.display = "none";
    textPhys = null;
    return;
  }
  commitText();
});

// ───────────────────────── 工具条 UI ─────────────────────────

bar.querySelectorAll<HTMLButtonElement>("#tools button").forEach((b) => {
  b.addEventListener("click", () => setTool((b.dataset.tool as Tool) ?? "rect"));
});
bar.querySelectorAll<HTMLButtonElement>("#colors button").forEach((b) => {
  b.addEventListener("click", () => {
    color = b.dataset.color ?? "#ff4646";
    bar.querySelectorAll("#colors button").forEach((x) => x.classList.remove("active"));
    b.classList.add("active");
  });
});
bar.querySelectorAll<HTMLButtonElement>("#widths button").forEach((b) => {
  b.addEventListener("click", () => {
    lineWidth = Number(b.dataset.width) || 4;
    bar.querySelectorAll("#widths button").forEach((x) => x.classList.remove("active"));
    b.classList.add("active");
  });
});
undoBtn.addEventListener("click", () => doUndo());
redoBtn.addEventListener("click", () => doRedo());
$("cancel").addEventListener("click", () => finish());

window.addEventListener("keydown", (e) => {
  if (busy) return;
  if (e.key === "Escape") {
    // 框选前/标注中 Esc 都整体取消（框选前工具条还没出，全靠 Esc/右键退）
    finish();
    return;
  }
  if (!isAnnotating()) return;
  if (e.key === "Enter") {
    void doCopy();
  } else if (e.key.toLowerCase() === "o" && !e.ctrlKey && !e.metaKey) {
    void doOcr();
  } else if (e.key.toLowerCase() === "p" && !e.ctrlKey && !e.metaKey) {
    void doPin();
  } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
    e.preventDefault();
    doUndo();
  } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y") {
    e.preventDefault();
    doRedo();
  } else if (!e.ctrlKey && !e.metaKey) {
    const map: Record<string, Tool> = {
      r: "rect",
      e: "ellipse",
      b: "brush",
      a: "arrow",
      t: "text",
      m: "mosaic",
    };
    const next = map[e.key.toLowerCase()];
    if (next) setTool(next);
  }
});

// ───────────────────────── 动作 ─────────────────────────

/** 成品 PNG：标注画布本身就是 裁剪+标注 的合成结果 */
function getBlob(): Promise<Blob> {
  return new Promise((resolve, reject) => {
    anno.toBlob((blob) => {
      if (blob && blob.size > 0) resolve(blob);
      else reject(new Error("合成成品图失败"));
    }, "image/png");
  });
}

function blobToDataURL(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("读取 blob 失败"));
    reader.readAsDataURL(blob);
  });
}

async function writeClipboardPng(blob: Blob): Promise<void> {
  // WebView2 写剪贴板要独占打开；系统里其它读剪贴板的进程（包括自己的
  // 剪贴板历史）偶尔占住那一瞬 → NotAllowedError/IO 失败。300ms 间隔重试
  // 两次基本吃掉所有碰撞窗口。
  for (let attempt = 1; ; attempt++) {
    try {
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      return;
    } catch (err) {
      if (attempt >= 3) throw err;
      console.warn(`[screenshot] 剪贴板写入第 ${attempt} 次失败，重试:`, err);
      await new Promise((r) => setTimeout(r, 300));
    }
  }
}

async function doCopy(): Promise<void> {
  if (busy || !isAnnotating()) return;
  busy = true;
  toastMsg("正在复制…", true);
  try {
    const blob = await getBlob();
    await writeClipboardPng(blob);
    toastMsg("已复制到剪贴板");
    setTimeout(finish, 500);
  } catch (err) {
    toastMsg("复制失败: " + String(err));
    busy = false;
  }
}

async function commitToTemp(): Promise<string> {
  const blob = await getBlob();
  const dataUrl = await blobToDataURL(blob);
  return invoke<string>("screenshot_commit", { dataUrl });
}

async function doSave(): Promise<void> {
  if (busy || !isAnnotating()) return;
  busy = true;
  try {
    const finalPath = await commitToTemp();
    const { save } = await import("@tauri-apps/plugin-dialog");
    const dest = await save({
      title: "保存截图",
      defaultPath: `zbt-screenshot-${new Date()
        .toISOString()
        .slice(0, 19)
        .replace(/[:T]/g, "")}.png`,
      filters: [{ name: "PNG", extensions: ["png"] }],
    });
    if (dest) {
      await invoke("screenshot_save", { cropPath: finalPath, dest });
      toastMsg("已保存");
      setTimeout(finish, 500);
      return;
    }
    busy = false;
  } catch (err) {
    toastMsg("保存失败: " + String(err));
    busy = false;
  }
}

async function doUpload(): Promise<void> {
  if (busy || !isAnnotating()) return;
  busy = true;
  toastMsg("正在上传图床…", true);
  try {
    const finalPath = await commitToTemp();
    const url = await invoke<string>("screenshot_upload", { path: finalPath });
    await navigator.clipboard.writeText(url);
    toastMsg("已上传，URL 在剪贴板:\n" + url);
    setTimeout(finish, 1200);
  } catch (err) {
    toastMsg("上传失败: " + String(err));
    busy = false;
  }
}

async function doPin(): Promise<void> {
  if (busy || !isAnnotating() || !rect || !info) return;
  busy = true;
  try {
    const path = await commitToTemp();
    // 钉图窗就落在框选区位置，按逻辑坐标开窗（窗口内 scale 由系统接管）
    await invoke("screenshot_pin", {
      path,
      x: rect.x,
      y: rect.y,
      w: rect.w,
      h: rect.h,
    });
    finish();
  } catch (err) {
    toastMsg("钉图失败: " + String(err));
    busy = false;
  }
}

$("copy").addEventListener("click", () => void doCopy());
$("save").addEventListener("click", () => void doSave());
$("upload").addEventListener("click", () => void doUpload());
$("ocr").addEventListener("click", () => void doOcr());
$("pin").addEventListener("click", () => void doPin());

/** 选区取字（Umi-OCR「截图取字」）：识别成品图 → 文本进剪贴板。 */
async function doOcr(): Promise<void> {
  if (busy || !isAnnotating()) return;
  busy = true;
  toastMsg("正在识别文字…", true);
  try {
    const dataUrl = await new Promise<string>((resolve, reject) => {
      anno.toBlob(
        (blob) => {
          if (!blob) return reject(new Error("合成成品图失败"));
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result));
          reader.onerror = () => reject(new Error("读取 blob 失败"));
          reader.readAsDataURL(blob);
        },
        "image/png",
      );
    });
    const res = await invoke<{ text: string; confidence: number; duration_ms: number }>(
      "screenshot_ocr",
      { dataUrl, language: "auto" },
    );
    const text = (res.text || "").trim();
    if (!text) {
      toastMsg("没有识别到文字");
      busy = false;
      return;
    }
    await navigator.clipboard.writeText(text);
    toastMsg(`已识别 ${text.length} 字并复制到剪贴板（${res.duration_ms}ms）`);
    setTimeout(finish, 900);
  } catch (err) {
    toastMsg("取字失败: " + String(err));
    busy = false;
  }
}

// ───────────────────────── 启动 ─────────────────────────

function demoImage(): string {
  const canvas = document.createElement("canvas");
  canvas.width = 1920;
  canvas.height = 1080;
  const ctx = canvas.getContext("2d");
  if (!ctx) return "";
  const grad = ctx.createLinearGradient(0, 0, 1920, 1080);
  grad.addColorStop(0, "#1e3a5f");
  grad.addColorStop(0.5, "#2d4a6e");
  grad.addColorStop(1, "#4a2d5f");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 1920, 1080);
  ctx.strokeStyle = "rgba(255,255,255,0.08)";
  ctx.lineWidth = 1;
  for (let x = 0; x <= 1920; x += 60) {
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, 1080);
    ctx.stroke();
  }
  for (let y = 0; y <= 1080; y += 60) {
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(1920, y);
    ctx.stroke();
  }
  ctx.fillStyle = "rgba(255,255,255,0.55)";
  ctx.font = "bold 42px system-ui, sans-serif";
  ctx.fillText("DEMO — 模拟屏幕底图", 120, 160);
  ctx.font = "24px system-ui, sans-serif";
  ctx.fillText(
    "拖选后进入标注模式：矩形/椭圆/画笔/箭头/文字/马赛克 + 撤销重做 + 复制/保存/上传",
    120,
    210,
  );
  return canvas.toDataURL("image/png");
}

async function boot(): Promise<void> {
  if (isDemo()) {
    info = { path: "", width: 1920, height: 1080, scale: 1, dataUrl: "" };
    scale = 1;
    shot.src = demoImage();
    return;
  }
  try {
    info = await invoke<ShotInfo>(
      pixelMode()
        ? "pixel_tools_info"
        : isRegionMode()
          ? "repeat_shot_pick_info"
          : isScrollMode()
            ? "scrollshot_info"
            : "screenshot_info",
    );
    if (isScrollMode()) {
      hint.textContent = "拖选要滚动截取的区域 · 松开即开始自动滚动 · Esc / 右键 取消";
    }
    if (isRegionMode()) {
      hint.textContent = "拖选要定时重复截取的区域 · 松开即确认 · Esc / 右键 取消";
    }
    shot.src = info.dataUrl;
    await new Promise<void>((resolve) => {
      if (shot.complete) return resolve();
      shot.addEventListener("load", () => resolve());
      shot.addEventListener("error", () => resolve());
    });
    // scale 二次自标定：PNG 物理宽 / 视口逻辑宽。后端已自算一遍，这里用
    // 真实显示宽再校一次 —— 整条裁剪/标注链都乘这个值，宁可多一道保险。
    const logicalW = document.documentElement.clientWidth;
    if (shot.naturalWidth > 0 && logicalW > 0) {
      scale = shot.naturalWidth / logicalW;
    }
    if (isPickerMode()) {
      enterPicker();
      return;
    }
    if (isRulerMode()) {
      enterRuler();
      return;
    }
  } catch {
    finish();
  }
}

void boot();
