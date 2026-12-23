import { serve } from "@hono/node-server";
import { createGroceryApp } from "./app.ts";

const app = createGroceryApp({
  appName: process.env.GROCERY_APP_NAME ?? "",
  contact: process.env.GROCERY_CONTACT ?? "",
});

// Intentionally loopback-only. No remote exposure, account connection or deployment is configured.
serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 8796 }, () => {
  console.info(JSON.stringify({ event: "groceries.local.started", host: "127.0.0.1", port: 8796 }));
});
