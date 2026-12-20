CREATE TYPE "public"."chart_source_kind" AS ENUM('helm_repo', 'oci', 'git', 'upload');--> statement-breakpoint
CREATE TYPE "public"."chart_version_status" AS ENUM('draft', 'published', 'deprecated');--> statement-breakpoint
CREATE TYPE "public"."deployment_status" AS ENUM('planned', 'approved', 'running', 'succeeded', 'failed', 'cancelled');--> statement-breakpoint
CREATE TABLE "chart_files" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"chart_version_id" uuid NOT NULL,
	"path" text NOT NULL,
	"role" text NOT NULL,
	"content" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "chart_sources" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"kind" chart_source_kind NOT NULL,
	"url" text,
	"options" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"credentials_ref" text,
	"last_synced_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "chart_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"chart_id" uuid NOT NULL,
	"version" text NOT NULL,
	"app_version" text,
	"status" chart_version_status DEFAULT 'published' NOT NULL,
	"metadata" jsonb NOT NULL,
	"values_yaml" text DEFAULT '' NOT NULL,
	"digest" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "charts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"source_id" uuid,
	"description" text,
	"type" text DEFAULT 'application' NOT NULL,
	"icon" text,
	"archived" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "charts_source_name_key" UNIQUE NULLS NOT DISTINCT("source_id","name")
);
--> statement-breakpoint
CREATE TABLE "clusters" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"environment" text,
	"api_server" text,
	"connection" text DEFAULT 'gitops' NOT NULL,
	"connection_ref" text,
	"kube_version" text,
	"last_seen_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "crd_revisions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"crd_id" uuid NOT NULL,
	"chart_version_id" uuid,
	"served_versions" jsonb NOT NULL,
	"storage_version" text,
	"manifest" text NOT NULL,
	"digest" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "crds" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"group" text NOT NULL,
	"kind" text NOT NULL,
	"plural" text NOT NULL,
	"scope" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "deployments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"release_id" uuid NOT NULL,
	"from_version_id" uuid,
	"to_version_id" uuid NOT NULL,
	"status" "deployment_status" DEFAULT 'planned' NOT NULL,
	"crd_plan" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"log" text DEFAULT '' NOT NULL,
	"attempt" integer DEFAULT 1 NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "releases" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"cluster_id" uuid NOT NULL,
	"chart_id" uuid NOT NULL,
	"name" text NOT NULL,
	"namespace" text NOT NULL,
	"current_version_id" uuid,
	"values_yaml" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "chart_files" ADD CONSTRAINT "chart_files_chart_version_id_chart_versions_id_fk" FOREIGN KEY ("chart_version_id") REFERENCES "public"."chart_versions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chart_versions" ADD CONSTRAINT "chart_versions_chart_id_charts_id_fk" FOREIGN KEY ("chart_id") REFERENCES "public"."charts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "charts" ADD CONSTRAINT "charts_source_id_chart_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."chart_sources"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crd_revisions" ADD CONSTRAINT "crd_revisions_crd_id_crds_id_fk" FOREIGN KEY ("crd_id") REFERENCES "public"."crds"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crd_revisions" ADD CONSTRAINT "crd_revisions_chart_version_id_chart_versions_id_fk" FOREIGN KEY ("chart_version_id") REFERENCES "public"."chart_versions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deployments" ADD CONSTRAINT "deployments_release_id_releases_id_fk" FOREIGN KEY ("release_id") REFERENCES "public"."releases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deployments" ADD CONSTRAINT "deployments_from_version_id_chart_versions_id_fk" FOREIGN KEY ("from_version_id") REFERENCES "public"."chart_versions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deployments" ADD CONSTRAINT "deployments_to_version_id_chart_versions_id_fk" FOREIGN KEY ("to_version_id") REFERENCES "public"."chart_versions"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "releases" ADD CONSTRAINT "releases_cluster_id_clusters_id_fk" FOREIGN KEY ("cluster_id") REFERENCES "public"."clusters"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "releases" ADD CONSTRAINT "releases_chart_id_charts_id_fk" FOREIGN KEY ("chart_id") REFERENCES "public"."charts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "releases" ADD CONSTRAINT "releases_current_version_id_chart_versions_id_fk" FOREIGN KEY ("current_version_id") REFERENCES "public"."chart_versions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "chart_files_version_path_key" ON "chart_files" USING btree ("chart_version_id","path");--> statement-breakpoint
CREATE UNIQUE INDEX "chart_sources_name_key" ON "chart_sources" USING btree ("name");--> statement-breakpoint
CREATE UNIQUE INDEX "chart_versions_chart_version_key" ON "chart_versions" USING btree ("chart_id","version");--> statement-breakpoint
CREATE INDEX "chart_versions_chart_idx" ON "chart_versions" USING btree ("chart_id");--> statement-breakpoint
CREATE UNIQUE INDEX "clusters_name_key" ON "clusters" USING btree ("name");--> statement-breakpoint
CREATE INDEX "crd_revisions_crd_idx" ON "crd_revisions" USING btree ("crd_id");--> statement-breakpoint
CREATE INDEX "crd_revisions_digest_idx" ON "crd_revisions" USING btree ("digest");--> statement-breakpoint
CREATE UNIQUE INDEX "crds_name_key" ON "crds" USING btree ("name");--> statement-breakpoint
CREATE INDEX "deployments_release_idx" ON "deployments" USING btree ("release_id");--> statement-breakpoint
CREATE UNIQUE INDEX "releases_cluster_ns_name_key" ON "releases" USING btree ("cluster_id","namespace","name");