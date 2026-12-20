import type { Db } from "@charthouse/db";

import { sessionOrToken, type AuthLike, type SessionInfo } from "./auth";

/**
 * Who is calling: the one place every authenticated HTTP surface (/api/rpc,
 * /api/v1, the archive download) turns a request into a session.
 *
 * The Better Auth session cookie, or an API token (`authorization: Bearer
 * chk_…`, resolved to its creator in their organization). A bad token never
 * falls back to the cookie. The RPC middleware's "signed-in member of an
 * organization" check stays the gate either way.
 */
export type ResolveSession = (req: Request) => Promise<SessionInfo | null>;

export function sessionResolver(auth: AuthLike, db: Db): ResolveSession {
  return (req) => sessionOrToken(auth, db, req.headers);
}
