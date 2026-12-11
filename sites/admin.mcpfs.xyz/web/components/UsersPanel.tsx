import { Search, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import type { WaitlistLeadRecord } from "../../shared/types.ts";
import { deleteLead } from "../api.ts";

interface UsersPanelProps {
  readonly users: readonly WaitlistLeadRecord[];
  readonly error: string | null;
  readonly onMutated: () => Promise<void>;
}

function formatDate(ts: number | null): string {
  if (!ts) return "—";
  return new Date(ts).toISOString().slice(0, 16).replace("T", " ");
}

export function UsersPanel({ users, error, onMutated }: UsersPanelProps) {
  const [query, setQuery] = useState("");
  const [busyEmail, setBusyEmail] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return users;
    return users.filter(
      (u) =>
        u.email.toLowerCase().includes(needle) ||
        (u.desiredUsername ?? "").toLowerCase().includes(needle),
    );
  }, [users, query]);

  async function handleDelete(email: string) {
    if (!window.confirm(`Delete admitted record for ${email}?`)) return;
    setBusyEmail(email);
    setActionError(null);
    try {
      await deleteLead(email);
      await onMutated();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Failed to delete record");
    } finally {
      setBusyEmail(null);
    }
  }

  const displayError = actionError ?? error;

  return (
    <section className="panel">
      <div className="panel-hd">
        <div className="panel-hd-left">
          <span className="panel-title">Admitted users</span>
          <div className="search-box">
            <Search size={13} className="search-icon" />
            <input
              type="search"
              placeholder="Filter email or @handle..."
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              aria-label="Filter admitted users"
            />
          </div>
        </div>
        <span className="panel-meta">{filtered.length} users</span>
      </div>

      {displayError && <div className="panel-alert">{displayError}</div>}

      <div className="table-scroll">
        {filtered.length === 0 ? (
          <div className="empty">No data</div>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Email</th>
                <th>Handle</th>
                <th>Source</th>
                <th>Admitted</th>
                <th>First seen</th>
                <th className="num">Attempts</th>
                <th className="num">Action</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((user) => (
                <tr key={user.email}>
                  <td className="mono">{user.email}</td>
                  <td className="mono">
                    {user.desiredUsername ? `@${user.desiredUsername}` : "—"}
                  </td>
                  <td>
                    <span className="pill neutral">{user.source}</span>
                  </td>
                  <td className="mono muted">{formatDate(user.admittedAt)}</td>
                  <td className="mono muted">{formatDate(user.createdAt)}</td>
                  <td className="num">{user.attempts}</td>
                  <td className="num">
                    <button
                      type="button"
                      className="btn btn-sm btn-danger"
                      disabled={busyEmail === user.email}
                      onClick={() => void handleDelete(user.email)}
                    >
                      <Trash2 size={12} />
                      <span>Delete</span>
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </section>
  );
}
