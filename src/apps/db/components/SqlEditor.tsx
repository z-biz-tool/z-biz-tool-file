import React, { useEffect, useRef, useState } from 'react';
import { EditorState, Compartment } from '@codemirror/state';
import { EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { sql, SQLite, PostgreSQL, MySQL, type SQLNamespace } from '@codemirror/lang-sql';
import { autocompletion, closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete';
import { syntaxHighlighting, HighlightStyle, bracketMatching, foldGutter, foldKeymap } from '@codemirror/language';
// tags 只在 @lezer/highlight 里导出（@codemirror/language 不再转出）；
// 它是 @codemirror/language 与 @codemirror/lang-sql 的必选依赖，随它们一起装在 node_modules 根下。
import { tags } from '@lezer/highlight';
import { useTheme } from '../../../_shared/ThemeContext';

/**
 * 语法高亮配色：一律走 antd 的 token 变量，亮暗自动跟随。
 *
 * 为什么不能继续用 `defaultHighlightStyle`：它是给**亮底**写死的一套深色
 * （keyword `#708`、string `#a11`、number `#164`），而这个编辑器的底色是
 * `var(--ant-color-bg-container)` —— 暗色下是 `#141414`，关键字与字符串几乎看不见，
 * 整屏只剩注释还认得出来。
 */
const inkHighlightStyle = HighlightStyle.define([
  { tag: tags.keyword, color: 'var(--ant-color-primary)', fontWeight: '600' },
  { tag: [tags.string, tags.deleted], color: 'var(--ant-color-success)' },
  { tag: [tags.number, tags.bool, tags.atom, tags.literal, tags.inserted], color: 'var(--ant-color-warning)' },
  { tag: [tags.typeName, tags.namespace, tags.className], color: 'var(--ant-color-info)' },
  {
    tag: [tags.function(tags.variableName), tags.definition(tags.variableName), tags.special(tags.variableName)],
    color: 'var(--ant-color-text)',
  },
  { tag: [tags.operator, tags.punctuation], color: 'var(--ant-color-text-secondary)' },
  { tag: tags.comment, color: 'var(--ant-color-text-tertiary)', fontStyle: 'italic' },
  { tag: [tags.regexp, tags.escape, tags.special(tags.string)], color: 'var(--ant-color-warning)' },
  { tag: tags.meta, color: 'var(--ant-color-text-tertiary)' },
  { tag: tags.invalid, color: 'var(--ant-color-error)' },
]);

/**
 * 编辑器外壳（行号槽 / 当前行 / 选区 / 焦点框）同样跟 token 走。
 *
 * CodeMirror 的 baseTheme 把这些写成 `&light …` / `&dark …` 两套**写死的亮色/暗色**：
 * 亮色那套（槽 `#f5f5f5`、当前行 `#cceeff44`、焦点框 `1px dotted #212121`）在墨青的暖纸灰上
 * 是另一个色系的蓝，且焦点框在暗色底上几乎看不见 —— 这里统一盖成 token。
 */
const inkEditorTheme = EditorView.theme({
  '&': {
    color: 'var(--ant-color-text)',
    backgroundColor: 'var(--ant-color-bg-container)',
  },
  '&.cm-focused': { outline: '1px solid var(--ant-color-primary)' },
  '.cm-content': { caretColor: 'var(--ant-color-text)' },
  '.cm-cursor': { borderLeftColor: 'var(--ant-color-text)' },
  '.cm-gutters': {
    backgroundColor: 'var(--ant-color-bg-container)',
    color: 'var(--ant-color-text-tertiary)',
    border: 'none',
  },
  '.cm-activeLine': { backgroundColor: 'var(--ant-color-fill-quaternary)' },
  '.cm-activeLineGutter': { backgroundColor: 'var(--ant-color-fill-quaternary)' },
  '.cm-selectionBackground': { backgroundColor: 'var(--ant-color-primary-bg)' },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground': {
    backgroundColor: 'var(--ant-color-primary-bg-hover)',
  },
});

interface SqlEditorProps {
  value: string;
  onChange: (value: string) => void;
  height?: string;
  readOnly?: boolean;
  /** ⌘/Ctrl + Enter 的落点；编辑器里按键先走这里，不会多插一个换行 */
  onRun?: () => void;
  /** 编辑器侧的补全延迟。默认 0 = 打到第一个字符就弹 */
  dialect?: 'sqlite' | 'mysql' | 'postgresql';
  /** 已知表与其列，给补全用（只有拿得到结构时才传，缺就退回关键字补全） */
  schema?: SQLNamespace;
}

const dialectOf = (d?: SqlEditorProps['dialect']) =>
  d === 'mysql' ? MySQL : d === 'postgresql' ? PostgreSQL : SQLite;

const SqlEditor: React.FC<SqlEditorProps> = ({
  value,
  onChange,
  height = '200px',
  readOnly = false,
  onRun,
  dialect,
  schema,
}) => {
  const editorRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const [isReady, setIsReady] = useState(false);
  // 主题跟着仓级 ThemeContext 走（板块里不许自带 ConfigProvider / 第二个主题开关）
  const { mode } = useTheme();
  const isDark = mode === 'dark';
  // 建好之后不再变的配置放这里；会变的（readOnly/schema）走 reconfigure。
  // onChange / onRun 必须走 ref：这个 effect 只在挂载时跑一次，直接闭包捕获
  // 拿到的是首次渲染的那一份，之后父组件换函数编辑器就再也回调不到新的那一份。
  const latestRef = useRef({ onChange, onRun });
  // readOnly 是唯一能在建好之后改的配置，装进 Compartment 才能 reconfigure
  const roCompartment = useRef(new Compartment());
  // 亮/暗也要能在建好之后切：CodeMirror 靠这个 facet 决定 baseTheme 用 &light 还是 &dark 那套
  const darkCompartment = useRef(new Compartment());

  useEffect(() => {
    latestRef.current = { onChange, onRun };
  });

  useEffect(() => {
    if (!editorRef.current) return;

    const state = EditorState.create({
      doc: value,
      extensions: [
        lineNumbers(),
        highlightActiveLine(),
        highlightActiveLineGutter(),
        history(),
        bracketMatching(),
        foldGutter(),
        closeBrackets(),
        autocompletion(),
        // 只绑语法高亮不绑键位的话，Ctrl-Z / Ctrl-A / Tab 全是浏览器默认行为，
        // history() 装了也按不出来 —— 这套 keymap 才是让它们生效的那一环
        keymap.of([...closeBracketsKeymap, ...defaultKeymap, ...historyKeymap, ...foldKeymap, indentWithTab]),
        keymap.of([
          {
            key: 'Mod-Enter',
            preventDefault: true,
            run: () => {
              latestRef.current.onRun?.();
              return true;
            },
          },
        ]),
        sql({ dialect: dialectOf(dialect), schema, upperCaseKeywords: true }),
        roCompartment.current.of(EditorState.readOnly.of(readOnly)),
        darkCompartment.current.of(EditorView.darkTheme.of(isDark)),
        inkEditorTheme,
        syntaxHighlighting(inkHighlightStyle, { fallback: true }),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            latestRef.current.onChange(update.state.doc.toString());
          }
        }),
      ],
    });

    const view = new EditorView({ state, parent: editorRef.current });
    viewRef.current = view;
    setIsReady(true);

    return () => {
      view.destroy();
      viewRef.current = null;
    };
    // 挂载期配置：改了这些就重建（schema 只在切表时变，重建代价可接受）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dialect, schema]);

  // 只读切换要立刻生效，不能等重建
  useEffect(() => {
    const view = viewRef.current;
    if (!view || !isReady) return;
    view.dispatch({
      effects: roCompartment.current.reconfigure(EditorState.readOnly.of(readOnly)),
    });
  }, [readOnly, isReady]);

  // 主壳切亮/暗时编辑器跟着切（重建代价太大，走 reconfigure）
  useEffect(() => {
    const view = viewRef.current;
    if (!view || !isReady) return;
    view.dispatch({
      effects: darkCompartment.current.reconfigure(EditorView.darkTheme.of(isDark)),
    });
  }, [isDark, isReady]);

  // 同步外部 value 到编辑器
  useEffect(() => {
    if (viewRef.current && isReady) {
      const currentDoc = viewRef.current.state.doc.toString();
      if (currentDoc !== value) {
        viewRef.current.dispatch({
          changes: { from: 0, to: currentDoc.length, insert: value },
        });
      }
    }
  }, [value, isReady]);

  return (
    <div
      ref={editorRef}
      style={{
        height,
        border: '1px solid var(--ant-color-border)',
        borderRadius: 6,
        overflow: 'hidden',
        backgroundColor: 'var(--ant-color-bg-container)',
      }}
    />
  );
};

export default SqlEditor;
