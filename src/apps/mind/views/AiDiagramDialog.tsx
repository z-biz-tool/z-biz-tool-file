/**
 * 「AI 生成图」对话框（工具栏入口）。
 *
 * 一句话 → 结构化图。落图、配额、画布锁、配置预检全在 services/ai.ts 的
 * runAiDiagram —— 这里只负责收集描述和转述结果，与 AiTopicDialog 同一条分工：
 * 再写一条自己的生成流程，锁和配额就会各说各话。
 *
 * 失败留在面板里（可照着改）而不是一条三秒就消失的 toast：
 * 「密钥失效」这类错误用户是要照着改的 —— 同一条理由见 AiTopicDialog。
 */
import { useEffect, useRef, useState } from "react";
import { Alert, App as AntdApp, Button, Input, Modal } from "antd";
import { runAiDiagram } from "../services/ai.ts";
import type { AiFailure } from "../services/aiFailure.ts";
import { useSettings } from "../stores/settingsStore.ts";
import { useUi } from "../stores/uiStore.ts";

interface AiDiagramDialogProps {
  open: boolean;
  onClose: () => void;
}

const EXAMPLES = [
  "一个网站登录流程：输入账号密码 → 前端校验 → 请求后端 → 验证通过进首页，失败提示错误",
  "一份产品发布会的时间线：宣布开场 → 产品演示 → 价格公布 → 媒体问答",
  "公司组织架构：总经理下设产品部、研发部、市场部，研发部下分前端组和后端组",
];

export function AiDiagramDialog({ open, onClose }: AiDiagramDialogProps) {
  // 提示走全站唯一的那条通道：App.useApp() 的实例跟着 ConfigProvider 的主题与 locale 走
  // （静态 message 走模块级默认配置，暗色下弹出来是白底黑字）。
  const { message } = AntdApp.useApp();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<AiFailure | null>(null);
  const quota = useSettings((s) => s.settings.quota);
  /**
   * 生成期间唯一能让人离开的出口。
   *
   * 后端超时是 300s（ai.ts），原来 busy 时 mask / keyboard / 取消全禁用 ⇒ 最长 5 分钟只能干等。
   * 现在「取消」是真的中止：abort 之后 services/ai.ts 立刻放行并丢弃迟到的回包
   * （连接握在 Rust 手里，前端掐不断它 —— 但界面与画布锁立刻恢复可操作）。
   */
  const abortRef = useRef<AbortController | null>(null);
  // 关闭（open 变 false）与卸载都走同一个出口：不能留下一把没人管的锁。
  useEffect(() => () => abortRef.current?.abort(), [open]);

  const run = async () => {
    if (busy) return;
    const ac = new AbortController();
    abortRef.current = ac;
    setBusy(true);
    setFailure(null);
    try {
      const r = await runAiDiagram(text, ac.signal);
      if (r.aborted) return;
      if (r.ok) {
        message.success(r.message);
        onClose();
      } else if (r.failure) {
        setFailure(r.failure);
      } else {
        message.warning(r.message);
      }
    } finally {
      abortRef.current = null;
      setBusy(false);
    }
  };

  const cancel = () => {
    if (busy) {
      abortRef.current?.abort();
      return;
    }
    onClose();
  };

  /** 把用户送到该改的那一栏（与 AiTopicDialog.goFix 同一动作）。 */
  const goFix = () => {
    useUi.getState().openDialog("options");
    onClose();
  };

  const fixLabel = (f: AiFailure) =>
    f.focus === "apiKey" ? "去填密钥" : f.focus === "model" ? "去改模型名" : "去改接口地址";

  const left = Math.max(0, quota.aiPoints - quota.aiUsed);

  return (
    <Modal
      open={open}
      title="AI 生成图"
      width={480}
      footer={null}
      onCancel={cancel}
      mask={{ closable: !busy }}
      keyboard={!busy}
    >
      <p style={{ margin: "0 0 8px" }}>
        描述你要的图，AI 生成一份**可以编辑**的结构图（流程图 / 架构图 / 时间线 / 组织架构…）。
      </p>
      <Input.TextArea
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="例如：一个登录流程，输入账号密码后校验，通过进首页，失败提示错误"
        rows={4}
        maxLength={2000}
        disabled={busy}
        autoFocus
      />
      <div style={{ margin: "8px 0 12px", color: "var(--zm-text-2)", fontSize: 12 }}>
        试试：
        {EXAMPLES.map((ex, i) => (
          // 原来这里是 `<a onClick>`：没有 href / role / tabIndex，键盘根本到不了，
          // 读屏也认不出它是可点的。换成 antd Button（type="link" 视觉上仍是一行小字）。
          <Button
            key={i}
            type="link"
            size="small"
            disabled={busy}
            style={{ padding: "0 4px", height: "auto", fontSize: 12 }}
            onClick={() => setText(ex)}
          >
            {`示例${i + 1}`}
          </Button>
        ))}
        <span style={{ marginLeft: 8 }}>可用 AI 点数：{left} / {quota.aiPoints}</span>
      </div>

      {failure && (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 12 }}
          title={failure.message}
          description={failure.hint || undefined}
          action={
            failure.focus === "none" ? undefined : (
              <Button size="small" onClick={goFix}>
                {fixLabel(failure)}
              </Button>
            )
          }
          closable
          onClose={() => setFailure(null)}
        />
      )}

      <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
        <Button onClick={cancel}>{busy ? "中止生成" : "取消"}</Button>
        <Button type="primary" loading={busy} disabled={!text.trim()} onClick={() => void run()}>
          生成
        </Button>
      </div>
      <p style={{ margin: "12px 0 0", color: "var(--zm-text-2)", fontSize: 12 }}>
        生成会替换当前画布的内容（可撤销）；生成的图和手画的完全一样：能改字、能拖动、能加节点。
      </p>
    </Modal>
  );
}
