ALTER TABLE "oci_registries" ADD COLUMN "provider" text DEFAULT 'generic' NOT NULL;--> statement-breakpoint
ALTER TABLE "oci_registries" ADD COLUMN "options" jsonb DEFAULT '{}'::jsonb NOT NULL;