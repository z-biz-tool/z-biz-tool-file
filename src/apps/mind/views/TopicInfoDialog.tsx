/**
 * 主题附注、超链接、标签、标记、图片、附件与公式（亿图右键里那几项）。
 *
 * 只在按"确定"时写一次 mutate：备注是逐字输入的，每敲一个字进一次撤销栈，
 * 用户按一次 Ctrl+Z 就只退掉半个字，撤销栈也会瞬间几百层深。
 * 清空即删除：note 与 hyperlink 写回 undefined、labels 写回空数组，
 * emmx 那边就不会再落 <Comment>/<HyperLink>/<Labels>。
 * 标记是例外：点选即时生效（一次一个撤销步，语义正好是"挂上/摘下这一枚"），
 * 不跟确定钮走 —— 面板开着时用户要看着画布上的标记增减来挑。
 * 图片与附件的字节走 mutateDoc 进 doc.media（媒体在文档快照里，structuredClone
 * 认得 Uint8Array，撤销能把字节一起还回来 —— 与 AI 生图同一条约定）。
 */
import { useEffect, useState } from "react";
import { Button, Input, Modal, Select } from "antd";
import { DeleteOutlined, PictureOutlined, PaperClipOutlined } from "@ant-design/icons";
import { MARKERS, MARKER_MAX, toggleMarker } from "../engine/markers.ts";
import { updateExtras } from "../engine/tree.ts";
import { activeDoc, useDoc } from "../stores/docStore.ts";
import { useUi } from "../stores/uiStore.ts";
import { native, pickOpenPath } from "../services/native.ts";
import { plainText, type Hyperlink, type Page, type ShapeExtras } from "../types/model.ts";

const KINDS: { value: Hyperlink["kind"]; label: string }[] = [
  { value: "web", label: "网页" },
  { value: "file", label: "文件" },
  { value: "topic", label: "主题" },
  { value: "email", label: "邮件" },
];

/** emmx 用分号存标签，所以中英文的逗号、顿号、分号都当分隔符；用户敲回车打字时不会撞车。 */
function parseLabels(raw: string): string[] {
  const out: string[] = [];
  for (const p of raw.split(/[，,、;；]/)) {
    const v = p.trim();
    if (v && !out.includes(v)) out.push(v);
  }
  return out;
}

/** 媒体表键名：前缀分族（ai- 是 AI 生图的），撤掉一个主题时残字节由保存时的清理兜底。 */
function mediaName(kind: "img" | "att", id: string, i: number, ext: string): string {
  return `${kind}-${id}-${i}.${ext.replace(/^\./, "") || "bin"}`;
}

function extOf(path: string): string {
  const m = /\.([A-Za-z0-9]+)$/.exec(path);
  return m ? m[1].toLowerCase() : "bin";
}

/** 媒体字节 → 预览 data URL。画布挂图走 paint 的 mediaOf，这里只负责对话框里的小预览。 */
function mediaDataUrl(bytes: Uint8Array | undefined, ext: string): string | undefined {
  if (!bytes) return undefined;
  const mime =
    ext === "jpg" || ext === "jpeg"
      ? "image/jpeg"
      : ext === "gif"
        ? "image/gif"
        : ext === "webp"
          ? "image/webp"
          : ext === "svg"
            ? "image/svg+xml"
            : "image/png";
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return `data:${mime};base64,${btoa(bin)}`;
}

