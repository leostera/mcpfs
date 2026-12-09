# @mcpfs/worker

Self-hostable Cloudflare Worker runtime for [`mcpfs`](https://mcpfs.xyz).

## Quick start

Scaffold a self-hosted Worker project with the CLI:

```bash
npm install -g @mcpfs/cli
mcpfs create-worker my-mcpfs
cd my-mcpfs
npm install
npm run deploy
```

Or wire it directly in `src/index.ts`:

```ts
import { Account, Identity, createMcpfsWorker } from "@mcpfs/worker";

export { Account, Identity };

export default createMcpfsWorker();
```

## Documentation

Full self-hosting docs at [mcpfs.leostera.dev](https://mcpfs.leostera.dev).
