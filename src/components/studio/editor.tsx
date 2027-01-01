import { useEffect, useRef } from "react";
import { DiffEditor, Editor, loader } from "@monaco-editor/react";
import * as monaco from "monaco-editor";
import CssWorker from "monaco-editor/language/css/css.worker?worker";
import EditorWorker from "monaco-editor/editor/editor.worker?worker";
import HtmlWorker from "monaco-editor/language/html/html.worker?worker";
import JsonWorker from "monaco-editor/language/json/json.worker?worker";
import TsWorker from "monaco-editor/language/typescript/ts.worker?worker";

// From this application: code is never shown with a script of another server.
self.MonacoEnvironment = {
  getWorker: (_, label) =>
    label === "typescript" || label === "javascript" ? new TsWorker() : label === "json" ? new JsonWorker() : ["css", "scss", "less"].includes(label) ? new CssWorker() : ["html", "handlebars", "razor"].includes(label) ? new HtmlWorker() : new EditorWorker(),
};
loader.config({ monaco });
// It sees one file and not the project. The worker of the repository answers those
// questions; this one only formats.
for (const language of [monaco.typescript.typescriptDefaults, monaco.typescript.javascriptDefaults]) {
  language.setDiagnosticsOptions({ noSemanticValidation: true, noSuggestionDiagnostics: true });
  language.setModeConfiguration({ documentRangeFormattingEdits: true, onTypeFormattingEdits: true });
}

export interface Problem {
  path: string;
  line: number;
  code: string;
  severity: string;
  message: string;
}

export interface EditorEvents {
  change(text: string): void;
  save(): void;
  /** A question about the name at the cursor. */
  ask(what: "definition" | "references" | "implementations" | "rename", name: string, line: number): void;
  comment(from: number, to: number): void;
  hover(name: string): Promise<string | null>;
}

const OPTIONS = { automaticLayout: true, minimap: { enabled: false }, fontSize: 13, scrollBeyondLastLine: false, fixedOverflowWidgets: true } as const;

export function CodeEditor({ path, text, turn, readOnly, goTo, problems, events }: { path: string; text: string; turn: number; readOnly: boolean; goTo: { line: number } | null; problems: Problem[]; events: EditorEvents }) {
  const editor = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const latest = useRef(events);
  latest.current = events;

  const reveal = () => {
    if (!goTo || !editor.current) return;
    editor.current.revealLineInCenter(goTo.line);
    editor.current.setPosition({ lineNumber: goTo.line, column: 1 });
    editor.current.focus();
  };
  useEffect(reveal, [goTo]);

  const shown = useRef(turn);
  useEffect(() => {
    const model = editor.current?.getModel();
    if (!model || shown.current === turn) return;
    shown.current = turn;
    const at = editor.current!.saveViewState();
    model.setValue(text);
    editor.current!.restoreViewState(at);
  }, [turn, text]);

  const mark = () => {
    const model = editor.current?.getModel();
    if (model)
      monaco.editor.setModelMarkers(model, "project", problems.filter((p) => p.path === path && p.line <= model.getLineCount()).map((p) => ({ startLineNumber: p.line, endLineNumber: p.line, startColumn: model.getLineFirstNonWhitespaceColumn(p.line) || 1, endColumn: model.getLineMaxColumn(p.line), message: `${p.message} (${p.code})`, severity: p.severity === "error" ? monaco.MarkerSeverity.Error : monaco.MarkerSeverity.Warning })));
  };
  useEffect(mark, [problems, path, text]);

  useEffect(() => {
    const provider = monaco.languages.registerHoverProvider("*", {
      async provideHover(model, position) {
        const word = model.getWordAtPosition(position);
        const found = word && model === editor.current?.getModel() ? await latest.current.hover(word.word) : null;
        return found ? { contents: [{ value: `\`\`\`\n${found.replaceAll("```", "'''")}\n\`\`\`` }] } : null;
      },
    });
    return () => provider.dispose();
  }, []);

  return (
    <Editor
      height={480}
      path={path}
      defaultValue={text}
      saveViewState
      options={{ ...OPTIONS, readOnly, readOnlyMessage: { value: "Take the run over to edit its files." }, ariaLabel: path }}
      onChange={(value) => events.change(value ?? "")}
      onMount={(made) => {
        editor.current = made;
        const { KeyCode, KeyMod } = monaco;
        const ask = (id: string, label: string, keys: number[], what: Parameters<EditorEvents["ask"]>[0]) =>
          made.addAction({
            id, label, keybindings: keys, contextMenuGroupId: "navigation",
            run() {
              const at = made.getPosition();
              const word = at && made.getModel()?.getWordAtPosition(at);
              if (word) latest.current.ask(what, word.word, at.lineNumber);
            },
          });
        ask("project.definition", "Go to definition", [KeyCode.F12], "definition");
        ask("project.references", "Find references", [KeyMod.Shift | KeyCode.F12], "references");
        ask("project.implementations", "Find implementations", [KeyMod.CtrlCmd | KeyCode.F12], "implementations");
        ask("project.rename", "Rename in the whole project", [KeyCode.F2], "rename");
        made.addAction({ id: "project.comment", label: "Comment for the agent", keybindings: [KeyMod.CtrlCmd | KeyMod.Alt | KeyCode.KeyM], contextMenuGroupId: "navigation", run: () => { const s = made.getSelection(); if (s) latest.current.comment(s.startLineNumber, s.endLineNumber); } });
        made.addAction({ id: "project.save", label: "Save", keybindings: [KeyMod.CtrlCmd | KeyCode.KeyS], run: () => latest.current.save() });
        reveal();
        mark();
      }}
    />
  );
}

export function Comparison({ path, before, now }: { path: string; before: string; now: string }) {
  const language = monaco.languages.getLanguages().find((l) => l.extensions?.some((e) => path.endsWith(e)))?.id;
  return <DiffEditor height={480} original={before} modified={now} language={language} options={{ ...OPTIONS, readOnly: true, renderSideBySide: true }} />;
}
