import type { ReleasePost } from '../types.js';

export const V0_10: ReleasePost = {
  slug: 'v0.10',
  version: '0.10.0',
  tag: 'v0.10.0',
  prevTag: 'v0.9.0',
  date: '2026-12-10',
  dateLabel: 'Dec. 10, 2026',
  title: 'Live session scoping, Skills history time-travel, and mcpfs upgrade',
  summary:
    'mcpfs 0.10.0 replaces /devices with /access for live per-session server, skill, and workspace scoping, adds file-scoped Git history in Skills, ships self-serve GDPR export/delete, and introduces mcpfs upgrade.',
  intro: [
    'mcpfs 0.10.0 focuses on fine-grained access control, transparency, and day-two ergonomics across both the web console and the CLI.',
  ],
  installCmd: 'npm install -g mcpfs-cli@0.10.0',
  sections: [
    {
      id: 'access-and-skills',
      heading: 'Fine-grained /access scoping and Skills history',
      blocks: [
        {
          kind: 'bullets',
          items: [
            '**Live session scoping (`/access`):** Restrict any connected machine or agent session to specific MCP servers, skills, or workspaces — updates take effect immediately.',
            '**Skills file history:** Browse per-file commit history and restore earlier versions right beside the editor, with GitHub-flavored Markdown tables rendered inline.',
            '**Self-serve privacy controls:** Export your full account archive or permanently delete your account anytime from **Settings**.',
            '**`mcpfs upgrade`:** Built-in CLI updater with SHA-256 checksum verification and automatic daemon restart.',
          ],
        },
      ],
    },
  ],
};
