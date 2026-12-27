// 图床配置 tab：PicGo 最小口径——sm.ms / GitHub / 自定义 multipart 端点。
// 截图（Ctrl+Shift+X）工具条的「传图床」走这里保存的配置，URL 自动进剪贴板。
import { useCallback, useEffect, useState } from "react";
import { App as AntdApp, Button, Form, Input, Radio, Space, Typography } from "antd";
import { invoke } from "@tauri-apps/api/core";
import { SaveOutlined } from "@ant-design/icons";
import { errorText } from "@/utils/errorText";

interface BedConfig {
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

const DEFAULTS: BedConfig = {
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

export function BedSettingsTab() {
  const [cfg, setCfg] = useState<BedConfig>(DEFAULTS);
  const [saving, setSaving] = useState(false);
  const { message: messageApi } = AntdApp.useApp();

  useEffect(() => {
    invoke<BedConfig>("screenshot_config_get")
      .then((loaded) => setCfg({ ...DEFAULTS, ...loaded }))
      .catch(() => {
        // 没配置就用默认值，不打扰
      });
  }, []);

  const patch = useCallback(
    (partial: Partial<BedConfig>) => setCfg((prev) => ({ ...prev, ...partial })),
    [],
  );

  const save = useCallback(async () => {
    setSaving(true);
    try {
      await invoke("screenshot_config_save", { config: cfg });
      messageApi.success("图床配置已保存");
    } catch (e) {
      messageApi.error("保存失败：" + errorText(e));
    } finally {
      setSaving(false);
    }
  }, [cfg, messageApi]);

  return (
    <div style={{ maxWidth: 640 }}>
      <Typography.Paragraph type="secondary">
        全局快捷键 <Typography.Text code>Ctrl+Shift+X</Typography.Text> 截图，
        拖选后在工具条点「传图床」，可访问 URL 会自动写进剪贴板。
        配置保存于 <Typography.Text code>~/.z-biz-tool/screenshot/config.json</Typography.Text>。
      </Typography.Paragraph>

      <Form layout="vertical">
        <Form.Item label="图床类型">
          <Radio.Group
            value={cfg.provider}
            onChange={(e) => patch({ provider: e.target.value })}
          >
            <Radio.Button value="smms">sm.ms</Radio.Button>
            <Radio.Button value="github">GitHub</Radio.Button>
            <Radio.Button value="custom">自定义</Radio.Button>
          </Radio.Group>
        </Form.Item>

        {cfg.provider === "smms" && (
          <Form.Item label="API Token（sm.ms 用户中心 → API）">
            <Input.Password
              aria-label="sm.ms API Token"
              value={cfg.smms_token}
              onChange={(e) => patch({ smms_token: e.target.value })}
              placeholder="匿名也能传，配额小；填 Token 走 20MB/日"
            />
          </Form.Item>
        )}

        {cfg.provider === "github" && (
          <>
            <Form.Item label="Token（需要 repo 权限，Settings → Developer settings → Personal access tokens）">
              <Input.Password
                aria-label="GitHub Token"
                value={cfg.github_token}
                onChange={(e) => patch({ github_token: e.target.value })}
                placeholder="ghp_… 或 ghs_…"
              />
            </Form.Item>
            <Form.Item label="仓库（owner/repo）">
              <Input
                aria-label="GitHub 仓库"
                value={cfg.github_repo}
                onChange={(e) => patch({ github_repo: e.target.value })}
                placeholder="your-name/pic-bed"
              />
            </Form.Item>
            <Space size={16}>
              <Form.Item label="分支" style={{ minWidth: 140 }}>
                <Input
                  aria-label="GitHub 分支"
                  value={cfg.github_branch}
                  onChange={(e) => patch({ github_branch: e.target.value })}
                />
              </Form.Item>
              <Form.Item label="目录" style={{ minWidth: 200 }}>
                <Input
                  aria-label="GitHub 目录"
                  value={cfg.github_dir}
                  onChange={(e) => patch({ github_dir: e.target.value })}
                  placeholder="screenshots"
                />
              </Form.Item>
            </Space>
          </>
        )}

        {cfg.provider === "custom" && (
          <>
            <Form.Item label="上传地址（multipart POST）">
              <Input
                aria-label="自定义上传地址"
                value={cfg.custom_url}
                onChange={(e) => patch({ custom_url: e.target.value })}
                placeholder="https://your-host/api/upload"
              />
            </Form.Item>
            <Space size={16}>
              <Form.Item label="图片字段名" style={{ minWidth: 160 }}>
                <Input
                  aria-label="图片字段名"
                  value={cfg.custom_field}
                  onChange={(e) => patch({ custom_field: e.target.value })}
                  placeholder="image"
                />
              </Form.Item>
              <Form.Item label="URL 字段名" style={{ minWidth: 160 }}>
                <Input
                  aria-label="URL 字段名"
                  value={cfg.custom_url_field}
                  onChange={(e) => patch({ custom_url_field: e.target.value })}
                  placeholder="url"
                />
              </Form.Item>
            </Space>
          </>
        )}

        <Button
          aria-label="保存图床配置"
          type="primary"
          icon={<SaveOutlined />}
          loading={saving}
          onClick={() => void save()}
        >
          保存配置
        </Button>
      </Form>
    </div>
  );
}
