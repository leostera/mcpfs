import { createKeystoneWaitlist, WAITLIST_TABLE } from "@mcpfs/worker/waitlist";
import { KeystoneTable } from "keystonedb/server";
import { Admin } from "./admin-do.ts";
import { createAdminApp } from "./app.ts";
import type { AdminWorkerEnv, WaitlistStub } from "./types.ts";

export { Admin };

function resolveKeystoneWaitlist(env: AdminWorkerEnv): WaitlistStub | null {
  if (env.WAITLIST_OVERRIDE) {
    return env.WAITLIST_OVERRIDE;
  }
  if (!env.KEYSTONE_SHARD) {
    return null;
  }
  const table = new KeystoneTable(
    {
      KEYSTONE_SHARD: env.KEYSTONE_SHARD,
      ...(env.KEYSTONE_ROUTER ? { KEYSTONE_ROUTER: env.KEYSTONE_ROUTER } : {}),
    },
    WAITLIST_TABLE,
  );
  return createKeystoneWaitlist(table);
}

const app = createAdminApp({ resolveWaitlist: resolveKeystoneWaitlist });
export default app;
