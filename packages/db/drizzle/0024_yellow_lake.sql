CREATE TABLE "chart_version_images" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"chart_version_id" uuid NOT NULL,
	"ref" text NOT NULL,
	"registry" text NOT NULL,
	"repository" text NOT NULL,
	"tag" text,
	"digest" text,
	"used_by" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"error" text,
	"scan_id" uuid
);
--> statement-breakpoint
CREATE TABLE "chart_version_scans" (
	"chart_version_id" uuid PRIMARY KEY NOT NULL,
	"status" text NOT NULL,
	"message" text,
	"misconfigurations" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"requested_by" text,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "cluster_vulnerabilities" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"cluster_id" uuid NOT NULL,
	"namespace" text NOT NULL,
	"workload_kind" text,
	"workload_name" text,
	"container" text,
	"image" text,
	"digest" text,
	"cve" text NOT NULL,
	"severity" text NOT NULL,
	"pkg" text,
	"installed" text,
	"fixed_in" text,
	"reported_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "epss_scores" (
	"cve" text PRIMARY KEY NOT NULL,
	"epss" real NOT NULL,
	"percentile" real NOT NULL
);
--> statement-breakpoint
CREATE TABLE "image_scan_findings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"scan_id" uuid NOT NULL,
	"cve" text NOT NULL,
	"pkg" text NOT NULL,
	"installed" text NOT NULL,
	"fixed_in" text,
	"severity" text NOT NULL,
	"title" text,
	"target" text
);
--> statement-breakpoint
CREATE TABLE "image_scans" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"digest" text NOT NULL,
	"status" text NOT NULL,
	"error" text,
	"os" text,
	"db_updated_at" timestamp with time zone,
	"sbom" text,
	"findings_total" integer DEFAULT 0 NOT NULL,
	"truncated" boolean DEFAULT false NOT NULL,
	"signed" boolean,
	"scanned_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "kev_entries" (
	"cve" text PRIMARY KEY NOT NULL,
	"vendor" text,
	"product" text,
	"name" text,
	"date_added" text,
	"due_date" text,
	"ransomware" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "scan_policies" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"environment" text NOT NULL,
	"mode" text NOT NULL,
	"rules" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"epss_threshold" real,
	"block_unscanned" boolean DEFAULT false NOT NULL,
	"updated_by" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "security_feeds" (
	"name" text PRIMARY KEY NOT NULL,
	"status" text NOT NULL,
	"message" text,
	"source" text,
	"version" text,
	"entries" integer,
	"refreshed_at" timestamp with time zone,
	"checked_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "vulnerability_exceptions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"cve" text NOT NULL,
	"scope" text NOT NULL,
	"chart_id" uuid,
	"image" text,
	"reason" text NOT NULL,
	"decided_by" text NOT NULL,
	"decided_by_name" text NOT NULL,
	"decided_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoked_by_name" text
);
--> statement-breakpoint
ALTER TABLE "chart_version_images" ADD CONSTRAINT "chart_version_images_chart_version_id_chart_versions_id_fk" FOREIGN KEY ("chart_version_id") REFERENCES "public"."chart_versions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chart_version_images" ADD CONSTRAINT "chart_version_images_scan_id_image_scans_id_fk" FOREIGN KEY ("scan_id") REFERENCES "public"."image_scans"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chart_version_scans" ADD CONSTRAINT "chart_version_scans_chart_version_id_chart_versions_id_fk" FOREIGN KEY ("chart_version_id") REFERENCES "public"."chart_versions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cluster_vulnerabilities" ADD CONSTRAINT "cluster_vulnerabilities_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cluster_vulnerabilities" ADD CONSTRAINT "cluster_vulnerabilities_cluster_id_clusters_id_fk" FOREIGN KEY ("cluster_id") REFERENCES "public"."clusters"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "image_scan_findings" ADD CONSTRAINT "image_scan_findings_scan_id_image_scans_id_fk" FOREIGN KEY ("scan_id") REFERENCES "public"."image_scans"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scan_policies" ADD CONSTRAINT "scan_policies_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vulnerability_exceptions" ADD CONSTRAINT "vulnerability_exceptions_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vulnerability_exceptions" ADD CONSTRAINT "vulnerability_exceptions_chart_id_charts_id_fk" FOREIGN KEY ("chart_id") REFERENCES "public"."charts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "chart_version_images_key" ON "chart_version_images" USING btree ("chart_version_id","ref");--> statement-breakpoint
CREATE INDEX "chart_version_images_scan_idx" ON "chart_version_images" USING btree ("scan_id");--> statement-breakpoint
CREATE INDEX "cluster_vulnerabilities_cluster_idx" ON "cluster_vulnerabilities" USING btree ("cluster_id");--> statement-breakpoint
CREATE INDEX "cluster_vulnerabilities_org_cve_idx" ON "cluster_vulnerabilities" USING btree ("organization_id","cve");--> statement-breakpoint
CREATE INDEX "image_scan_findings_scan_idx" ON "image_scan_findings" USING btree ("scan_id");--> statement-breakpoint
CREATE INDEX "image_scan_findings_cve_idx" ON "image_scan_findings" USING btree ("cve");--> statement-breakpoint
CREATE UNIQUE INDEX "image_scans_digest_key" ON "image_scans" USING btree ("digest");--> statement-breakpoint
CREATE UNIQUE INDEX "scan_policies_org_env_key" ON "scan_policies" USING btree ("organization_id","environment");--> statement-breakpoint
CREATE INDEX "vulnerability_exceptions_org_cve_idx" ON "vulnerability_exceptions" USING btree ("organization_id","cve");