/**
 * Interactive walkthrough grounded in mcpfs: zero-friction setup, typed TypeScript imports,
 * diffable tool updates, shared skills & workspaces, and zero secrets on disk.
 */
import { esc } from './html.ts';

export interface Session {
  readonly id: string;
  readonly title: string;
  readonly look: 'terminal' | 'editor';
  readonly name: string;
  readonly caption: string;
  readonly text: string;
}

export const SESSIONS: readonly Session[] = [
  {
    id: 'setup',
    title: 'npx mcpfs-cli setup',
    look: 'terminal',
    name: 'Sign in & mount',
    caption: 'enter your email, confirm with the link or code, claim your username, and /Volumes/mcpfs/ is ready.',
    text: `$ npx mcpfs-cli setup
Email: leo@example.com
✓ Sent sign-in link and code to leo@example.com
  Click the link in your email, or paste the code below.
Code: 482-917
✓ Signed in as leo@example.com
Choose your username: leostera
✓ Claimed https://mcpfs.leostera.dev/u/leostera
✓ Mounted /Volumes/mcpfs — ready for your agents

$ mcpfs add linear https://mcp.linear.app/mcp
✓ Connected linear (18 tools ready in /Volumes/mcpfs/servers/linear/)`,
  },
  {
    id: 'code',
    title: 'agent-task.ts',
    look: 'editor',
    name: 'Write TypeScript',
    caption: 'agents import typed functions and filter data in code instead of bloating their context window.',
    text: `import linear from "/Volumes/mcpfs/servers/linear";

const open = (await linear.listIssues({ team: "ENG" }))
  .filter((i) => i.priority <= 2);

console.log(open.map((i) => i.identifier));`,
  },
  {
    id: 'diff',
    title: 'git diff servers/',
    look: 'editor',
    name: 'Diff every tool change',
    caption: 'upstream MCP tool updates land as ordinary Git commits you can inspect and pin by SHA.',
    text: `diff --git a/linear/listIssues.ts b/linear/listIssues.ts
--- a/linear/listIssues.ts
+++ b/linear/listIssues.ts
@@ -4,6 +4,8 @@ export interface ListIssuesInput {
   team: string;
+  /** Filter by priority (1 = Urgent, 4 = Low). */
+  priority?: 1 | 2 | 3 | 4;
   limit?: number;
 }`,
  },
  {
    id: 'folders',
    title: 'skills/ & workspace/',
    look: 'terminal',
    name: 'Share skills & workspaces',
    caption: 'save reusable scripts in skills/ and create isolated, Git-backed folders under workspace/.',
    text: `$ cat > /Volumes/mcpfs/skills/triage-urgent/SKILL.md <<'EOF'
# Triage Urgent Issues
Import /Volumes/mcpfs/servers/linear and write P1/P2 digests to workspace/.
EOF
✓ Synced skills/triage-urgent/SKILL.md to all your machines

$ mkdir /Volumes/mcpfs/workspace/eng-sprint-42
✓ Created isolated workspace /Volumes/mcpfs/workspace/eng-sprint-42`,
  },
  {
    id: 'safety',
    title: 'mcpfs status',
    look: 'terminal',
    name: 'Zero secrets on disk',
    caption: 'agents only ever see typed schemas; your OAuth tokens and API keys stay off your machine.',
    text: `$ mcpfs status
  account  https://mcpfs.leostera.dev/u/leostera
  volume   /Volumes/mcpfs (mounted)
  servers  linear (18 tools)
  skills   synced
  secrets  none on disk

$ grep -rn "lin_api_" /Volumes/mcpfs/
  (0 matches)`,
  },
];

const TS_LINE_START = /^\s*(import|from|const|let|export|interface|return|await|async)\b/;
const TS_TOKENS = /(&quot;[^&]*&quot;)|\b(import|from|const|let|export|interface|return|await|async)\b/g;
const PROMPT_LABEL = /^(Email:|Code:|Choose your username:)(.*)$/;

/** Highlight TypeScript and Markdown files in the code viewer without treating `- ` bullets as diffs. */
export function paintCode(text: string): string {
  return text
    .split('\n')
    .map((line) => {
      const escaped = esc(line);
      if (line.startsWith('# ')) {
        return `<span class="kw">${escaped}</span>`;
      }
      if (line.trimStart().startsWith('//')) {
        return `<span class="c">${escaped}</span>`;
      }
      if (TS_LINE_START.test(line)) {
        return escaped.replace(TS_TOKENS, (match, quoted?: string) =>
          quoted ? `<span class="s">${quoted}</span>` : `<span class="kw">${match}</span>`,
        );
      }
      return escaped.replace(/&quot;[^&]*&quot;/g, (quoted) => `<span class="s">${quoted}</span>`);
    })
    .join('\n');
}

/** Highlight terminal prompts, checkmarks, diffs, comments, TS lines, and quoted strings safely. */
export function paint(text: string): string {
  return text
    .split('\n')
    .map((line) => {
      const escaped = esc(line);
      if (line.startsWith('$ ')) {
        return `<span class="p">$</span> ${esc(line.slice(2))}`;
      }
      if (line.startsWith('✓ ')) {
        return `<span class="add">✓</span> ${esc(line.slice(2))}`;
      }
      const promptMatch = PROMPT_LABEL.exec(line);
      if (promptMatch) {
        const label = promptMatch[1] ?? '';
        const value = promptMatch[2] ?? '';
        return `<span class="d">${esc(label)}</span>${esc(value)}`;
      }
      if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ') || line.startsWith('@@')) {
        return `<span class="d">${escaped}</span>`;
      }
      if (line.startsWith('+#') || line.startsWith('+')) {
        return `<span class="add">${escaped}</span>`;
      }
      if (line.startsWith('-#') || line.startsWith('-')) {
        return `<span class="del">${escaped}</span>`;
      }
      if (line.startsWith('#') || line.trimStart().startsWith('//')) {
        return `<span class="c">${escaped}</span>`;
      }
      if (/^\s{2}(Click the link|account\s|volume\s|servers\s|skills\s|secrets\s|\(0 matches)/.test(line)) {
        return `<span class="d">${escaped}</span>`;
      }
      if (TS_LINE_START.test(line)) {
        return escaped.replace(TS_TOKENS, (match, quoted?: string) =>
          quoted ? `<span class="s">${quoted}</span>` : `<span class="kw">${match}</span>`,
        );
      }
      return escaped.replace(/&quot;[^&]*&quot;/g, (quoted) => `<span class="s">${quoted}</span>`);
    })
    .join('\n');
}
