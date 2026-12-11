import { Check, Search, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import type {
  WaitlistKeystoneMetrics,
  WaitlistLeadRecord,
  WaitlistLeadStatus,
} from "../../shared/types.ts";
import { admitLeads, deleteLead } from "../api.ts";

interface WaitlistPanelProps {
  readonly leads: readonly WaitlistLeadRecord[];
  readonly statusFilter: WaitlistLeadStatus | "all";
  readonly onChangeFilter: (next: WaitlistLeadStatus | "all") => void;
  readonly onMutated: () => Promise<void>;
  readonly keystone?: WaitlistKeystoneMetrics;
  readonly error: string | null;
}

const FILTER_OPTIONS: ReadonlyArray<{
  readonly value: WaitlistLeadStatus | "all";
  readonly label: string;
}> = [
  { value: "all", label: "All" },
  { value: "waitlisted", label: "Waitlisted" },
  { value: "admitted", label: "Admitted" },
];

function formatDate(ts: number): string {
  return new Date(ts).toISOString().slice(0, 16).replace("T", " ");
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function WaitlistPanel({
  leads,
  statusFilter,
  onChangeFilter,
  onMutated,
  keystone,
  error,
}: WaitlistPanelProps) {
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [busyEmail, setBusyEmail] = useState<string | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return leads;
    return leads.filter(
      (lead) =>
        lead.email.toLowerCase().includes(needle) ||
        (lead.desiredUsername ?? "").toLowerCase().includes(needle),
    );
  }, [leads, query]);

  const waitlistedInView = useMemo(
    () => filtered.filter((l) => l.status === "waitlisted"),
    [filtered],
  );

  function toggleSelect(email: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(email)) {
        next.delete(email);
      } else {
        next.add(email);
      }
      return next;
    });
  }

  function toggleAllWaitlisted() {
    if (waitlistedInView.length > 0 && waitlistedInView.every((l) => selected.has(l.email))) {
      setSelected(new Set());
    } else {
      setSelected(new Set(waitlistedInView.map((l) => l.email)));
    }
  }

  async function handleAdmit(email: string) {
    setBusyEmail(email);
    setActionError(null);
    try {
      await admitLeads([email]);
      setSelected((prev) => {
        const next = new Set(prev);
        next.delete(email);
        return next;
      });
      await onMutated();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Failed to admit lead");
    } finally {
      setBusyEmail(null);
    }
  }

  async function handleBulkAdmit() {
    const emails = Array.from(selected);
    if (emails.length === 0) return;
    setBulkBusy(true);
    setActionError(null);
    try {
      await admitLeads(emails);
      setSelected(new Set());
      await onMutated();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Failed to admit leads");
    } finally {
      setBulkBusy(false);
    }
  }

  async function handleDelete(email: string) {
    if (!window.confirm(`Delete waitlist record for ${email}?`)) return;
    setBusyEmail(email);
    setActionError(null);
    try {
      await deleteLead(email);
      setSelected((prev) => {
        const next = new Set(prev);
        next.delete(email);
        return next;
      });
      await onMutated();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Failed to delete lead");
    } finally {
      setBusyEmail(null);
    }
  }

  const displayError = actionError ?? error;

  return (
    <section className="panel">
      <div className="panel-hd">
        <div className="panel-hd-left">
          <span className="panel-title">Waitlist</span>
          <div className="segmented" role="tablist">
            {FILTER_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                className={statusFilter === opt.value ? "active" : undefined}
                onClick={() => onChangeFilter(opt.value)}
              >
                {opt.label}
              </button>
            ))}
          </div>
          <div className="search-box">
            <Search size={13} className="search-icon" />
            <input
              type="search"
              placeholder="Search email or @handle..."
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              aria-label="Search waitlist"
            />
          </div>
        </div>
        <div className="panel-hd-right">
          {selected.size > 0 && (
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={bulkBusy}
              onClick={() => void handleBulkAdmit()}
            >
              <Check size={12} />
              <span>{bulkBusy ? "Admitting..." : `Admit ${selected.size}`}</span>
            </button>
          )}
          <span className="panel-meta">
            {keystone
              ? `KeystoneDB · ${keystone.shardCount} ${keystone.shardCount === 1 ? "shard" : "shards"} · ${keystone.totalRows} keys · ${formatBytes(keystone.totalLiveBytes)} · `
              : ""}
            {filtered.length} shown
          </span>
        </div>
      </div>

      {displayError && <div className="panel-alert">{displayError}</div>}

      <div className="table-scroll">
        {filtered.length === 0 ? (
          <div className="empty">No data</div>
        ) : (
          <table>
            <thead>
              <tr>
                <th style={{ width: 32 }}>
                  {waitlistedInView.length > 0 && (
                    <input
                      type="checkbox"
                      aria-label="Select all waitlisted"
                      checked={waitlistedInView.every((l) => selected.has(l.email))}
                      onChange={toggleAllWaitlisted}
                    />
                  )}
                </th>
                <th>Email</th>
                <th>Handle</th>
                <th>Status</th>
                <th>Source</th>
                <th>Created</th>
                <th className="num">Attempts</th>
                <th className="num">Actions</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((lead) => (
                <tr key={lead.email}>
                  <td>
                    {lead.status === "waitlisted" && (
                      <input
                        type="checkbox"
                        aria-label={`Select ${lead.email}`}
                        checked={selected.has(lead.email)}
                        onChange={() => toggleSelect(lead.email)}
                      />
                    )}
                  </td>
                  <td className="mono">{lead.email}</td>
                  <td className="mono">
                    {lead.desiredUsername ? `@${lead.desiredUsername}` : "—"}
                  </td>
                  <td>
                    <span className={`pill ${lead.status === "admitted" ? "ok" : "warn"}`}>
                      {lead.status}
                    </span>
                  </td>
                  <td>
                    <span className="pill neutral">{lead.source}</span>
                  </td>
                  <td className="mono muted">{formatDate(lead.createdAt)}</td>
                  <td className="num">{lead.attempts}</td>
                  <td className="num">
                    <div className="row-actions">
                      {lead.status !== "admitted" && (
                        <button
                          type="button"
                          className="btn btn-sm btn-primary"
                          disabled={busyEmail === lead.email}
                          onClick={() => void handleAdmit(lead.email)}
                        >
                          <Check size={12} />
                          <span>Admit</span>
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn btn-sm btn-danger"
                        disabled={busyEmail === lead.email}
                        onClick={() => void handleDelete(lead.email)}
                      >
                        <Trash2 size={12} />
                        <span>Delete</span>
                      </button>
                    </div>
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
