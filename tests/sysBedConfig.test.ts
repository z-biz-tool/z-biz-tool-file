/**
 * 图床配置页的纯逻辑（src/apps/sys/lib/bedConfig.ts）与 osLabel 去重。
 *
 * 图床页此前只有「空表单 + 一个保存按钮」：读配置失败被 catch 吞成默认值，
 * sm.ms 缺 Token 时保存按钮仍可点、点完才由后端抛错，未保存的改动没有任何提示。
 * 现在读侧失败不伪装默认值、必填在保存前就能说清、脏检查按归一化比较 ——
 * 这些判据全在纯函数里，直接单测。
 */
import { describe, expect, it } from "vitest";
import {
  BED_DEFAULTS,
  bedDirtyLines,
  bedMissingField,
  bedProviderOf,
  normalizeBedConfig,
  sameBedConfig,
  type BedConfig,
} from "../src/apps/sys/lib/bedConfig";
import { osLabel } from "../src/apps/sys/lib/format";

const cfg = (over: Partial<BedConfig> = {}): BedConfig => ({ ...BED_DEFAULTS, ...over });

describe("bedMissingField：保存前就能说清缺什么（与后端 validate 同口径）", () => {
  it("sm.ms 默认配置缺 Token；填上即可", () => {
    expect(bedMissingField(cfg())).toContain("API Token");
    expect(bedMissingField(cfg({ smms_token: "  tok  " }))).toBeNull();
  });

  it("GitHub 要 Token + owner/repo 且仓库格式要带斜杠", () => {
    expect(bedMissingField(cfg({ provider: "github" }))).toContain("Token");
    expect(bedMissingField(cfg({ provider: "github", github_token: "ghp_x" }))).toContain("仓库");
    expect(
      bedMissingField(cfg({ provider: "github", github_token: "ghp_x", github_repo: "justname" }))
    ).toContain("owner/repo");
    expect(
      bedMissingField(cfg({ provider: "github", github_token: "ghp_x", github_repo: "me/pics" }))
    ).toBeNull();
  });

  it("自定义要上传地址，且必须是 http(s)", () => {
    expect(bedMissingField(cfg({ provider: "custom" }))).toContain("上传地址");
    expect(bedMissingField(cfg({ provider: "custom", custom_url: "ftp://x/y" }))).toContain("http");
    expect(bedMissingField(cfg({ provider: "custom", custom_url: "https://h/u" }))).toBeNull();
  });

  it("不认识的 provider 回落 sm.ms（不让表单落到空白）", () => {
    expect(bedProviderOf("nope")).toBe("smms");
    expect(bedProviderOf("github")).toBe("github");
    expect(bedMissingField(cfg({ provider: "nope" }))).toContain("API Token");
  });
});

describe("normalizeBedConfig / sameBedConfig：只差首尾空白不算改动", () => {
  it("去首尾空白、空分支/字段回落默认值", () => {
    const n = normalizeBedConfig(
      cfg({ github_branch: "  ", custom_field: "", custom_url_field: " ", github_repo: " a/b " })
    );
    expect(n.github_branch).toBe("main");
    expect(n.custom_field).toBe("image");
    expect(n.custom_url_field).toBe("url");
    expect(n.github_repo).toBe("a/b");
  });

  it("同一份配置前后加空格不产生假脏", () => {
    expect(sameBedConfig(cfg({ smms_token: "tok" }), cfg({ smms_token: " tok  " }))).toBe(true);
    expect(sameBedConfig(cfg({ smms_token: "tok" }), cfg({ smms_token: "tok2" }))).toBe(false);
  });
});

describe("bedDirtyLines：未保存改动清单", () => {
  it("没有改动返回空数组", () => {
    expect(bedDirtyLines(cfg({ smms_token: "a" }), cfg({ smms_token: " a " }))).toEqual([]);
  });

  it("token 只报已改动，不回显值", () => {
    const lines = bedDirtyLines(cfg({ smms_token: "new-secret" }), cfg({ smms_token: "old" }));
    expect(lines).toHaveLength(1);
    expect(lines[0].label).toBe("sm.ms Token");
    expect(lines[0].hint).toBe("已改动");
    expect(JSON.stringify(lines)).not.toContain("new-secret");
  });

  it("切类型会列出类型变化", () => {
    const lines = bedDirtyLines(cfg({ provider: "custom" }), cfg());
    expect(lines[0].label).toBe("图床类型");
    expect(lines[0].hint).toContain("sm.ms");
    expect(lines[0].hint).toContain("自定义");
  });
});

describe("osLabel：Windows 上不再出现「Windows Windows 10 Home」", () => {
  it("版本串已带系统名时只留版本串", () => {
    expect(osLabel("Windows", "Windows 10 Home")).toBe("Windows 10 Home");
  });

  it("通用情况拼接；拿不到时如实返回 unknown 不猜", () => {
    expect(osLabel("Ubuntu", "24.04")).toBe("Ubuntu 24.04");
    expect(osLabel("unknown", "unknown")).toBe("unknown");
    expect(osLabel("macOS", "unknown")).toBe("macOS");
  });
});
