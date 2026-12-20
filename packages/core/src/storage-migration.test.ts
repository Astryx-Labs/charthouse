import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { buildEnvelope, generateSigningKey, payloadDigest, payloadProblem, privateKeyFromPem, signEnvelope, verifyCommand, type MigrateStoragePayload } from "./commands";
import { findUpgradePath, migrationsBeforeUpgrade, type PathVersion } from "./paths";
import { rollbackPlan } from "./rollback";
import { MIGRATION_BUDGET_SECONDS, migrationPayload, migrationRollbackReason, migrationStepText, progressText, STORAGE_MIGRATION_WARNING, targetSteps, type StorageMigration } from "./storage-migration";

const W = "widgets.example.com";
const migration: StorageMigration = { crd: W, from: ["v1", "v1alpha1"], to: "v1", group: "example.com", resource: "widgets", scope: "Namespaced", objects: 1200 };

describe("migrate-storage payload rules", () => {
  const good = migrationPayload(migration);
  test("the payload built from a planned migration passes", () => {
    expect(good).toEqual({ crd: W, group: "example.com", resource: "widgets", scope: "Namespaced", storageVersion: "v1", dropVersions: ["v1alpha1"], resumeAfter: null, budgetSeconds: MIGRATION_BUDGET_SECONDS, ratePerSecond: 20, dryRun: false });
    expect(payloadProblem("migrate-storage", good)).toBeNull();
    expect(payloadProblem("migrate-storage", { ...good, resumeAfter: "team-a/widget-7", dryRun: true })).toBeNull();
    expect(payloadProblem("migrate-storage", { ...good, scope: "Cluster", resumeAfter: "widget-7" })).toBeNull();
  });
  test("anything off is refused", () => {
    const bad: [Partial<Record<keyof MigrateStoragePayload | "extra", unknown>>, string][] = [
      [{ extra: 1 }, "unexpected field extra"],
      [{ crd: "gadgets.example.com" }, "crd: must be <resource>.<group>"],
      [{ group: "", crd: "widgets." }, "group"],
      [{ storageVersion: "V1!" }, "storageVersion"],
      [{ dropVersions: [] }, "dropVersions: 1 to 20"],
      [{ dropVersions: ["v1"] }, "can't include the storage version"],
      [{ dropVersions: ["v1alpha1", "v1alpha1"] }, "listed twice"],
      [{ resumeAfter: "../etc" }, "resumeAfter"],
      [{ resumeAfter: "widget-7" }, "namespace/name for namespaced"],
      [{ budgetSeconds: 3600 }, "budgetSeconds"],
      [{ ratePerSecond: 0 }, "ratePerSecond"],
      [{ dryRun: "yes" }, "dryRun"],
      [{ scope: "Global" }, "scope"],
    ];
    for (const [over, msg] of bad) expect(payloadProblem("migrate-storage", { ...good, ...over })).toContain(msg);
  });
});

describe("migrate-storage envelope", () => {
  const { privateKeyPem, publicKey } = generateSigningKey();
  const key = privateKeyFromPem(privateKeyPem);
  const cluster = randomUUID();
  const now = new Date();
  const envelope = buildEnvelope({ id: randomUUID(), clusterId: cluster, organizationId: "org", issuedAt: now.toISOString(), expiresAt: new Date(now.getTime() + 600_000).toISOString(), nonce: "n1", kind: "migrate-storage", payload: migrationPayload(migration) });

  test("the digest is over the canonical payload, whatever the key order", () => {
    const shuffled = Object.fromEntries(Object.entries(migrationPayload(migration)).reverse());
    expect(envelope.payloadSha256).toBe(payloadDigest(shuffled));
  });
  test("verifies for its own cluster, and is refused when tampered, foreign, expired or replayed", () => {
    const signed = signEnvelope(envelope, key);
    expect(verifyCommand(signed, { publicKey, clusterId: cluster, organizationId: "org", now }).ok).toBe(true);
    const tampered = { ...signed, envelope: { ...signed.envelope, payload: { ...migrationPayload(migration), dropVersions: ["v1beta1"] } } };
    expect(verifyCommand(tampered, { publicKey, clusterId: cluster, organizationId: "org", now })).toEqual({ ok: false, reason: "bad signature" });
    expect(verifyCommand(signed, { publicKey, clusterId: randomUUID(), organizationId: "org", now })).toEqual({ ok: false, reason: "command is for another cluster" });
    expect(verifyCommand(signed, { publicKey, clusterId: cluster, organizationId: "org", now: new Date(now.getTime() + 700_000) })).toEqual({ ok: false, reason: "command expired" });
    expect(verifyCommand(signed, { publicKey, clusterId: cluster, organizationId: "org", now, seen: () => true }).ok).toBe(false);
  });
  test("a signed payload that breaks the rules is refused after the signature check", () => {
    const e = buildEnvelope({ ...envelope, payload: { ...migrationPayload(migration), dropVersions: ["v1"] } });
    expect(verifyCommand(signEnvelope(e, key), { publicKey, clusterId: cluster, organizationId: "org", now })).toEqual({ ok: false, reason: "dropVersions can't include the storage version" });
  });
});

