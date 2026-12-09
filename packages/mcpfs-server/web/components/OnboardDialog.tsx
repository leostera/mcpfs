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
  const cliCommand = "npx mcpfs-cli setup";

  return (
    <Dialog open={open} onOpenChange={(next) => onOpenChange(next)}>
      <DialogBackdrop className="dialog-backdrop" />
      <DialogContent className="dialog-content dialog-onboard">
        <div className="dialog-header">
          <div>
            <DialogTitle className="dialog-title">Onboard your agent</DialogTitle>
            <DialogDescription className="sr-only">Connect via remote MCP or local CLI</DialogDescription>
          </div>
          <DialogClose className="icon-btn" aria-label="Close">
            <XIcon size={16} aria-hidden="true" />
          </DialogClose>
        </div>

        <div className="onboard-sections">
          <div className="onboard-block">
            <div className="onboard-block-head">
              <GlobeIcon size={15} aria-hidden="true" />
              <span className="onboard-block-title">Remote MCP</span>
            </div>
            <div className="code-copy-row">
              <code className="mono code-copy-value">{mcpUrl}</code>
              <CopyButton value={mcpUrl} ariaLabel="Copy remote MCP URL" />
            </div>
          </div>

          <div className="onboard-block">
            <div className="onboard-block-head">
              <TerminalIcon size={15} aria-hidden="true" />
              <span className="onboard-block-title">Local CLI</span>
            </div>
            <div className="code-copy-row">
              <code className="mono code-copy-value">{cliCommand}</code>
              <CopyButton value={cliCommand} ariaLabel="Copy local CLI setup command" />
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
