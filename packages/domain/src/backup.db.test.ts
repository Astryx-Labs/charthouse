/**
 * Backup mirror against the database and a temporary bare repo: the snapshot
 * is deterministic, carries no credentials, and an unchanged organization
 * makes no new commit.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { encryptSecretManifest } from "@charthouse/core/sops";
import { generateX25519Identity, identityToRecipient } from "age-encryption";

import { BACKUP_BRANCH, backupTick, buildSnapshot, getBackup, runBackup, saveBackup } from "./backup";
import { createRepo, type GitOpsDeps } from "./gitops";
import { addAgeKey, saveChartSecret, scopeTarget, setChartSecretSettings } from "./secrets";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { authoredChart, cluster, org } from "./testing/fixtures";
import { saveLayer } from "./values";

const git = async (args: string[], cwd?: string) => {
  const p = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } });
  const out = await new Response(p.stdout).text();
  if ((await p.exited) !== 0) throw new Error(await new Response(p.stderr).text());
  return out.trim();
};

describe.skipIf(!hasTestDb)("backup mirror (database)", () => {
  beforeEach(async () => resetDb(await testDb()));

  test("deterministic snapshot to charthouse/backup; no new commit when nothing changed", async () => {
    const root = await mkdtemp(join(tmpdir(), "ch-backup-db-"));
    try {
      const bare = join(root, "infra.git");
      await git(["init", "--quiet", "--bare", "--initial-branch=main", bare]);
      const db = await testDb();
      const o = await org(db);
      const chart = await authoredChart(db, o.id, "billing", [{}, { values: { replicaCount: 3 } }]);
      const c = await cluster(db, o.id, { name: "prod-a", environment: "prod" }, [{ chart: "billing", version: "0.2.0", namespace: "billing" }]);
      await saveLayer(db, o.id, { chartId: chart.chartId, scope: { kind: "environment", value: "prod" }, valuesYaml: "replicaCount: 4\n", updatedBy: "alice" });
      await saveLayer(db, o.id, { chartId: chart.chartId, scope: { kind: "cluster", value: c.id }, valuesYaml: "replicaCount: 5\n", updatedBy: "alice" });
      const key = await identityToRecipient(await generateX25519Identity());
      await addAgeKey(db, o.id, { scope: { kind: "environment", value: "prod" }, name: "prod", recipient: key }, "alice");
      await setChartSecretSettings(db, o.id, chart.chartId, { keys: [{ key: "DB_URL", mode: "values" }], editors: [] }, "alice");
      const target = await scopeTarget(db, o.id, chart.chartId, { kind: "environment", value: "prod" });
      const doc = await encryptSecretManifest({ name: target.secretName, namespace: target.namespace, values: { DB_URL: "postgres://secret" }, recipients: [key] });
      await saveChartSecret(db, o.id, { chartId: chart.chartId, scope: { kind: "environment", value: "prod" }, external: null, sops: { document: doc } }, "alice");
      const repo = await createRepo(db, o.id, { name: "infra", provider: "local", url: `file://${bare}`, credentialsRef: "gitops-token-secret" });

      const a = await buildSnapshot(db, o.id);
      const b = await buildSnapshot(db, o.id);
      expect(a).toEqual(b);
      const paths = a.map((f) => f.path);
      for (const p of ["README.md", "charts/billing/0.1.0/Chart.yaml", "charts/billing/0.2.0/values.yaml", "values/billing/environment-prod.yaml", "values/billing/cluster-prod-a.yaml", "secrets/billing/keys.yaml", "secrets/billing/env-prod.sops.yaml", "policy/environments.yaml", "config/gitops-repos.yaml", "config/clusters.yaml"]) {
        expect(paths).toContain(p);
      }
      const all = a.map((f) => f.content).join("\n");
      expect(all).not.toContain("postgres://secret");
      expect(all).toContain("gitops-token-secret"); // the secret's name, never a token
      expect(all).not.toContain(c.agentToken);
      expect(a.find((f) => f.path === "secrets/billing/env-prod.sops.yaml")!.content).toBe(doc);

      const deps: GitOpsDeps = { resolveToken: async () => null, localRoot: root };
      await saveBackup(db, o.id, { repoId: repo.id, pathPrefix: "charthouse", intervalMinutes: 60, enabled: true }, "alice");
      const first = await runBackup(db, o.id, deps, "alice");
      expect(first.changed).toBe(true);
      expect(await git(["show", `${BACKUP_BRANCH}:charthouse/values/billing/environment-prod.yaml`], bare)).toBe("replicaCount: 4");
      expect((await getBackup(db, o.id))!).toMatchObject({ lastStatus: "ok", lastChanged: true, lastCommit: first.commit });

      const again = await runBackup(db, o.id, deps, "alice");
      expect(again).toMatchObject({ changed: false, commit: first.commit });
      // Not due yet: the job leaves it alone.
      expect((await backupTick(db, deps)).due).toBe(0);

      await saveLayer(db, o.id, { chartId: chart.chartId, scope: { kind: "environment", value: "prod" }, valuesYaml: "replicaCount: 6\n", updatedBy: "alice" });
      const third = await runBackup(db, o.id, deps, "alice");
      expect(third.changed).toBe(true);
      expect(await git(["rev-parse", `${BACKUP_BRANCH}^`], bare)).toBe(first.commit!);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
