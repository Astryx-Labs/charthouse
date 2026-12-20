import { describe, expect, test } from "bun:test";

import { MAX_ARCHIVE_BYTES } from "./archive";
import { DomainError } from "./errors";
import { downloadChart, fetchRepoIndex, MAX_INDEX_BYTES, MAX_REDIRECTS, type FetchLike } from "./helm-repo";

const REPO = "https://charts.example.com/stable";
const TGZ = new Uint8Array([0x1f, 0x8b, 8, 0, 1, 2, 3]);

function indexYaml(url: string): string {
  return `apiVersion: v1\nentries:\n  demo:\n    - name: demo\n      version: 1.2.3\n      urls:\n        - ${JSON.stringify(url)}\n`;
}

/** A fetcher over a URL → response table; records every URL asked for. */
function fake(routes: Record<string, () => Response>): FetchLike & { calls: string[] } {
  const calls: string[] = [];
  const f = (async (input: string, init?: RequestInit) => {
    calls.push(input);
    expect(init?.redirect).toBe("manual");
    const route = routes[input];
    return route ? route() : new Response("not found", { status: 404 });
  }) as FetchLike & { calls: string[] };
  f.calls = calls;
  return f;
}

const redirect = (location: string) => () => new Response(null, { status: 302, headers: { location } });

/** A body that never ends; counts how many bytes were pulled. */
function endless(chunk = 64 * 1024): { body: ReadableStream<Uint8Array>; pulled: () => number } {
  let pulled = 0;
  const bytes = new Uint8Array(chunk);
  const body = new ReadableStream<Uint8Array>({
    pull(c) {
      pulled += bytes.byteLength;
      c.enqueue(bytes);
    },
  });
  return { body, pulled: () => pulled };
}

async function domainError(p: Promise<unknown>): Promise<DomainError> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(DomainError);
  return err as DomainError;
}

describe("Helm repo fetches", () => {
  test("a normal http(s) import still works, relative chart URLs included", async () => {
    const f = fake({
      [`${REPO}/index.yaml`]: () => new Response(indexYaml("demo-1.2.3.tgz")),
      [`${REPO}/demo-1.2.3.tgz`]: () => new Response(TGZ),
    });
    expect(await downloadChart(REPO, "demo", undefined, f)).toEqual(TGZ);
  });

  test("redirects are followed (re-checked) to an http(s) target", async () => {
    const f = fake({
      [`${REPO}/index.yaml`]: () => new Response(indexYaml("https://cdn.example.com/a.tgz")),
      "https://cdn.example.com/a.tgz": redirect("/b.tgz"),
      "https://cdn.example.com/b.tgz": () => new Response(TGZ),
    });
    expect(await downloadChart(REPO, "demo", "1.2.3", f)).toEqual(TGZ);
  });

  test("a file:// chart URL in the index is refused without fetching it", async () => {
    const f = fake({ [`${REPO}/index.yaml`]: () => new Response(indexYaml("file:///dev/zero")) });
    const err = await domainError(downloadChart(REPO, "demo", undefined, f));
    expect(err.code).toBe("INVALID_CHART");
    expect(err.message).toContain("file:");
    expect(f.calls).toEqual([`${REPO}/index.yaml`]);
  });

  test("a non-http repo URL is refused", async () => {
    const f = fake({});
    expect((await domainError(fetchRepoIndex("file:///etc", f))).code).toBe("SOURCE_UNREACHABLE");
    expect(f.calls).toEqual([]);
  });

  test("a redirect to file:// is refused, for the index and for the archive", async () => {
    const f1 = fake({ [`${REPO}/index.yaml`]: redirect("file:///var/run/secrets/kubernetes.io/serviceaccount/token") });
    const e1 = await domainError(fetchRepoIndex(REPO, f1));
    expect(e1.code).toBe("SOURCE_UNREACHABLE");
    expect(e1.message).toContain("file:");
    expect(f1.calls).toEqual([`${REPO}/index.yaml`]);

    const f2 = fake({
      [`${REPO}/index.yaml`]: () => new Response(indexYaml("demo-1.2.3.tgz")),
      [`${REPO}/demo-1.2.3.tgz`]: redirect("file:///dev/zero"),
    });
    expect((await domainError(downloadChart(REPO, "demo", undefined, f2))).message).toContain("file:");
    expect(f2.calls).toHaveLength(2);
  });

  test("a redirect loop stops after MAX_REDIRECTS hops", async () => {
    const f = fake({ [`${REPO}/index.yaml`]: redirect(`${REPO}/index.yaml`) });
    const err = await domainError(fetchRepoIndex(REPO, f));
    expect(err.message).toContain("redirects");
    expect(f.calls).toHaveLength(MAX_REDIRECTS + 1);
  });

  test("an oversized index is refused without reading it all", async () => {
    const stream = endless();
    const f = fake({ [`${REPO}/index.yaml`]: () => new Response(stream.body) });
    const err = await domainError(fetchRepoIndex(REPO, f));
    expect(err.code).toBe("SOURCE_UNREACHABLE");
    expect(err.message).toContain("larger than");
    expect(stream.pulled()).toBeLessThan(MAX_INDEX_BYTES + 1024 * 1024);
  });

  test("an index declaring an oversized Content-Length is refused before reading", async () => {
    const stream = endless();
    const f = fake({ [`${REPO}/index.yaml`]: () => new Response(stream.body, { headers: { "content-length": String(MAX_INDEX_BYTES + 1) } }) });
    expect((await domainError(fetchRepoIndex(REPO, f))).message).toContain("larger than");
    expect(stream.pulled()).toBeLessThan(1024 * 1024);
  });

  test("an oversized archive is refused without reading it all", async () => {
    const stream = endless();
    const f = fake({
      [`${REPO}/index.yaml`]: () => new Response(indexYaml("demo-1.2.3.tgz")),
      [`${REPO}/demo-1.2.3.tgz`]: () => new Response(stream.body),
    });
    const err = await domainError(downloadChart(REPO, "demo", undefined, f));
    expect(err.code).toBe("INVALID_CHART");
    expect(err.message).toContain("too large");
    expect(stream.pulled()).toBeLessThan(MAX_ARCHIVE_BYTES + 1024 * 1024);
  });

  test("HTTP errors are SOURCE_UNREACHABLE", async () => {
    expect((await domainError(fetchRepoIndex(REPO, fake({})))).code).toBe("SOURCE_UNREACHABLE");
  });
});
