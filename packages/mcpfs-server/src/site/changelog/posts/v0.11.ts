import type { ReleasePost } from '../types.js';

export const V0_11: ReleasePost = {
  slug: 'v0.11',
  version: '0.11.0',
  tag: 'v0.11.0',
  prevTag: 'v0.10.0',
  date: '2026-12-11',
  dateLabel: 'Dec. 11, 2026',
  title: 'GitHub OAuth repo picker, Git import & export, and self-hosting',
  summary:
    'mcpfs 0.11.0 adds one-click GitHub OAuth repository and skill imports, Git clone export links for skills and workspaces, and zero-OTP Cloudflare Access SSO for self-hosted deployments.',
  intro: [
    'mcpfs 0.11.0 connects your workspaces and skills directly to GitHub and any Git remote, while making self-hosting smoother with Cloudflare Access SSO and colorized CLI diagnostics.',
  ],
  installCmd: 'npm install -g mcpfs-cli@0.11.0',
  sections: [
    {
      id: 'github-import-export',
      heading: 'GitHub OAuth picker and Git import/export',
      blocks: [
        {
          kind: 'bullets',
          items: [
            '**GitHub OAuth integration:** Authorize GitHub once in Settings to browse repositories, pick specific skill directories, and import straight into your account.',
            '**Git import & export:** Pull public or private Git URLs into workspaces and skills, or mint a scoped temporary URL to `git clone` any workspace anywhere.',
            '**Self-hosting with Cloudflare Access:** `mcpfs create-worker` now supports zero-OTP Cloudflare Access SSO alongside email sign-in.',
            '**Colorized CLI output:** `mcpfs status`, `mcpfs ls`, and `mcpfs whoami` render clean, scannable colorized summaries.',
          ],
        },
      ],
    },
  ],
};
