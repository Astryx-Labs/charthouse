/**
 * Signature verification (packages/domain/src/signatures.ts, rules in packages/core/src/signatures.ts):
 *
 *   signature_signers        an organization's trusted signers: keyless (OIDC issuer + identity, exact or regexp) or a
 *                            public key named by a Kubernetes secret reference (`<namespace>/<secret>[:<key>]`). Only
 *                            the reference is stored, never key material.
 *   signature_requirements   per environment: Off / Warn / Require for images, OCI charts and attestations, and which
 *                            attestation types. No row: off.
 *   signature_checks         verification results per (organization, digest, policy fingerprint): a cache, so a policy
 *                            change (new fingerprint) makes every result stale and the verify job checks again.
 *   cluster_admission        per cluster: the admission engine and mode (off / warn / enforce) for the generated
 *                            signature policy, what the agent reports is installed (Go agent), and the last delivery.
 *
 * Signature exceptions live in `exceptions` (kind "signature", scope "digest"), with their history in
 * exception_events. The "admission policies" opt-in for helm / managed clusters is on cluster_direct_settings.
 */
import { index, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";

import { clusters } from "./index";
import { organizationId } from "./tenant";

export const signatureSigners = pgTable(
  "signature_signers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    name: text("name").notNull(),
    kind: text("kind", { enum: ["keyless", "key"] }).notNull(),
    issuer: text("issuer"),
    identity: text("identity"),
    identityMatch: text("identity_match", { enum: ["exact", "regexp"] }).notNull().default("exact"),
    /** A reference to the Kubernetes secret holding the public key; never the key. */
    keyRef: text("key_ref"),
    trustedFor: text("trusted_for", { enum: ["images", "charts", "both"] }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedBy: text("updated_by"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("signature_signers_org_name_key").on(t.organizationId, t.name)],
);

export const signatureRequirements = pgTable(
  "signature_requirements",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    /** clusters.environment */
    environment: text("environment").notNull(),
    images: text("images", { enum: ["off", "warn", "require"] }).notNull().default("off"),
    charts: text("charts", { enum: ["off", "warn", "require"] }).notNull().default("off"),
    attestations: text("attestations", { enum: ["off", "warn", "require"] }).notNull().default("off"),
    attestationTypes: jsonb("attestation_types").$type<("sbom" | "slsa")[]>().notNull().default(["sbom", "slsa"]),
    updatedBy: text("updated_by"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("signature_requirements_org_env_key").on(t.organizationId, t.environment)],
);

export type SignatureAttestationRow = { type: "sbom" | "slsa"; verified: boolean; slsaLevel: number | null; source: string | null; builder: string | null };

export const signatureChecks = pgTable(
  "signature_checks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    /** sha256:<hex> of the image manifest (or index), or of the OCI chart. */
    digest: text("digest").notNull(),
    subject: text("subject", { enum: ["image", "chart"] }).notNull(),
    /** Where it was pulled from (registry/repository, or the chart's oci:// reference without tag). */
    repository: text("repository").notNull(),
    /** The trust policy's fingerprint the check ran against. */
    fingerprint: text("fingerprint").notNull(),
    status: text("status", { enum: ["verified", "untrusted", "unsigned", "not_checked"] }).notNull(),
    /** The trusted signer that verified it (no foreign key: a deleted signer leaves the stale result readable). */
    signerId: uuid("signer_id"),
    signerName: text("signer_name"),
    identity: text("identity"),
    issuer: text("issuer"),
    keyRef: text("key_ref"),
    method: text("method", { enum: ["referrers", "tag"] }),
    rekor: jsonb("rekor").$type<{ logIndex: number | null; integratedAt: string | null }>(),
    attestations: jsonb("attestations").$type<SignatureAttestationRow[]>().notNull().default([]),
    error: text("error"),
    checkedAt: timestamp("checked_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("signature_checks_key").on(t.organizationId, t.digest, t.fingerprint), index("signature_checks_digest_idx").on(t.digest)],
);

export const clusterAdmission = pgTable("cluster_admission", {
  clusterId: uuid("cluster_id")
    .primaryKey()
    .references(() => clusters.id, { onDelete: "cascade" }),
  engine: text("engine", { enum: ["policy-controller", "kyverno"] }).notNull().default("policy-controller"),
  mode: text("mode", { enum: ["off", "warn", "enforce"] }).notNull().default("off"),
  /** What the agent reports (Go agent): engines found by their CRDs. Null: never reported (older agent). */
  detected: jsonb("detected").$type<{ name: "policy-controller" | "kyverno"; version: string | null }[]>(),
  detectedAt: timestamp("detected_at", { withTimezone: true }),
  deliveryStatus: text("delivery_status", { enum: ["not_delivered", "proposed", "queued", "applied", "held", "failed"] }).notNull().default("not_delivered"),
  deliveryRef: text("delivery_ref"),
  prUrl: text("pr_url"),
  deliveryNote: text("delivery_note"),
  deliveredAt: timestamp("delivered_at", { withTimezone: true }),
  /** sha256 of the YAML last delivered. */
  yamlSha256: text("yaml_sha256"),
  /** The command that applies it (helm / managed). */
  commandId: uuid("command_id"),
  updatedBy: text("updated_by"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});
