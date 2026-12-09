import { bindings, defineConfig } from 'cf/config';

import * as entrypoint from './src/worker.ts' with { type: 'cf-worker' };

/**
 * The mcpfs website, served on mcpfs.xyz and mcpfs.leostera.dev: the landing page, /llms.txt,
 * agent setup instructions at /setup.md, static assets, and /api/* + /auth/* proxy to the mcpfs
 * backend Worker.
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
        runWorkerFirst: ['/', '/llms.txt', '/setup.md', '/api/*', '/auth/*'],
      },
      domains: local ? [] : ['mcpfs.xyz', 'mcpfs.leostera.dev'],
      workersDev: false,
      previewUrls: false,
      env: {
        ASSETS: bindings.assets(),
        API: bindings.worker({ worker: 'mcpfs' }),
      },
      observability: {
        enabled: true,
        logs: { enabled: true, invocationLogs: true, persist: true },
      },
    },
  };
});
