import { describe, expect, test } from "bun:test";

import { parseEcrHost, sortTagsDesc, suggestRegistryProvider, validateRegistryOptions } from "./registry";

describe("suggestRegistryProvider", () => {
  test("known hosts", () => {
    const cases: [string, string][] = [
      ["ghcr.io", "ghcr"],
      ["oci://ghcr.io/acme/charts", "ghcr"],
      ["europe-west1-docker.pkg.dev", "gar"],
      ["gcr.io", "gar"],
      ["cgr.dev", "chainguard"],
      ["acme.azurecr.io", "acr"],
      ["123456789012.dkr.ecr.eu-west-1.amazonaws.com", "ecr"],
      ["123456789012.dkr.ecr-fips.us-gov-west-1.amazonaws.com", "ecr"],
      ["docker.io", "dockerhub"],
      ["registry-1.docker.io", "dockerhub"],
      ["quay.io", "quay"],
      ["harbor.example.com", "generic"],
      ["localhost:5001", "generic"],
    ];
    for (const [host, provider] of cases) expect([host, suggestRegistryProvider(host)]).toEqual([host, provider]);
  });

  test("ECR host parsing", () => {
    expect(parseEcrHost("123456789012.dkr.ecr.ap-southeast-2.amazonaws.com")).toEqual({ accountId: "123456789012", region: "ap-southeast-2" });
    expect(parseEcrHost("123456789012.dkr.ecr.cn-north-1.amazonaws.com.cn")).toEqual({ accountId: "123456789012", region: "cn-north-1" });
    expect(parseEcrHost("ecr.example.com")).toBeNull();
  });
});

describe("validateRegistryOptions", () => {
  test("ECR region", () => {
    expect(validateRegistryOptions("ecr", { region: "eu-west-1" })).toEqual([]);
    expect(validateRegistryOptions("ecr", { region: "Europe" }).map((p) => p.field)).toEqual(["options.region"]);
  });
  test("unknown and secret-looking keys are refused", () => {
    expect(validateRegistryOptions("ghcr", { region: "eu-west-1" }).map((p) => p.field)).toEqual(["options.region"]);
    expect(validateRegistryOptions("ecr", { secret_access_key: "x" })[0]!.message).toContain("never go in options");
    expect(validateRegistryOptions("generic", { password: "x" })[0]!.message).toContain("never go in options");
    expect(validateRegistryOptions("generic", {})).toEqual([]);
  });
});

describe("sortTagsDesc", () => {
  test("SemVer, then loose versions, then the rest", () => {
    expect(sortTagsDesc(["latest", "1.2.0", "v1.10.0", "1.10.0-rc.1", "1.9", "1.25-alpine", "1.25", "main", "2"])).toEqual(["2", "1.25", "1.25-alpine", "v1.10.0", "1.10.0-rc.1", "1.9", "1.2.0", "main", "latest"]);
  });
});