describe("migrationsBeforeUpgrade", () => {
  const target = [{ name: W, served: ["v1"], storage: "v1" }];
  test("a cluster storing an old version, whose live CRD already stores one the target serves, migrates first", () => {
    const r = migrationsBeforeUpgrade({ live: [{ name: W, served: ["v1alpha1", "v1"], storage: "v1" }], storedVersions: { [W]: ["v1alpha1", "v1"] }, target });
    expect(r).toEqual({ ok: true, migrations: [{ crd: W, from: ["v1", "v1alpha1"], to: "v1" }] });
  });
  test("agrees with the path search: from → migrate storage → to", () => {
    const catalog: PathVersion[] = [
      { version: "36.0.0", crds: [{ name: W, served: ["v1alpha1", "v1"], storage: "v1" }] },
      { version: "43.0.0", crds: target },
    ];
    const path = findUpgradePath({ versions: catalog, from: "36.0.0", storedVersions: { [W]: ["v1alpha1", "v1"] }, to: "43.0.0" });
    expect(path.steps.map((s) => s.kind)).toEqual(["migrate", "upgrade"]);
    const r = migrationsBeforeUpgrade({ live: catalog[0]!.crds, storedVersions: { [W]: ["v1alpha1", "v1"] }, target });
    expect(path.steps[0]).toMatchObject({ kind: "migrate", crds: r.migrations });
  });
  test("nothing to do when every stored version stays served", () => {
    expect(migrationsBeforeUpgrade({ live: target, storedVersions: { [W]: ["v1"] }, target })).toEqual({ ok: true, migrations: [] });
  });
  test("blocked when the live storage version isn't served by the target: an intermediate version is needed", () => {
    const r = migrationsBeforeUpgrade({ live: [{ name: W, served: ["v1alpha1"], storage: "v1alpha1" }], storedVersions: { [W]: ["v1alpha1"] }, target });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.blocking).toMatchObject({ crd: W, version: "v1alpha1", reason: expect.stringContaining("isn't served by the target") });
  });
});

describe("rollout steps", () => {
  test("migrations come first (alphabetical), then the CRD apply and the release; GitOps proposes after migrating", () => {
    const ms = [{ crd: "zebras.example.com" }, { crd: W }];
    expect(targetSteps({ migrations: ms, crds: 2, gitops: false })).toEqual([{ kind: "migrate-storage", crd: W }, { kind: "migrate-storage", crd: "zebras.example.com" }, { kind: "apply-crds" }, { kind: "helm-upgrade" }]);
    expect(targetSteps({ migrations: ms, crds: 2, gitops: true }).map((s) => s.kind)).toEqual(["migrate-storage", "migrate-storage", "propose"]);
    expect(targetSteps({ migrations: [], crds: 0, gitops: false })).toEqual([{ kind: "helm-upgrade" }]);
  });
  test("the words: irreversible, helm rollback won't revert it", () => {
    expect(STORAGE_MIGRATION_WARNING).toContain("can't be undone safely");
    expect(STORAGE_MIGRATION_WARNING).toContain("helm rollback won't revert it");
    expect(migrationStepText(migration)).toBe("rewrite widgets.example.com objects (1200 objects) as v1, then drop v1alpha1 from status.storedVersions");
    expect(migrationRollbackReason("prod-eu", migration)).toBe("prod-eu: storage-version migration of widgets.example.com (v1alpha1 → v1) can't be undone safely; helm rollback won't revert it");
    expect(progressText({ migrated: 1204, total: 3000, trimmed: false, dryRun: false })).toBe("1,204 of 3,000 objects rewritten");
    expect(progressText({ migrated: 3000, total: 3000, trimmed: true, dryRun: false })).toContain("trimmed");
    expect(progressText({ migrated: 0, total: 1, trimmed: false, dryRun: true })).toBe("1 object counted (dry run)");
  });
  test("a wave with a migration is roll-forward only", () => {
    const rows = rollbackPlan(
      [{ n: 1, name: "canary", clusterIds: ["a"] }],
      [{ clusterId: "a", name: "dev-1", wave: 1, fromVersion: "1.0.0", driver: "flux", migrations: [migration] }],
      [{ from: "1.0.0", inCatalog: true, crds: [], removedCrds: [], irreversible: null }],
    );
    expect(rows[0]!.class).toBe("irreversible");
    expect(rows[0]!.reasons).toContain(migrationRollbackReason("dev-1", migration));
  });
});
