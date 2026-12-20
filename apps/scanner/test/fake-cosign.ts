#!/usr/bin/env bun
/**
 * A deterministic stand-in for cosign (tests only; real cosign is never downloaded here).
 *
 *   initialize                       writes $TUF_ROOT/root.json and <mirror>/targets/trusted_root.json
 *   verify / verify-attestation      behaviour picked by the repository's last segment:
 *        signed-gha     a keyless signature by https://github.com/acme/api/.github/workflows/release.yml@refs/tags/v1
 *                       (GitHub Actions issuer), as a Sigstore bundle (--new-bundle-format only); SLSA provenance too
 *        signed-key     a signature by the key whose PEM contains "AAAAKEY", legacy `.sig` tag only
 *        untrusted      a keyless signature by dev@example.com (Google issuer)
 *        unsigned       nothing attached
 *        denied         the registry refuses (UNAUTHORIZED, echoing the docker config so the scanner must scrub it)
 *   tree                             lists what's attached
 *
 * Every run must have --offline (verify) and TUF_ROOT; argv and env keys go to /tmp/fake-cosign-<digest12>.json.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
if (args[0] === "initialize") {
  mkdirSync(process.env.TUF_ROOT!, { recursive: true });
  writeFileSync(join(process.env.TUF_ROOT!, "root.json"), JSON.stringify({ signed: { version: 1 }, mirror: flag("--mirror") ?? null }));
  // Like cosign 3 (sigstore-go's TUF client): the trusted root under <TUF_ROOT>/<mirror>/targets/.
  mkdirSync(join(process.env.TUF_ROOT!, "tuf-repo-cdn.sigstore.dev", "targets"), { recursive: true });
  writeFileSync(join(process.env.TUF_ROOT!, "tuf-repo-cdn.sigstore.dev", "targets", "trusted_root.json"), JSON.stringify({ mediaType: "application/vnd.dev.sigstore.trustedroot+json;version=0.1", tlogs: [] }));
  process.exit(0);
}
const target = args[args.length - 1] ?? "";
const digest = target.match(/sha256:([0-9a-f]{12})/)?.[1] ?? "none";
appendFileSync(join("/tmp", `fake-cosign-${digest}.jsonl`), JSON.stringify({ args, env: Object.keys(process.env).sort(), docker: existsSync(join(process.env.DOCKER_CONFIG ?? "/nonexistent", "config.json")) }) + "\n");
if (!process.env.TUF_ROOT || !existsSync(join(process.env.TUF_ROOT, "root.json"))) {
  console.error("fake cosign: no TUF_ROOT trust root");
  process.exit(3);
}
const name = target.split("@")[0]!.split("/").pop();
// cosign v3 defaults to the bundle form; Charthouse always passes --new-bundle-format=true|false.
const bundle = args.includes("--new-bundle-format=true") || (args.includes("--new-bundle-format") && !args.includes("--new-bundle-format=false"));
const GHA = { issuer: "https://token.actions.githubusercontent.com", subject: "https://github.com/acme/api/.github/workflows/release.yml@refs/tags/v1" };
const fail = (msg: string) => {
  console.error(`Error: ${msg}`);
  process.exit(1);
};
const entry = (issuer: string | null, subject: string | null) =>
  JSON.stringify([{ critical: { identity: { "docker-reference": target.split("@")[0] }, image: { "docker-manifest-digest": target.split("@")[1] }, type: "cosign container image signature" }, optional: { ...(issuer ? { Issuer: issuer, Subject: subject } : {}), Bundle: { SignedEntryTimestamp: "x", Payload: { body: "e30=", integratedTime: 1764547200, logIndex: 4242, logID: "c0d2" } } } }]);

if (name === "denied") {
  const cfg = readFileSync(join(process.env.DOCKER_CONFIG!, "config.json"), "utf8");
  fail(`GET https://ghcr.io/v2/: UNAUTHORIZED: authentication required (${cfg})`);
}
if (args[0] === "tree") {
  if (name === "unsigned") process.stdout.write(`📦 Supply Chain Security Related artifacts for an image: ${target}\nNo Supply Chain Security Related Artifacts artifacts found for image ${target}\n`);
  else process.stdout.write(`📦 Supply Chain Security Related artifacts for an image: ${target}\n└── 🔐 Signatures for an image tag: ghcr.io/acme/x:sha256-${"0".repeat(64)}.sig\n`);
  process.exit(0);
}
if (args[0] !== "verify" && args[0] !== "verify-attestation") fail(`unexpected command ${args[0]}`);
if (!args.includes("--offline")) fail("--offline missing");
const anyIdentity = flag("--certificate-identity-regexp") === ".+";
const identityOk = (want: { issuer: string; subject: string }) => {
  if (flag("--certificate-oidc-issuer-regexp") === ".+" && anyIdentity) return true;
  if (flag("--certificate-oidc-issuer") !== want.issuer) return false;
  const exact = flag("--certificate-identity");
  const re = flag("--certificate-identity-regexp");
  return exact === want.subject || (re !== undefined && new RegExp(`^(?:${re})$`).test(want.subject));
};
if (args[0] === "verify-attestation") {
  if (name === "signed-gha" && flag("--type") === "slsaprovenance1" && identityOk(GHA)) {
    const statement = { _type: "https://in-toto.io/Statement/v1", predicateType: "https://slsa.dev/provenance/v1", predicate: { buildDefinition: { externalParameters: { workflow: { repository: "https://github.com/acme/api" } } }, runDetails: { builder: { id: "https://github.com/slsa-framework/slsa-github-generator/.github/workflows/generator_container_slsa3.yml@refs/tags/v2.1.0" } } } };
    process.stdout.write(JSON.stringify({ payloadType: "application/vnd.in-toto+json", payload: Buffer.from(JSON.stringify(statement)).toString("base64") }) + "\n");
    process.exit(0);
  }
  fail("no matching attestations");
}
if (name === "signed-gha" && bundle && identityOk(GHA)) {
  process.stdout.write(entry(GHA.issuer, GHA.subject));
  process.exit(0);
}
if (name === "signed-key" && !bundle && flag("--key") && readFileSync(flag("--key")!, "utf8").includes("AAAAKEY")) {
  process.stdout.write(entry(null, null));
  process.exit(0);
}
if (name === "untrusted" && anyIdentity && flag("--certificate-oidc-issuer-regexp") === ".+") {
  process.stdout.write(entry("https://accounts.google.com", "dev@example.com"));
  process.exit(0);
}
fail(name === "unsigned" ? "no signatures found" : "no matching signatures: none of the expected identities matched what was in the certificate");
