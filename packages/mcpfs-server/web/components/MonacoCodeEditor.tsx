import Editor, { loader, type OnMount } from "@monaco-editor/react";
import * as monaco from "monaco-editor";
import cssWorker from "monaco-editor/language/css/css.worker?worker";
import htmlWorker from "monaco-editor/language/html/html.worker?worker";
import jsonWorker from "monaco-editor/language/json/json.worker?worker";
import tsWorker from "monaco-editor/language/typescript/ts.worker?worker";
import editorWorker from "monaco-editor/editor/editor.worker?worker";
import { useEffect, useRef, useState } from "react";

let monacoConfigured = false;

function ensureMonacoConfigured(): void {
  if (monacoConfigured) return;
  monacoConfigured = true;
  globalThis.MonacoEnvironment = {
    getWorker(_moduleId: string, label: string): Worker {
      if (label === "json") return new jsonWorker();
      if (label === "css" || label === "scss" || label === "less") return new cssWorker();
      if (label === "html" || label === "handlebars" || label === "razor") return new htmlWorker();
      if (label === "typescript" || label === "javascript") return new tsWorker();
      return new editorWorker();
    },
  };
  loader.config({ monaco });
}

ensureMonacoConfigured();

const EXTENSION_LANGUAGE_MAP: Readonly<Record<string, string>> = {
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  json: "json",
  jsonc: "json",
  md: "markdown",
  mdx: "mdx",
  markdown: "markdown",
  rs: "rust",
  py: "python",
  css: "css",
  scss: "scss",
  less: "less",
  html: "html",
  htm: "html",
  xml: "xml",
  svg: "xml",
  yml: "yaml",
  yaml: "yaml",
  sh: "shell",
  bash: "shell",
  zsh: "shell",
  sql: "sql",
  toml: "ini",
  ini: "ini",
  env: "ini",
  go: "go",
  rb: "ruby",
  php: "php",
  java: "java",
  kt: "kotlin",
  swift: "swift",
  c: "c",
  h: "c",
  cpp: "cpp",
  cc: "cpp",
  hpp: "cpp",
  cs: "csharp",
  lua: "lua",
  ex: "elixir",
  exs: "elixir",
  clj: "clojure",
  graphql: "graphql",
  gql: "graphql",
  dockerfile: "dockerfile",
  tf: "hcl",
  hcl: "hcl",
};

export function detectMonacoLanguage(filePath: string): string {
  const base = filePath.split("/").pop()?.toLowerCase() ?? "";
  if (base === "dockerfile" || base.startsWith("dockerfile.")) return "dockerfile";
  if (base === "makefile") return "shell";
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "plaintext";
  const ext = base.slice(dot + 1);
  return EXTENSION_LANGUAGE_MAP[ext] ?? "plaintext";
}

function useSystemDarkMode(): boolean {
  const [dark, setDark] = useState<boolean>(() =>
    typeof window !== "undefined"
      ? window.matchMedia("(prefers-color-scheme: dark)").matches
      : false,
  );

  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = (e: MediaQueryListEvent) => setDark(e.matches);
    setDark(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  return dark;
}

interface MonacoCodeEditorProps {
  readonly path: string;
  readonly value: string;
  readonly onChange: (nextValue: string) => void;
  readonly onSave: () => void;
  readonly onQuickOpen: () => void;
}

export function MonacoCodeEditor({
  path,
  value,
  onChange,
  onSave,
  onQuickOpen,
}: MonacoCodeEditorProps) {
  const isDark = useSystemDarkMode();
  const onSaveRef = useRef(onSave);
  const onQuickOpenRef = useRef(onQuickOpen);

  useEffect(() => {
    onSaveRef.current = onSave;
  }, [onSave]);

  useEffect(() => {
    onQuickOpenRef.current = onQuickOpen;
  }, [onQuickOpen]);

  const handleMount: OnMount = (editorInstance, monacoInstance) => {
    editorInstance.addCommand(
      monacoInstance.KeyMod.CtrlCmd | monacoInstance.KeyCode.KeyS,
      () => onSaveRef.current(),
    );
    editorInstance.addCommand(
      monacoInstance.KeyMod.CtrlCmd | monacoInstance.KeyCode.KeyP,
      () => onQuickOpenRef.current(),
    );
  };

  return (
    <div className="ide-monaco-host">
      <Editor
        path={path}
        language={detectMonacoLanguage(path)}
        theme={isDark ? "vs-dark" : "vs"}
        value={value}
        onChange={(next) => onChange(next ?? "")}
        onMount={handleMount}
        loading={<div className="ide-editor-loading">Loading editor…</div>}
        options={{
          automaticLayout: true,
          fontSize: 13.5,
          lineHeight: 21,
          fontFamily:
            'ui-monospace, "SF Mono", Menlo, Monaco, Consolas, "Liberation Mono", monospace',
          minimap: { enabled: false },
          scrollBeyondLastLine: false,
          wordWrap: "on",
          tabSize: 2,
          renderWhitespace: "selection",
          smoothScrolling: true,
          cursorBlinking: "smooth",
          bracketPairColorization: { enabled: true },
          padding: { top: 12, bottom: 16 },
        }}
      />
    </div>
  );
}
