CREATE TABLE "cluster_admission" (
	"cluster_id" uuid PRIMARY KEY NOT NULL,
	"engine" text DEFAULT 'policy-controller' NOT NULL,
	"mode" text DEFAULT 'off' NOT NULL,
	"detected" jsonb,
	"detected_at" timestamp with time zone,
	"delivery_status" text DEFAULT 'not_delivered' NOT NULL,
	"delivery_ref" text,
	"pr_url" text,
	"delivery_note" text,
	"delivered_at" timestamp with time zone,
	"yaml_sha256" text,
	"command_id" uuid,
	"updated_by" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "signature_checks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"digest" text NOT NULL,
	"subject" text NOT NULL,
	"repository" text NOT NULL,
	"fingerprint" text NOT NULL,
	"status" text NOT NULL,
	"signer_id" uuid,
	"signer_name" text,
	"identity" text,
	"issuer" text,
	"key_ref" text,
	"method" text,
	"rekor" jsonb,
	"attestations" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"error" text,
	"checked_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "signature_requirements" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"environment" text NOT NULL,
	"images" text DEFAULT 'off' NOT NULL,
	"charts" text DEFAULT 'off' NOT NULL,
	"attestations" text DEFAULT 'off' NOT NULL,
	"attestation_types" jsonb DEFAULT '["sbom","slsa"]'::jsonb NOT NULL,
	"updated_by" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "signature_signers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"issuer" text,
	"identity" text,
	"identity_match" text DEFAULT 'exact' NOT NULL,
	"key_ref" text,
	"trusted_for" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "cluster_direct_settings" ADD COLUMN "admission_policies" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "cluster_direct_settings" ADD COLUMN "admission_policies_by" text;--> statement-breakpoint
ALTER TABLE "cluster_direct_settings" ADD COLUMN "admission_policies_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "exceptions" ADD COLUMN "digest" text;--> statement-breakpoint
ALTER TABLE "exceptions" ADD COLUMN "image" text;--> statement-breakpoint
ALTER TABLE "cluster_admission" ADD CONSTRAINT "cluster_admission_cluster_id_clusters_id_fk" FOREIGN KEY ("cluster_id") REFERENCES "public"."clusters"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "signature_checks" ADD CONSTRAINT "signature_checks_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "signature_requirements" ADD CONSTRAINT "signature_requirements_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "signature_signers" ADD CONSTRAINT "signature_signers_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "signature_checks_key" ON "signature_checks" USING btree ("organization_id","digest","fingerprint");--> statement-breakpoint
CREATE INDEX "signature_checks_digest_idx" ON "signature_checks" USING btree ("digest");--> statement-breakpoint
CREATE UNIQUE INDEX "signature_requirements_org_env_key" ON "signature_requirements" USING btree ("organization_id","environment");--> statement-breakpoint
CREATE UNIQUE INDEX "signature_signers_org_name_key" ON "signature_signers" USING btree ("organization_id","name");