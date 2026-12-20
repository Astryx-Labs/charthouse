/**
 * A fake GitHub for GitOps repo tests that read the base branch: the
 * contents API over a set of files (files and directory listings), the repo
 * endpoint, and renamed/transferred repos the way GitHub serves them (GET
 * /repos/{old-owner}/{old-name} answers 301 to /repositories/{id}). Other
 * repos can be added (`repos`) to stand for genuinely different ones. Every
 * request must carry `Bearer <token>`; requests are recorded.
 *
 *   const gh = fakeGithubGitops({ fullName: "acme/infrastructure", files, redirects: ["billing-api/infrastructure"] });
 *   await createRepo(db, orgId, { name: "infra", provider: "github", url: "https://github.com/acme/infrastructure", credentialsRef: "gh" });
 *   await planAdoption(db, orgId, gh.deps, input);
 */
import type { GitOpsDeps } from "../gitops";

const API = "https://api.github.com";

export function fakeGithubGitops(opts: { fullName: string; id?: number; files: Record<string, string>; redirects?: string[]; repos?: Record<string, number>; token?: string; branch?: string }) {
  const token = opts.token ?? "ghp_test";
  const branch = opts.branch ?? "main";
  const id = opts.id ?? 4242;
  const files = { ...opts.files };
  const byName = new Map<string, { id: number; fullName: string }>([[opts.fullName.toLowerCase(), { id, fullName: opts.fullName }]]);
  for (const [name, otherId] of Object.entries(opts.repos ?? {})) byName.set(name.toLowerCase(), { id: otherId, fullName: name });
  const redirects = new Set((opts.redirects ?? []).map((r) => r.toLowerCase()));
  const requests: string[] = [];
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const contentsBase = `${API}/repos/${opts.fullName}/contents/`.toLowerCase();

  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    requests.push(url);
    if (new Headers(init?.headers).get("authorization") !== `Bearer ${token}`) return json({ message: "Bad credentials" }, 401);
    const u = new URL(url);
    if (u.origin !== API) return json({ message: "Not Found" }, 404);
    if (url.toLowerCase().startsWith(contentsBase)) {
      if (u.searchParams.get("ref") !== branch) return json({ message: "No commit found for the ref" }, 404);
      const path = u.pathname.slice(`/repos/${opts.fullName}/contents/`.length).split("/").map(decodeURIComponent).join("/").replace(/\/+$/, "");
      if (files[path] != null) return json({ type: "file", encoding: "base64", content: Buffer.from(files[path]!).toString("base64"), sha: `sha-${path}` });
      const prefix = path ? `${path}/` : "";
      const children = new Map<string, "file" | "dir">();
      for (const f of Object.keys(files)) {
        if (!f.startsWith(prefix)) continue;
        const rest = f.slice(prefix.length);
        const i = rest.indexOf("/");
        children.set(prefix + (i < 0 ? rest : rest.slice(0, i)), i < 0 ? "file" : "dir");
      }
      if (!children.size) return json({ message: "Not Found" }, 404);
      return json([...children].map(([p, type]) => ({ type, path: p })));
    }
    const byId = /^\/repositories\/(\d+)$/.exec(u.pathname);
    if (byId) {
      const hit = [...byName.values()].find((r) => r.id === Number(byId[1]));
      return hit ? json({ id: hit.id, full_name: hit.fullName }) : json({ message: "Not Found" }, 404);
    }
    const repo = /^\/repos\/([^/]+)\/([^/]+)$/.exec(u.pathname);
    if (repo) {
      const name = `${decodeURIComponent(repo[1]!)}/${decodeURIComponent(repo[2]!)}`.toLowerCase();
      const hit = byName.get(name);
      if (hit) return json({ id: hit.id, full_name: hit.fullName, permissions: { push: true } });
      if (redirects.has(name)) return new Response(JSON.stringify({ message: "Moved Permanently", url: `${API}/repositories/${id}` }), { status: 301, headers: { location: `${API}/repositories/${id}` } });
      return json({ message: "Not Found" }, 404);
    }
    return json({ message: "Not Found" }, 404);
  }) as typeof globalThis.fetch;

  const deps: GitOpsDeps = { resolveToken: async () => token, localRoot: null, fetch };
  return { deps, fetch, requests, redirects, url: `https://github.com/${opts.fullName}` };
}
