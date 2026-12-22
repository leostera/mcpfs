import { useEffect, useState } from "react";
import type { CuratedAppEntry } from "../../src/account/catalog/types";

interface AppLogoProps {
  readonly curated?: CuratedAppEntry;
  readonly logoUrl?: string;
  readonly fallbackColor?: string;
  readonly title: string;
  readonly size?: "md" | "lg";
}

export function AppLogo({
  curated,
  logoUrl,
  fallbackColor,
  title,
  size = "md",
}: AppLogoProps) {
  const resolvedLogoUrl = logoUrl ?? curated?.logoUrl;
  const [imgFailed, setImgFailed] = useState(false);

  useEffect(() => {
    setImgFailed(false);
  }, [resolvedLogoUrl]);

  const sizeClass = size === "lg" ? " app-icon-lg" : "";

  if (resolvedLogoUrl && !imgFailed) {
    const px = size === "lg" ? 28 : 22;
    return (
      <span className={`app-icon-badge app-icon-logo${sizeClass}`} aria-hidden="true">
        <img
          src={resolvedLogoUrl}
          alt=""
          width={px}
          height={px}
          loading="lazy"
          decoding="async"
          fetchPriority="low"
          onError={() => setImgFailed(true)}
        />
      </span>
    );
  }

  const color = curated?.color ?? fallbackColor;

  return (
    <span
      className={`app-icon-badge${sizeClass}`}
      style={color ? { backgroundColor: color, color: "#ffffff" } : undefined}
      aria-hidden="true"
    >
      <span>{title.slice(0, 2).toUpperCase()}</span>
    </span>
  );
}
