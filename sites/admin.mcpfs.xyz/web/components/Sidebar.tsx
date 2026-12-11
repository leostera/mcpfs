import {
  Activity,
  Database,
  LayoutDashboard,
  ListChecks,
  LogOut,
  Terminal,
  Users,
  X,
} from "lucide-react";
import type { AdminSectionId } from "../../shared/types.ts";

interface SidebarProps {
  readonly activeSection: AdminSectionId;
  readonly onSelectSection: (section: AdminSectionId) => void;
  readonly email: string;
  readonly waitlistedCount: number | null;
  readonly admittedCount: number | null;
  readonly onLogout: () => void;
  readonly mobileOpen: boolean;
  readonly onCloseMobile: () => void;
}

interface NavItem {
  readonly id: AdminSectionId;
  readonly label: string;
  readonly icon: typeof LayoutDashboard;
  readonly badge?: number | null;
}

export function Sidebar({
  activeSection,
  onSelectSection,
  email,
  waitlistedCount,
  admittedCount,
  onLogout,
  mobileOpen,
  onCloseMobile,
}: SidebarProps) {
  const navItems: readonly NavItem[] = [
    { id: "overview", label: "Overview", icon: LayoutDashboard },
    { id: "activity", label: "Activity", icon: Activity },
    { id: "users", label: "Users", icon: Users, badge: admittedCount },
    { id: "waitlist", label: "Waitlist", icon: ListChecks, badge: waitlistedCount },
    { id: "sql", label: "SQL", icon: Database },
    { id: "mcp", label: "MCP", icon: Terminal },
  ];

  function handleSelect(id: AdminSectionId) {
    onSelectSection(id);
    onCloseMobile();
  }

  return (
    <>
      {mobileOpen && (
        <div className="sidebar-backdrop" onClick={onCloseMobile} aria-hidden="true" />
      )}
      <aside className={`sidebar ${mobileOpen ? "open" : ""}`} aria-label="Admin navigation">
        <div className="sidebar-top">
          <div className="sidebar-brand">
            <span className="brand-mark" aria-hidden="true">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
                <rect
                  x="3"
                  y="4"
                  width="18"
                  height="16"
                  rx="3"
                  stroke="currentColor"
                  strokeWidth="1.9"
                />
                <path d="M3 9.5H21" stroke="currentColor" strokeWidth="1.9" />
                <path d="M9.5 9.5V20" stroke="currentColor" strokeWidth="1.9" />
              </svg>
            </span>
            <span className="brand-wordmark">mcpfs</span>
            <span className="brand-badge">admin</span>
          </div>
          <button
            type="button"
            className="sidebar-close"
            onClick={onCloseMobile}
            aria-label="Close navigation"
          >
            <X size={16} />
          </button>
        </div>

        <nav className="sidebar-nav">
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = activeSection === item.id;
            return (
              <button
                key={item.id}
                type="button"
                className={`nav-item ${active ? "active" : ""}`}
                aria-current={active ? "page" : undefined}
                onClick={() => handleSelect(item.id)}
              >
                <Icon size={15} className="nav-icon" />
                <span className="nav-label">{item.label}</span>
                {typeof item.badge === "number" && (
                  <span
                    className={`nav-badge ${item.id === "waitlist" && item.badge > 0 ? "warn" : ""}`}
                  >
                    {item.badge}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        <div className="sidebar-footer">
          <div className="sidebar-user" title={email}>
            <span className="user-avatar" aria-hidden="true">
              {email.slice(0, 1).toUpperCase()}
            </span>
            <span className="user-email">{email}</span>
          </div>
          <button type="button" className="sidebar-signout" onClick={onLogout}>
            <LogOut size={14} />
            <span>Sign out</span>
          </button>
        </div>
      </aside>
    </>
  );
}
