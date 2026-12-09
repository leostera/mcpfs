/**
 * Zero-dependency YAML frontmatter parser for Agent Skills (`SKILL.md`).
 *
 * Parses YAML frontmatter verbatim into a plain JSON object so SEP-2640
 * `skills/list` and `skills/get` preserve every author-written field
 * (`name`, `description`, `license`, `metadata`, `allowed-tools`, `tags`, etc.).
 */

const MAX_YAML_NESTING = 16;

export interface ExtractedFrontmatter {
  readonly yaml: string;
  readonly body: string;
}

export function extractYamlFrontmatterBlock(markdown: string): ExtractedFrontmatter | null {
  const normalized = markdown.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return null;
  }
  const lines = normalized.split("\n");
  for (let i = 1; i < lines.length; i++) {
    const trimmed = lines[i]?.trimEnd();
    if (trimmed === "---" || trimmed === "...") {
      return {
        yaml: lines.slice(1, i).join("\n"),
        body: lines.slice(i + 1).join("\n"),
      };
    }
  }
  return null;
}

export function parseYamlFrontmatter(markdown: string): Record<string, unknown> | null {
  const block = extractYamlFrontmatterBlock(markdown);
  if (!block) return null;
  const lines = block.yaml.split("\n");
  const state: ParseState = { lines, idx: 0 };
  skipIgnorableLines(state);
  if (state.idx >= state.lines.length) {
    return {};
  }
  const firstIndent = countLeadingSpaces(state.lines[state.idx] ?? "");
  const parsed = parseMapping(state, firstIndent, 0);
  if (!parsed) return null;
  skipIgnorableLines(state);
  if (state.idx < state.lines.length) {
    return null;
  }
  return parsed;
}

interface ParseState {
  readonly lines: readonly string[];
  idx: number;
}

function countLeadingSpaces(line: string): number {
  let n = 0;
  while (n < line.length && line[n] === " ") n++;
  return n;
}

function isIgnorableLine(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.length === 0 || trimmed.startsWith("#");
}

function skipIgnorableLines(state: ParseState): void {
  while (state.idx < state.lines.length && isIgnorableLine(state.lines[state.idx] ?? "")) {
    state.idx++;
  }
}

function stripInlineComment(raw: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "'" && !inDouble) {
      if (inSingle && raw[i + 1] === "'") {
        i++;
        continue;
      }
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      if (inDouble && raw[i - 1] === "\\") continue;
      inDouble = !inDouble;
      continue;
    }
    if (ch === "#" && !inSingle && !inDouble && (i === 0 || raw[i - 1] === " " || raw[i - 1] === "\t")) {
      return raw.slice(0, i).trimEnd();
    }
  }
  return raw.trimEnd();
}

function findKeyValueColon(text: string): number {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      if (inDouble && text[i - 1] === "\\") continue;
      inDouble = !inDouble;
      continue;
    }
    if (ch === ":" && !inSingle && !inDouble) {
      const next = text[i + 1];
      if (next === undefined || next === " " || next === "\t") {
        return i;
      }
    }
  }
  return -1;
}

function parseMapping(
  state: ParseState,
  baseIndent: number,
  depth: number,
): Record<string, unknown> | null {
  if (depth > MAX_YAML_NESTING) return null;
  const result: Record<string, unknown> = {};

  while (state.idx < state.lines.length) {
    skipIgnorableLines(state);
    if (state.idx >= state.lines.length) break;
    const line = state.lines[state.idx] ?? "";
    const indent = countLeadingSpaces(line);
    if (indent < baseIndent) break;
    if (indent > baseIndent) return null;

    const content = line.slice(indent);
    if (content.startsWith("- ") || content === "-") break;

    const colonIdx = findKeyValueColon(content);
    if (colonIdx === -1) return null;

    const rawKey = content.slice(0, colonIdx).trim();
    const key = unquoteKey(rawKey);
    if (!key) return null;

    const rest = stripInlineComment(content.slice(colonIdx + 1).trimStart());
    state.idx++;

    const value = parseFieldValue(state, rest, baseIndent, depth);
    if (value === PARSE_ERROR) return null;
    result[key] = value;
  }

  return result;
}

const PARSE_ERROR = Symbol("yaml_parse_error");

