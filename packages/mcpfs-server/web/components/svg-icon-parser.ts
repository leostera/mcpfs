export type SvgShape =
  | { readonly tag: "path"; readonly d: string }
  | {
      readonly tag: "circle";
      readonly cx?: string;
      readonly cy?: string;
      readonly r?: string;
    }
  | {
      readonly tag: "rect";
      readonly x?: string;
      readonly y?: string;
      readonly width?: string;
      readonly height?: string;
      readonly rx?: string;
      readonly ry?: string;
    }
  | {
      readonly tag: "ellipse";
      readonly cx?: string;
      readonly cy?: string;
      readonly rx?: string;
      readonly ry?: string;
    }
  | {
      readonly tag: "line";
      readonly x1?: string;
      readonly y1?: string;
      readonly x2?: string;
      readonly y2?: string;
    }
  | { readonly tag: "polygon"; readonly points: string }
  | { readonly tag: "polyline"; readonly points: string };

export interface ParsedSvgIcon {
  readonly viewBox: string;
  readonly shapes: readonly SvgShape[];
}

const SVG_TAG_RE = /<svg\b([^>]*)>([\s\S]*?)<\/svg>/i;
const CHILD_TAG_RE = /<(path|circle|rect|ellipse|line|polygon|polyline)\b([^>]*?)\/?>(?:<\/\1>)?/gi;
const ATTR_RE = /([a-zA-Z0-9-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

function parseAttrs(raw: string): ReadonlyMap<string, string> {
  const attrs = new Map<string, string>();
  for (const match of raw.matchAll(ATTR_RE)) {
    const key = match[1]?.toLowerCase();
    const val = match[2] ?? match[3];
    if (key && val !== undefined) {
      attrs.set(key, val);
    }
  }
  return attrs;
}

function parseShape(tag: string, attrs: ReadonlyMap<string, string>): SvgShape | null {
  switch (tag) {
    case "path": {
      const d = attrs.get("d");
      return d ? { tag: "path", d } : null;
    }
    case "circle":
      return {
        tag: "circle",
        cx: attrs.get("cx"),
        cy: attrs.get("cy"),
        r: attrs.get("r"),
      };
    case "rect":
      return {
        tag: "rect",
        x: attrs.get("x"),
        y: attrs.get("y"),
        width: attrs.get("width"),
        height: attrs.get("height"),
        rx: attrs.get("rx"),
        ry: attrs.get("ry"),
      };
    case "ellipse":
      return {
        tag: "ellipse",
        cx: attrs.get("cx"),
        cy: attrs.get("cy"),
        rx: attrs.get("rx"),
        ry: attrs.get("ry"),
      };
    case "line":
      return {
        tag: "line",
        x1: attrs.get("x1"),
        y1: attrs.get("y1"),
        x2: attrs.get("x2"),
        y2: attrs.get("y2"),
      };
    case "polygon": {
      const points = attrs.get("points");
      return points ? { tag: "polygon", points } : null;
    }
    case "polyline": {
      const points = attrs.get("points");
      return points ? { tag: "polyline", points } : null;
    }
    default:
      return null;
  }
}

export function parseSvgIcon(svg: string): ParsedSvgIcon | null {
  const rootMatch = SVG_TAG_RE.exec(svg);
  if (!rootMatch) return null;
  const rootAttrs = parseAttrs(rootMatch[1] ?? "");
  const viewBox = rootAttrs.get("viewbox") ?? "0 0 24 24";
  const body = rootMatch[2] ?? "";
  const shapes: SvgShape[] = [];
  for (const match of body.matchAll(CHILD_TAG_RE)) {
    const tag = match[1]?.toLowerCase();
    if (!tag) continue;
    const shape = parseShape(tag, parseAttrs(match[2] ?? ""));
    if (shape) shapes.push(shape);
  }
  return shapes.length > 0 ? { viewBox, shapes } : null;
}
