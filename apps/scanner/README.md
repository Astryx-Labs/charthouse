# scanner

The image scanner. The API sends it one image reference **pinned by digest** (and, for a private registry,
pull credentials read from the secret named by that registry's `credentialsRef`); it runs Trivy against a
mirrored vulnerability DB and returns findings and a CycloneDX SBOM. The API stores results per image digest,
enriches them with CISA KEV and FIRST EPSS (mirrored by the `security-feeds` job), and applies per-environment
scan policies to rollouts for every delivery driver.

| Endpoint          | What it does |
| ----------------- | ------------ |
| `GET /health`     | Liveness; says whether a DB is mirrored. |
| `POST /scan`      | `{ image, auth? }` → findings + SBOM; `{ sbom }` → findings for a stored SBOM (no pull). |
| `POST /db/update` | `trivy image --download-db-only` into a new generation, then switch over atomically. |
| `GET /db/status`  | The mirrored DB's metadata. |

Everything but `/health` needs `Authorization: Bearer $SCANNER_TOKEN` (32+ characters, shared with the API).

## Isolation

- Per scan: a private 0700 temp dir (Trivy's layer cache, HOME, TMPDIR), removed afterwards. The DB is linked
  in read-only; scans run with `--skip-db-update --skip-java-db-update`.
- Minimal environment: PATH, HOME, TMPDIR, and `TRIVY_USERNAME`/`TRIVY_PASSWORD` for that one process when the
  API passed credentials. Credentials are never logged, returned (they're scrubbed from Trivy's errors) or
  written to disk.
- Limits: `SCAN_TIMEOUT_MS` (process group killed), `SCAN_MAX_OUTPUT_BYTES`, `SCAN_MAX_SBOM_BYTES`,
  `SCAN_CONCURRENCY` with a `SCAN_QUEUE` (503 past it).
- No cluster access (no service account token), read-only root filesystem.

## Egress

Unlike the renderer (no egress at all), the scanner needs:

- **Image registries** the charts reference, HTTPS (plain HTTP only for `localhost` registries, development).
- **The Trivy DB registry** for `POST /db/update` (ghcr.io / mirror.gcr.io by default), or an internal OCI copy
  set with `TRIVY_DB_REPOSITORY` for air-gapped installs.
- DNS.

`deploy/charthouse/scanner.yaml` ships a NetworkPolicy allowing DNS and TCP 443 outside private ranges, and
ingress from the API pods only. Narrow it to your registries with your CNI's FQDN policies.

## Tests

`bun test` runs the service against `test/fake-trivy.ts` (`TRIVY_BIN`); real Trivy is never downloaded.