function parseFieldValue(
  state: ParseState,
  rest: string,
  parentIndent: number,
  depth: number,
): unknown {
  if (rest.length === 0) {
    return parseNestedBlock(state, parentIndent, depth);
  }
  const blockHeader = parseBlockScalarHeader(rest);
  if (blockHeader) {
    return parseBlockScalar(state, parentIndent, blockHeader.style, blockHeader.chomping);
  }
  return parseInlineValue(rest, depth);
}

function parseNestedBlock(state: ParseState, parentIndent: number, depth: number): unknown {
  skipIgnorableLines(state);
  if (state.idx >= state.lines.length) return null;
  const nextLine = state.lines[state.idx] ?? "";
  const nextIndent = countLeadingSpaces(nextLine);
  const nextTrimmed = nextLine.slice(nextIndent);

  // YAML allows sequence items at the same indent as the parent key
  if (nextIndent === parentIndent && (nextTrimmed.startsWith("- ") || nextTrimmed === "-")) {
    const seq = parseSequence(state, nextIndent, depth + 1);
    return seq === null ? PARSE_ERROR : seq;
  }
  if (nextIndent <= parentIndent) {
    return null;
  }
  if (nextTrimmed.startsWith("- ") || nextTrimmed === "-") {
    const seq = parseSequence(state, nextIndent, depth + 1);
    return seq === null ? PARSE_ERROR : seq;
  }
  const map = parseMapping(state, nextIndent, depth + 1);
  return map === null ? PARSE_ERROR : map;
}

function parseSequence(state: ParseState, baseIndent: number, depth: number): unknown[] | null {
  if (depth > MAX_YAML_NESTING) return null;
  const items: unknown[] = [];

  while (state.idx < state.lines.length) {
    skipIgnorableLines(state);
    if (state.idx >= state.lines.length) break;
    const line = state.lines[state.idx] ?? "";
    const indent = countLeadingSpaces(line);
    if (indent < baseIndent) break;
    if (indent > baseIndent) return null;

    const content = line.slice(indent);
    if (content !== "-" && !content.startsWith("- ")) break;

    const rest = content === "-" ? "" : stripInlineComment(content.slice(2).trimStart());
    state.idx++;

    if (rest.length === 0) {
      const nested = parseNestedBlock(state, baseIndent, depth);
      if (nested === PARSE_ERROR) return null;
      items.push(nested);
      continue;
    }

    const blockHeader = parseBlockScalarHeader(rest);
    if (blockHeader) {
      items.push(parseBlockScalar(state, baseIndent, blockHeader.style, blockHeader.chomping));
      continue;
    }

    // Inline mapping item inside a sequence, e.g. `- name: foo`
    const colonIdx = findKeyValueColon(rest);
    if (colonIdx !== -1 && !rest.startsWith("{") && !rest.startsWith("[")) {
      const itemIndent = baseIndent + 2;
      const rawKey = rest.slice(0, colonIdx).trim();
      const key = unquoteKey(rawKey);
      if (!key) return null;
      const valRest = rest.slice(colonIdx + 1).trimStart();
      const firstVal = parseFieldValue(state, valRest, itemIndent, depth + 1);
      if (firstVal === PARSE_ERROR) return null;
      const obj: Record<string, unknown> = { [key]: firstVal };
      skipIgnorableLines(state);
      if (state.idx < state.lines.length) {
        const nextLine = state.lines[state.idx] ?? "";
        if (countLeadingSpaces(nextLine) === itemIndent) {
          const more = parseMapping(state, itemIndent, depth + 1);
          if (!more) return null;
          Object.assign(obj, more);
        }
      }
      items.push(obj);
      continue;
    }

    const val = parseInlineValue(rest, depth + 1);
    if (val === PARSE_ERROR) return null;
    items.push(val);
  }

  return items;
}

function parseBlockScalarHeader(
  rest: string,
): { readonly style: "|" | ">"; readonly chomping: "clip" | "strip" | "keep" } | null {
  const match = /^([|>])([-+])?$/.exec(rest);
  if (!match) return null;
  const style = match[1] === "|" ? "|" : ">";
  const chompChar = match[2];
  const chomping = chompChar === "-" ? "strip" : chompChar === "+" ? "keep" : "clip";
  return { style, chomping };
}

