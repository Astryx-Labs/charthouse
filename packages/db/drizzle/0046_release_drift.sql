CREATE TABLE "drift_settings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"scope" text NOT NULL,
	"scope_id" text NOT NULL,
	"enabled" boolean,
	"compare_objects" boolean,
	"response" text,
	"ignore_rules" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"updated_by" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "release_drift" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"cluster_id" uuid NOT NULL,
	"release_namespace" text NOT NULL,
	"release_name" text NOT NULL,
	"chart" text NOT NULL,
	"managed_by" text NOT NULL,
	"findings" jsonb NOT NULL,
	"severity" text NOT NULL,
	"state_digest" text NOT NULL,
	"since" timestamp with time zone DEFAULT now() NOT NULL,
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"snoozed_until" timestamp with time zone,
	"snooze_reason" text,
	"snoozed_by" text,
	"snooze_digest" text,
	"restore_ref" text,
	"restore_digest" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "observed_releases" ADD COLUMN "values_fingerprint" text;--> statement-breakpoint
ALTER TABLE "observed_releases" ADD COLUMN "flux" jsonb;--> statement-breakpoint
ALTER TABLE "observed_releases" ADD COLUMN "object_drift" jsonb;--> statement-breakpoint
ALTER TABLE "observed_releases" ADD COLUMN "argo_out_of_sync" jsonb;--> statement-breakpoint
ALTER TABLE "last_known_good" ADD COLUMN "values_fingerprint" text;--> statement-breakpoint
ALTER TABLE "last_known_good" ADD COLUMN "source" text DEFAULT 'rollout' NOT NULL;--> statement-breakpoint
ALTER TABLE "last_known_good" ADD COLUMN "reason" text;--> statement-breakpoint
ALTER TABLE "last_known_good" ADD COLUMN "accepted_by" text;--> statement-breakpoint
ALTER TABLE "last_known_good" ADD COLUMN "git_edited_paths" jsonb;--> statement-breakpoint
ALTER TABLE "last_known_good" ADD COLUMN "git_version_changed" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "last_known_good" ADD COLUMN "git_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "drift_settings" ADD CONSTRAINT "drift_settings_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "release_drift" ADD CONSTRAINT "release_drift_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "release_drift" ADD CONSTRAINT "release_drift_cluster_id_clusters_id_fk" FOREIGN KEY ("cluster_id") REFERENCES "public"."clusters"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "drift_settings_key" ON "drift_settings" USING btree ("organization_id","scope","scope_id");--> statement-breakpoint
CREATE UNIQUE INDEX "release_drift_key" ON "release_drift" USING btree ("cluster_id","release_namespace","release_name");--> statement-breakpoint
CREATE INDEX "release_drift_org_idx" ON "release_drift" USING btree ("organization_id");