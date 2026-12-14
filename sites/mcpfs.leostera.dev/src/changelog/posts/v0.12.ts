import type { ReleasePost } from '../types.ts';

export const V0_12: ReleasePost = {
  slug: 'v0.12',
  version: '0.12.0',
  tag: 'v0.12.0',
  prevTag: 'v0.11.0',
  date: '2026-12-11',
  dateLabel: 'Dec. 11, 2026',
  title: 'Git-native workspaces, multi-branch Web IDE, and GitLab integration',
  summary:
    'mcpfs 0.12.0 makes workspaces real local Git worktrees at ./workspace/<name>/<branch>, adds a branch switcher to the Web IDE, and adds GitLab OAuth and self-hosted GitLab imports.',
  intro: [
    'mcpfs 0.12.0 turns workspaces into first-class Git repositories both on disk and in the browser. Multiple agents can work on separate branches of the same workspace side by side without stepping on each other’s working trees.',
  ],
  installCmd: 'npm install -g mcpfs-cli@0.12.0',
  sections: [
    {
      id: 'git-native-workspaces',
      heading: 'Git-native workspaces at ./workspace/<name>/<branch>',
      blocks: [
        {
          kind: 'p',
          text: 'Workspaces now live as real Git worktrees under `./workspace/<name>/main` with sibling branch worktrees whenever you check out a feature branch. The daemon fetches updates in the background and mints ephemeral short-lived tokens on demand via `mcpfs git-credential` — never writing credentials to `.git/config`.',
        },
        {
          kind: 'bullets',
          items: [
            '**Pre-push secret guardrails:** Local hooks scan staged diffs, commit messages, and tags for API keys and tokens before anything leaves your machine.',
            '**Web IDE branch switcher:** Browse, edit, and save files on any branch directly at `/w/<name>` with optimistic concurrency checks.',
            '**On-demand export tokens:** The Export dialog lets you select Read or Read+Write scopes and mints a short-lived clone token only when you click Copy.',
          ],
        },
      ],
    },
    {
      id: 'gitlab-and-imports',
      heading: 'GitLab OAuth and full-repository imports',
      blocks: [
        {
          kind: 'p',
          text: 'Connect GitLab.com or a self-hosted GitLab instance in **Settings → Git accounts** to pick projects and import full repositories directly into a workspace or skills folder with history intact.',
        },
      ],
    },
  ],
};
