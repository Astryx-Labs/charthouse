CREATE TABLE "release_resource_snapshots" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"cluster_id" uuid NOT NULL,
	"managed_by" text NOT NULL,
	"namespace" text NOT NULL,
	"name" text NOT NULL,
	"resources" jsonb NOT NULL,
	"truncated" boolean DEFAULT false NOT NULL,
	"observed_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "release_resource_snapshots" ADD CONSTRAINT "release_resource_snapshots_cluster_id_clusters_id_fk" FOREIGN KEY ("cluster_id") REFERENCES "public"."clusters"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "release_resource_snapshots_key" ON "release_resource_snapshots" USING btree ("cluster_id","managed_by","namespace","name");