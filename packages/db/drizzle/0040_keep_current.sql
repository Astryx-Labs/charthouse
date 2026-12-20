CREATE TABLE "release_image_ownership" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"cluster_id" uuid NOT NULL,
	"release_namespace" text NOT NULL,
	"release_name" text NOT NULL,
	"owner" text NOT NULL,
	"automation" text,
	"markers" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"annotations" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"updated_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "keep_current_policies" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"chart_id" uuid NOT NULL,
	"environment" text NOT NULL,
	"mode" text DEFAULT 'off' NOT NULL,
	"follow" text DEFAULT 'minor' NOT NULL,
	"updated_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "clusters" ADD COLUMN "image_automation" jsonb;--> statement-breakpoint
ALTER TABLE "environments" ADD COLUMN "auto_merge_keep_current" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "release_image_ownership" ADD CONSTRAINT "release_image_ownership_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "release_image_ownership" ADD CONSTRAINT "release_image_ownership_cluster_id_clusters_id_fk" FOREIGN KEY ("cluster_id") REFERENCES "public"."clusters"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "keep_current_policies" ADD CONSTRAINT "keep_current_policies_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "keep_current_policies" ADD CONSTRAINT "keep_current_policies_chart_id_charts_id_fk" FOREIGN KEY ("chart_id") REFERENCES "public"."charts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "release_image_ownership_key" ON "release_image_ownership" USING btree ("cluster_id","release_namespace","release_name");--> statement-breakpoint
CREATE UNIQUE INDEX "keep_current_policies_chart_env_key" ON "keep_current_policies" USING btree ("chart_id","environment");--> statement-breakpoint
CREATE INDEX "keep_current_policies_org_idx" ON "keep_current_policies" USING btree ("organization_id");