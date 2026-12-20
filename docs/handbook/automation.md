---
title: Automation
order: 14
---

# Automation

Automation runs as periodic jobs on the API and is set up from
**Settings → Automation**. It never approves a rollout, and it never works
around policies, approvals, locks or freezes: it calls the same operations
people do and stops (or skips) when they refuse. Every action is recorded in
the automation log with its rule, and shows as the actor `automation` in
rollout timelines.

## The plain-JSON API

Every procedure is callable as `POST /api/v1/<namespace>/<procedure>` with
its input as the JSON body, described at `/api/openapi.json` (browse it at
[/api/reference](/api/reference)). Authenticate with an API token or a
session cookie:

```sh
curl -s https://charthouse.example.com/api/v1/rollouts/list \
  -H 'content-type: application/json' -H "authorization: Bearer $CHARTHOUSE_TOKEN" -d '{}'
```

## API tokens

Tokens for CI and scripts, from **Settings → API tokens**. Each member makes
their own (from a signed-in browser session, not with another token), with an
optional expiry of up to 366 days. A token acts as its creator in the
organization it was made for, and the API checks the creator's current role
on every call, so demoting or removing a member takes effect on their tokens
at once. Send it as `authorization: Bearer chk_…`; it's accepted wherever a
session is: `/api/rpc`, `/api/v1` and archive downloads. A bad token never
falls back to the cookie. Like agent tokens, only a hash is stored and the
token is shown once. Creating and revoking tokens is audited.

