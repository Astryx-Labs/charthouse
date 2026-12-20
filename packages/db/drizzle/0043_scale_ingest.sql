CREATE TABLE "issue_cache" (
	"organization_id" text PRIMARY KEY NOT NULL,
	"issues" jsonb NOT NULL,
	"computed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"dirty_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "clusters" ADD COLUMN "report_digests" jsonb;--> statement-breakpoint
ALTER TABLE "crd_revisions" ADD COLUMN "spec_digest" text;--> statement-breakpoint
ALTER TABLE "issue_cache" ADD CONSTRAINT "issue_cache_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "crd_revisions_version_idx" ON "crd_revisions" USING btree ("chart_version_id");--> statement-breakpoint
CREATE INDEX "rollout_targets_cluster_status_idx" ON "rollout_targets" USING btree ("cluster_id","status");