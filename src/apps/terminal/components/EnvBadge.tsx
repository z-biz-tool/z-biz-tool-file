import { Tooltip } from "antd";
import { envMeta } from "../utils/environment";

/**
 * 环境徽标（T-5-2）：侧栏与标签页共用一份视觉，避免两处颜色/字号漂移。
 *
 * 未标注的主机一个像素都不占：存量配置普遍没有这个字段，
 * 给整列加"未知环境"只会把真正的生产标记淹没在噪声里。
 */
export default function EnvBadge({ raw, compact }: { raw?: string; compact?: boolean }) {
  const meta = envMeta(raw);
  if (!meta) return null;
  return (
    <Tooltip title={meta.label}>
      <span
        style={{
          fontSize: compact ? 9 : 10,
          lineHeight: compact ? "13px" : "14px",
          padding: compact ? "0 3px" : "0 4px",
          // 圆角走全站三档里的小控件档（6）；3px 是 antd 默认值，已退役。
          // 徽标高 13–14px，6px 圆角接近药丸，但仍在允许档内，
          // 再往上（大件档）会让一枚小字标签显得过圆。
          borderRadius: 6,
          fontWeight: 700,
          letterSpacing: 0.3,
          color: "#fff",
          background: meta.color,
          flexShrink: 0,
        }}
      >
        {meta.short}
      </span>
    </Tooltip>
  );
}
