CREATE TABLE "cluster_api_resources" (
	"cluster_id" uuid PRIMARY KEY NOT NULL,
	"group_versions" jsonb NOT NULL,
	"reported_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "render_cache" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"chart_digest" text NOT NULL,
	"release_name" text NOT NULL,
	"release_namespace" text NOT NULL,
	"values_digest" text NOT NULL,
	"capabilities_digest" text NOT NULL,
	"manifests" jsonb NOT NULL,
	"objects" jsonb,
	"rendered_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "rendered_releases" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"cluster_id" uuid NOT NULL,
	"namespace" text NOT NULL,
	"name" text NOT NULL,
	"chart_version_id" uuid NOT NULL,
	"render_id" uuid NOT NULL,
	"rendered_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "cluster_api_resources" ADD CONSTRAINT "cluster_api_resources_cluster_id_clusters_id_fk" FOREIGN KEY ("cluster_id") REFERENCES "public"."clusters"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "render_cache" ADD CONSTRAINT "render_cache_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rendered_releases" ADD CONSTRAINT "rendered_releases_cluster_id_clusters_id_fk" FOREIGN KEY ("cluster_id") REFERENCES "public"."clusters"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rendered_releases" ADD CONSTRAINT "rendered_releases_chart_version_id_chart_versions_id_fk" FOREIGN KEY ("chart_version_id") REFERENCES "public"."chart_versions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rendered_releases" ADD CONSTRAINT "rendered_releases_render_id_render_cache_id_fk" FOREIGN KEY ("render_id") REFERENCES "public"."render_cache"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "render_cache_key" ON "render_cache" USING btree ("organization_id","chart_digest","release_namespace","release_name","values_digest","capabilities_digest");--> statement-breakpoint
CREATE UNIQUE INDEX "rendered_releases_key" ON "rendered_releases" USING btree ("cluster_id","namespace","name","chart_version_id");--> statement-breakpoint
CREATE INDEX "rendered_releases_cluster_idx" ON "rendered_releases" USING btree ("cluster_id");