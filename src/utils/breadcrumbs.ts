/**
 * 路径栏面包屑的拆段逻辑（Unix "/a/b" 与 Windows "C:\a\b" 统一口径）。
 *
 * 之前 Omnibar 只按 "/" 拆——在 Windows 上整条反斜杠路径被当成一个巨型段名。
 * 抽成纯函数独立可测（含盘符、正反斜杠混写、尾部斜杠、根路径）。
 */
export interface Breadcrumb {
  /** 显示名（盘符段为 "C:"） */
  name: string;
  /** 点它要导航到的路径（盘符段为 "C:\"） */
  path: string;
}

export interface BreadcrumbModel {
  /** 路径分隔符（Windows 用 \，Unix 用 /） */
  sep: string;
  /** 第一段（根）是否就是盘符（Windows）—— 根段单独渲染成一个可点按钮 */
  rootDrive: string | null;
  /** 根之后的逐级段（不含根） */
  crumbs: Breadcrumb[];
}

export function buildBreadcrumbs(currentPath: string): BreadcrumbModel {
  const p = currentPath || "";
  const isWinAbs = /^[A-Za-z]:[\\/]/.test(p);
  const parts = p.split(/[\\/]/).filter(Boolean);
  if (isWinAbs && parts.length > 0 && /^[A-Za-z]:$/.test(parts[0])) {
    const drive = parts[0];
    const crumbs: Breadcrumb[] = [];
    for (let i = 1; i < parts.length; i++) {
      crumbs.push({
        name: parts[i],
        path: `${drive}\\${parts.slice(1, i + 1).join("\\")}`,
      });
    }
    return { sep: "\\", rootDrive: drive, crumbs };
  }
  const crumbs: Breadcrumb[] = [];
  for (let i = 0; i < parts.length; i++) {
    crumbs.push({
      name: parts[i],
      path: `/${parts.slice(0, i + 1).join("/")}`,
    });
  }
  return { sep: "/", rootDrive: null, crumbs };
}
