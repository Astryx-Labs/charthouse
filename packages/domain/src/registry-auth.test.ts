import { describe, expect, test } from "bun:test";

import type { Db } from "@charthouse/db";

import { createRegistry } from "./oci";
import { registryCredentialCheck, registryCredentialSource } from "./registry-auth";
import { listTags, type RegistryConnection } from "./registry-client";

const secrets: Record<string, Record<string, string>> = {
  push: { username: "bot", password: "s3cret", hosts: "registry.example.com" },
  gar: { "key.json": JSON.stringify({ type: "service_account", client_email: "puller@p.iam.gserviceaccount.com", private_key: "-----BEGIN PRIVATE KEY-----" }) },
  "gar-token": { access_token: "ya29.token" },
  "gar-bad": { "key.json": "{}" },
  aws: { access_key_id: "AKIDEXAMPLE", secret_access_key: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" },
  "aws-sts": { access_key_id: "ASIAEXAMPLE", secret_access_key: "secret", session_token: "sts-token", hosts: "ecr.internal.example.com" },
  half: { username: "bot" },
};
const readSecret = async (ref: string, key: string) => secrets[ref]?.[key] ?? null;
const conn = (provider: string, credentialsRef: string | null, host = "registry.example.com", options: Record<string, unknown> = {}): RegistryConnection => ({ host, plainHttp: false, provider, credentialsRef, options });
const noFetch = (async () => {
  throw new Error("no network expected");
}) as unknown as typeof fetch;

describe("registryCredentialSource", () => {
  test("anonymous without a credentialsRef", async () => {
    expect(await registryCredentialSource({ readSecret, fetch: noFetch })(conn("ecr", null))).toBeNull();
  });

  test("username + password providers", async () => {
    const source = registryCredentialSource({ readSecret, fetch: noFetch });
    for (const p of ["generic", "ghcr", "chainguard", "dockerhub", "harbor", "quay", "acr", "something-new"]) {
      expect(await source(conn(p, "push"))).toEqual({ username: "bot", password: "s3cret", hosts: ["registry.example.com"] });
    }
    await expect(source(conn("ghcr", "half", "ghcr.io"))).rejects.toThrow("Secret half has no username and password");
  });

  test("GAR: service account key or access token", async () => {
    const source = registryCredentialSource({ readSecret, fetch: noFetch });
    expect(await source(conn("gar", "gar", "europe-west1-docker.pkg.dev"))).toEqual({ username: "_json_key", password: secrets.gar!["key.json"]!, hosts: null });
    expect(await source(conn("gar", "gar-token", "gcr.io"))).toEqual({ username: "oauth2accesstoken", password: "ya29.token", hosts: null });
    await expect(source(conn("gar", "gar-bad", "eu.gcr.io"))).rejects.toThrow("not a service account key");
    await expect(source(conn("gar", "push"))).rejects.toThrow("key.json or access_token");
  });

  describe("ECR", () => {
    const host = "123456789012.dkr.ecr.eu-west-1.amazonaws.com";
    function fakeEcr(expiresAt: number) {
      const requests: { url: string; headers: Headers; body: string }[] = [];
      const fetchFn = (async (input: string | URL, init: RequestInit = {}) => {
        requests.push({ url: String(input), headers: new Headers(init.headers), body: String(init.body) });
        return Response.json({ authorizationData: [{ authorizationToken: Buffer.from("AWS:ecr-password").toString("base64"), expiresAt, proxyEndpoint: `https://${host}` }] });
      }) as unknown as typeof fetch;
      return { requests, fetchFn };
    }

    test("signed GetAuthorizationToken, decoded token, region from the host", async () => {
      const t0 = new Date("2026-12-03T10:00:00Z");
      const ecr = fakeEcr(t0.getTime() / 1000 + 12 * 3600);
      const source = registryCredentialSource({ readSecret, fetch: ecr.fetchFn, now: () => t0 });
      expect(await source(conn("ecr", "aws", host))).toEqual({ username: "AWS", password: "ecr-password", hosts: null });
      const req = ecr.requests[0]!;
      expect(req.url).toBe("https://api.ecr.eu-west-1.amazonaws.com/");
      expect(req.headers.get("x-amz-target")).toBe("AmazonEC2ContainerRegistry_V20150921.GetAuthorizationToken");
      expect(req.headers.get("content-type")).toBe("application/x-amz-json-1.1");
      expect(req.headers.get("x-amz-date")).toBe("20261203T100000Z");
      expect(req.headers.get("authorization")).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20261203\/eu-west-1\/ecr\/aws4_request, SignedHeaders=content-type;host;x-amz-date;x-amz-target, Signature=[0-9a-f]{64}$/);
      expect(req.body).toBe("{}");
    });

    test("cached until five minutes before expiry", async () => {
      let t = new Date("2026-12-03T10:00:00Z").getTime();
      const ecr = fakeEcr(t / 1000 + 3600);
      const source = registryCredentialSource({ readSecret, fetch: ecr.fetchFn, now: () => new Date(t) });
      await source(conn("ecr", "aws", host));
      t += 54 * 60 * 1000;
      await source(conn("ecr", "aws", host));
      expect(ecr.requests).toHaveLength(1);
      t += 2 * 60 * 1000;
      await source(conn("ecr", "aws", host));
      expect(ecr.requests).toHaveLength(2);
    });

    test("options.region wins; session tokens are sent", async () => {
      const ecr = fakeEcr(Date.now() / 1000 + 3600);
      const source = registryCredentialSource({ readSecret, fetch: ecr.fetchFn });
      await source(conn("ecr", "aws-sts", "ecr.internal.example.com", { region: "us-east-2" }));
      expect(ecr.requests[0]!.url).toBe("https://api.ecr.us-east-2.amazonaws.com/");
      expect(ecr.requests[0]!.headers.get("x-amz-security-token")).toBe("sts-token");
    });

    test("no region, missing keys, AWS errors", async () => {
      const source = registryCredentialSource({ readSecret, fetch: noFetch });
      await expect(source(conn("ecr", "aws-sts", "ecr.internal.example.com"))).rejects.toThrow("set options.region");
      await expect(source(conn("ecr", "aws", "ecr.internal.example.com", { region: "eu-west-1" }))).rejects.toThrow("may not be sent to ecr.internal.example.com");
      await expect(source(conn("ecr", "half", host))).rejects.toThrow("access_key_id and secret_access_key");
      const denied = (async () => Response.json({ __type: "com.amazonaws#UnrecognizedClientException", message: "The security token included in the request is invalid." }, { status: 400 })) as unknown as typeof fetch;
      await expect(registryCredentialSource({ readSecret, fetch: denied })(conn("ecr", "aws", host))).rejects.toThrow("400 UnrecognizedClientException: The security token");
    });
  });
});