export function TopicInfoDialog({ page, onClose }: { page?: Page | null; onClose: () => void }) {
  const dialog = useUi((s) => s.dialog);
  const open = dialog === "topicInfo";
  const selection = useDoc((s) => s.selection);
  const mutate = useDoc((s) => s.mutate);
  const mutateDoc = useDoc((s) => s.mutateDoc);
  const id = selection.length === 1 ? selection[0] : null;
  const shape = id && page ? (page.shapes[id] ?? null) : null;

  const [note, setNote] = useState("");
  const [kind, setKind] = useState<Hyperlink["kind"]>("web");
  const [target, setTarget] = useState("");
  const [labels, setLabels] = useState("");
  const [formula, setFormula] = useState("");
  const [media, setMedia] = useState<Record<string, Uint8Array>>({});
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open || !shape) return;
    setNote(shape.extras.note ?? "");
    setKind(shape.extras.hyperlink?.kind ?? "web");
    setTarget(shape.extras.hyperlink?.target ?? "");
    setLabels((shape.extras.labels ?? []).join("，"));
    setFormula(shape.extras.formula?.latex ?? "");
    setMedia(activeDoc(useDoc.getState())?.media ?? {});
  }, [open, shape]);

  const commit = () => {
    if (!id) return false;
    const link: Hyperlink | undefined = target.trim()
      ? { kind, target: target.trim(), label: shape?.extras.hyperlink?.label }
      : undefined;
    const tags = parseLabels(labels);
    const extras: Partial<ShapeExtras> = {
      note: note.trim() || undefined,
      hyperlink: link,
      labels: tags.length ? tags : undefined,
      formula: formula.trim() ? { latex: formula.trim() } : undefined,
    };
    const ok = mutate("编辑附注", (p) => updateExtras(p, id, extras));
    if (ok) onClose();
    return ok;
  };

  /** 选图片：字节进 doc.media，引用挂 extras.image（同一步 mutateDoc，一次撤销全回）。 */
  const pickImage = async () => {
    if (!id || busy) return;
    const path = await pickOpenPath({
      title: "选择图片",
      filters: [{ name: "图片", extensions: ["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp"] }],
    });
    if (!path) return;
    setBusy(true);
    try {
      const bytes = await native.fileReadBytes(path);
      const ext = extOf(path);
      const relId = mediaName("img", id, Date.now(), ext);
      const dims = await imageDims(bytes, ext);
      const ok = mutateDoc("插入图片", (d) => {
        const pg = d.pages.find((p) => p.id === d.activePageId) ?? d.pages[0];
        const pages = d.pages.map((p) =>
          p.id === pg.id
            ? updateExtras(p, id, {
                image: { relId, width: dims?.w ?? 64, height: dims?.h ?? 64 },
              })
            : p
        );
        return { ...d, pages, media: { ...d.media, [relId]: bytes } };
      });
      if (ok) setMedia((m) => ({ ...m, [relId]: bytes }));
    } finally {
      setBusy(false);
    }
  };

  const removeImage = () => {
    if (!id || !shape?.extras.image) return;
    mutate("移除图片", (p) => updateExtras(p, id, { image: undefined }));
  };

  const pickAttachment = async () => {
    if (!id || busy) return;
    const path = await pickOpenPath({ title: "选择附件", filters: [{ name: "所有文件", extensions: ["*"] }] });
    if (!path) return;
    setBusy(true);
    try {
      const bytes = await native.fileReadBytes(path);
      const name = path.split(/[/\\]/).pop() ?? "附件";
      const relId = mediaName("att", id, Date.now(), extOf(path));
      const ok = mutateDoc("添加附件", (d) => {
        const pg = d.pages.find((p) => p.id === d.activePageId) ?? d.pages[0];
        const atts = [
          ...(pg.shapes[id]?.extras.attachments ?? []),
          { relId, name, size: bytes.length },
        ];
        const pages = d.pages.map((p) =>
          p.id === pg.id ? updateExtras(p, id, { attachments: atts }) : p
        );
        return { ...d, pages, media: { ...d.media, [relId]: bytes } };
      });
      if (ok) setMedia((m) => ({ ...m, [relId]: bytes }));
    } finally {
      setBusy(false);
    }
  };

  const removeAttachment = (relId: string) => {
    if (!id || !shape?.extras.attachments) return;
    mutate("移除附件", (p) =>
      updateExtras(p, id, {
        attachments: shape.extras.attachments?.filter((a) => a.relId !== relId),
      })
    );
  };

  /** 图片的自然尺寸：位图走 createImageBitmap，SVG 量不了就按 64 兜底。 */
  async function imageDims(
    bytes: Uint8Array,
    ext: string
  ): Promise<{ w: number; h: number } | undefined> {
    if (ext === "svg") return undefined;
    try {
      const bmp = await createImageBitmap(new Blob([bytes.slice().buffer as ArrayBuffer]));
      const dims = { w: bmp.width, h: bmp.height };
      bmp.close();
      return dims;
    } catch {
      return undefined;
    }
  }

  const imgBytes = shape?.extras.image ? media[shape.extras.image.relId] : undefined;

  return (
    <Modal
      open={open}
      title={shape ? `附注与标记：${plainText(shape.text)}` : "附注与标记"}
      okText="确定"
      cancelText="取消"
      onOk={commit}
      onCancel={onClose}
      okButtonProps={{ disabled: !shape }}
      width={520}
    >
      {!shape ? (
        <div style={{ color: "var(--zm-text-2)" }}>先在画布上选中一个主题（只能单选）。</div>
      ) : (
        <div style={{ display: "grid", gap: 10 }}>
          <div>
            <div style={{ fontSize: 12, color: "var(--zm-text-2)", marginBottom: 4 }}>备注</div>
            <Input.TextArea
              value={note}
              onChange={(e) => setNote(e.target.value)}
              rows={3}
              maxLength={2000}
              placeholder="留空表示没有备注"
            />
          </div>
          <div style={{ display: "flex", gap: 6 }}>
            <Select
              value={kind}
              onChange={(v: Hyperlink["kind"]) => setKind(v)}
              options={KINDS}
              style={{ width: 96 }}
            />
            <Input
              value={target}
              onChange={(e) => setTarget(e.target.value)}
              placeholder={kind === "topic" ? "目标主题 id" : "https://…"}
              style={{ flex: 1 }}
            />
          </div>
          <div>
            <div style={{ fontSize: 12, color: "var(--zm-text-2)", marginBottom: 4 }}>标签</div>
            <Input
              value={labels}
              onChange={(e) => setLabels(e.target.value)}
              placeholder="多个标签用逗号隔开，如：原型，待评审"
            />
          </div>
          <div>
            <div style={{ fontSize: 12, color: "var(--zm-text-2)", marginBottom: 4 }}>
              标记（点选即生效，最多 {MARKER_MAX} 枚）
            </div>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              {MARKERS.map((m) => {
                const on = (shape.extras.markers ?? []).includes(m.id);
                return (
                  <button
                    key={m.id}
                    type="button"
                    aria-label={`${on ? "摘下" : "挂上"}标记 ${m.label}`}
                    title={m.label}
                    onClick={() => {
                      if (!id) return;
                      mutate("标记", (p) =>
                        updateExtras(p, id, { markers: toggleMarker(p.shapes[id], m.id) })
                      );
                    }}
                    style={{
                      width: 30,
                      height: 30,
                      padding: 0,
                      cursor: "pointer",
                      borderRadius: 6,
                      background: on ? "var(--zm-hover)" : "var(--zm-panel)",
                      border: on ? "1.5px solid var(--zm-accent)" : "1px solid var(--zm-border)",
                    }}
                  >
                    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
                      {m.items.map((it, k) => (
                        <path
                          key={k}
                          d={it.d}
                          fill={it.fill ?? "none"}
                          stroke={it.stroke}
                          strokeWidth={it.stroke ? it.lineWidth ?? 1.5 : undefined}
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      ))}
                      {(m.texts ?? []).map((t, k) => (
                        <text
                          key={`t-${k}`}
                          x={t.x}
                          y={t.y}
                          fontSize={t.size}
                          fontWeight="bold"
                          textAnchor="middle"
                          fill={t.fill}
                        >
                          {t.t}
                        </text>
                      ))}
                    </svg>
                  </button>
                );
              })}
            </div>
          </div>
          <div>
            <div style={{ fontSize: 12, color: "var(--zm-text-2)", marginBottom: 4 }}>图片</div>
            <div style={{ display: "flex", gap: 8, alignItems: "flex-start" }}>
              {shape.extras.image && imgBytes ? (
                <img
                  src={mediaDataUrl(imgBytes, extOf(shape.extras.image.relId))}
                  alt=""
                  style={{ maxWidth: 120, maxHeight: 80, objectFit: "contain", borderRadius: 4 }}
                />
              ) : null}
              {shape.extras.image ? (
                <Button icon={<DeleteOutlined />} onClick={removeImage} aria-label="移除图片">
                  移除图片
                </Button>
              ) : (
                <Button
                  icon={<PictureOutlined />}
                  loading={busy}
                  onClick={() => void pickImage()}
                  aria-label="插入图片"
                >
                  插入图片…
                </Button>
              )}
            </div>
          </div>
          <div>
            <div style={{ fontSize: 12, color: "var(--zm-text-2)", marginBottom: 4 }}>附件</div>
            <div style={{ display: "grid", gap: 4 }}>
              {(shape.extras.attachments ?? []).map((a) => (
                <div key={a.relId} style={{ display: "flex", gap: 6, alignItems: "center" }}>
                  <PaperClipOutlined />
                  <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis" }}>{a.name}</span>
                  <span style={{ fontSize: 11, color: "var(--zm-text-2)" }}>
                    {(a.size / 1024).toFixed(1)} KB
                  </span>
                  <Button
                    size="small"
                    type="text"
                    icon={<DeleteOutlined />}
                    onClick={() => removeAttachment(a.relId)}
                    aria-label={`移除附件 ${a.name}`}
                  />
                </div>
              ))}
              <Button
                size="small"
                icon={<PaperClipOutlined />}
                loading={busy}
                onClick={() => void pickAttachment()}
                aria-label="添加附件"
              >
                添加附件…
              </Button>
            </div>
          </div>
          <div>
            <div style={{ fontSize: 12, color: "var(--zm-text-2)", marginBottom: 4 }}>
              公式（LaTeX 源码，画在主题下方）
            </div>
            <Input.TextArea
              value={formula}
              onChange={(e) => setFormula(e.target.value)}
              rows={2}
              placeholder="如：\int_0^1 x^2 dx = \frac{1}{3}"
              style={{ fontFamily: "Consolas, monospace" }}
            />
            <div style={{ marginTop: 4, fontSize: 11, color: "var(--zm-text-2)" }}>
              源码原样存进文档（.emmx 的 FormulaData），主题下方以等宽章显示。
            </div>
          </div>
          <div style={{ fontSize: 12, color: "var(--zm-text-2)" }}>
            链接留空即清除；带备注或链接的主题左下角会出角标，有标签的在框底画出标签条，标记排在框右上角。
          </div>
        </div>
      )}
    </Modal>
  );
}

export default TopicInfoDialog;
