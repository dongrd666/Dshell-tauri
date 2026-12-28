import { useEffect, useRef } from "react";
import { EditorState } from "@codemirror/state";
import { EditorView, keymap, lineNumbers } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { sql } from "@codemirror/lang-sql";
import { makeEditorTheme, editorHighlight } from "../Common/cmTheme";

interface SqlEditorProps {
  value: string;
  onChange: (value: string) => void;
  onExecute?: () => void;
  placeholder?: string;
  schema?: Record<string, Record<string, string>>;
}

// 外观来自共用 cmTheme（与 TextFileEditor 保持一致），这里只补 SQL 场景专属规则
const darkTheme = makeEditorTheme({
  "&": { backgroundColor: "transparent" },
  ".cm-content": { padding: "8px 12px" },
  ".cm-activeLine": { backgroundColor: "color-mix(in srgb, var(--text-primary) 3%, transparent)" },
  ".cm-activeLineGutter": { backgroundColor: "color-mix(in srgb, var(--text-primary) 3%, transparent)" },
  ".cm-tooltip-autocomplete": {
    border: "1px solid var(--border-color)",
    borderRadius: "6px",
    background: "var(--bg-primary)",
    boxShadow: "0 4px 16px rgba(0, 0, 0, 0.2)",
  },
  ".cm-tooltip-autocomplete > ul > li": { padding: "2px 8px", fontSize: "12px" },
  ".cm-tooltip-autocomplete > ul > li[aria-selected]": {
    background: "var(--accent-primary)",
    color: "#fff",
  },
});

let editorKeyCounter = 0;

export function SqlEditor({ value, onChange, onExecute, placeholder, schema }: SqlEditorProps) {
  const editorRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const onChangeRef = useRef(onChange);
  const onExecuteRef = useRef(onExecute);
  // Unique key for this editor instance — changes when schema changes to force remount
  const schemaKeyRef = useRef<string>("");

  onChangeRef.current = onChange;
  onExecuteRef.current = onExecute;

  const currentSchemaKey = schema ? Object.keys(schema).sort().join(",") : "";
  if (schemaKeyRef.current !== currentSchemaKey) {
    schemaKeyRef.current = currentSchemaKey;
  }
  const editorInstanceKey = schemaKeyRef.current;

  useEffect(() => {
    if (!editorRef.current) return;

    const execKeymap = onExecute
      ? keymap.of([{
          key: "Ctrl-Enter",
          mac: "Cmd-Enter",
          run: () => { onExecuteRef.current?.(); return true; },
        }])
      : [];

    const updateListener = EditorView.updateListener.of((update) => {
      if (update.docChanged) {
        onChangeRef.current(update.state.doc.toString());
      }
    });

    const sqlConfig = schema && Object.keys(schema).length > 0
      ? { schema: schema as any, upperCaseKeywords: true }
      : { upperCaseKeywords: true };

    try {
      const state = EditorState.create({
        doc: value,
        extensions: [
          darkTheme,
          editorHighlight,
          lineNumbers(),
          history(),
          keymap.of([...defaultKeymap, ...historyKeymap]),
          execKeymap,
          sql(sqlConfig),
          updateListener,
          EditorView.lineWrapping,
          EditorState.tabSize.of(2),
          placeholder ? EditorView.contentAttributes.of({ "aria-label": placeholder }) : [],
        ],
      });

      const view = new EditorView({ state, parent: editorRef.current });
      viewRef.current = view;

      return () => { view.destroy(); viewRef.current = null; };
    } catch {
      // If editor creation fails, try without schema
      const state = EditorState.create({
        doc: value,
        extensions: [
          darkTheme, editorHighlight, lineNumbers(), history(),
          keymap.of([...defaultKeymap, ...historyKeymap]),
          execKeymap, sql(), updateListener,
          EditorView.lineWrapping, EditorState.tabSize.of(2),
        ],
      });
      const view = new EditorView({ state, parent: editorRef.current });
      viewRef.current = view;
      return () => { view.destroy(); viewRef.current = null; };
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editorInstanceKey]);

  // Update editor when value changes externally
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const currentDoc = view.state.doc.toString();
    if (currentDoc !== value) {
      view.dispatch({ changes: { from: 0, to: currentDoc.length, insert: value } });
    }
  }, [value]);

  return (
    <div
      key={editorInstanceKey}
      ref={editorRef}
      className="db-cm-editor"
      style={{ height: "100%", overflow: "auto" }}
    />
  );
}
