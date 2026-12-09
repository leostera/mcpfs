/**
 * Walkthrough sessions grounded in mcpfs v2: zero-friction setup, Anthropic's "Code execution
 * with MCP" filesystem on Cloudflare Artifacts, mounted at /Volumes/mcpfs/.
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
    caption:
      'enter your email, click the link or paste the code, claim your username at mcpfs.leostera.dev/u/<username>, and /Volumes/mcpfs is ready.',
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
✓ Connected linear — 18 typed tools ready in /Volumes/mcpfs/servers/linear/`,
  },
  {
    id: 'code',
    title: 'agent-task.ts',
    look: 'editor',
    name: 'Write TypeScript',
    caption:
      'agents import typed modules from /Volumes/mcpfs/servers/ — filtering data in code instead of bloating context.',
    text: `// Anthropic's "Code execution with MCP" — typed modules, zero prompt bloat.
import linear from "/Volumes/mcpfs/servers/linear";

const open = (await linear.listIssues({ team: "ENG" }))
  .filter((i) => i.priority <= 2);

console.log(open.map((i) => i.identifier));`,
  },
  {
    id: 'diff',
    title: 'git diff servers/',
    look: 'editor',
    name: 'Diff every schema',
    caption:
      'servers/ is a read-only Cloudflare Artifacts repo: every MCP schema change is a git diff, pinnable by SHA.',
    text: `# Every MCP server's JSON Schema compiles into a reviewable TypeScript commit.
diff --git a/linear/listIssues.ts b/linear/listIssues.ts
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
    name: 'Skills & workspaces',
    caption:
      'save reusable scripts + SKILL.md in skills/, or mkdir a workspace folder for its own Artifacts repo with instant repo.fork().',
    text: `$ cat > /Volumes/mcpfs/skills/triage-urgent/SKILL.md <<'EOF'
# Triage Urgent Issues
Import /Volumes/mcpfs/servers/linear and write P1/P2 digests to workspace/.
EOF
✓ Synced skills/triage-urgent/SKILL.md across your machines & sandboxes

$ mkdir /Volumes/mcpfs/workspace/eng-sprint-42
✓ Created isolated workspace /Volumes/mcpfs/workspace/eng-sprint-42
  Full Git history enabled · instant repo.fork() ready`,
  },
  {
    id: 'safety',
    title: 'mcpfs status',
    look: 'terminal',
    name: 'Zero secrets on disk',
    caption:
      'schemas for agents, secrets for humans: your agents see typed TypeScript files and never touch a token.',
    text: `$ mcpfs status
  account: https://mcpfs.leostera.dev/u/leostera
  volume:  /Volumes/mcpfs (mounted)
  servers: linear (18 tools · 7a4c91e)
  skills:  synced
  secrets: 0 on disk · 0 in Git

$ grep -rn "lin_api_" /Volumes/mcpfs/
  (0 matches — schemas live on disk, secrets stay off your machine)`,
  },
];

const TS_LINE_START = /^\s*(import|from|const|let|export|interface|return|await|async)\b/;
const TS_TOKENS = /(&quot;[^&]*&quot;)|\b(import|from|const|let|export|interface|return|await|async)\b/g;
const PROMPT_LABEL = /^(Email:|Code:|Choose your username:)(.*)$/;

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
      if (
        /^\s{2}(Click the link|Full Git history|account:|volume:|servers:|skills:|secrets:|\(0 matches)/.test(line)
      ) {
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
