export function esc(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

const TS_KEYWORDS = new Set([
  "import",
  "from",
  "export",
  "const",
  "let",
  "await",
  "async",
  "function",
  "return",
  "if",
  "else",
  "for",
  "of",
  "new",
  "type",
  "interface",
  "true",
  "false",
  "null",
]);

/** Lightweight zero-dependency syntax highlighter for TypeScript & JSON code blocks. */
export function paintCode(src: string): string {
  return src
    .split("\n")
    .map((line) => {
      const commentIdx = line.indexOf("//");
      const codePart = commentIdx >= 0 ? line.slice(0, commentIdx) : line;
      const commentPart = commentIdx >= 0 ? line.slice(commentIdx) : "";
      const highlighted = codePart.replace(
        /("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`|\b\d+(?:\.\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b)/g,
        (tok) => {
          if (tok.startsWith('"') || tok.startsWith("'") || tok.startsWith("`")) {
            return `<span class="str">${esc(tok)}</span>`;
          }
          if (/^\d/.test(tok)) {
            return `<span class="num">${esc(tok)}</span>`;
          }
          if (TS_KEYWORDS.has(tok)) {
            return `<span class="kw">${esc(tok)}</span>`;
          }
          return esc(tok);
        },
      );
      return commentPart ? `${highlighted}<span class="c">${esc(commentPart)}</span>` : highlighted;
    })
    .join("\n");
}
