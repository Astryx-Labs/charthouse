---
title: Signature verification
order: 16.2
---

# Signature verification

Charthouse checks that the images your releases run, and the charts you
publish to OCI registries, were signed by someone you trust. It verifies each
digest with Sigstore `cosign`, keeps the result per policy, and gates rollouts
on it. The gate works the same on every delivery driver (`flux`, `argocd`,
`helm`, `managed`).

## Trust policy

**Settings → Supply chain → Signatures** holds two things.

**Trusted signers.** Each signer is one of two kinds:

- **Keyless (OIDC).** An issuer (for GitHub Actions,
  `https://token.actions.githubusercontent.com`) and an identity: the
  certificate subject, which is a workflow URL or an email. The identity
  matches exactly, or as a regular expression anchored at both ends.
- **Key.** A reference to a Kubernetes secret holding a cosign **public**
  key, written `<namespace>/<secret>[:<key>]` (the key defaults to
  `cosign.pub`). Charthouse stores the reference only, never key material. The
  API reads the key from `SIGNATURE_KEYS_DIR/<secret>/<key>` (default
  `/var/run/secrets/charthouse/signature-keys`). Mount the secret there. A
  file that isn't a PEM public key is refused.

A signer is trusted for images, charts, or both.

**Requirement per environment.** For each environment you set **Off**,
**Warn** or **Require**, separately for:

- **Images**: every image the version runs.
- **Charts (OCI)**: the chart's own signature. Only charts published to an
  OCI registry can carry one.
- **Attestations**: an SBOM and/or SLSA provenance, signed by a trusted
  signer.

Owners and admins (the `settings` capability) change the policy, and every
change writes an audit entry. Tightening an environment to Require first
lists what runs there now that would be blocked. Nothing is saved until you
confirm.

## Results

| State | Meaning |
| --- | --- |
| Verified | Signed by a trusted signer; the panel names the signer, its identity and issuer (or key), and the Rekor transparency-log entry. |
| Untrusted signer | Signed, but by no trusted signer. |
| Unsigned | No signature found. |
| Not checked | Not verified yet, or the check failed; the reason is shown (for example a registry that refused the pull credentials). |

Results are cached per digest and **policy fingerprint**, which is a hash of
the signers and attestation types. Changing a signer makes every result
stale, and the next check recomputes it. The background job
(`signature-verify`, every minute, pausable on Automation) verifies running
images and published OCI charts. It retries failures after an hour. **Re-check
now** on an image's panel, or **Re-check signatures** on a rollout plan, runs
the check at once.

Older versions marked an image "signed" when a `.sig` tag existed. That
lookup is gone. Until real verification has run for an image, the old value is
still shown as a hint.

## Rollout gate

When a rollout is planned, every image the target version runs is checked
against the trust policy of **each wave's environment**, and so is the chart
itself if it comes from an OCI registry.

- **Warn**: the plan shows what isn't verified. Nothing is held.
- **Require**: that wave, and later waves in the same environment, are
  blocked by a lifecycle policy violation that gives the reason. Planning
  fails if the first wave is blocked. Promoting into a blocked wave fails.
- A blocked wave opens no GitOps pull request and queues no signed command.
- On Flux and Argo CD, the pull request body lists the verified digests and
  their signers.
- On Helm and Managed, the signed `helm-upgrade` command carries the expected
  result per digest (`signatures`) for agents that report they can re-verify
  before applying (`signatures.verify`, the Go agent with commands on). The
  hub-side gate stays the authority; the agent's check is defense in depth.

### Agent re-verification (Helm / Managed)

Before a `helm-upgrade` fetches the chart, applies chart secrets or runs Helm,
the agent verifies again, in the cluster:

- **Require** entries the hub found verified must verify against the same
  signer. If one doesn't, or can't be checked, the command is **rejected**
  with the reason (digest, signer, why) and nothing is applied.
- **Warn** entries are verified and the result goes in the command output.
  They never block.
- **Off** and **not checked** entries are skipped. A Require entry the hub let
  through with a signature exception is listed, not re-verified.

What it verifies against comes inside the signed command
(`signatureTrust`), so the command signature covers it:

- **Trust root**: the Sigstore `trusted_root.json` the scanner mirrors. It is
  returned by the scanner's `POST /db/update` and kept with the `sigstore`
  feed. The agent never contacts Sigstore: it checks the Rekor entry's signed
  timestamp and the certificate chain offline (sigstore-go, FIPS mode). Until
  the feeds job has run once after upgrading, commands carry no trust root
  and Require entries are refused ("could not verify").
- **Signers**: the trust policy's signers, by name. Keyless signers match
  issuer and identity exactly, or by a regular expression anchored at both
  ends, as on the hub. Key signers carry only their `keyRef`: the agent reads
  the **public** key from that Secret in its own cluster (default data key
  `cosign.pub`; `<namespace>/<secret>:<key>` names another). Create that
  Secret in each Helm/Managed cluster and let the agent `get` it. The agent
  refuses a Secret that holds a private key. No key material goes through the
  hub.

