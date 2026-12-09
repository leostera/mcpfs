import { useEffect, useState } from "react";
import type { CuratedAppEntry } from "../../src/account/catalog/types";

interface AppLogoProps {
  readonly curated?: CuratedAppEntry;
  readonly fallbackColor?: string;
  readonly fallbackSvg?: string;
  readonly title: string;
  readonly size?: "md" | "lg";
}

export function AppLogo({
  curated,
  fallbackColor,
  fallbackSvg,
  title,
  size = "md",
}: AppLogoProps) {
  const [imgFailed, setImgFailed] = useState(false);

  useEffect(() => {
    setImgFailed(false);
  }, [curated?.logoUrl]);

  const sizeClass = size === "lg" ? " app-icon-lg" : "";

  if (curated && !imgFailed) {
    const px = size === "lg" ? 28 : 22;
    return (
      <span className={`app-icon-badge app-icon-logo${sizeClass}`} aria-hidden="true">
        <img
          src={curated.logoUrl}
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
  const svg = curated?.iconSvg ?? fallbackSvg;

  return (
    <span
      className={`app-icon-badge${sizeClass}`}
      style={color ? { backgroundColor: color, color: "#ffffff" } : undefined}
      aria-hidden="true"
      dangerouslySetInnerHTML={svg ? { __html: svg } : undefined}
    >
      {svg ? undefined : title.slice(0, 2).toUpperCase()}
    </span>
  );
}
