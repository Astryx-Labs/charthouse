import "server-only";

import type { Contract } from "@charthouse/contracts";
import { createORPCClient } from "@orpc/client";
import { RPCLink } from "@orpc/client/fetch";
import type { ContractRouterClient } from "@orpc/contract";
import { cookies, headers } from "next/headers";

import { mockClient } from "@/mocks/client";

import { forwardedFor, webOrigin } from "./forwarded";

/**
 * Server-side client: server components, route handlers and actions call the
 * API directly over the cluster network, forwarding the viewer's session
 * cookie so the API sees who is asking.
 * With MOCK_API=1 the contract is served from fixtures instead (local UI work only; refused in production).
 */
export function api(): ContractRouterClient<Contract> {
  if (process.env.MOCK_API === "1") {
    if (process.env.NODE_ENV === "production") throw new Error("MOCK_API is for local development only");
    return mockClient();
  }
  const base = process.env.API_URL ?? "http://localhost:3001";
  const link = new RPCLink({
    url: `${base}/api/rpc`,
    // The browser's address and user agent ride along for the audit log's context (never credentials).
    headers: async () => {
      const h = await headers();
      const meta: Record<string, string> = {};
      const fwd = forwardedFor(h);
      const ua = h.get("user-agent");
      if (fwd) meta["x-forwarded-for"] = fwd;
      if (ua) meta["user-agent"] = ua;
      // The API refuses cookie-authenticated writes without a trusted Origin (CSRF guard): send ours.
      const origin = webOrigin(h);
      if (origin) meta.origin = origin;
      return { cookie: (await cookies()).toString(), ...meta };
    },
    fetch: (req, init) => fetch(req, { ...init, cache: "no-store" }),
  });
  return createORPCClient(link);
}

/** For non-RPC API routes (downloads): the viewer's cookie, to forward. */
export async function sessionCookieHeader(): Promise<Record<string, string>> {
  const c = (await cookies()).toString();
  return c ? { cookie: c } : {};
}
