import { describe, expect, it } from "vitest";
import { CURATED_MCP_APPS } from "../../src/account/catalog/apps-catalog";
import { CONNECTOR_TEMPLATES } from "../../src/connectors/templates";
import { parseSvgIcon } from "../../web/components/svg-icon-parser";

describe("SvgIcon parser", () => {
  it("parses every curated MCP app and connector template icon into safe geometric primitives", () => {
    for (const app of CURATED_MCP_APPS) {
      const parsed = parseSvgIcon(app.iconSvg);
      expect(parsed, `curated app icon ${app.id}`).not.toBeNull();
      expect(parsed?.shapes.length, `curated app shapes ${app.id}`).toBeGreaterThan(0);
    }
    for (const tpl of CONNECTOR_TEMPLATES) {
      const parsed = parseSvgIcon(tpl.iconSvg);
      expect(parsed, `connector template icon ${tpl.id}`).not.toBeNull();
      expect(parsed?.shapes.length, `connector template shapes ${tpl.id}`).toBeGreaterThan(0);
    }
  });

  it("drops script tags, foreignObject, and event handler attributes", () => {
    const hostile =
      '<svg viewBox="0 0 24 24" onload="alert(1)"><script>alert(1)</script><foreignObject><img src=x onerror=alert(1)/></foreignObject><path d="M2 2h20" onclick="alert(2)"/></svg>';
    const parsed = parseSvgIcon(hostile);
    expect(parsed).toEqual({
      viewBox: "0 0 24 24",
      shapes: [{ tag: "path", d: "M2 2h20" }],
    });
    expect(parseSvgIcon("<svg><script>alert(1)</script></svg>")).toBeNull();
  });
});
