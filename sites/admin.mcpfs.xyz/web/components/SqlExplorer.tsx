import { Copy, Play, Save, X } from "lucide-react";
import { useEffect, useState, type KeyboardEvent, type RefObject } from "react";
import type { SavedQuery, SqlQueryResult } from "../../shared/types.ts";
import { deleteSavedQuery, runSqlQuery, saveSqlQuery } from "../api.ts";
import { DataTable } from "./DataTable.tsx";

interface SqlExplorerProps {
  readonly queries: readonly SavedQuery[];
  readonly onQueriesChanged: () => Promise<void>;
  readonly inputRef: RefObject<HTMLTextAreaElement | null>;
}

export function SqlExplorer({ queries, onQueriesChanged, inputRef }: SqlExplorerProps) {
  const [sql, setSql] = useState("");
  const [saveName, setSaveName] = useState("");
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<SqlQueryResult | null>(null);
  const [statusText, setStatusText] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!sql && queries[0]) {
      setSql(queries[0].sql);
    }
  }, [queries, sql]);

  async function execute(queryToRun: string) {
    setRunning(true);
    setError(null);
    setStatusText("Running...");
    try {
      const res = await runSqlQuery(queryToRun);
      setResult(res);
      setStatusText(`${res.rowCount} rows · ${res.durationMs} ms`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "SQL query failed");
      setStatusText("");
    } finally {
      setRunning(false);
    }
  }

  async function handleSave() {
    setError(null);
    try {
      await saveSqlQuery(saveName, sql);
      setSaveName("");
      await onQueriesChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save query");
    }
  }

  async function handleDelete(id: string) {
    setError(null);
    try {
      await deleteSavedQuery(id);
      await onQueriesChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to delete query");
    }
  }

  async function handleCopyJson() {
    if (!result) return;
    await navigator.clipboard.writeText(JSON.stringify(result.rows, null, 2));
    setStatusText("Copied JSON");
  }

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      e.preventDefault();
      void execute(sql);
    }
  }

  return (
    <section className="panel">
      <div className="panel-hd">
        <span className="panel-title">
          SQL explorer (read-only · events.analyticsEngine.mcpfs_events)
        </span>
        <span className="panel-meta">
          <span className="kbd">/</span> focus · <span className="kbd">⌘↵</span> run
        </span>
      </div>
      <div className="panel-body">
        <div className="sql-chips">
          {queries.map((q) => (
            <span className="chip" key={q.id}>
              <button
                type="button"
                className="chip-load"
                onClick={() => {
                  setSql(q.sql);
                  void execute(q.sql);
                }}
              >
                {q.name}
              </button>
              {!q.builtin && (
                <button
                  type="button"
                  className="chip-del"
                  title="Delete saved query"
                  onClick={() => void handleDelete(q.id)}
                >
                  <X size={12} />
                </button>
              )}
            </span>
          ))}
        </div>

        <textarea
          ref={inputRef}
          className="sql-textarea"
          spellCheck={false}
          value={sql}
          onChange={(e) => setSql(e.target.value)}
          onKeyDown={handleKeyDown}
        />

        <div className="sql-toolbar">
          <div className="panel-hd-left">
            <button
              type="button"
              className="btn btn-primary"
              disabled={running || !sql.trim()}
              onClick={() => void execute(sql)}
            >
              <Play size={12} />
              <span>Run SQL</span>
            </button>
            <button
              type="button"
              className="btn"
              disabled={!result}
              onClick={() => void handleCopyJson()}
            >
              <Copy size={12} />
              <span>Copy JSON</span>
            </button>
            {statusText && <span className="panel-meta">{statusText}</span>}
          </div>

          <div className="sql-save-group">
            <input
              className="text-input"
              type="text"
              placeholder="Save query as..."
              maxLength={80}
              value={saveName}
              onChange={(e) => setSaveName(e.target.value)}
            />
            <button
              type="button"
              className="btn"
              disabled={!saveName.trim() || !sql.trim()}
              onClick={() => void handleSave()}
            >
              <Save size={12} />
              <span>Save</span>
            </button>
          </div>
        </div>

        {error && (
          <div className="banner-err" style={{ marginTop: 10, marginBottom: 0 }}>
            {error}
          </div>
        )}
      </div>

      {result && (
        <div className="table-scroll" style={{ borderTop: "1px solid var(--hair)" }}>
          <DataTable rows={result.rows} columns={result.columns} />
        </div>
      )}
    </section>
  );
}
