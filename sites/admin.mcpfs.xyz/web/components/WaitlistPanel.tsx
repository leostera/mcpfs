import { useState } from "react";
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

function formatEpochMs(ms: number): string {
  return new Date(ms).toISOString().slice(0, 16).replace("T", " ");
}

export function WaitlistPanel({
  leads,
  statusFilter,
  onChangeFilter,
  onMutated,
  keystone,
  error,
}: WaitlistPanelProps) {
  const [busyEmail, setBusyEmail] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  async function handleAdmit(email: string) {
    setBusyEmail(email);
    setActionError(null);
    try {
      await admitLeads([email]);
      await onMutated();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Failed to admit lead");
    } finally {
      setBusyEmail(null);
    }
  }

  async function handleDelete(email: string) {
    if (!window.confirm(`Delete waitlist lead ${email}?`)) return;
    setBusyEmail(email);
    setActionError(null);
    try {
      await deleteLead(email);
      await onMutated();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Failed to delete lead");
    } finally {
      setBusyEmail(null);
    }
  }

  return (
    <section className="panel">
      <div className="panel-hd">
        <div className="panel-hd-left">
          <span className="panel-title">Waitlist</span>
          <div className="lead-tabs" role="tablist">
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
        </div>
        <span className="panel-meta">
          {keystone
            ? `KeystoneDB · ${keystone.shardCount} ${keystone.shardCount === 1 ? "shard" : "shards"} · ${keystone.totalRows} keys · `
            : ""}
          {leads.length} shown
        </span>
      </div>
      {(error || actionError) && (
        <div className="panel-body">
          <div className="err-text">{error ?? actionError}</div>
        </div>
      )}
      <div className="panel-body tight">
        {leads.length === 0 ? (
          <div className="empty">No data</div>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Email</th>
                <th>Status</th>
                <th>Username</th>
                <th>Source</th>
                <th className="num">Attempts</th>
                <th>Created (UTC)</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {leads.map((lead) => {
                const badgeClass = lead.status === "admitted" ? "badge-ok" : "badge-warn";
                const busy = busyEmail === lead.email;
                return (
                  <tr key={lead.email}>
                    <td className="mono">{lead.email}</td>
                    <td>
                      <span className={`badge ${badgeClass}`}>{lead.status}</span>
                    </td>
                    <td className="mono">{lead.desiredUsername ?? "—"}</td>
                    <td className="mono">{lead.source}</td>
                    <td className="num">{lead.attempts}</td>
                    <td className="mono">{formatEpochMs(lead.createdAt)}</td>
                    <td className="actions">
                      {lead.status !== "admitted" && (
                        <button
                          type="button"
                          className="btn btn-accent btn-sm"
                          disabled={busy}
                          onClick={() => handleAdmit(lead.email)}
                        >
                          Admit
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn btn-danger btn-sm"
                        disabled={busy}
                        onClick={() => handleDelete(lead.email)}
                      >
                        Delete
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </section>
  );
}
