---
title: Image watches
order: 13
---

# Image watches

> **Being added.** This page describes the intended behavior. The shared
> registry client it builds on (tag listing, digest resolution, token
> handshake) is in `packages/domain/src/registry-client.ts`; the watches
> themselves, their API and UI are landing separately.

An image watch turns new container images into new chart versions
automatically, so an authored chart follows its application's releases
without anyone editing `values.yaml` by hand.

## What a watch follows

A watch is attached to an authored chart and points at one image repository
in a [registry](registries.md) (e.g. `ghcr.io/acme/billing-api`). It follows
either:

| Mode | Picks | Example |
| --- | --- | --- |
| **SemVer range** | The highest tag that satisfies the range; prereleases only if the range asks for them. | `^2.3`, `>=1.4 <2` |
| **Tracked tag** | A moving tag; a new digest behind the same tag counts as a new image. | `stable`, `latest` |

## What it writes

When the watch sees a newer image, Charthouse creates the chart's next version
from its latest published version with the image pinned as **`tag@digest`**
(e.g. `2.4.1@sha256:…`), so clusters run exactly the bytes that were seen,
even if the tag is moved later. The chart's `appVersion` follows the tag. The
SemVer bump of the chart follows the same rules as publishing a draft.

The new version then goes through the normal path: CRD diff, rollout plan,
approvals and policies. A watch never deploys anything by itself; see
[Automation](automation.md) for promotion proposals.

## How it notices

- **Polling:** the registry is checked on a schedule (tags listed, digests
  resolved), with the same HTTPS-only, timeout and size-cap rules as every
  registry call.
- **Webhook:** registries that can call a webhook on push trigger a check
  immediately instead of waiting for the next poll. The webhook only triggers
  a check; Charthouse still reads the registry itself, so a forged webhook
  can't inject a version.

## Credentials

Pull credentials come from the registry's `credentialsRef`, laid out per
provider as described in [Registries](registries.md#container-registries-per-provider).
They are never stored in the database.
