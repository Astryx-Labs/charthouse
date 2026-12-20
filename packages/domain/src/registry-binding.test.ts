import { describe, expect, test } from "bun:test";

import { assertOrgAllowed, assertRegistryHost, effectiveProvider, hostMatches, parseBindingList, realmHostAllowed, registryHostAllowed } from "./registry-binding";

describe("parseBindingList", () => {
  test("newline, comma or space separated; lowercased; absent is null", () => {
    expect(parseBindingList("ghcr.io\nRegistry.Example.com, *.azurecr.io\n\n")).toEqual(["ghcr.io", "registry.example.com", "*.azurecr.io"]);
    expect(parseBindingList(null)).toBeNull();
    expect(parseBindingList("")).toEqual([]);
  });
});

describe("hostMatches", () => {
  test("exact names, *. for subdomains only, ports when given", () => {
    expect(hostMatches("ghcr.io", "ghcr.io")).toBe(true);
    expect(hostMatches("ghcr.io.attacker.example", "ghcr.io")).toBe(false);
    expect(hostMatches("acme.azurecr.io", "*.azurecr.io")).toBe(true);
    expect(hostMatches("a.b.azurecr.io", "*.azurecr.io")).toBe(true);
    expect(hostMatches("azurecr.io", "*.azurecr.io")).toBe(false);
    expect(hostMatches("evilazurecr.io", "*.azurecr.io")).toBe(false);
    expect(hostMatches("registry.example.com:5000", "registry.example.com")).toBe(true);
    expect(hostMatches("registry.example.com:5000", "registry.example.com:5000")).toBe(true);
    expect(hostMatches("registry.example.com:6000", "registry.example.com:5000")).toBe(false);
    expect(hostMatches("registry.example.com", "registry.example.com:5000")).toBe(false);
  });

  test("Docker Hub's names are one registry", () => {
    expect(hostMatches("registry-1.docker.io", "docker.io")).toBe(true);
    expect(hostMatches("docker.io", "index.docker.io")).toBe(true);
  });
});

describe("registryHostAllowed without a hosts key: the provider's well-known hosts", () => {
  test("ghcr, Docker Hub, GAR, ECR, ACR", () => {
    expect(registryHostAllowed("ghcr.io", null, "ghcr")).toBe(true);
    expect(registryHostAllowed("attacker.example", null, "ghcr")).toBe(false);
    expect(registryHostAllowed("registry-1.docker.io", null, "dockerhub")).toBe(true);
    expect(registryHostAllowed("docker.io", null, "dockerhub")).toBe(true);
    expect(registryHostAllowed("europe-west1-docker.pkg.dev", null, "gar")).toBe(true);
    expect(registryHostAllowed("gcr.io", null, "gar")).toBe(true);
    expect(registryHostAllowed("eu.gcr.io", null, "gar")).toBe(true);
    expect(registryHostAllowed("attacker.pkg.dev", null, "gar")).toBe(false);
    expect(registryHostAllowed("123456789012.dkr.ecr.eu-west-1.amazonaws.com", null, "ecr")).toBe(true);
    expect(registryHostAllowed("ecr.attacker.example", null, "ecr")).toBe(false);
    expect(registryHostAllowed("acme.azurecr.io", null, "acr")).toBe(true);
  });

  test("generic and harbor get nothing; a generic row on a well-known host uses that host's provider", () => {
    expect(registryHostAllowed("registry.example.com", null, "generic")).toBe(false);
    expect(registryHostAllowed("harbor.example.com", null, "harbor")).toBe(false);
    expect(registryHostAllowed("ghcr.io", null, "generic")).toBe(true);
    expect(effectiveProvider("generic", "ghcr.io")).toBe("ghcr");
    expect(effectiveProvider("something-new", "attacker.example")).toBe("generic");
  });

  test("a hosts key replaces the defaults", () => {
    expect(registryHostAllowed("ghcr.io", ["registry.example.com"], "ghcr")).toBe(false);
    expect(registryHostAllowed("registry.example.com", ["registry.example.com"], "generic")).toBe(true);
    expect(registryHostAllowed("registry.example.com", [], "generic")).toBe(false);
  });
});

describe("realmHostAllowed", () => {
  test("the registry itself, the provider's token service, or the secret's hosts", () => {
    expect(realmHostAllowed("ghcr.io", "ghcr.io", null, "ghcr")).toBe(true);
    expect(realmHostAllowed("auth.docker.io", "registry-1.docker.io", null, "dockerhub")).toBe(true);
    expect(realmHostAllowed("auth.docker.io", "ghcr.io", null, "ghcr")).toBe(false);
    expect(realmHostAllowed("attacker.example", "ghcr.io", null, "ghcr")).toBe(false);
    expect(realmHostAllowed("gitlab.com", "registry.gitlab.com", ["registry.gitlab.com", "gitlab.com"], "generic")).toBe(true);
    expect(realmHostAllowed("localhost:5002", "localhost:5001", null, "generic")).toBe(false);
  });
});

describe("assertions", () => {
  test("host refusals explain what to do", () => {
    expect(() => assertRegistryHost("ghcr", { hosts: null }, "generic", "attacker.example")).toThrow("Add a hosts key to the secret");
    expect(() => assertRegistryHost("ghcr", { hosts: null }, "ghcr", "attacker.example")).toThrow("only go to ghcr.io");
    expect(() => assertRegistryHost("ghcr", { hosts: ["ghcr.io"] }, "generic", "attacker.example", true)).toThrow(expect.objectContaining({ code: "INVALID_CHART" }));
    expect(() => assertRegistryHost("ghcr", { hosts: null }, "ghcr", "ghcr.io")).not.toThrow();
  });

  test("orgs: ids or slugs; anyone else (or no organization) is NOT_FOUND", async () => {
    const slug = async (id: string) => (id === "org-a" ? "acme" : "globex");
    await expect(assertOrgAllowed("ghcr", { orgs: null }, "org-b", slug)).resolves.toBeUndefined();
    await expect(assertOrgAllowed("ghcr", { orgs: ["org-a"] }, "org-a", slug)).resolves.toBeUndefined();
    await expect(assertOrgAllowed("ghcr", { orgs: ["acme"] }, "org-a", slug)).resolves.toBeUndefined();
    await expect(assertOrgAllowed("ghcr", { orgs: ["acme"] }, "org-b", slug)).rejects.toMatchObject({ code: "NOT_FOUND", message: "Secret ghcr not found" });
    await expect(assertOrgAllowed("ghcr", { orgs: ["acme"] }, null, slug)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
