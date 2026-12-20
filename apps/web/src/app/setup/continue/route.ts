
import { api } from "@/lib/rpc";
import { getSession, getViewer } from "@/lib/session";

/**
 * Where sign-in lands when there's no other destination: owners and admins go to /setup while setup is
 * incomplete and not dismissed, everyone else to the Overview. Never fails sign-in: on any error, "/".
 *
 * Redirects use a relative Location: behind an ingress `req.url` is the server's own address
 * (http://0.0.0.0:3000), which the browser can't reach and the CSP blocks.
 */
function relativeRedirect(path: string): Response {
  return new Response(null, { status: 307, headers: { location: path } });
}

export async function GET() {
  try {
    const session = await getSession();
    if (!session?.organizationId) return relativeRedirect("/");
    const viewer = await getViewer();
    if (!viewer.canManage) return relativeRedirect("/");
    const status = await api().setup.status();
    // An organization (team size) gets Settings › Setup health checks, never the wizard after sign-in.
    return relativeRedirect(!status.complete && !status.dismissed && !status.defaults.wizardHidden ? "/setup" : "/");
  } catch {
    return relativeRedirect("/");
  }
}
