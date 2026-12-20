import type { Db } from "@charthouse/db";
import { automation, backup, signatures, crdSpecDigests, images, issues, notifications, notifyEvents, overview, pullRequests, releaseDrift, retention, scanning, type RetentionConfig, type SecurityDeps, type BlobStore, type GitOpsDeps, type ImageWatchDeps, type NotifyDeps, type OciDeps, type SourceDeps } from "@charthouse/domain";

import type { JobDef } from "./jobs";
import { metrics } from "./metrics";

export type AutomationDeps = { db: Db; blobs: BlobStore; gitops: GitOpsDeps; oci: OciDeps; sources?: SourceDeps; notify: NotifyDeps; images?: ImageWatchDeps | null; security?: SecurityDeps | null; retention?: RetentionConfig };

/**
 * The automation engine's jobs (docs: packages/domain/src/automation.ts).
 * Intervals are how often each job looks; per-item schedules (a source's sync
 * interval, a wave's bake time) are enforced inside.
 */
export function standardJobs(d: AutomationDeps): JobDef[] {
  const imageJobs: JobDef[] = d.images
    ? [
        {
          name: "image-watches",
          description: "Check image watches whose interval has elapsed; a new image builds a new chart version (nothing is deployed)",
          intervalSeconds: 60,
          run: async () => {
            const out = await images.runDueWatches(d.db, d.blobs, d.images!);
            return typeof out === "object" && out && "checked" in out ? `${(out as { checked: number }).checked} checked` : "done";
          },
        },
      ]
    : [];
  const security = d.security;
  const securityJobs: JobDef[] = security
    ? [
        {
          name: scanning.SCAN_JOB,
          description: "Scan chart versions' images and the images releases actually run for vulnerabilities (new versions, rescans and new running digests, a few per run), and re-match stored SBOMs after a Trivy DB update",
          intervalSeconds: 60,
          run: async () => {
            const out = await scanning.scanTick(d.db, security);
            return `${out.scanned} versions scanned, ${out.running.scanned} running images scanned${out.running.failed ? ` (${out.running.failed} failed)` : ""}, ${out.rematched} SBOMs re-matched`;
          },
        },
        {
          name: signatures.SIGNATURE_JOB,
          description: "Verify the signatures of images releases run and chart versions ship (and OCI charts) against the trust policy, through the scanner's cosign (results kept per digest and policy; a policy change re-checks them), a few per run",
          intervalSeconds: 60,
          run: async () => {
            const out = await signatures.verifyTick(d.db, security);
            return `${out.verified} verified${out.failed ? `, ${out.failed} not checked` : ""}`;
          },
        },
        {
          name: scanning.FEEDS_JOB,
          description: "Mirror CISA KEV and FIRST EPSS, and refresh the scanner's Trivy DB (one download for the whole installation)",
          intervalSeconds: 6 * 3600,
          run: async () => {
            const out = await scanning.feedsTick(d.db, { scanner: security.scanner, feeds: security.feeds });
            const failed = out.outcomes.filter((o) => !o.ok);
            if (failed.length === out.outcomes.length) throw new Error(failed.map((o) => o.message).join("; "));
            return out.outcomes.map((o) => (o.ok ? `${o.name} ok` : o.message)).join("; ");
          },
        },
      ]
    : [];
  return [
    // First, so slow jobs later in the tick don't hold it up: the sidebar badge, search and Issues read its snapshots.
    {
      name: issues.ISSUE_CACHE_JOB,
      description: "Re-derive each organization's issue snapshot (badge, search, Overview, Issues): every minute, and within ~15 s of a changed agent report or rollout event (at most once per 10 s)",
      intervalSeconds: 15,
      run: async () => {
        const out = await issues.issueCacheTick(d.db);
        return `${out.refreshed} of ${out.organizations} organizations re-derived${out.failed ? `, ${out.failed} failed` : ""}`;
      },
    },
    {
      name: crdSpecDigests.SPEC_DIGEST_JOB,
      description: "Fill in the spec digest of CRD revisions stored before it was computed at import (a few thousand per run)",
      intervalSeconds: 300,
      run: async () => {
        const out = await crdSpecDigests.backfillSpecDigests(d.db);
        return `${out.filled} filled${out.remaining ? ", more next run" : ", none left"}`;
      },
    },
    ...imageJobs,
    ...securityJobs,
    {
      name: "notifications",
      description: "Send queued notifications (retries with backoff, at most 6 attempts)",
      intervalSeconds: 30,
      run: async () => {
        const out = await notifications.sendDue(d.db, d.notify);
        metrics.notifications.inc({ result: "sent" }, out.sent);
        metrics.notifications.inc({ result: "retrying" }, out.retrying);
        metrics.notifications.inc({ result: "failed" }, out.failed);
        return `${out.sent} sent, ${out.retrying} retrying, ${out.failed} given up`;
      },
    },
    {
      name: "notify-events",
      description: "Notify transitions once: a KEV CVE newly running, a new critical CVE with a fix in production, an agent going silent (and back), new CRD drift",
      intervalSeconds: 300,
      run: async () => {
        const out = await notifyEvents.transitionsTick(d.db);
        return `${out.organizations} organizations, ${out.started} new, ${out.ended} resolved${out.failed ? `, ${out.failed} failed` : ""}`;
      },
    },
    {
      name: "auto-advance",
      description: "Advance opted-in rollouts whose current wave is through its gate and bake time; start approved ones only if auto-start was set",
      intervalSeconds: 60,
      run: async () => {
        const out = await automation.autoAdvanceTick(d.db, d.gitops);
        return `${out.started} started, ${out.advanced} advanced, ${out.stopped} stopped`;
      },
    },
    {
      name: pullRequests.PR_JOB,
      description: "Follow the GitOps pull requests rollouts opened (open, merged, closed without merging; checks where cheap): conditional requests, each PR at most once a minute, a few dozen per run",
      intervalSeconds: 60,
      run: async () => {
        const out = await pullRequests.pollPullRequests(d.db, d.gitops);
        return `${out.checked} checked (${out.notModified} unchanged), ${out.merged} merged, ${out.closed} closed, ${out.reopened} re-opened${out.failed ? `, ${out.failed} failed` : ""}${out.skipped ? `, ${out.skipped} left for later` : ""}`;
      },
    },
    {
      name: "release-drift-git",
      description: "Read the files Charthouse wrote to GitOps repos (one read per repo) and record which were edited by hand since: the Drift page's \"Edited in Git\" (flux, argocd)",
      intervalSeconds: 30 * 60,
      run: async () => {
        const out = await releaseDrift.checkGitDrift(d.db, d.gitops);
        return `${out.checked} releases checked, ${out.edited} edited in Git`;
      },
    },
    {
      name: "promotions",
      description: "Propose (plan, never approve) rollouts to the next environment once promotion evidence is met",
      intervalSeconds: 600,
      run: async () => `${(await automation.promotionTick(d.db)).proposed} proposed`,
    },
    {
      name: "source-sync",
      description: "Import new versions from Helm repo, OCI and Git sources (each source on its own interval, default 6 h)",
      intervalSeconds: 900,
      run: async () => {
        const out = await automation.sourceSyncTick(d.db, d.blobs, { oci: d.oci, sources: d.sources });
        return `${out.sources} sources checked, ${out.imported} versions imported, ${out.failed} failed`;
      },
    },
    {
      name: "issue-snapshots",
      description: "Record each organization's active issue counts for the day (the Overview's trend)",
      intervalSeconds: 3600,
      run: async () => `${(await overview.snapshotIssues(d.db)).organizations} organizations`,
    },
    {
      name: "policy-violations",
      description: "Notify new fleet version policy violations",
      intervalSeconds: 900,
      run: async () => {
        const out = await automation.violationsTick(d.db);
        return `${out.violations} violations, ${out.new} new`;
      },
    },
    {
      name: "retention",
      description: "Prune old rollout history, superseded scans and issue snapshots (and the audit log, if RETENTION_AUDIT_DAYS is set); garbage-collect unreferenced blobs (dry run unless RETENTION_BLOB_GC=delete)",
      intervalSeconds: 86_400,
      run: async () => retention.retentionSummary(await retention.retentionTick(d.db, d.blobs, d.retention ?? retention.DEFAULT_RETENTION)),
    },
    {
      name: "backup",
      description: "Mirror each organization's charts, values, secrets (references and ciphertext only), rollouts and policies to its backup repo's charthouse/backup branch when due",
      intervalSeconds: 300,
      run: async () => {
        const out = await backup.backupTick(d.db, d.gitops);
        return `${out.due} due, ${out.changed} committed, ${out.unchanged} unchanged, ${out.failed} failed`;
      },
    },
  ];
}
