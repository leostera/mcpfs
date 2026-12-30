import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "@ui-sdk/react/menu";
import {
  ChevronDownIcon,
  LogOutIcon,
  PlusIcon,
  RefreshCwIcon,
  SettingsIcon,
  SparklesIcon,
} from "lucide-react";
import { useEffect, useLayoutEffect, useRef } from "react";
import { McpfsLogo } from "./Logo";
import { ThemeSegmentedControl } from "./ThemeToggle";

interface NavbarProps {
  readonly pathname: string;
  readonly username: string;
  readonly syncing: boolean;
  readonly notification?: string | null;
  readonly onNavigate: (path: string) => void;
  readonly onOpenOnboard: () => void;
  readonly onOpenAddCustom: () => void;
  readonly onSyncTools: () => Promise<void>;
  readonly onSignOut: () => Promise<void>;
}

const NAV_ITEMS = [
  { path: "/mcp_servers", label: "MCP Servers" },
  { path: "/oauth_apps", label: "OAuth Apps" },
  { path: "/skills", label: "Skills" },
  { path: "/workspaces", label: "Workspaces" },
  { path: "/access", label: "Access" },
  { path: "/activity", label: "Activity" },
] as const;

export function Navbar({
  pathname,
  username,
  syncing,
  notification,
  onNavigate,
  onOpenOnboard,
  onOpenAddCustom,
  onSyncTools,
  onSignOut,
}: NavbarProps) {
  const navRef = useRef<HTMLElement>(null);
  const headerRef = useRef<HTMLElement>(null);

  useLayoutEffect(() => {
    const header = headerRef.current;
    if (!header) return;
    const root = document.documentElement;
    const measureHeader = () => {
      root.style.setProperty("--topbar-height", `${header.getBoundingClientRect().height}px`);
    };
    // Status feedback gets a real row; IDE/sidebar offsets follow its actual height.
    measureHeader();
    const observer = new ResizeObserver(measureHeader);
    observer.observe(header);
    return () => {
      observer.disconnect();
      root.style.removeProperty("--topbar-height");
    };
  }, []);

  useEffect(() => {
    const nav = navRef.current;
    if (!nav) return;

    // Reveal deep-linked tabs without moving the document or stealing keyboard focus.
    function revealActiveLink() {
      if (!nav) return;
      const active = nav.querySelector<HTMLElement>('[aria-current="page"]');
      if (!active) return;
      const viewport = nav.getBoundingClientRect();
      const link = active.getBoundingClientRect();
      if (link.left < viewport.left) nav.scrollLeft += link.left - viewport.left - 4;
      else if (link.right > viewport.right) nav.scrollLeft += link.right - viewport.right + 4;
    }

    revealActiveLink();
    const observer = new ResizeObserver(revealActiveLink);
    observer.observe(nav);
    return () => observer.disconnect();
  }, [pathname]);

  return (
    <header ref={headerRef} className="topbar">
      <div className="topbar-left">
        <a
          href="/mcp_servers"
          className="brand-link"
          onClick={(e) => {
            if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
            e.preventDefault();
            onNavigate("/mcp_servers");
          }}
        >
          <McpfsLogo size={22} />
          <span className="brand-name">mcpfs</span>
        </a>

        <nav ref={navRef} className="topbar-nav" aria-label="Primary">
          {NAV_ITEMS.map((item) => {
            const active =
              pathname === item.path ||
              pathname.startsWith(`${item.path}/`) ||
              (item.path === "/workspaces" && pathname.startsWith("/w/"));
            return (
              <a
                key={item.path}
                href={item.path}
                className="nav-link"
                aria-current={active ? "page" : undefined}
                data-active={active ? "true" : undefined}
                onClick={(e) => {
                  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                  e.preventDefault();
                  onNavigate(item.path);
                }}
              >
                {item.label}
              </a>
            );
          })}
        </nav>
      </div>

      <div className="topbar-right">
        <button
          type="button"
          className="onboard-btn"
          aria-label="Onboard your agent"
          title="Onboard your agent"
          onClick={onOpenOnboard}
        >
          <SparklesIcon size={14} aria-hidden="true" />
          <span>Onboard your agent</span>
        </button>

        <Menu
          onAction={async (value) => {
            if (value === "add-custom") {
              onOpenAddCustom();
            } else if (value === "sync") {
              await onSyncTools();
            } else if (value === "settings") {
              onNavigate("/settings");
            } else if (value === "sign-out") {
              await onSignOut();
            }
          }}
        >
          <MenuTrigger
            className="user-menu-trigger"
            aria-label={`Account menu for @${username}`}
            title={`@${username}`}
          >
            <span className="user-handle">@{username}</span>
            <ChevronDownIcon size={14} aria-hidden="true" className="user-chevron" />
          </MenuTrigger>
          <MenuContent className="menu-content" align="end" sideOffset={6}>
            <MenuItem value="add-custom" className="menu-item">
              <PlusIcon size={14} aria-hidden="true" />
              <span>Add custom MCP…</span>
            </MenuItem>
            <MenuItem value="sync" className="menu-item" disabled={syncing}>
              <RefreshCwIcon
                size={14}
                aria-hidden="true"
                className={syncing ? "spin" : undefined}
              />
              <span>{syncing ? "Syncing tools…" : "Sync tools"}</span>
            </MenuItem>
            <MenuItem value="settings" className="menu-item">
              <SettingsIcon size={14} aria-hidden="true" />
              <span>Settings</span>
            </MenuItem>
            <MenuSeparator className="menu-sep" />
            <div className="menu-theme-row">
              <ThemeSegmentedControl compact />
            </div>
            <MenuSeparator className="menu-sep" />
            <MenuItem value="sign-out" className="menu-item menu-item-danger">
              <LogOutIcon size={14} aria-hidden="true" />
              <span>Sign out</span>
            </MenuItem>
          </MenuContent>
        </Menu>
      </div>
      {notification ? <div className="toast" role="status" aria-live="polite">{notification}</div> : null}
    </header>
  );
}
