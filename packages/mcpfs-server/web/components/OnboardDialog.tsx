import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@ui-sdk/react/dialog";
import { GlobeIcon, TerminalIcon, XIcon } from "lucide-react";
import { CopyButton } from "./Logo";

interface OnboardDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly mcpUrl: string;
}

export function OnboardDialog({ open, onOpenChange, mcpUrl }: OnboardDialogProps) {
  const host = typeof window !== "undefined" ? window.location.hostname.toLowerCase() : "mcpfs.xyz";
  const origin = typeof window !== "undefined" ? window.location.origin : "https://mcpfs.xyz";
  const isPublicHost = host === "mcpfs.xyz" || host.endsWith(".mcpfs.xyz");
  const setupGuideUrl = isPublicHost ? "https://mcpfs.xyz/setup.md" : `${origin}/setup.md`;
  const setupCmd = isPublicHost
    ? "mcpfs setup --email <email> --username <username>"
    : `mcpfs setup --server ${origin} --email <email> --username <username>`;
  const cloudPrompt = `Connect to my mcpfs server at ${mcpUrl} and list my available tools.`;
  const localPrompt =
    `Set up mcpfs on this machine following ${setupGuideUrl}: install it globally with npm install -g mcpfs-cli (or cargo install mcpfs), ask me for my email and desired username, tell me to click the sign-in link in my email (do not ask for a code), run \`${setupCmd}\`, and offer to run \`mcpfs migrate\`. Then use /Users/Shared/mcpfs/servers via codemode.`;

  return (
    <Dialog open={open} onOpenChange={(next) => onOpenChange(next)}>
      <DialogBackdrop className="dialog-backdrop" />
      <DialogContent className="dialog-content dialog-onboard">
        <div className="dialog-header">
          <div>
            <DialogTitle className="dialog-title">Onboard your agent</DialogTitle>
            <DialogDescription className="sr-only">
              Copy a prompt for your cloud or local agent
            </DialogDescription>
          </div>
          <DialogClose className="icon-btn" aria-label="Close">
            <XIcon size={16} aria-hidden="true" />
          </DialogClose>
        </div>

        <div className="onboard-sections">
          <div className="onboard-block">
            <div className="onboard-block-top">
              <div className="onboard-block-meta">
                <div className="onboard-block-head">
                  <GlobeIcon size={15} aria-hidden="true" />
                  <span className="onboard-block-title">Cloud agent</span>
                </div>
                <span className="onboard-block-sub">ChatGPT, Claude, Managed Agents</span>
              </div>
              <CopyButton
                value={cloudPrompt}
                label="Copy prompt"
                ariaLabel="Copy cloud agent prompt"
              />
            </div>
            <pre className="onboard-prompt-box mono">{cloudPrompt}</pre>
          </div>

          <div className="onboard-block">
            <div className="onboard-block-top">
              <div className="onboard-block-meta">
                <div className="onboard-block-head">
                  <TerminalIcon size={15} aria-hidden="true" />
                  <span className="onboard-block-title">Local agent</span>
                </div>
                <span className="onboard-block-sub">Pi, Claude Code, Codex, Cursor</span>
              </div>
              <CopyButton
                value={localPrompt}
                label="Copy prompt"
                ariaLabel="Copy local agent prompt"
              />
            </div>
            <pre className="onboard-prompt-box mono">{localPrompt}</pre>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
