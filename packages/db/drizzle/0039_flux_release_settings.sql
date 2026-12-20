CREATE TABLE "flux_release_settings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"cluster_id" uuid NOT NULL,
	"chart_id" uuid NOT NULL,
	"release_namespace" text NOT NULL,
	"release_name" text NOT NULL,
	"chart_form" text NOT NULL,
	"oci_repository" jsonb,
	"carried_spec" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"source" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "flux_release_settings" ADD CONSTRAINT "flux_release_settings_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "flux_release_settings" ADD CONSTRAINT "flux_release_settings_cluster_id_clusters_id_fk" FOREIGN KEY ("cluster_id") REFERENCES "public"."clusters"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "flux_release_settings" ADD CONSTRAINT "flux_release_settings_chart_id_charts_id_fk" FOREIGN KEY ("chart_id") REFERENCES "public"."charts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "flux_release_settings_key" ON "flux_release_settings" USING btree ("cluster_id","release_namespace","release_name");