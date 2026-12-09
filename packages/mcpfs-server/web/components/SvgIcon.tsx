import type { ReactElement } from "react";
import { parseSvgIcon, type SvgShape } from "./svg-icon-parser";

function renderShape(shape: SvgShape, idx: number): ReactElement {
  switch (shape.tag) {
    case "path":
      return <path key={idx} d={shape.d} />;
    case "circle":
      return <circle key={idx} cx={shape.cx} cy={shape.cy} r={shape.r} />;
    case "rect":
      return (
        <rect
          key={idx}
          x={shape.x}
          y={shape.y}
          width={shape.width}
          height={shape.height}
          rx={shape.rx}
          ry={shape.ry}
        />
      );
    case "ellipse":
      return <ellipse key={idx} cx={shape.cx} cy={shape.cy} rx={shape.rx} ry={shape.ry} />;
    case "line":
      return <line key={idx} x1={shape.x1} y1={shape.y1} x2={shape.x2} y2={shape.y2} />;
    case "polygon":
      return <polygon key={idx} points={shape.points} />;
    case "polyline":
      return <polyline key={idx} points={shape.points} />;
  }
}

export function SvgIcon({ svg, fallback }: { readonly svg?: string; readonly fallback: string }): ReactElement {
  const parsed = svg ? parseSvgIcon(svg) : null;
  if (!parsed) {
    return <>{fallback}</>;
  }
  return (
    <svg
      viewBox={parsed.viewBox}
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {parsed.shapes.map((shape, idx) => renderShape(shape, idx))}
    </svg>
  );
}