function parseBlockScalar(
  state: ParseState,
  parentIndent: number,
  style: "|" | ">",
  chomping: "clip" | "strip" | "keep",
): string {
  const collected: string[] = [];
  let blockIndent: number | null = null;

  while (state.idx < state.lines.length) {
    const line = state.lines[state.idx] ?? "";
    if (line.trim().length === 0) {
      collected.push("");
      state.idx++;
      continue;
    }
    const indent = countLeadingSpaces(line);
    if (indent <= parentIndent) break;
    if (blockIndent === null) {
      blockIndent = indent;
    } else if (indent < blockIndent) {
      break;
    }
    collected.push(line.slice(blockIndent));
    state.idx++;
  }

  let trailingNewlines = 0;
  while (collected.length > 0 && collected[collected.length - 1] === "") {
    collected.pop();
    trailingNewlines++;
  }

  let body: string;
  if (style === "|") {
    body = collected.join("\n");
  } else {
    body = foldBlockLines(collected);
  }

  if (chomping === "strip") return body;
  if (chomping === "keep") {
    return body.length === 0 && trailingNewlines === 0
      ? ""
      : `${body}${"\n".repeat(trailingNewlines + 1)}`;
  }
  return body.length === 0 ? "" : `${body}\n`;
}

function foldBlockLines(lines: readonly string[]): string {
  let out = "";
  for (let i = 0; i < lines.length; i++) {
    const curr = lines[i] ?? "";
    if (i === 0) {
      out = curr;
      continue;
    }
    const prev = lines[i - 1] ?? "";
    if (curr === "") {
      out += "\n";
    } else if (prev === "") {
      out += curr;
    } else {
      out += ` ${curr}`;
    }
  }
  return out;
}

function parseInlineValue(raw: string, depth: number): unknown {
  if (depth > MAX_YAML_NESTING) return PARSE_ERROR;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }

  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    return parseFlowSequence(trimmed.slice(1, -1), depth + 1);
  }
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    return parseFlowMapping(trimmed.slice(1, -1), depth + 1);
  }

  if (trimmed === "null" || trimmed === "~") return null;
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num)) return num;
  }

  return trimmed;
}

function splitFlowItems(inner: string): string[] | null {
  const parts: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let bracketDepth = 0;
  let braceDepth = 0;

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === "'" && !inDouble) {
      if (inSingle && inner[i + 1] === "'") {
        current += "''";
        i++;
        continue;
      }
      inSingle = !inSingle;
      current += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      if (inDouble && inner[i - 1] === "\\") {
        current += ch;
        continue;
      }
      inDouble = !inDouble;
      current += ch;
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === "[") bracketDepth++;
      else if (ch === "]") bracketDepth--;
      else if (ch === "{") braceDepth++;
      else if (ch === "}") braceDepth--;
      else if (ch === "," && bracketDepth === 0 && braceDepth === 0) {
        parts.push(current.trim());
        current = "";
        continue;
      }
    }
    current += ch;
  }

  if (inSingle || inDouble || bracketDepth !== 0 || braceDepth !== 0) {
    return null;
  }
  const tail = current.trim();
  if (tail.length > 0) {
    parts.push(tail);
  }
  return parts;
}

function parseFlowSequence(inner: string, depth: number): unknown {
  if (depth > MAX_YAML_NESTING) return PARSE_ERROR;
  if (!inner.trim()) return [];
  const parts = splitFlowItems(inner);
  if (!parts) return PARSE_ERROR;
  const out: unknown[] = [];
  for (const part of parts) {
    const val = parseInlineValue(part, depth + 1);
    if (val === PARSE_ERROR) return PARSE_ERROR;
    out.push(val);
  }
  return out;
}

function parseFlowMapping(inner: string, depth: number): unknown {
  if (depth > MAX_YAML_NESTING) return PARSE_ERROR;
  if (!inner.trim()) return {};
  const parts = splitFlowItems(inner);
  if (!parts) return PARSE_ERROR;
  const out: Record<string, unknown> = {};
  for (const part of parts) {
    const colonIdx = findKeyValueColon(part);
    if (colonIdx === -1) return PARSE_ERROR;
    const key = unquoteKey(part.slice(0, colonIdx).trim());
    if (!key) return PARSE_ERROR;
    const val = parseInlineValue(part.slice(colonIdx + 1).trim(), depth + 1);
    if (val === PARSE_ERROR) return PARSE_ERROR;
    out[key] = val;
  }
  return out;
}

function unquoteKey(raw: string): string {
  if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) {
    try {
      const parsed: unknown = JSON.parse(raw);
      return typeof parsed === "string" ? parsed : raw.slice(1, -1);
    } catch {
      return raw.slice(1, -1);
    }
  }
  if (raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2) {
    return raw.slice(1, -1).replace(/''/g, "'");
  }
  return raw;
}
