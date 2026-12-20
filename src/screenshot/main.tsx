// 全屏截图遮罩层：拖选 → 工具条（复制/保存/传图床）→ 收尾关窗。
// 独立入口（screenshot.html），不加载主 SPA —— 这个窗口要在 300ms 内可见，
// antd 那一坨一概不进这个包。坐标口径：选区是**逻辑坐标**（CSS 像素），
// 交给 Rust 裁剪前乘 scale 转物理坐标。
import { invoke } from "@tauri-apps/api/core";
import { convertFileSrc } from "@tauri-apps/api/core";

interface ShotInfo {
  path: string;
  width: number;
  height: number;
  scale: number;
}

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`缺元素 #${id}`);
  return el as T;
};

const app = $("app");
const shot = $<HTMLImageElement>("shot");
const sel = $("sel");
const sizeLabel = $("size");
const bar = $("bar");
const toast = $("toast");

let info: ShotInfo | null = null;
let startX = 0;
let startY = 0;
let rect: { x: number; y: number; w: number; h: number } | null = null;
let dragging = false;
let busy = false;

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
  void invoke("screenshot_finish");
}

function drawSelection(
  x: number,
  y: number,
  w: number,
  h: number,
): void {
  sel.style.display = "block";
  sel.style.left = `${x}px`;
  sel.style.top = `${y}px`;
  sel.style.width = `${w}px`;
  sel.style.height = `${h}px`;
  sizeLabel.style.display = "block";
  sizeLabel.textContent = `${Math.round(w * (info ? info.scale : 1))} × ${Math.round(h * (info ? info.scale : 1))}`;
  // 尺寸牌贴在选区上方，出屏就挪到选区内
  const labelY = y - 26 < 0 ? y + 4 : y - 26;
  sizeLabel.style.left = `${x}px`;
  sizeLabel.style.top = `${labelY}px`;
}

function moveBar(): void {
  if (!rect) return;
  const barH = bar.offsetHeight || 46;
  const barW = bar.offsetWidth || 260;
  // 工具条贴选区下方；贴不下放选区内；再不行贴屏幕右下
  let bx = rect.x + rect.w - barW;
  const by = rect.y + rect.h + 10;
  if (by + barH > window.innerHeight) bx = rect.x + rect.w - barW;
  const byInside = rect.y + rect.h - barH - 10;
  const finalY = by + barH <= window.innerHeight ? by : Math.max(0, byInside);
  const finalX = Math.max(4, Math.min(bx, window.innerWidth - barW - 4));
  bar.style.left = `${finalX}px`;
  bar.style.top = `${finalY}px`;
}

app.addEventListener("mousedown", (e) => {
  if (busy) return;
  if (e.button !== 0) return;
  // 已有选区时再按一次：重新开始拖选（工具条外区域）
  if (!bar.contains(e.target as Node)) {
    dragging = true;
    rect = null;
    bar.style.display = "none";
    startX = e.clientX;
    startY = e.clientY;
    drawSelection(startX, startY, 0, 0);
  }
});

window.addEventListener("mousemove", (e) => {
  if (!dragging) return;
  const x = Math.min(startX, e.clientX);
  const y = Math.min(startY, e.clientY);
  const w = Math.abs(e.clientX - startX);
  const h = Math.abs(e.clientY - startY);
  rect = { x, y, w, h };
  drawSelection(x, y, w, h);
});

window.addEventListener("mouseup", () => {
  if (!dragging) return;
  dragging = false;
  if (!rect || rect.w < 4 || rect.h < 4) {
    // 太小视为误触，清掉
    rect = null;
    sel.style.display = "none";
    sizeLabel.style.display = "none";
    bar.style.display = "none";
    return;
  }
  bar.style.display = "flex";
  moveBar();
});

window.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    finish();
  } else if (e.key === "Enter" && rect && !busy) {
    void doCopy();
  }
});

// 把选区从逻辑坐标换算到物理坐标
function physicalRect(): { x: number; y: number; w: number; h: number } | null {
  if (!rect || !info) return null;
  const scale = info.scale;
  return {
    x: Math.round(rect.x * scale),
    y: Math.round(rect.y * scale),
    w: Math.round(rect.w * scale),
    h: Math.round(rect.h * scale),
  };
}

function cropToTemp(): Promise<string> {
  const p = physicalRect();
  if (!p || !info) return Promise.reject(new Error("还没有选区"));
  return invoke<string>("screenshot_crop", {
    src: info.path,
    x: p.x,
    y: p.y,
    w: p.w,
    h: p.h,
  });
}

async function doCopy(): Promise<void> {
  if (!rect || !info || busy) return;
  busy = true;
  toastMsg("正在复制…", true);
  try {
    const cropPath = await cropToTemp();
    // web clipboard：fetch asset → canvas → PNG blob（WebView2 是 Chromium，直写可用）
    const blob = await fetch(convertFileSrc(cropPath)).then((r) => r.blob());
    const bitmap = await createImageBitmap(blob);
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    canvas.getContext("2d")?.drawImage(bitmap, 0, 0);
    const png = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, "image/png"),
    );
    if (!png) throw new Error("转 PNG 失败");
    await navigator.clipboard.write([
      new ClipboardItem({ "image/png": png }),
    ]);
    toastMsg("已复制到剪贴板");
    setTimeout(finish, 500);
  } catch (err) {
    toastMsg("复制失败: " + String(err));
    busy = false;
  }
}

async function doSave(): Promise<void> {
  if (!rect || busy) return;
  busy = true;
  try {
    const cropPath = await cropToTemp();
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
      await invoke("screenshot_save", { cropPath, dest });
      toastMsg("已保存");
      setTimeout(finish, 500);
      return;
    }
    busy = false;
    toastMsg("已取消保存");
  } catch (err) {
    toastMsg("保存失败: " + String(err));
    busy = false;
  }
}

async function doUpload(): Promise<void> {
  if (!rect || busy) return;
  busy = true;
  toastMsg("正在上传图床…", true);
  try {
    const cropPath = await cropToTemp();
    const url = await invoke<string>("screenshot_upload", { path: cropPath });
    await navigator.clipboard.writeText(url);
    toastMsg("已上传，URL 在剪贴板:\n" + url);
    setTimeout(finish, 1200);
  } catch (err) {
    toastMsg("上传失败: " + String(err));
    busy = false;
  }
}

$("copy").addEventListener("click", () => void doCopy());
$("save").addEventListener("click", () => void doSave());
$("upload").addEventListener("click", () => void doUpload());
$("cancel").addEventListener("click", () => finish());

// 底图加载完成才显示（避免白屏闪烁）；信息取不到就说明会话已失效，直接退场
async function boot(): Promise<void> {
  try {
    info = await invoke<ShotInfo>("screenshot_info");
    shot.src = convertFileSrc(info.path);
    await new Promise<void>((resolve) => {
      if (shot.complete) return resolve();
      shot.addEventListener("load", () => resolve());
      shot.addEventListener("error", () => resolve());
    });
  } catch {
    finish();
  }
}

void boot();
