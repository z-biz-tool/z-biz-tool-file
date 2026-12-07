/**
 * 选中主题上的 AI 助手对话框（画布快捷条 / 右键菜单「AI 助手」入口）。
 *
 * 入口只有一个：runAiOnTopic 在 services/ai.ts 里管配置检查、配额、锁和落树，
 * 这里只负责挑动词和转述结果 —— 再写一条自己的生成流程，锁和配额就会各说各话。
 * 精简/再生成是替换语义（会摘掉原子主题），按钮说明里写明，撤销一步可回。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { Alert, App as AntdApp, Button, Modal } from "antd";
import { AI_VERB_LABEL, runAiOnTopic, type AiVerb } from "../services/ai.ts";
import type { AiFailure } from "../services/aiFailure.ts";
import { activePage, useDoc } from "../stores/docStore.ts";
import { useSettings } from "../stores/settingsStore.ts";
import { useUi } from "../stores/uiStore.ts";
import { isTopic, plainText } from "../types/model.ts";

const VERBS: readonly { verb: AiVerb; tip: string }[] = [
  { verb: "subtopics", tip: "为这个主题生成 5~8 个子主题" },
  { verb: "expand", tip: "从新的角度补充 4~6 个子主题，不与已有内容重复" },
  { verb: "condense", tip: "把已有子内容提炼成 3~5 个关键点（替换原子主题）" },
  { verb: "regen", tip: "丢开原有内容重新生成 5~8 个子主题（替换原子主题）" },
];

interface AiTopicDialogProps {
  open: boolean;
  onClose: () => void;
}

export function AiTopicDialog({ open, onClose }: AiTopicDialogProps) {
  // 提示走全站唯一的那条通道：App.useApp() 的实例跟着 ConfigProvider 的主题与 locale 走
  // （静态 message 走模块级默认配置，暗色下弹出来是白底黑字）。
  const { message } = AntdApp.useApp();
  const page = useDoc((s) => activePage(s));
  const selection = useDoc((s) => s.selection);
  const focusId = useDoc((s) => s.focusId);
  const quota = useSettings((s) => s.settings.quota);
  const [busy, setBusy] = useState<AiVerb | null>(null);
  /**
   * 上一次失败的结构化描述。
   *
   * ## 为什么不再只用 `message.warning`
   *
   * toast 三秒就没了，而「密钥失效」这类错误用户是要**照着改**的：
   * 一条会自动消失的浮动提示，等于让他凭记忆去改设置。
   * 这里把失败留在对话框里，并直接给一个按钮把人送到该改的那一栏。
   */
  const [failure, setFailure] = useState<AiFailure | null>(null);

  // 锚点只认真主题：标注泡/外框/概要进了"子主题"语义就是一棵亿图读不懂的树，
  // 画布入口在 actionsFor 里已经挡过一次，这里再挡是因为选中可能换人。
  const anchor = useMemo(() => {
    if (!page) return null;
    const ids = focusId && selection.includes(focusId) ? [focusId, ...selection] : selection;
    for (const id of ids) {
      const s = page.shapes[id];
      if (s && isTopic(s.type)) return s;
    }
    return null;
  }, [page, selection, focusId]);

  const run = async (verb: AiVerb) => {
    if (!anchor || busy) return;
    const ac = new AbortController();
    abortRef.current = ac;
    setBusy(verb);
    setFailure(null);
    try {
      const r = await runAiOnTopic(anchor.id, verb, ac.signal);
      if (r.aborted) return;
      if (r.ok) {
        // 成功提示要带对象名：这个对话框会立刻关掉，只剩一条 toast —— 不说改的是哪个主题，
        // 用户回头在画布上找的是哪一个就说不清了。
        message.success(`「${plainText(anchor.text) || "（无标题）"}」${r.message}`);
        onClose();
      } else if (r.failure) {
        // 能判断的失败留在面板里（可照着改），不再是一条三秒就没的 toast
        setFailure(r.failure);
      } else {
        message.warning(r.message);
      }
    } finally {
      abortRef.current = null;
      setBusy(null);
    }
  };

  /**
   * 生成期间的出口：原来 busy 时 mask / keyboard 全禁用、连一颗「取消」都没有，
   * 而后端超时是 300s ⇒ 最长 5 分钟只能干等。现在「中止生成」是真的中止：
   * abort 之后 services/ai.ts 立刻放开画布锁并丢弃迟到的回包。
   */
  const abortRef = useRef<AbortController | null>(null);
  useEffect(() => () => abortRef.current?.abort(), [open]);

  const cancel = () => {
    if (busy) {
      abortRef.current?.abort();
      return;
    }
    onClose();
  };

  /** 把用户送到该改的那一栏。「选项」是单例对话框，直接切换即可。 */
  const goFix = () => {
    useUi.getState().openDialog("options");
    onClose();
  };

  /** 按钮文案要指出「改什么」，只写「确定」等于没给动作。 */
  const fixLabel = (f: AiFailure) =>
    f.focus === "apiKey" ? "去填密钥" : f.focus === "model" ? "去改模型名" : "去改接口地址";

  const left = Math.max(0, quota.aiPoints - quota.aiUsed);

  return (
    <Modal
      open={open}
      title="AI 助手"
      width={440}
      footer={null}
      onCancel={cancel}
      mask={{ closable: !busy }}
      keyboard={!busy}
    >
      {anchor ? (
        <>
          <p style={{ margin: "0 0 4px" }}>
            对「{plainText(anchor.text) || "（无标题）"}」
            {anchor.childIds.length ? `（已有 ${anchor.childIds.length} 个子主题）` : ""}
          </p>
          <p style={{ margin: "0 0 12px", color: "var(--zm-text-2)", fontSize: 12 }}>
            可用 AI 点数：{left} / {quota.aiPoints}
          </p>
          {/* 失败留在面板里：说明「为什么」+ 一个能点的动作。
              原始错误放在描述里，给想深究的人；hint 给只想让它能用的人。 */}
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
          <div style={{ display: "grid", gap: 8 }}>
            {VERBS.map(({ verb, tip }) => (
              <Button
                key={verb}
                block
                disabled={busy !== null}
                loading={busy === verb}
                onClick={() => void run(verb)}
                style={{ textAlign: "left", height: "auto", padding: "8px 12px" }}
              >
                <div style={{ fontWeight: 600 }}>{AI_VERB_LABEL[verb]}</div>
                <div style={{ fontWeight: 400, fontSize: 12, color: "var(--zm-text-2)" }}>{tip}</div>
              </Button>
            ))}
          </div>
          <p style={{ margin: "12px 0 0", color: "var(--zm-text-2)", fontSize: 12 }}>
            生成期间画布会暂时锁定，完成后自动恢复；结果不满意可直接撤销。
          </p>
          <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 12 }}>
            <Button onClick={cancel}>{busy ? "中止生成" : "关闭"}</Button>
          </div>
        </>
      ) : (
        <Alert type="info" showIcon title="先在画布里选中一个主题，再用 AI 助手。" />
      )}
    </Modal>
  );
}