Signatures are read from the registry like the scanner reads them: cosign 3
bundles attached as OCI 1.1 referrers (only the cosign signature predicate
counts, never an SBOM or SLSA attestation) and legacy `sha256-<hex>.sig` tags.
The agent signs in to private registries with the image pull secrets of the
release namespace's service accounts. Without them, a private image can't be
checked, and under Require that refuses the command. Every request has a 30 s
timeout and a size cap (256 KiB manifests, 1 MiB bundles, at most 20
signatures per digest). The whole check has a 3 minute budget. Plain HTTP is
used only for a localhost registry.

### Signature exceptions

An exception lets **one digest through in one environment** until it expires
(1 to 90 days), with a reason of at least 20 characters. Ask for one from the
image's panel. An Approver, Admin or Owner who is **not the requester**
approves it, and API tokens can't approve. Exceptions are listed with the
others on **Settings → Security → Exceptions** (filter "Signatures"), where
they can be approved or revoked. Every step is audited. When an exception
expires, the requirement applies again at the next plan or wave.

## Issues

When an unsigned or untrusted image runs in an environment that **requires**
image signatures (and no active exception covers it), Issues raises an
`unsigned_image` issue for each digest and cluster. The issue links to the
image's panel. It resolves itself once the image verifies, an exception covers
it, or the image stops running.

## Admission policies (optional)

**Settings → Supply chain → Admission policies** generates in-cluster
enforcement from the trust policy for each cluster's environment:

- **Sigstore policy-controller**: a `ClusterImagePolicy`
  (`policy.sigstore.dev/v1beta1`). It only acts on namespaces labelled
  `policy.sigstore.dev/include=true`.
- **Kyverno**: a `ClusterPolicy` with `verifyImages`.

Each policy runs in **warn** or **enforce** mode. **Preview YAML** shows the
exact object. Switching a cluster to Enforce first lists the running images
the engine would reject. The engine must already be installed. The Go agent
reports the detected engines on every report: an engine counts when its CRD
(`clusterimagepolicies.policy.sigstore.dev`, `clusterpolicies.kyverno.io`)
is served. Its version comes from the controller Deployment's
`app.kubernetes.io/version` label or image tag when the agent can read it.
Older agents show "unknown".

Delivery depends on the driver:

- **Flux / Argo CD**: a pull request to the cluster's GitOps repo, never a
  commit to `main`. Flux gets
  `clusters/<cluster>/charthouse-signature-policy.flux.yaml`, added to the
  cluster's Kustomization. Argo CD gets
  `clusters/<cluster>/charthouse-signature-policy.yaml`.
- **Helm / Managed**: a signed `apply-admission-policy` command, only when the
  cluster's **admission policies** opt-in is on. The opt-in is shown and
  toggled on this page (Owner/Admin). The agent needs RBAC for the policy kind. Applying
  it **needs the newer agent**: until a cluster's agent reports that it can,
  delivery is held.
  The Go agent with commands on reports that it can. It verifies the command
  like any other (signature, cluster, expiry, single use). Then it
  server-side applies exactly one object (field manager `charthouse`) whose
  kind, `apiVersion` and name match the command's engine and name. It refuses
  anything else, including multi-document YAML. Deleting the policy sends no
  manifest, and an object that is already gone counts as success. Generated
  installs include the `charthouse-agent-admission` ClusterRole (`get`,
  `create`, `patch` and `delete` on `clusterimagepolicies` and
  `clusterpolicies`) only when this opt-in is on and the driver is Helm or
  Managed. The Helm chart uses `admissionPolicies: true` for this.

Signature exceptions apply to rollouts only. An enforcing admission engine
rejects excepted images too.

## Deployment

Verification runs in the **scanner** (`POST /verify`). The scanner already has
registry egress and the sandbox limits: private temp dir, minimal environment,
and time, output and concurrency limits. Pull credentials are sent per
request and never stored.

- The image ships `cosign` built from source at a pinned commit
  (`COSIGN_VERSION`, `COSIGN_COMMIT` build args), with any dependency bumps
  the image scan needs (`COSIGN_BUMPS`). Nothing is downloaded at runtime.
- cosign runs offline against a **mirrored Sigstore trust root** (TUF). The
  mirror is refreshed by the same `POST /db/update` job as the Trivy DB. For
  air-gapped installs, set `SIGSTORE_TUF_MIRROR` (and `SIGSTORE_TUF_ROOT`) to
  an internal mirror.
- Signatures are found both as OCI 1.1 referrers (Sigstore bundles) and as
  legacy `sha256-<hex>.sig` tags.
- `VERIFY_TIMEOUT_MS` (default 120 s) caps one verification.
- Private registries use the registry credential references you already
  configured (Settings → Registries).

Without `SCANNER_URL`/`SCANNER_TOKEN` on the API, nothing is verified and
everything counts as not checked. In a Require environment, that blocks.
