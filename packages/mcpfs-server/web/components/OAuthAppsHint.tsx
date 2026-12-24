import { KeyRoundIcon } from "lucide-react";

interface OAuthAppsHintProps {
  readonly onNavigate?: (path: string) => void;
  readonly onBeforeNavigate?: () => void;
}

export function OAuthAppsHint({ onNavigate, onBeforeNavigate }: OAuthAppsHintProps) {
  return (
    <div className="oauth-apps-hint">
      <KeyRoundIcon size={13} aria-hidden="true" className="oauth-apps-hint-icon" />
      <span>
        Have a Google/OAuth app? Save it once in{" "}
        <a
          href="/oauth_apps"
          className="oauth-apps-hint-link"
          onClick={(e) => {
            if (!onNavigate) return;
            if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
            e.preventDefault();
            onBeforeNavigate?.();
            onNavigate("/oauth_apps");
          }}
        >
          OAuth Apps
        </a>{" "}
        and it will be reused automatically.
      </span>
    </div>
  );
}
