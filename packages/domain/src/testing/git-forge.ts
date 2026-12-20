/**
 * A fake GitHub for Git chart source tests: branches pointing at commits,
 * each commit a set of files, served the way GitHub's API does (commits/{ref}
 * with the sha media type, tarball/{sha} redirecting to codeload with a
 * gzipped tar whose single top-level directory is owner-repo-sha7/). Records
 * every request with its Authorization header.
 */
import { createHash } from "node:crypto";

import { createTarGzip } from "nanotar";

import type { FetchLike } from "../helm-repo";

export type FakeForge = {
  fetch: FetchLike;
  /** Point `branch` at a new commit with these files (path → content); returns its sha. */
  push: (branch: string, files: Record<string, string | Uint8Array>) => string;
  /** Serve this tar.gz for the next archive download instead of the commit's files. */
  serveRaw: (tgz: Uint8Array) => void;
  requests: { url: string; authorization: string | null }[];
  archiveDownloads: () => number;
};

export function fakeGithub(owner = "acme", repo = "charts"): FakeForge {
  const branches = new Map<string, string>();
  const commits = new Map<string, Record<string, string | Uint8Array>>();
  const requests: FakeForge["requests"] = [];
  let raw: Uint8Array | null = null;
  let downloads = 0;
  let n = 0;
  const api = `https://api.github.com/repos/${owner}/${repo}`;

  const fetch: FetchLike = async (url, init) => {
    requests.push({ url, authorization: new Headers(init?.headers).get("authorization") });
    const commitM = url.startsWith(`${api}/commits/`) ? decodeURIComponent(url.slice(`${api}/commits/`.length)) : null;
    if (commitM !== null) {
      const sha = branches.get(commitM) ?? (commits.has(commitM) ? commitM : null);
      return sha ? new Response(sha) : new Response(JSON.stringify({ message: "No commit found" }), { status: 422 });
    }
    if (url.startsWith(`${api}/tarball/`)) {
      const sha = url.slice(`${api}/tarball/`.length);
      return new Response(null, { status: 302, headers: { location: `https://codeload.github.com/${owner}/${repo}/legacy.tar.gz/${sha}` } });
    }
    const code = `https://codeload.github.com/${owner}/${repo}/legacy.tar.gz/`;
    if (url.startsWith(code)) {
      downloads++;
      const sha = url.slice(code.length);
      if (raw) {
        const body = raw;
        raw = null;
        return new Response(new Blob([body as BlobPart]));
      }
      const files = commits.get(sha);
      if (!files) return new Response("not found", { status: 404 });
      const top = `${owner}-${repo}-${sha.slice(0, 7)}`;
      const tgz = await createTarGzip([{ name: `${top}/` }, ...Object.entries(files).map(([path, data]) => ({ name: `${top}/${path}`, data }))]);
      return new Response(new Blob([tgz as BlobPart]));
    }
    return new Response("not found", { status: 404 });
  };

  return {
    fetch,
    push(branch, files) {
      const sha = createHash("sha1").update(`${branch}:${++n}:${JSON.stringify(Object.keys(files))}`).digest("hex");
      commits.set(sha, files);
      branches.set(branch, sha);
      return sha;
    },
    serveRaw(tgz) {
      raw = tgz;
    },
    requests,
    archiveDownloads: () => downloads,
  };
}

/** A minimal chart directory under `dir`. */
export function chartFiles(dir: string, version: string, extra: Record<string, string> = {}, name = "demo"): Record<string, string> {
  const at = (p: string) => (dir ? `${dir}/${p}` : p);
  return {
    "README.md": "# repo\n",
    ".github/workflows/ci.yaml": "on: push\n",
    [at("Chart.yaml")]: `apiVersion: v2\nname: ${name}\nversion: ${version}\nappVersion: "1.0"\n`,
    [at("values.yaml")]: "replicaCount: 1\n",
    [at("templates/deployment.yaml")]: "kind: Deployment\n",
    ...Object.fromEntries(Object.entries(extra).map(([p, c]) => [at(p), c])),
  };
}