A token can't approve as a solo owner (see
[Rollouts](rollouts.md#approvals)). Tokens aren't scoped to fewer rights than
their creator yet.

## Notifications

**Settings → Notifications**: Slack incoming webhooks, generic webhooks and
email, each subscribed to event types: rollout planned, approved, wave
delivered, cluster failed, paused automatically, done or aborted; chart version
published or imported; fleet policy violation; image watch built a version;
automation stopped or failed; a known exploited CVE (KEV) newly running in the
fleet; a new critical CVE with a fix in production; an agent going silent (and
coming back); new CRD drift.

- A channel's URL is a credential, so it lives in a mounted secret named by
  the channel's `secretRef`: `<NOTIFY_SECRETS_DIR>/<ref>/url`, plus `secret`
  for generic webhooks.
- Generic webhooks are signed: `x-charthouse-signature: sha256=…` is an
  HMAC-SHA256 over `<x-charthouse-timestamp>.<body>` with that secret. They
  also carry `x-charthouse-event` and `x-charthouse-delivery`.
- Sends are queued and retried with backoff (up to 6 attempts), so a slow
  receiver never blocks a rollout. They go through the
  [SSRF guard](security.md#outbound-requests-to-user-supplied-urls-ssrf-guard).
- Payloads carry titles, messages, links and facts Charthouse already shows:
  never credentials, release values or file contents.
- **Email** channels store recipient addresses only. Mail goes through the SMTP
  server set in the API's environment (`SMTP_URL`, or `SMTP_HOST` and friends,
  plus `SMTP_FROM`; [configuration](configuration.md)), with the same queue,
  retries and *Recent deliveries*. Settings shows whether SMTP is configured and
  the From address, never credentials. The SMTP host is the operator's choice,
  not a user's, so it isn't behind the SSRF guard.
- The security, agent and drift events fire on **transitions only** (the
  `notify-events` job, every 5 minutes): once when the condition starts, and
  for agents once more when the agent reports again. They're derived from the
  same data as the Issues inbox. When a channel first subscribes to them, what's
  already true is recorded without notifying.

### Invitation emails

With SMTP configured, inviting someone in **Settings → Members** also emails
them the single-use invite link (nothing else); the outcome is in the audit log.
Without SMTP, or if sending fails, copy the link from the pending list as before.
Each organization can create at most 20 invitations an hour.

## Auto-advance

An opt-in per rollout: when a wave passes its health gate and bake time,
Charthouse advances to the next wave without a click. With **auto-start** it
also starts wave 1 once approvals are complete. Approvals, freezes and
promotion evidence are still checked before every wave, and the failure
budget still pauses. A failed cluster in the current wave, or a refusal that
needs a person, stops auto-advance with the reason (and an
*automation stopped* notification); turn it on again once that's resolved.

## Promotion proposals

When a version is healthy in an environment's source environment and has met
its [promotion evidence](lifecycle.md#promotion), Charthouse drafts a
**planned** rollout into that environment for the clusters still on older
versions, once per version and stage. People still approve it, with the
environment's approval rules (always at least one). Locks, freezes and
policies that refuse it make it skip and try again on the next run.

## Keep current

**Delivery › Keep current** (and each chart's page) sets a policy per chart and
environment: **Off**, **Propose** or **Auto-start**, following **patch only**,
**patch and minor** (up to the next major) or **any** newer version. Stable
versions only; a prerelease counts only when the version a cluster runs is a
prerelease of the same release.

When source sync imports a version (or an authored chart publishes one),
Charthouse plans **one rollout per chart and environment** for the clusters
there that run the chart and are delivered by Charthouse (its own rollouts or
adopted). Releases a repo Charthouse doesn't own delivers, or plain Helm
outside Git, are listed as skipped: adopt them first (the release panel's
**Adopt and keep current** walks through it). The plan goes through the same
checks as any rollout: approvals, bake time, freezes, promotion evidence, fleet
policy, scan policies. Delivery is the usual one per driver: a PR moving the
chart version for Flux and Argo CD, a signed `helm upgrade` for helm and
managed clusters.

- **Propose**: the rollout waits for a person (at least one approval).
- **Auto-start** (Flux clusters only for now; Argo CD, helm and managed plans are
  always proposed, and Argo CD PRs are never auto-merged): only for versions with no breaking or CRD changes whose scan
  policy passes, the keep-current *system actor* approves it (recorded as
  such in the activity, the automation log and the audit log, never as a
  person) and auto-advance starts it. Waves, bake time, freezes and failures
  still stop it. Anything else falls back to Propose.
- A newer version **replaces** a pending (not started) keep-current plan for
  the same chart and environment instead of queueing behind it. A rollout a
  person planned is never replaced.
- Saving a policy offers a **catch-up**: the clusters already behind, planned
  on request. Nothing is planned in the background otherwise; a version
  refused at import (a freeze, a lock) shows as behind until planned.
- **Image tags**: a cluster's own values-layer override that only repeats the
  old chart default moves to the new default; one a person pinned stays and is
  flagged on the plan.
- **Image automation**: Charthouse detects Flux image automation (images that
  aren't the chart's defaults plus ImagePolicies for them; the agent needs
  `get`/`list` on `imagepolicies` and `imageupdateautomations`) and Argo CD
  Image Updater (annotations on the Application), shows "images by …", keeps
  their markers / annotations in its own files, and moves only the chart until
  the images are **handed over**. Handing over removes the `$imagepolicy`
  markers in Charthouse's own files (the adoption's move PR or the next
  keep-current PR) and lists the ImagePolicies you may delete; Charthouse never
  deletes them.
- **Auto-merge keep-current PRs** (per environment, in **Environments**,
  default off): Charthouse merges its own keep-current PRs through the forge's
  merge API once the forge reports the required checks passing (GitHub's
  mergeable state, GitLab's pipeline). Gitea doesn't report checks, so those
  PRs wait for review. Branch protection still applies.

## Auto-publish

Per chart, in **Settings → Automation**: the registries each newly published
version is pushed to. A push failure is recorded and notified, and never undoes
or blocks the publish; publish it from the version page once fixed. A version
published by a member isn't pushed (pushing to registries needs the owner or
admin role); the log says so, and an owner or admin can publish it from the
version page.

## Source sync

Imported charts re-check their source on a schedule and import new versions,
so the catalog stays current: a Helm repository's `index.yaml`, or an OCI
registry's tags (SemVer tags only, using the organization's registry
credentials for that host, like a manual [OCI import](charts.md#oci-registries)).
Each source has its own interval (default 6 hours) and an optional SemVer
range in **Settings → Automation**; without a range, prereleases are skipped.
Imported versions go through the same archive limits and checks as manual
imports.

## Image watches

New container images become chart versions automatically; see
[Image watches](image-watches.md).
