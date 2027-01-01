/**
 * 行内重命名输入框（Files / Explorer 式）：F2 进入行内编辑，Enter 提交、Esc 取消、
 * 失焦也提交。
 *
 * 为什么失焦也提交：Explorer 里改完名字直接点别处，改名当场生效；只在 Enter 提交
 * 的话，用户改完顺手点一下别的文件，这一改就白费了，还得再按一次 F2。
 *
 * 为什么不自己实现焦点管理：AntD 的 Input 已经处理好了 IME 组词（中文输入法拼到一半
 * 不该提交），这里只做「进来就全选」这一件额外的事 —— 名字通常要整段替换，
 * 逐字删太慢。
 */
import { Input } from "antd";
import { useEffect, useRef } from "react";

interface InlineRenameInputProps {
  /** 当前草稿（受控） */
  value: string;
  onChange: (next: string) => void;
  /** 提交（Enter / 失焦） */
  onCommit: () => void;
  /** 取消（Esc） */
  onCancel: () => void;
}

export default function InlineRenameInput({
  value,
  onChange,
  onCommit,
  onCancel,
}: InlineRenameInputProps) {
  const ref = useRef<{ focus?: () => void; select?: () => void } | null>(null);

  useEffect(() => {
    ref.current?.focus?.();
    ref.current?.select?.();
  }, []);

  return (
    <Input
      ref={ref as never}
      size="small"
      value={value}
      autoFocus
      onChange={(e) => onChange(e.target.value)}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      onPressEnter={onCommit}
      onKeyDown={(e) => {
        // Esc 必须在这里拦：AntD 的 Input 会把 Esc 当普通按键吞掉，
        // 事件继续冒泡到全局快捷键就会顺手把弹窗关了。
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          onCancel();
        }
      }}
      // blur 在鼠标点击别处时先于 onClick 触发 —— 提交要靠它
      onBlur={onCommit}
      style={{ fontSize: 13 }}
    />
  );
}
