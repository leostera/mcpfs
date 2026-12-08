/**
 * Walkthrough sessions grounded in mcpfs v2: Anthropic's "Code execution with MCP" filesystem
 * on Cloudflare Artifacts, mounted at /Volumes/mcpfs/ with Varlock-grade secret safety.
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
    id: 'connect',
    title: '3-command setup',
    look: 'terminal',
    name: 'Connect & mount',
    caption:
      'login saves your device token in macOS Keychain, mounts /Volumes/mcpfs/, and compiles Linear into typed .ts modules.',
    text: `$ npm i -g mcpfs-cli
$ mcpfs login https://mcpfs.yourdomain.com
  keychain: device token saved (never plaintext on disk)
  mounted:  /Volumes/mcpfs (mcpfsd on local Unix socket)

$ mcpfs add linear https://mcp.linear.app/mcp
  oauth:    encrypted via AES-GCM inside AccountDO
  compiled: /Volumes/mcpfs/servers/linear/ (18 tools, commit 7a4c91e03b12)`,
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
  scan:   mcpfsd leak-scan passed -> committed skills/ to Artifacts

$ mkdir /Volumes/mcpfs/workspace/eng-sprint-42
  repo:   provisioned isolated Artifacts repo for workspace/eng-sprint-42
  fork:   instant repo.fork() ready for parallel agent runs`,
  },
  {
    id: 'safety',
    title: 'Varlock-grade secret safety',
    look: 'terminal',
    name: 'Zero-leak boundary',
    caption:
      'schemas for agents, secrets for humans: Keychain token, Unix socket RPC, Cloudflare AES-GCM, and >=12 char scrubbing.',
    text: `# Schemas for agents, secrets for humans.
client.ts --(Unix socket)--> mcpfsd --(Keychain token)--> AccountDO
  decrypt: AccountDO decrypts upstream OAuth/API keys via AES-GCM in Cloudflare only
  scrub:   AccountDO scrubs secrets (>=12 chars) from all RPC responses & errors
  commit:  mcpfsd leak-scans skills/ & workspace/ before pushing to Artifacts

$ grep -rn "lin_api_" /Volumes/mcpfs/
  (0 matches — zero secrets on disk, zero secrets in Git)`,
  },
];

const TS_LINE_START = /^\s*(import|from|const|let|export|interface|return|await|async)\b/;
const TS_TOKENS = /(&quot;[^&]*&quot;)|\b(import|from|const|let|export|interface|return|await|async)\b/g;

/** Highlight terminal prompts, diffs, comments, TS lines, and quoted strings safely. */
export function paint(text: string): string {
  return text
    .split('\n')
    .map((line) => {
      const escaped = esc(line);
      if (line.startsWith('$ ')) {
        return `<span class="p">$</span> ${esc(line.slice(2))}`;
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
        /^\s{2}(keychain:|mounted:|oauth:|compiled:|scan:|repo:|fork:|decrypt:|scrub:|commit:|\(0 matches)/.test(
          line,
        )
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
