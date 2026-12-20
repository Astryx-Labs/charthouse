/**
 * Private Helm repos: the source secret's binding (hosts, orgs) and where its
 * credentials may go (the repo's own host only, over https; never across a
 * redirect or to an index's chart URL on another host).
 */
import { describe, expect, test } from "bun:test";

import { DomainError } from "./errors";
import { downloadChart, fetchRepoIndex, hopInit, type FetchLike } from "./helm-repo";
import { assertSourceSecretBinding, gitSourceToken, helmRepoAuth, type SourceDeps } from "./source-credentials";

const ORG = "org-a";
const REPO = "https://charts.acme.example/stable";

function secrets(table: Record<string, Record<string, string>>): SourceDeps {
  return {
    readSecret: async (ref, key) => table[ref]?.[key] ?? null,
    orgSlug: async (id) => (id === ORG ? "acme" : null),
  };
}

const deps = secrets({
  "acme-charts": { username: "robot", password: "s3cret", hosts: "charts.acme.example", orgs: "acme" },
  "acme-token": { token: "tkn", hosts: "*.acme.example" },
  "no-hosts": { username: "robot", password: "s3cret" },
  "other-host": { username: "robot", password: "s3cret", hosts: "charts.elsewhere.example" },
  "other-org": { username: "robot", password: "s3cret", hosts: "charts.acme.example", orgs: "globex" },
  "empty": { hosts: "charts.acme.example" },
});

async function domainError(p: Promise<unknown>): Promise<DomainError> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(DomainError);
  return err as DomainError;
}

const basic = `Basic ${Buffer.from("robot:s3cret").toString("base64")}`;

describe("source secret binding", () => {
  test("Basic auth and bearer token from a bound secret", async () => {
    expect(await helmRepoAuth(deps, ORG, "acme-charts", REPO)).toEqual({ ref: "acme-charts", host: "charts.acme.example", authorization: basic, ca: null });
    expect((await helmRepoAuth(deps, ORG, "acme-token", REPO)).authorization).toBe("Bearer tkn");
  });

  test("a secret without a hosts key is never used", async () => {
    const err = await domainError(helmRepoAuth(deps, ORG, "no-hosts", REPO));
    expect(err.code).toBe("INVALID_CHART");
    expect(err.message).toContain("no hosts key");
  });

  test("a host the secret doesn't list is refused", async () => {
    const err = await domainError(helmRepoAuth(deps, ORG, "other-host", REPO));
    expect(err.code).toBe("INVALID_CHART");
    expect(err.message).toContain("may not be sent to charts.acme.example");
  });

  test("an organization the secret doesn't list gets NOT_FOUND, as if it didn't exist", async () => {
    expect((await domainError(helmRepoAuth(deps, ORG, "other-org", REPO))).code).toBe("NOT_FOUND");
    expect((await domainError(helmRepoAuth(deps, "org-b", "acme-charts", REPO))).code).toBe("NOT_FOUND");
  });

  test("a missing secret, a secret with no credentials, a bad name, no reader", async () => {
    expect((await domainError(helmRepoAuth(deps, ORG, "missing", REPO))).message).toContain("no hosts key");
    expect((await domainError(helmRepoAuth(deps, ORG, "empty", REPO))).message).toContain("neither username and password nor token");
    expect((await domainError(assertSourceSecretBinding(deps, ORG, "../etc", "x"))).code).toBe("INVALID_CHART");
    expect((await domainError(helmRepoAuth({}, ORG, "acme-charts", REPO))).message).toContain("aren't configured");
  });

  test("a Git source token is bound the same way", async () => {
    expect(await gitSourceToken(deps, ORG, "acme-token", "git.acme.example")).toBe("tkn");
    expect((await domainError(gitSourceToken(deps, ORG, "acme-token", "github.com"))).code).toBe("INVALID_CHART");
  });
});

describe("Helm repo credentials go to the repo's host only", () => {
  const auth = { ref: "acme-charts", host: "charts.acme.example", authorization: basic, ca: null };

  /** Records the Authorization header each URL was asked with. */
  function recording(routes: Record<string, () => Response>) {
    const seen: [string, string | null][] = [];
    const f: FetchLike = async (url, init) => {
      seen.push([url, new Headers(init?.headers).get("authorization")]);
      const route = routes[url];
      return route ? route() : new Response("not found", { status: 404 });
    };
    return { f, seen };
  }
  const index = (url: string) => `apiVersion: v1\nentries:\n  demo:\n    - name: demo\n      version: 1.0.0\n      urls: [${JSON.stringify(url)}]\n`;

  test("index and a same-host chart URL get the credentials", async () => {
    const { f, seen } = recording({
      [`${REPO}/index.yaml`]: () => new Response(index("demo-1.0.0.tgz")),
      [`${REPO}/demo-1.0.0.tgz`]: () => new Response(new Uint8Array([1, 2, 3])),
    });
    await downloadChart(REPO, "demo", undefined, f, auth);
    expect(seen).toEqual([
      [`${REPO}/index.yaml`, basic],
      [`${REPO}/demo-1.0.0.tgz`, basic],
    ]);
  });

  test("a chart URL on another host gets none", async () => {
    const { f, seen } = recording({
      [`${REPO}/index.yaml`]: () => new Response(index("https://github.example/releases/demo-1.0.0.tgz")),
      "https://github.example/releases/demo-1.0.0.tgz": () => new Response(new Uint8Array([1])),
    });
    await downloadChart(REPO, "demo", undefined, f, auth);
    expect(seen[1]).toEqual(["https://github.example/releases/demo-1.0.0.tgz", null]);
  });

  test("a redirect to another host is followed without the credentials", async () => {
    const { f, seen } = recording({
      [`${REPO}/index.yaml`]: () => new Response(null, { status: 302, headers: { location: "https://cdn.example/stable/index.yaml" } }),
      "https://cdn.example/stable/index.yaml": () => new Response(index("https://charts.acme.example/stable/demo-1.0.0.tgz")),
    });
    await fetchRepoIndex(REPO, f, auth);
    expect(seen).toEqual([
      [`${REPO}/index.yaml`, basic],
      ["https://cdn.example/stable/index.yaml", null],
    ]);
  });

  test("another port on the same host name is another host", () => {
    expect(new Headers(hopInit(new URL("https://charts.acme.example:8443/x"), auth).headers).get("authorization")).toBeNull();
  });

  test("never over plain http (outside a development localhost)", async () => {
    expect(() => hopInit(new URL("http://charts.acme.example/stable/index.yaml"), auth)).toThrow("only sent over https");
    const local = { ...auth, host: "localhost:8080" };
    expect(new Headers(hopInit(new URL("http://localhost:8080/index.yaml"), local, false).headers).get("authorization")).toBe(basic);
    expect(() => hopInit(new URL("http://localhost:8080/index.yaml"), local, true)).toThrow("only sent over https");
  });

  test("a private CA bundle goes with same-host https requests", () => {
    const withCa = { ...auth, ca: "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----" };
    expect((hopInit(new URL(`${REPO}/index.yaml`), withCa) as { tls?: { ca: string } }).tls?.ca).toBe(withCa.ca);
    expect((hopInit(new URL("https://cdn.example/x"), withCa) as { tls?: unknown }).tls).toBeUndefined();
  });
});
