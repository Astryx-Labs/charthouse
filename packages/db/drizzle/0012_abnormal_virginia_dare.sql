CREATE TABLE "chart_policies" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"chart_id" uuid NOT NULL,
	"allowed_ranges" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"blocked_ranges" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"max_minor_skew" integer,
	"skew_environments" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"eol" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"updated_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "environments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"rank" integer NOT NULL,
	"approvals_required" integer,
	"bake_minutes" integer DEFAULT 0 NOT NULL,
	"allowed_drivers" jsonb,
	"promotion_from" text,
	"promotion_min_clusters" integer,
	"promotion_min_hours" integer DEFAULT 0 NOT NULL,
	"promotion_no_failures" boolean DEFAULT true NOT NULL,
	"updated_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "freezes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"environment" text,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"reason" text NOT NULL,
	"created_by" text NOT NULL,
	"created_by_name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "preflight_results" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"cluster_id" uuid NOT NULL,
	"crd_revision_id" uuid NOT NULL,
	"crd_name" text NOT NULL,
	"live_version" text,
	"total" integer NOT NULL,
	"invalid" integer NOT NULL,
	"paths" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"error" text,
	"checked_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "gitops_written_files" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"repo_id" uuid NOT NULL,
	"path" text NOT NULL,
	"sha256" text NOT NULL,
	"content" text NOT NULL,
	"base_sha256" text,
	"rollout_id" uuid,
	"branch" text NOT NULL,
	"written_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "last_known_good" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"cluster_id" uuid NOT NULL,
	"release_namespace" text NOT NULL,
	"release_name" text NOT NULL,
	"chart_id" uuid NOT NULL,
	"chart_version_id" uuid,
	"version" text NOT NULL,
	"values_digest" text NOT NULL,
	"rollout_id" uuid,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "observed_crds" ADD COLUMN "object_count" integer;--> statement-breakpoint
ALTER TABLE "observed_releases" ADD COLUMN "health" jsonb;--> statement-breakpoint
ALTER TABLE "chart_policies" ADD CONSTRAINT "chart_policies_chart_id_charts_id_fk" FOREIGN KEY ("chart_id") REFERENCES "public"."charts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "preflight_results" ADD CONSTRAINT "preflight_results_cluster_id_clusters_id_fk" FOREIGN KEY ("cluster_id") REFERENCES "public"."clusters"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "preflight_results" ADD CONSTRAINT "preflight_results_crd_revision_id_crd_revisions_id_fk" FOREIGN KEY ("crd_revision_id") REFERENCES "public"."crd_revisions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gitops_written_files" ADD CONSTRAINT "gitops_written_files_repo_id_gitops_repos_id_fk" FOREIGN KEY ("repo_id") REFERENCES "public"."gitops_repos"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gitops_written_files" ADD CONSTRAINT "gitops_written_files_rollout_id_rollouts_id_fk" FOREIGN KEY ("rollout_id") REFERENCES "public"."rollouts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "last_known_good" ADD CONSTRAINT "last_known_good_cluster_id_clusters_id_fk" FOREIGN KEY ("cluster_id") REFERENCES "public"."clusters"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "last_known_good" ADD CONSTRAINT "last_known_good_chart_id_charts_id_fk" FOREIGN KEY ("chart_id") REFERENCES "public"."charts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "last_known_good" ADD CONSTRAINT "last_known_good_chart_version_id_chart_versions_id_fk" FOREIGN KEY ("chart_version_id") REFERENCES "public"."chart_versions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "last_known_good" ADD CONSTRAINT "last_known_good_rollout_id_rollouts_id_fk" FOREIGN KEY ("rollout_id") REFERENCES "public"."rollouts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "chart_policies_chart_key" ON "chart_policies" USING btree ("chart_id");--> statement-breakpoint
CREATE UNIQUE INDEX "environments_name_key" ON "environments" USING btree ("name");--> statement-breakpoint
CREATE INDEX "freezes_ends_idx" ON "freezes" USING btree ("ends_at");--> statement-breakpoint
CREATE UNIQUE INDEX "preflight_results_key" ON "preflight_results" USING btree ("cluster_id","crd_revision_id");--> statement-breakpoint
CREATE INDEX "preflight_results_revision_idx" ON "preflight_results" USING btree ("crd_revision_id");--> statement-breakpoint
CREATE UNIQUE INDEX "gitops_written_files_key" ON "gitops_written_files" USING btree ("repo_id","path");--> statement-breakpoint
CREATE INDEX "last_known_good_release_idx" ON "last_known_good" USING btree ("cluster_id","release_namespace","release_name","recorded_at");