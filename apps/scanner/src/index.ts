import { loadConfig } from "./config";
import { createScanner } from "./server";

const config = loadConfig();
const scanner = createScanner(config);
const server = Bun.serve({ port: config.port, hostname: config.host, fetch: scanner.fetch, maxRequestBodySize: scanner.maxBody, idleTimeout: 0 });
console.log(`[scanner] listening on http://${server.hostname}:${server.port} (trivy: ${config.trivyBin}, ${config.concurrency} at once, ${config.timeoutMs} ms each)`);

process.on("SIGTERM", async () => {
  await server.stop();
  process.exit(0);
});
