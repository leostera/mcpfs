import { createAdaptorServer } from "@hono/node-server";
import { createGroceryApp } from "./app.ts";
import { LOCAL_ENDPOINT, LOCAL_HOST, LOCAL_PORT, localServerError, readLocalConfig } from "./local-config.ts";

const args = process.argv.slice(2);
const usage = "Usage: npm start [-- --help]\n       npm run doctor\n       npm run selftest\n\ndoctor checks identity configuration offline; selftest exercises fixture-backed MCP without configuration or a listener.\nstart binds only 127.0.0.1:8796; provider traffic happens only on tool calls.";

if (args.length === 1 && args[0] === "--help") {
  console.info(usage);
} else if (args.length > 1 || (args.length === 1 && args[0] !== "--doctor")) {
  console.error(usage);
  process.exitCode = 1;
} else {
  const parsed = readLocalConfig(process.env);
  if (!parsed.ok) {
    console.error("Configuration needs attention (supplied values are not printed):");
    for (const diagnostic of parsed.diagnostics) console.error(`- ${diagnostic}`);
    console.error("Set both variables in your shell, then run npm run doctor. Use your real public app identity; never supply secrets. No listener or provider request was started.");
    process.exitCode = 1;
  } else if (args[0] === "--doctor") {
    console.info(`OK identity configuration format; values not printed.\nMCP endpoint when started: ${LOCAL_ENDPOINT}\nOffline only: no listener, port-availability check or provider request. Identity ownership and upstream availability are not verified.\nNext: npm run selftest, then npm start.`);
  } else {
    try {
      const app = createGroceryApp(parsed.config);
      // Fixed loopback binding and Host allowlist must stay aligned. Never fall back to a public host/port.
      const server = createAdaptorServer({ fetch: app.fetch, overrideGlobalObjects: false });
      server.once("error", (error) => {
        console.error(localServerError(error));
        process.exitCode = 1;
      });
      server.listen(LOCAL_PORT, LOCAL_HOST, () => {
        console.info(JSON.stringify({ event: "groceries.local.started", host: LOCAL_HOST, port: LOCAL_PORT,
          endpoint: LOCAL_ENDPOINT, health: `http://${LOCAL_HOST}:${LOCAL_PORT}/health` }));
      });
    } catch (error) {
      console.error(localServerError(error));
      process.exitCode = 1;
    }
  }
}
