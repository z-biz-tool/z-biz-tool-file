/**
 * 图床配置的纯逻辑（无 React / 无 IPC）：默认值、归一化、必填校验。
 *
 * 与后端 `screenshot_app.rs` 的 `BedConfig::validate()` 同一口径 —— 保存前就能
 * 告诉用户缺什么，而不是点完保存才由 invoke 抛错。独立成文件是为了能单测
 * （见 tests/sysBedConfig.test.ts），组件与测试共用同一份判据。
 */

export interface BedConfig {
  provider: string;
  smms_token: string;
  github_token: string;
  github_repo: string;
  github_branch: string;
  github_dir: string;
  custom_url: string;
  custom_field: string;
  custom_url_field: string;
}

export type BedProvider = "smms" | "github" | "custom";

export const BED_DEFAULTS: BedConfig = {
  provider: "smms",
  smms_token: "",
  github_token: "",
  github_repo: "",
  github_branch: "main",
  github_dir: "screenshots",
  custom_url: "",
  custom_field: "image",
  custom_url_field: "url",
};

export const BED_PROVIDERS: Record<BedProvider, { label: string; summary: string }> = {
  smms: { label: "sm.ms", summary: "免费图床；上传需要 API Token（20MB/日）" },
  github: { label: "GitHub", summary: "传到仓库目录，用 Contents API 上传" },
  custom: { label: "自定义", summary: "向你的端点发 multipart POST，从响应里取 URL" },
};

/** 后端存了不认识的值时回落 sm.ms（与默认 provider 一致，不让表单落到空白） */
export function bedProviderOf(value: string): BedProvider {
  return value === "github" || value === "custom" ? value : "smms";
}

/** 规整成落盘形态：去首尾空白，空字段回落默认值（与后端上传时的取值口径一致） */
export function normalizeBedConfig(cfg: BedConfig): BedConfig {
  return {
    provider: bedProviderOf(cfg.provider),
    smms_token: cfg.smms_token.trim(),
    github_token: cfg.github_token.trim(),
    github_repo: cfg.github_repo.trim(),
    github_branch: cfg.github_branch.trim() || BED_DEFAULTS.github_branch,
    github_dir: cfg.github_dir.trim(),
    custom_url: cfg.custom_url.trim(),
    custom_field: cfg.custom_field.trim() || BED_DEFAULTS.custom_field,
    custom_url_field: cfg.custom_url_field.trim() || BED_DEFAULTS.custom_url_field,
  };
}

/** 当前图床类型缺什么：返回 null 表示可以保存 */
export function bedMissingField(cfg: BedConfig): string | null {
  const provider = bedProviderOf(cfg.provider);
  if (provider === "smms" && !cfg.smms_token.trim()) return "sm.ms 需要填写 API Token";
  if (provider === "github") {
    if (!cfg.github_token.trim()) return "GitHub 图床需要填写 Token";
    if (!cfg.github_repo.trim()) return "GitHub 图床需要填写仓库（owner/repo）";
    if (!/^[\w.-]+\/[\w.-]+$/.test(cfg.github_repo.trim())) return "仓库格式应为 owner/repo";
  }
  if (provider === "custom") {
    const url = cfg.custom_url.trim();
    if (!url) return "自定义图床需要填写上传地址";
    if (!/^https?:\/\//i.test(url)) return "上传地址需要以 http:// 或 https:// 开头";
  }
  return null;
}

/** 两份配置按归一化后比较：只差首尾空白不算改动 */
export function sameBedConfig(a: BedConfig, b: BedConfig): boolean {
  return JSON.stringify(normalizeBedConfig(a)) === JSON.stringify(normalizeBedConfig(b));
}

/** 哪些字段真的变了：给"未保存的改动"清单用；token 类只报"已改动"，不回显值 */
export function bedDirtyLines(cfg: BedConfig, saved: BedConfig): { label: string; hint: string }[] {
  if (sameBedConfig(cfg, saved)) return [];
  const a = normalizeBedConfig(cfg);
  const b = normalizeBedConfig(saved);
  const lines: { label: string; hint: string }[] = [];
  const changed = (key: keyof BedConfig) => a[key] !== b[key];
  if (changed("provider")) {
    lines.push({
      label: "图床类型",
      hint: `${BED_PROVIDERS[bedProviderOf(b.provider)].label} → ${BED_PROVIDERS[bedProviderOf(a.provider)].label}`,
    });
  }
  if (changed("smms_token")) lines.push({ label: "sm.ms Token", hint: "已改动" });
  if (changed("github_token")) lines.push({ label: "GitHub Token", hint: "已改动" });
  if (changed("github_repo")) lines.push({ label: "GitHub 仓库", hint: a.github_repo || "（空）" });
  if (changed("github_branch")) lines.push({ label: "GitHub 分支", hint: a.github_branch });
  if (changed("github_dir")) {
    lines.push({ label: "GitHub 目录", hint: a.github_dir || "（仓库根目录）" });
  }
  if (changed("custom_url")) lines.push({ label: "上传地址", hint: a.custom_url || "（空）" });
  if (changed("custom_field")) lines.push({ label: "图片字段名", hint: a.custom_field });
  if (changed("custom_url_field")) lines.push({ label: "URL 字段名", hint: a.custom_url_field });
  return lines;
}
