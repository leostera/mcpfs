import { useCallback, useEffect, useRef, useState } from "react";
import { CheckIcon, CopyIcon } from "lucide-react";

export function McpfsLogo({ size = 22 }: { readonly size?: number }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 256 256"
      width={size}
      height={size}
      aria-hidden="true"
      className="brand-logo"
    >
      <defs>
        <linearGradient id="mcpfs-folder" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#4ecbb9" />
          <stop offset="0.55" stopColor="#229b8a" />
          <stop offset="1" stopColor="#156e61" />
        </linearGradient>
      </defs>
      <rect width="256" height="256" rx="56" fill="#131615" />
      <path
        fill="url(#mcpfs-folder)"
        d="M44 74 Q44 58 60 58 L104 58 Q114 58 121 66 L132 78 L196 78 Q212 78 212 94 L212 184 Q212 200 196 200 L60 200 Q44 200 44 184 Z"
      />
      <g
        fill="none"
        stroke="#131615"
        strokeWidth="14"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M98 112 L98 168" />
        <path d="M98 150 C98 128 158 144 158 122" />
      </g>
      <circle cx="98" cy="108" r="14" fill="#131615" />
      <circle cx="98" cy="170" r="14" fill="#131615" />
      <circle cx="158" cy="118" r="14" fill="#131615" />
      <circle cx="98" cy="108" r="5" fill="#4ecbb9" />
      <circle cx="98" cy="170" r="5" fill="#4ecbb9" />
      <circle cx="158" cy="118" r="5" fill="#4ecbb9" />
    </svg>
  );
}

export function CopyButton({
  value,
  label = "Copy",
  ariaLabel,
}: {
  readonly value: string;
  readonly label?: string;
  readonly ariaLabel?: string;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  }, [value]);

  return (
    <button
      type="button"
      className="copy-btn"
      data-copied={copied ? "true" : undefined}
      aria-label={ariaLabel ?? label}
      onClick={handleCopy}
    >
      <span className="icon-morph" aria-hidden="true">
        <CopyIcon className="icon-copy" size={14} />
        <CheckIcon className="icon-check" size={14} />
      </span>
      <span>{copied ? "Copied" : label}</span>
    </button>
  );
}
