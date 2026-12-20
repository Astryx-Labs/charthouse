CREATE TABLE "observed_crds" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"cluster_id" uuid NOT NULL,
	"name" text NOT NULL,
	"group" text NOT NULL,
	"kind" text NOT NULL,
	"scope" text NOT NULL,
	"served_versions" jsonb NOT NULL,
	"storage_version" text,
	"stored_versions" jsonb NOT NULL,
	"spec_digest" text NOT NULL,
	"observed_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "observed_releases" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"cluster_id" uuid NOT NULL,
	"namespace" text NOT NULL,
	"name" text NOT NULL,
	"chart" text NOT NULL,
	"version" text NOT NULL,
	"app_version" text,
	"status" text NOT NULL,
	"revision" integer,
	"managed_by" text NOT NULL,
	"updated_at" timestamp with time zone,
	"observed_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "clusters" ADD COLUMN "driver" text DEFAULT 'flux' NOT NULL;--> statement-breakpoint
ALTER TABLE "clusters" ADD COLUMN "region" text;--> statement-breakpoint
ALTER TABLE "clusters" ADD COLUMN "labels" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "clusters" ADD COLUMN "agent_token_hash" text;--> statement-breakpoint
ALTER TABLE "clusters" ADD COLUMN "agent_version" text;--> statement-breakpoint
ALTER TABLE "observed_crds" ADD CONSTRAINT "observed_crds_cluster_id_clusters_id_fk" FOREIGN KEY ("cluster_id") REFERENCES "public"."clusters"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "observed_releases" ADD CONSTRAINT "observed_releases_cluster_id_clusters_id_fk" FOREIGN KEY ("cluster_id") REFERENCES "public"."clusters"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "observed_crds_key" ON "observed_crds" USING btree ("cluster_id","name");--> statement-breakpoint
CREATE INDEX "observed_crds_name_idx" ON "observed_crds" USING btree ("name");--> statement-breakpoint
CREATE UNIQUE INDEX "observed_releases_key" ON "observed_releases" USING btree ("cluster_id","managed_by","namespace","name");--> statement-breakpoint
CREATE INDEX "observed_releases_chart_idx" ON "observed_releases" USING btree ("chart");--> statement-breakpoint
CREATE UNIQUE INDEX "clusters_agent_token_key" ON "clusters" USING btree ("agent_token_hash");