---
title: Release drift
order: 6.5
---

# Release drift

**Fleet → Drift** lists releases that no longer match what Charthouse
delivered, on every driver (Flux, Argo CD, Helm, managed), and CRDs that
drifted from their charts.

## The baseline

A release is compared only when Charthouse has a baseline for it: what its last
finished rollout delivered to that cluster (chart version, Helm revision, the
values fingerprint when the agent sends one, and for GitOps the files it wrote),
or the state it ran in when Charthouse adopted it. Releases Charthouse never
delivered or adopted aren't compared: they belong under Adopt.

## What counts as drift

| Drift | How it's found | Severity |
| --- | --- | --- |
| Version moved | The live chart version isn't the delivered one. | Breaking (Warning when it's a version Charthouse delivered here before) |
| Changed outside Charthouse | Same version, but a newer Helm revision with no Charthouse rollout behind it. | Warning |
| Values changed | The values fingerprint differs from the one recorded at delivery, with no rollout behind it. Needs a newer agent. | Warning |
| Edited in Git (Flux, Argo CD) | A file Charthouse wrote no longer matches what it wrote. Checked every 30 minutes, one read per repo. | Breaking if it changes the chart version, else Warning |
| Objects edited | Argo CD: the Application is OutOfSync and names the resources. Flux with drift detection enabled: Flux corrects it itself. Otherwise the agent compares live objects with the release manifest (needs a newer agent). | Warning |
| Paused or out of sync | Flux HelmRelease suspended or not Ready (needs a newer agent); Argo CD OutOfSync; Helm release stuck in `pending-*` or `failed`. | Notice |

CRD drift (behind, ahead, modified) uses the existing CRD rules.

While a Charthouse rollout is on its way to a release, its version, values and
revision changes aren't drift.

Where a check needs a newer agent, the Drift page says so for that release
instead of showing it as in sync.

## Values stay private

Charthouse never sees release values. A newer agent sends a **values
fingerprint**: HMAC-SHA256 of the release's values (keys sorted) under a key
derived from the agent's own token. The hub can only compare two fingerprints
from the same agent for equality; it can't reverse them, and a fingerprint from
one cluster means nothing on another. Object differences arrive as field paths
(`spec.template.spec.containers[name=app].image`), never values.

## Ignore rules

Built-in rules skip fields other controllers own: the `restartedAt` annotation,
cert-manager `caBundle` injection, Istio, Linkerd and Vault agent sidecars,
volumes and annotations, and `spec.replicas` when an HPA targets the object.
Add your own per environment or cluster: a field path (`*` within a segment,
`**` across segments), optionally limited to a kind, a namespace glob or a
label. The hub applies them to the paths agents report; label rules and the HPA
rule are applied by agents that compare objects.

## Settings

Per environment, with a cluster override (Admin):

- **Look for drift**: on by default for clusters with an agent.
- **Compare live objects**: on by default; needs a newer agent.
- **Response**: *Notify* (an Issues entry and a notification), *Notify and plan
  a restore* (also drafts a restore for approval; it never applies without
  one), or *Track only* (listed on the Drift page, nothing else).

## Actions

Each takes a reason and writes an audit log entry. Operators (or above) on the
cluster can use them; viewers see why they can't.

- **Restore what Charthouse delivered** plans a rollout back to the baseline
  version with the values layers Charthouse delivers, through the normal
  planner and approvals: a pull request on GitOps drivers, an approved signed
  command on Helm and managed. It overwrites changes made outside Charthouse,
  including hand edits in Charthouse's files; Helm keeps the out-of-band
  revisions in its history.
- **Accept as the new baseline** records the live state as delivered. On GitOps
  version drift it also plans a rollout so Git matches the live version.
  Charthouse can't copy values it can't see: the next rollout still delivers
  the values in its values layers unless you update them.
- **Snooze** hides it from Drift and Issues until a date (at most 90 days). It
  comes back sooner if the drift changes.
