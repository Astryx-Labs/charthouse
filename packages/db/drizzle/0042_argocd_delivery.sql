CREATE TABLE "argocd_release_settings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"cluster_id" uuid NOT NULL,
	"chart_id" uuid NOT NULL,
	"release_namespace" text NOT NULL,
	"release_name" text NOT NULL,
	"application_name" text NOT NULL,
	"application_namespace" text NOT NULL,
	"project" text NOT NULL,
	"destination" jsonb NOT NULL,
	"sync_policy" jsonb,
	"carried_spec" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"labels" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"annotations" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"source" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "clusters" ADD COLUMN "argocd" jsonb;--> statement-breakpoint
ALTER TABLE "observed_releases" ADD COLUMN "release_name" text;--> statement-breakpoint
ALTER TABLE "observed_releases" ADD COLUMN "release_namespace" text;--> statement-breakpoint
UPDATE "observed_releases" SET "release_name" = coalesce("origin"->'helmRelease'->>'name', "name"), "release_namespace" = coalesce("origin"->'helmRelease'->>'namespace', "namespace");--> statement-breakpoint
ALTER TABLE "observed_releases" ALTER COLUMN "release_name" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "observed_releases" ALTER COLUMN "release_namespace" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "observed_releases" ADD COLUMN "argo" jsonb;--> statement-breakpoint
ALTER TABLE "argocd_release_settings" ADD CONSTRAINT "argocd_release_settings_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "argocd_release_settings" ADD CONSTRAINT "argocd_release_settings_cluster_id_clusters_id_fk" FOREIGN KEY ("cluster_id") REFERENCES "public"."clusters"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "argocd_release_settings" ADD CONSTRAINT "argocd_release_settings_chart_id_charts_id_fk" FOREIGN KEY ("chart_id") REFERENCES "public"."charts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "argocd_release_settings_key" ON "argocd_release_settings" USING btree ("cluster_id","release_namespace","release_name");