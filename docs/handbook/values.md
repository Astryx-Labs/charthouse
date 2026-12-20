---
title: Values layers
order: 10
---

# Values layers

A chart's `values.yaml` is the starting point. **Values layers** override it
per scope, and Charthouse merges them per cluster with Helm semantics.

## Scopes and precedence

Lowest to highest precedence:

1. **Chart defaults**: the chart version's `values.yaml`.
2. **Environment**: e.g. `environment prod`.
3. **Label group**: `key=value`, e.g. `label tier=edge`. Several label layers
   apply in key order, so the result is stable.
4. **Cluster**: one cluster.

Edit layers on a chart's **Values** tab (owners and admins). A layer holds only
the overrides, up to 256 KiB of YAML.

## No literal credentials

Layers are stored in Charthouse and copied into Git. A key that looks like a
credential (`password`, `secret`, `token`, `apiKey`, `privateKey`,
`credential`, …) with a literal string value is **refused**. Reference the
secret instead (an External Secrets `ExternalSecret`, a SOPS-encrypted file,
or a value beginning with `${`, `ref:` or `secretRef`).

## Effective values

For any chart and cluster (optionally at another chart version), **effective
values** shows:

- which layers apply, in order;
- the merged values;
- the result of validating them against the chart's `values.schema.json`;
- the files the cluster's delivery driver would receive (Flux overlay, Argo CD
  value files, or merged values for direct drivers).

## In rollouts

A rollout plan diffs each target cluster's merged values from the current
version to the target version, and flags layer overrides of keys the new
version dropped. A cluster whose merged values fail the new
`values.schema.json` is held back.

## Planned

Kustomize post-render patches for what values can't express.