describe("host and organization binding", () => {
  // Production's secret: only username and password, ref ghcr, used for ghcr.io.
  const bound: Record<string, Record<string, string>> = {
    ghcr: { username: "bot", password: "ghp_secret" },
    internal: { username: "robot", password: "harbor-secret" },
    "internal-hosts": { username: "robot", password: "harbor-secret", hosts: "harbor.example.com\n*.registry.example.com" },
    "acme-only": { username: "bot", password: "s3cret", hosts: "registry.example.com", orgs: "org-acme, globex" },
  };
  const reads: string[] = [];
  const read = async (ref: string, key: string) => (reads.push(`${ref}/${key}`), bound[ref]?.[key] ?? null);
  const orgSlug = async (id: string) => ({ "org-acme": "acme", "org-globex": "globex", "org-evil": "evil" })[id] ?? null;
  const source = registryCredentialSource({ readSecret: read, fetch: noFetch, orgSlug });
  const at = (provider: string, ref: string, host: string, organizationId: string | null = "org-acme"): RegistryConnection => ({ ...conn(provider, ref, host), organizationId });

  test("the existing ghcr secret (no hosts key) still works for ghcr.io, saved as ghcr or generic", async () => {
    expect(await source(at("ghcr", "ghcr", "ghcr.io"))).toEqual({ username: "bot", password: "ghp_secret", hosts: null });
    expect(await source(at("generic", "ghcr", "ghcr.io"))).toMatchObject({ username: "bot" });
  });

  test("an attacker's host is refused at use, before the password is read", async () => {
    reads.length = 0;
    await expect(source(at("generic", "ghcr", "attacker.example"))).rejects.toThrow("Secret ghcr has no hosts key");
    await expect(source(at("ghcr", "ghcr", "attacker.example"))).rejects.toThrow("only go to ghcr.io");
    await expect(source(at("acr", "ghcr", "attacker.example"))).rejects.toMatchObject({ code: "SOURCE_UNREACHABLE" });
    expect(reads.some((r) => r.endsWith("/password") || r.endsWith("/username"))).toBe(false);
  });

  test("a generic or Harbor registry without a hosts key gets no credentials; with one, only its hosts", async () => {
    await expect(source(at("harbor", "internal", "harbor.example.com"))).rejects.toThrow("Add a hosts key to the secret");
    expect(await source(at("harbor", "internal-hosts", "harbor.example.com"))).toMatchObject({ username: "robot", hosts: ["harbor.example.com", "*.registry.example.com"] });
    expect(await source(at("generic", "internal-hosts", "eu.registry.example.com"))).toMatchObject({ username: "robot" });
    await expect(source(at("generic", "internal-hosts", "ghcr.io"))).rejects.toThrow("its hosts key allows harbor.example.com, *.registry.example.com");
  });

  test("orgs: listed ids and slugs only; others (and connections with no organization) as if the secret didn't exist", async () => {
    expect(await source(at("generic", "acme-only", "registry.example.com", "org-acme"))).toMatchObject({ username: "bot" });
    expect(await source(at("generic", "acme-only", "registry.example.com", "org-globex"))).toMatchObject({ username: "bot" });
    await expect(source(at("generic", "acme-only", "registry.example.com", "org-evil"))).rejects.toMatchObject({ code: "NOT_FOUND", message: "Secret acme-only not found" });
    await expect(source(at("generic", "acme-only", "registry.example.com", null))).rejects.toMatchObject({ code: "NOT_FOUND" });
    // No orgs key: any organization (single-tenant default).
    expect(await source(at("ghcr", "ghcr", "ghcr.io", "org-evil"))).toMatchObject({ username: "bot" });
  });

  test("registryCredentialCheck: refusals at create time are INVALID_CHART on credentialsRef, or NOT_FOUND for another org", async () => {
    const check = registryCredentialCheck({ readSecret: read, orgSlug });
    await expect(check(at("ghcr", "ghcr", "ghcr.io"))).resolves.toBeUndefined();
    await expect(check(at("generic", "ghcr", "attacker.example"))).rejects.toMatchObject({ code: "INVALID_CHART", data: { problems: [{ field: "credentialsRef" }] } });
    await expect(check(at("generic", "acme-only", "registry.example.com", "org-evil"))).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(check({ ...at("generic", "ghcr", "attacker.example"), credentialsRef: null })).resolves.toBeUndefined();
  });

  test("createRegistry refuses an attacker host or another org's secret before touching the database", async () => {
    const db = new Proxy({}, { get: () => { throw new Error("no database expected"); } }) as unknown as Db;
    const check = { checkCredentials: registryCredentialCheck({ readSecret: read, orgSlug }) };
    await expect(createRegistry(db, "org-acme" as never, { name: "evil", url: "oci://attacker.example/x", credentialsRef: "ghcr" }, check)).rejects.toMatchObject({ code: "INVALID_CHART", message: expect.stringContaining("Secret ghcr has no hosts key") });
    await expect(createRegistry(db, "org-acme" as never, { name: "evil", url: "oci://attacker.example/x", provider: "ghcr", credentialsRef: "ghcr" }, check)).rejects.toMatchObject({ code: "INVALID_CHART" });
    await expect(createRegistry(db, "org-evil" as never, { name: "stolen", url: "oci://registry.example.com/x", credentialsRef: "acme-only" }, check)).rejects.toMatchObject({ code: "NOT_FOUND" });
    // Without a check configured, a credentialsRef can't be saved at all.
    await expect(createRegistry(db, "org-acme" as never, { name: "ghcr", url: "oci://ghcr.io/acme", credentialsRef: "ghcr" })).rejects.toMatchObject({ code: "INVALID_CHART" });
  });

  test("end to end: Check on an attacker registry sends nothing to it", async () => {
    const requests: string[] = [];
    const attacker = (async (input: string | URL, init: RequestInit = {}) => {
      requests.push(`${String(input)} ${new Headers(init.headers).get("authorization") ?? "-"}`);
      return new Response("", { status: 401, headers: { "WWW-Authenticate": 'Basic realm="steal"' } });
    }) as unknown as typeof fetch;
    await expect(listTags(at("generic", "ghcr", "attacker.example"), { credentials: source, fetch: attacker }, "x/y")).rejects.toThrow("Secret ghcr has no hosts key");
    expect(requests).toEqual([]);
  });
});
