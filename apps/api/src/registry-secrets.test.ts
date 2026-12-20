import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { registryCredentialCheck, registryCredentialSource } from "@charthouse/domain";

import { registrySecretReader, sourceSecretReader } from "./registry-secrets";

describe("registrySecretReader", () => {
  test("mounted files first, then OCI_<KEY>_<REF>; refs and keys can't escape the directory", async () => {
    const dir = await mkdtemp(join(tmpdir(), "charthouse-oci-"));
    try {
      await mkdir(join(dir, "gar-pull"));
      await writeFile(join(dir, "gar-pull", "key.json"), '{"type":"service_account"}\n');
      const read = registrySecretReader(dir, { OCI_ACCESS_KEY_ID_ECR_PULL: "AKID", OCI_PASSWORD_GAR_PULL: "from-env" });
      expect(await read("gar-pull", "key.json")).toBe('{"type":"service_account"}');
      expect(await read("gar-pull", "password")).toBe("from-env");
      expect(await read("ecr-pull", "access_key_id")).toBe("AKID");
      expect(await read("ecr-pull", "secret_access_key")).toBeNull();
      expect(await read("../etc", "passwd")).toBeNull();
      expect(await read("gar-pull", "../gar-pull/key.json")).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("production's ghcr secret (username + password only) authenticates to ghcr.io and nowhere else; hosts and orgs keys bind others", async () => {
    const dir = await mkdtemp(join(tmpdir(), "charthouse-oci-"));
    try {
      await mkdir(join(dir, "ghcr"));
      await writeFile(join(dir, "ghcr", "username"), "bot\n");
      await writeFile(join(dir, "ghcr", "password"), "ghp_secret\n");
      await mkdir(join(dir, "harbor"));
      await writeFile(join(dir, "harbor", "username"), "robot$ci\n");
      await writeFile(join(dir, "harbor", "password"), "harbor-secret\n");
      await writeFile(join(dir, "harbor", "hosts"), "harbor.example.com\n");
      await writeFile(join(dir, "harbor", "orgs"), "acme\n");
      const readSecret = registrySecretReader(dir, {});
      const orgSlug = async (id: string) => (id === "org-1" ? "acme" : "globex");
      const source = registryCredentialSource({ readSecret, orgSlug });
      const check = registryCredentialCheck({ readSecret, orgSlug });
      const conn = (host: string, credentialsRef: string, provider = "ghcr", organizationId = "org-1") => ({ host, plainHttp: false, provider, credentialsRef, options: {}, organizationId });

      expect(await source(conn("ghcr.io", "ghcr"))).toEqual({ username: "bot", password: "ghp_secret", hosts: null });
      await expect(check(conn("ghcr.io", "ghcr"))).resolves.toBeUndefined();
      await expect(source(conn("attacker.example", "ghcr", "generic"))).rejects.toThrow("Secret ghcr has no hosts key");
      await expect(check(conn("attacker.example", "ghcr", "generic"))).rejects.toMatchObject({ code: "INVALID_CHART" });

      expect(await source(conn("harbor.example.com", "harbor", "harbor"))).toMatchObject({ username: "robot$ci", hosts: ["harbor.example.com"] });
      await expect(source(conn("harbor.example.com", "harbor", "harbor", "org-2"))).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(check(conn("ghcr.io", "harbor", "ghcr"))).rejects.toThrow("its hosts key allows harbor.example.com");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("hosts and orgs can come from the environment in development (OCI_HOSTS_<REF>)", async () => {
    const read = registrySecretReader("/nonexistent", { OCI_HOSTS_LOCAL: "localhost:5001", OCI_ORGS_LOCAL: "acme" });
    expect(await read("local", "hosts")).toBe("localhost:5001");
    expect(await read("local", "orgs")).toBe("acme");
  });
});

describe("sourceSecretReader", () => {
  test("mounted files (ca.crt included); SOURCE_<KEY>_<REF> in development only", async () => {
    const dir = await mkdtemp(join(tmpdir(), "charthouse-src-"));
    try {
      await mkdir(join(dir, "acme-charts"));
      await writeFile(join(dir, "acme-charts", "ca.crt"), "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n");
      const dev = sourceSecretReader(dir, { NODE_ENV: "development", SOURCE_TOKEN_ACME_GIT: "ghp_dev" });
      expect(await dev("acme-charts", "ca.crt")).toContain("BEGIN CERTIFICATE");
      expect(await dev("acme-git", "token")).toBe("ghp_dev");
      const prod = sourceSecretReader(dir, { NODE_ENV: "production", SOURCE_TOKEN_ACME_GIT: "ghp_dev" });
      expect(await prod("acme-git", "token")).toBeNull();
      expect(await prod("acme-charts", "ca.crt")).toContain("BEGIN CERTIFICATE");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
