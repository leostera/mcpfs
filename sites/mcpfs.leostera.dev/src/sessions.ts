/**
 * Interactive walkthrough grounded in mcpfs: 1-command setup -> /mcp_servers, executing tools via
 * codemode, one personal /mcp URL for hosted agents, shared skills & workspaces, and revocation.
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
    title: 'mcpfs setup',
    look: 'terminal',
    name: 'Install, sign in & migrate',
    caption: 'install mcpfs globally, sign in by email, auto-detect existing MCP configs to migrate, and open /mcp_servers.',
    text: `$ npm install -g mcpfs-cli
$ mcpfs setup
Email: leo@example.com
✓ Sent sign-in link and code to leo@example.com
  Click the link in your email, or paste the code below.
Code: 482-917
✓ Signed in as leo@example.com
Choose your username: leostera
✓ Claimed https://leostera.mcpfs.xyz
✓ Installed agent skill (mcpfs skill --install)
✓ Mounted /Users/Shared/mcpfs — ready for your agents
✓ Detected 3 remote MCP servers in Claude Code, Cursor & Pi
✓ Opened https://leostera.mcpfs.xyz/mcp_servers

$ mcpfs migrate
✓ Migrated linear (18 tools ready in /Users/Shared/mcpfs/servers/linear/)`,
  },
  {
    id: 'code',
    title: 'codemode',
    look: 'editor',
    name: 'Execute via codemode',
    caption: 'local coding agents import typed modules from /Users/Shared/mcpfs/servers/ and filter results in code.',
    text: `import linear from "/Users/Shared/mcpfs/servers/linear/index.ts";

const open = (await linear.listIssues({ team: "ENG" }))
  .filter((i) => i.priority <= 2);

return open.map((i) => i.identifier);`,
  },
  {
    id: 'hosted',
    title: 'leostera.mcpfs.xyz/mcp (run_code)',
    look: 'editor',
    name: 'Cloud Code Mode for remote agents',
    caption: 'hosted agents call run_code on /mcp to compose mcpfs.<server>.<tool>(args) in a zero-egress cloud sandbox.',
    text: `// POST https://leostera.mcpfs.xyz/mcp -> tools/call "run_code"
const issues = await mcpfs.linear.listIssues({ team: "ENG" });
const urgent = issues.filter((i) => i.priority <= 2);

await mcpfs.gmail.sendMessage({
  to: "eng@example.com",
  subject: \`\${urgent.length} urgent issues\`,
  body: urgent.map((i) => \`- \${i.identifier}: \${i.title}\`).join("\\n"),
});
return { count: urgent.length };`,
  },
  {
    id: 'folders',
    title: 'skills/ & workspace/',
    look: 'terminal',
    name: 'Share skills & workspaces',
    caption: 'save reusable scripts in skills/ and create isolated, Git-backed folders under workspace/.',
    text: `$ cat > /Users/Shared/mcpfs/skills/triage-urgent/SKILL.md <<'EOF'
# Triage Urgent Issues
Use codemode to import /Users/Shared/mcpfs/servers/linear/index.ts and save digests.
EOF
✓ Synced skills/triage-urgent/SKILL.md to all your machines

$ mkdir /Users/Shared/mcpfs/workspace/eng-sprint-42
✓ Created isolated workspace /Users/Shared/mcpfs/workspace/eng-sprint-42`,
  },
  {
    id: 'safety',
    title: 'mcpfs status',
    look: 'terminal',
    name: 'Zero secrets on disk',
    caption: 'filter /activity by device:, server:, tool:, or status:error, and configure or revoke access on /access.',
    text: `$ mcpfs status
  account  https://leostera.mcpfs.xyz
  web      https://leostera.mcpfs.xyz/mcp_servers
  mcp      https://leostera.mcpfs.xyz/mcp
  volume   /Users/Shared/mcpfs (mounted)
  servers  linear (18 tools), gmail (5 tools)
  secrets  none on disk

$ grep -rn "lin_api_" /Users/Shared/mcpfs/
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
      if (
        /^\s{2}(Click the link|account\s|web\s|mcp\s|volume\s|servers\s|skills\s|secrets\s|\(0 matches)/.test(line)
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
