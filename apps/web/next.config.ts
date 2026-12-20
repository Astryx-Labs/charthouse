import type { NextConfig } from "next";

import { SECURITY_HEADERS } from "./src/lib/csp";

const config: NextConfig = {
  output: "standalone",
  // Workspace packages ship TypeScript source.
  transpilePackages: ["@charthouse/contracts"],
  poweredByHeader: false,
  // On every response; the Content-Security-Policy is per request, with a nonce (src/proxy.ts).
  headers: async () => [{ source: "/:path*", headers: SECURITY_HEADERS }],
  // The handbook (/docs) is read from the repository's docs/handbook at runtime: ship it in the standalone output.
  outputFileTracingIncludes: { "/docs": ["../../docs/handbook/*.md"], "/docs/*": ["../../docs/handbook/*.md"] },
  experimental: {
    // Chart archive uploads go through a server action: leave room above the 20 MiB archive cap.
    serverActions: { bodySizeLimit: "21mb" },
  },
};

export default config;
