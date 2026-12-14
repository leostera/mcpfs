import { bindings, defineConfig } from 'cf/config';

import * as entrypoint from './src/worker.ts' with { type: 'cf-worker' };

/**
 * The mcpfs website, served only on mcpfs.leostera.dev: the landing page, /llms.txt, agent setup
 * instructions at /setup.md, and static assets (CSS, JS, install.sh, brand marks, fonts).
 */
export default defineConfig(({ mode }) => {
  const local = mode === 'development';
  return {
    accountId: '0f436d2aabf1f872be90b8dd9d5715e6',
    worker: {
      name: 'mcpfs-site',
      compatibilityDate: '2026-12-08',
      entrypoint,
      assets: {
        notFoundHandling: 'none',
        runWorkerFirst: ['/', '/privacy', '/changelog', '/changelog/*', '/llms.txt', '/setup.md'],
      },
      domains: local ? [] : ['mcpfs.leostera.dev'],
      workersDev: false,
      previewUrls: false,
      env: {
        ASSETS: bindings.assets(),
        ANALYTICS: bindings.analyticsEngineDataset({ name: 'mcpfs_events' }),
      },
      observability: {
        enabled: true,
        logs: { enabled: true, invocationLogs: true, persist: true },
      },
    },
  };
});
