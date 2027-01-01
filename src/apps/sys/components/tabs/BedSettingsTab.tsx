// 图床配置 tab：PicGo 最小口径——sm.ms / GitHub / 自定义 multipart 端点。
// 截图（Ctrl+Shift+X）工具条的「传图床」走这里保存的配置，URL 自动进剪贴板。
// 表单的默认值 / 归一化 / 必填校验在 ../../lib/bedConfig.ts（与后端 validate() 同口径）。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Alert, App as AntdApp, Button, Form, Input, Radio, Space, Spin, theme } from "antd";
import { invoke } from "@tauri-apps/api/core";
import { CameraOutlined, SaveOutlined, UndoOutlined } from "@ant-design/icons";
import { errorText } from "@/utils/errorText";
import {
  BED_DEFAULTS,
  BED_PROVIDERS,
  bedDirtyLines,
  bedMissingField,
  bedProviderOf,
  normalizeBedConfig,
  sameBedConfig,
  type BedConfig,
} from "../../lib/bedConfig";

export function BedSettingsTab() {
  const { token } = theme.useToken();
  const { message: messageApi } = AntdApp.useApp();
  const [cfg, setCfg] = useState<BedConfig>(BED_DEFAULTS);
  const [saved, setSaved] = useState<BedConfig>(BED_DEFAULTS);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const mounted = useRef(true);

  const load = useCallback(() => {
    setLoadError(null);
    invoke<BedConfig>("screenshot_config_get")
      .then((loadedCfg) => {
        if (!mounted.current) return;
        const next = { ...BED_DEFAULTS, ...loadedCfg };
        setCfg(next);
        setSaved(next);
        setLoaded(true);
      })
      .catch((e) => {
        if (!mounted.current) return;
        // 读失败不能伪装成默认值：否则用户一保存就把磁盘上的配置盖掉了
        setLoadError(errorText(e));
      });
  }, []);

  // 组件卸载后不再回写状态；开头复位是为了 StrictMode 的「挂载→卸载→再挂载」
  useEffect(() => {
    mounted.current = true;
    load();
    return () => {
      mounted.current = false;
    };
  }, [load]);

  const patch = useCallback((partial: Partial<BedConfig>) => {
    setCfg((prev) => ({ ...prev, ...partial }));
    setSaveError(null);
  }, []);

  const provider = bedProviderOf(cfg.provider);
  const problem = useMemo(() => bedMissingField(cfg), [cfg]);
  const normalized = useMemo(() => normalizeBedConfig(cfg), [cfg]);
  const dirty = loaded && !sameBedConfig(cfg, saved);
  const savedProvider = bedProviderOf(saved.provider);
  const savedProblem = useMemo(() => bedMissingField(saved), [saved]);

  const save = useCallback(async () => {
    if (saving) return;
    if (!dirty) {
      messageApi.info("没有需要保存的改动");
      return;
    }
    if (problem) {
      messageApi.warning(problem);
      return;
    }
    setSaving(true);
    setSaveError(null);
    const next = normalized;
    try {
      await invoke("screenshot_config_save", { config: next });
      if (!mounted.current) return;
      setSaved(next);
      setCfg(next);
      messageApi.success(`图床配置已保存（${BED_PROVIDERS[bedProviderOf(next.provider)].label}）`);
    } catch (e) {
      if (!mounted.current) return;
      setSaveError(errorText(e));
    } finally {
      if (mounted.current) setSaving(false);
    }
  }, [dirty, messageApi, normalized, problem, saving]);

  const discard = useCallback(() => {
    setCfg(saved);
    setSaveError(null);
  }, [saved]);

  // Ctrl/⌘+S 保存：只在图床页挂载期间生效（tabItems 只渲染当前页）。
  // 用 ref 拿最新的 save，避免每次按键都重新挂监听。
  const saveRef = useRef(save);
  useEffect(() => {
    saveRef.current = save;
  }, [save]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
      if (event.key.toLowerCase() !== "s") return;
      event.preventDefault();
      void saveRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const startShot = useCallback(async () => {
    if (starting) return;
    setStarting(true);
    try {
      // 主窗保持可见（截图快捷键从主窗触发时截的就是这个窗口，用户想截的是这里）
      await invoke("screenshot_start");
    } catch (e) {
      messageApi.error(`启动截图失败：${errorText(e)}`);
    } finally {
      if (mounted.current) setStarting(false);
    }
  }, [messageApi, starting]);

  if (loadError) {
    return (
      <Alert
        type="error"
        showIcon
        title="读取图床配置失败"
        description={`${loadError}。表单没有加载 —— 不会拿默认值顶替，也不会把磁盘上的配置盖掉。`}
        action={
          <Button size="small" onClick={load}>
            重试
          </Button>
        }
        style={{ maxWidth: 720 }}
      />
    );
  }

  if (!loaded) {
    return (
      <div style={{ padding: "48px 0", display: "flex", justifyContent: "center", maxWidth: 720 }}>
        <Spin description="正在读取图床配置…">
          <div style={{ width: 240, height: 40 }} />
        </Spin>
      </div>
    );
  }

  const dirtyLines = bedDirtyLines(cfg, saved);

  // 生效状态按「已保存的那份」说：缺必填 / 已配置
  const statusLine = savedProblem
    ? `未配置：${savedProblem}`
    : `${BED_PROVIDERS[savedProvider].label} 已配置`;

  return (
    <div style={{ maxWidth: 720, display: "flex", flexDirection: "column", gap: 12 }}>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 10,
          flexWrap: "wrap",
          padding: "10px 12px",
          borderRadius: token.borderRadius,
          background: token.colorFillQuaternary,
          border: `1px solid ${token.colorBorderSecondary}`,
        }}
      >
        <span
          aria-hidden
          style={{
            width: 8,
            height: 8,
            borderRadius: "50%",
            background: dirty
              ? token.colorWarning
              : savedProblem
                ? token.colorWarning
                : token.colorSuccess,
            flexShrink: 0,
          }}
        />
        <span style={{ fontSize: 13, color: token.colorTextSecondary }}>
          {dirty ? "有未保存的改动" : savedProblem ? statusLine : `当前生效：${statusLine}`}
        </span>
        <span style={{ marginLeft: "auto", display: "flex", gap: 8, flexWrap: "wrap" }}>
          <Button
            size="small"
            icon={<CameraOutlined />}
            loading={starting}
            onClick={() => void startShot()}
          >
            立即截图
          </Button>
        </span>
      </div>

      <Form layout="vertical" onFinish={() => void save()} style={{ marginBottom: 0 }}>
        <Form.Item
          label="图床类型"
          style={{ marginBottom: 12 }}
          extra={
            <span style={{ fontSize: 12, color: token.colorTextTertiary }}>
              {BED_PROVIDERS[provider].summary}
            </span>
          }
        >
          <Radio.Group value={cfg.provider} onChange={(e) => patch({ provider: e.target.value })}>
            <Radio.Button value="smms">sm.ms</Radio.Button>
            <Radio.Button value="github">GitHub</Radio.Button>
            <Radio.Button value="custom">自定义</Radio.Button>
          </Radio.Group>
        </Form.Item>

        {provider === "smms" && (
          <Form.Item
            label="API Token"
            extra={
              <span style={{ fontSize: 12, color: token.colorTextTertiary }}>
                在 sm.ms 用户中心 → API 生成。必填 —— 未填时保存会被拦下
              </span>
            }
            style={{ marginBottom: 12 }}
          >
            <Input.Password
              aria-label="sm.ms API Token"
              autoComplete="off"
              spellCheck={false}
              value={cfg.smms_token}
              onChange={(e) => patch({ smms_token: e.target.value })}
              placeholder="粘贴 sm.ms 的 API Token"
            />
          </Form.Item>
        )}

        {provider === "github" && (
          <>
            <Form.Item
              label="Token"
              extra={
                <span style={{ fontSize: 12, color: token.colorTextTertiary }}>
                  需要 repo 权限：Settings → Developer settings → Personal access tokens
                </span>
              }
              style={{ marginBottom: 12 }}
            >
              <Input.Password
                aria-label="GitHub Token"
                autoComplete="off"
                spellCheck={false}
                value={cfg.github_token}
                onChange={(e) => patch({ github_token: e.target.value })}
                placeholder="ghp_… 或 ghs_…"
              />
            </Form.Item>
            <Form.Item label="仓库（owner/repo）" style={{ marginBottom: 12 }}>
              <Input
                aria-label="GitHub 仓库"
                autoComplete="off"
                spellCheck={false}
                value={cfg.github_repo}
                onChange={(e) => patch({ github_repo: e.target.value })}
                placeholder="your-name/pic-bed"
              />
            </Form.Item>
            <Space size={16} wrap style={{ display: "flex" }}>
              <Form.Item label="分支" style={{ minWidth: 140, marginBottom: 12 }}>
                <Input
                  aria-label="GitHub 分支"
                  value={cfg.github_branch}
                  onChange={(e) => patch({ github_branch: e.target.value })}
                  placeholder="main"
                />
              </Form.Item>
              <Form.Item
                label="目录"
                style={{ minWidth: 200, marginBottom: 12 }}
                extra={
                  <span style={{ fontSize: 12, color: token.colorTextTertiary }}>
                    留空表示传到仓库根目录
                  </span>
                }
              >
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

        {provider === "custom" && (
          <>
            <Form.Item
              label="上传地址（multipart POST）"
              extra={
                <span style={{ fontSize: 12, color: token.colorTextTertiary }}>
                  图片会作为表单字段名发到这个地址
                </span>
              }
              style={{ marginBottom: 12 }}
            >
              <Input
                aria-label="自定义上传地址"
                autoComplete="off"
                spellCheck={false}
                value={cfg.custom_url}
                onChange={(e) => patch({ custom_url: e.target.value })}
                placeholder="https://your-host/api/upload"
              />
            </Form.Item>
            <Space size={16} wrap style={{ display: "flex" }}>
              <Form.Item label="图片字段名" style={{ minWidth: 160, marginBottom: 12 }}>
                <Input
                  aria-label="图片字段名"
                  value={cfg.custom_field}
                  onChange={(e) => patch({ custom_field: e.target.value })}
                  placeholder="image"
                />
              </Form.Item>
              <Form.Item
                label="URL 字段名"
                style={{ minWidth: 160, marginBottom: 12 }}
                extra={
                  <span style={{ fontSize: 12, color: token.colorTextTertiary }}>
                    响应 JSON 里取 URL 的字段；找不到会整段找第一个 url 键
                  </span>
                }
              >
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
      </Form>

      {problem && dirty && (
        <Alert
          type="warning"
          showIcon
          title={problem}
          description="填写完整后才能保存；截图工具条的「传图床」只认已保存的配置。"
        />
      )}
      {saveError && (
        <Alert
          type="error"
          showIcon
          title="保存失败"
          description={`${saveError}。上面的改动还在，修好后重新保存即可。`}
        />
      )}
      {dirty && dirtyLines.length > 0 && (
        <div
          style={{
            fontSize: 12,
            color: token.colorTextTertiary,
            border: `1px dashed ${token.colorBorderSecondary}`,
            borderRadius: token.borderRadiusSM,
            padding: "6px 10px",
          }}
        >
          <span style={{ color: token.colorTextSecondary }}>未保存的改动：</span>
          {dirtyLines.map((line, i) => (
            <span key={line.label}>
              {i > 0 ? "、" : ""}
              {line.label} {line.hint}
            </span>
          ))}
        </div>
      )}

      <Space wrap>
        <Button
          aria-label="保存图床配置"
          type="primary"
          icon={<SaveOutlined />}
          loading={saving}
          disabled={problem !== null || !dirty}
          onClick={() => void save()}
        >
          保存配置
        </Button>
        {dirty && (
          <Button icon={<UndoOutlined />} disabled={saving} onClick={discard}>
            放弃改动
          </Button>
        )}
        <span style={{ fontSize: 12, color: token.colorTextTertiary, alignSelf: "center" }}>
          Ctrl+S 保存 · 全局快捷键 <code>Ctrl+Shift+X</code> 截图，拖选后点「传图床」即把 URL
          写进剪贴板
        </span>
      </Space>
    </div>
  );
}
