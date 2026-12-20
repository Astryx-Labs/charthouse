import { loadConfig } from "./config";
import { createRenderer } from "./server";

const config = loadConfig();
const renderer = createRenderer(config);
const server = Bun.serve({ port: config.port, hostname: config.host, fetch: renderer.fetch, maxRequestBodySize: renderer.maxBody });
console.log(`[renderer] listening on http://${server.hostname}:${server.port} (helm: ${config.helmBin}, ${config.concurrency} at once, ${config.timeoutMs} ms each)`);

process.on("SIGTERM", async () => {
  await server.stop();
  process.exit(0);
});
