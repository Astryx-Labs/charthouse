CREATE TABLE "api_tokens" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"organization_id" text NOT NULL,
	"name" text NOT NULL,
	"prefix" text NOT NULL,
	"token_hash" text NOT NULL,
	"expires_at" timestamp with time zone,
	"last_used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "automation_log" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"rule" text NOT NULL,
	"subject" text NOT NULL,
	"message" text NOT NULL,
	"outcome" text DEFAULT 'done' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "automation_marks" (
	"key" text PRIMARY KEY NOT NULL,
	"detail" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "chart_automation" (
	"chart_id" uuid PRIMARY KEY NOT NULL,
	"auto_publish_registry_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"updated_by" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "job_state" (
	"name" text PRIMARY KEY NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"interval_seconds" integer NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"next_run_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_started_at" timestamp with time zone,
	"last_finished_at" timestamp with time zone,
	"last_status" text,
	"last_message" text,
	"updated_by" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "notification_channels" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"secret_ref" text NOT NULL,
	"events" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "notification_deliveries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"channel_id" uuid NOT NULL,
	"event" text NOT NULL,
	"payload" jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_error" text,
	"sent_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "rollout_automation" (
	"rollout_id" uuid PRIMARY KEY NOT NULL,
	"auto_advance" boolean DEFAULT false NOT NULL,
	"auto_start" boolean DEFAULT false NOT NULL,
	"stopped_reason" text,
	"stopped_at" timestamp with time zone,
	"updated_by" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "source_sync" (
	"source_id" uuid PRIMARY KEY NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"interval_minutes" integer DEFAULT 360 NOT NULL,
	"version_range" text,
	"last_run_at" timestamp with time zone,
	"last_result" text,
	"last_error" text,
	"updated_by" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "charts" DROP CONSTRAINT "charts_source_name_key";--> statement-breakpoint
DROP INDEX "chart_sources_name_key";--> statement-breakpoint
DROP INDEX "clusters_name_key";--> statement-breakpoint
DROP INDEX "crds_name_key";--> statement-breakpoint
DROP INDEX "gitops_repos_name_key";--> statement-breakpoint
DROP INDEX "oci_registries_name_key";--> statement-breakpoint
DROP INDEX "rollouts_ref_key";--> statement-breakpoint
DROP INDEX "environments_name_key";--> statement-breakpoint
DROP INDEX "freezes_ends_idx";--> statement-breakpoint
-- Tenant scoping: existing rows belong to the installation's first organization (the owner's, from auth:create-owner).
-- Columns are added nullable, backfilled, then made NOT NULL. With no organization the tables must be empty.
DO $$ BEGIN
	IF NOT EXISTS (SELECT 1 FROM "organization") AND (EXISTS (SELECT 1 FROM "chart_sources") OR EXISTS (SELECT 1 FROM "charts") OR EXISTS (SELECT 1 FROM "clusters") OR EXISTS (SELECT 1 FROM "crds") OR EXISTS (SELECT 1 FROM "gitops_repos") OR EXISTS (SELECT 1 FROM "oci_registries") OR EXISTS (SELECT 1 FROM "rollouts") OR EXISTS (SELECT 1 FROM "environments") OR EXISTS (SELECT 1 FROM "freezes")) THEN
		RAISE EXCEPTION 'charthouse: catalog data exists but no organization does; create the owner (auth:create-owner) before migrating';
	END IF;
END $$;--> statement-breakpoint
ALTER TABLE "chart_sources" ADD COLUMN "organization_id" text;--> statement-breakpoint
UPDATE "chart_sources" SET "organization_id" = (SELECT "id" FROM "organization" ORDER BY "created_at" ASC, "id" ASC LIMIT 1) WHERE "organization_id" IS NULL;--> statement-breakpoint
ALTER TABLE "chart_sources" ALTER COLUMN "organization_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "charts" ADD COLUMN "organization_id" text;--> statement-breakpoint
UPDATE "charts" SET "organization_id" = (SELECT "id" FROM "organization" ORDER BY "created_at" ASC, "id" ASC LIMIT 1) WHERE "organization_id" IS NULL;--> statement-breakpoint
ALTER TABLE "charts" ALTER COLUMN "organization_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "clusters" ADD COLUMN "organization_id" text;--> statement-breakpoint
UPDATE "clusters" SET "organization_id" = (SELECT "id" FROM "organization" ORDER BY "created_at" ASC, "id" ASC LIMIT 1) WHERE "organization_id" IS NULL;--> statement-breakpoint
ALTER TABLE "clusters" ALTER COLUMN "organization_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "crds" ADD COLUMN "organization_id" text;--> statement-breakpoint
UPDATE "crds" SET "organization_id" = (SELECT "id" FROM "organization" ORDER BY "created_at" ASC, "id" ASC LIMIT 1) WHERE "organization_id" IS NULL;--> statement-breakpoint
ALTER TABLE "crds" ALTER COLUMN "organization_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "gitops_repos" ADD COLUMN "organization_id" text;--> statement-breakpoint
UPDATE "gitops_repos" SET "organization_id" = (SELECT "id" FROM "organization" ORDER BY "created_at" ASC, "id" ASC LIMIT 1) WHERE "organization_id" IS NULL;--> statement-breakpoint
ALTER TABLE "gitops_repos" ALTER COLUMN "organization_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "oci_registries" ADD COLUMN "organization_id" text;--> statement-breakpoint
UPDATE "oci_registries" SET "organization_id" = (SELECT "id" FROM "organization" ORDER BY "created_at" ASC, "id" ASC LIMIT 1) WHERE "organization_id" IS NULL;--> statement-breakpoint
ALTER TABLE "oci_registries" ALTER COLUMN "organization_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "rollouts" ADD COLUMN "organization_id" text;--> statement-breakpoint
UPDATE "rollouts" SET "organization_id" = (SELECT "id" FROM "organization" ORDER BY "created_at" ASC, "id" ASC LIMIT 1) WHERE "organization_id" IS NULL;--> statement-breakpoint
ALTER TABLE "rollouts" ALTER COLUMN "organization_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "environments" ADD COLUMN "organization_id" text;--> statement-breakpoint
UPDATE "environments" SET "organization_id" = (SELECT "id" FROM "organization" ORDER BY "created_at" ASC, "id" ASC LIMIT 1) WHERE "organization_id" IS NULL;--> statement-breakpoint
ALTER TABLE "environments" ALTER COLUMN "organization_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "freezes" ADD COLUMN "organization_id" text;--> statement-breakpoint
UPDATE "freezes" SET "organization_id" = (SELECT "id" FROM "organization" ORDER BY "created_at" ASC, "id" ASC LIMIT 1) WHERE "organization_id" IS NULL;--> statement-breakpoint
ALTER TABLE "freezes" ALTER COLUMN "organization_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "api_tokens" ADD CONSTRAINT "api_tokens_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "api_tokens" ADD CONSTRAINT "api_tokens_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automation_log" ADD CONSTRAINT "automation_log_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chart_automation" ADD CONSTRAINT "chart_automation_chart_id_charts_id_fk" FOREIGN KEY ("chart_id") REFERENCES "public"."charts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_channels" ADD CONSTRAINT "notification_channels_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_deliveries" ADD CONSTRAINT "notification_deliveries_channel_id_notification_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."notification_channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rollout_automation" ADD CONSTRAINT "rollout_automation_rollout_id_rollouts_id_fk" FOREIGN KEY ("rollout_id") REFERENCES "public"."rollouts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "source_sync" ADD CONSTRAINT "source_sync_source_id_chart_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."chart_sources"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "api_tokens_hash_key" ON "api_tokens" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "api_tokens_user_idx" ON "api_tokens" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "automation_log_org_created_idx" ON "automation_log" USING btree ("organization_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "notification_channels_org_name_key" ON "notification_channels" USING btree ("organization_id","name");--> statement-breakpoint
CREATE INDEX "notification_deliveries_due_idx" ON "notification_deliveries" USING btree ("status","next_attempt_at");--> statement-breakpoint
CREATE INDEX "notification_deliveries_channel_idx" ON "notification_deliveries" USING btree ("channel_id");--> statement-breakpoint
ALTER TABLE "chart_sources" ADD CONSTRAINT "chart_sources_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "charts" ADD CONSTRAINT "charts_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clusters" ADD CONSTRAINT "clusters_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crds" ADD CONSTRAINT "crds_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gitops_repos" ADD CONSTRAINT "gitops_repos_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oci_registries" ADD CONSTRAINT "oci_registries_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rollouts" ADD CONSTRAINT "rollouts_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "environments" ADD CONSTRAINT "environments_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "freezes" ADD CONSTRAINT "freezes_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "chart_sources_org_name_key" ON "chart_sources" USING btree ("organization_id","name");--> statement-breakpoint
CREATE UNIQUE INDEX "clusters_org_name_key" ON "clusters" USING btree ("organization_id","name");--> statement-breakpoint
CREATE UNIQUE INDEX "crds_org_name_key" ON "crds" USING btree ("organization_id","name");--> statement-breakpoint
CREATE UNIQUE INDEX "gitops_repos_org_name_key" ON "gitops_repos" USING btree ("organization_id","name");--> statement-breakpoint
CREATE UNIQUE INDEX "oci_registries_org_name_key" ON "oci_registries" USING btree ("organization_id","name");--> statement-breakpoint
CREATE UNIQUE INDEX "rollouts_org_ref_key" ON "rollouts" USING btree ("organization_id","ref");--> statement-breakpoint
CREATE UNIQUE INDEX "environments_org_name_key" ON "environments" USING btree ("organization_id","name");--> statement-breakpoint
CREATE INDEX "freezes_org_ends_idx" ON "freezes" USING btree ("organization_id","ends_at");--> statement-breakpoint
ALTER TABLE "charts" ADD CONSTRAINT "charts_org_source_name_key" UNIQUE NULLS NOT DISTINCT("organization_id","source_id","name");