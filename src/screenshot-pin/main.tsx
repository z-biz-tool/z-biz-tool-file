/**
 * 截图钉图小窗（pin.html 独立入口，随窗口生灭）。
 *
 * screenshot_pin 命令建窗时把图片路径放进「label → path」待取表，
 * 这里用自己的 label 取回来、convertFileSrc 显示。交互全在窗口层面：
 * 整窗可拖（data-tauri-drag-region）、双击或 Esc 关闭、右键屏蔽菜单。
 */
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";

const win = getCurrentWindow();

invoke<string | null>("screenshot_pin_take", { label: win.label })
  .then((path) => {
    if (path) (document.getElementById("img") as HTMLImageElement).src = convertFileSrc(path);
    else void win.close();
  })
  .catch(() => void win.close());

window.addEventListener("dblclick", () => void win.close());
window.addEventListener("contextmenu", (e) => e.preventDefault());
window.addEventListener("keydown", (e) => {
  if (e.key === "Escape") void win.close();
});
