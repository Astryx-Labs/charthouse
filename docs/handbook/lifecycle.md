---
title: Lifecycle and policies
order: 12
---

# Lifecycle and policies

## Environment pipeline

**Settings → Environments** orders environments into the pipeline versions
travel through, e.g. `dev → staging → prod`. Each stage has:

| Setting | Meaning |
| --- | --- |
| Approvals required | Overrides the default (1, or 2 for breaking). Breaking plans always add one. |
| Bake minutes | How long a wave in this environment must stay healthy before the next wave. |
| Allowed drivers | Clusters with other drivers are held (empty: all drivers). |
| Promotion policy | Evidence a version needs before it may enter this stage. |

Until you configure one, Charthouse uses a default built from the
environments your clusters use (or `dev`, `staging`, `prod`):

| Stage kind | Approvals | Bake | Promotion |
| --- | --- | --- | --- |
| Development (dev, test, qa…) | 0 | 10 min | none (first stage) |
| Pre-production (staging…) | 1 | 30 min | healthy in the previous stage on 1 cluster for 1 h, no failures |
| Production (prod) | 2 | 60 min | healthy in the previous stage on 3 clusters for 24 h, no failures |

Environments clusters use that aren't in the pipeline are listed as
unstaged: no policy applies there.

## Promotion

A promotion policy says: this version must have been healthy in a source
environment (the previous stage unless set) on at least *N* clusters for at
least *H* hours, optionally with no failed target. The **evidence** for a
version and environment is shown in plans and available via
`lifecycle.evidence`. Approvals still come from people; Charthouse assembles
the evidence.

## Change freezes

**Settings → Change freezes**: a window (start, end, reason) for one
environment or all. Plans that would deliver into a freeze say so at plan
time; waves don't start during one. Freezes in force or starting within 48
hours show on the overview.

## Version policy per chart

On a chart's **Policy** tab:

| Rule | Example |
| --- | --- |
| Allowed ranges | `^1.4`, `>=1.2 <2`, `1.x`; a version must match one (empty: all). |
| Blocked ranges | Versions never allowed. |
| Max minor skew | No cluster more than *N* minor versions behind the newest approved, optionally only in some environments. |
| End of life | Per version line (`1` or `1.4`), a date. |

Violations appear on the overview (`lifecycle.violations`) and rollout plans
hold clusters that a move would put in violation.

## Checking a move

`lifecycle.check` answers, for a chart, target version and environments: which
freezes, promotion evidence, driver restrictions, version policy and approvals
apply. Rollout plans run the same check.

## Planned

Release trains; dependency graph between charts.
