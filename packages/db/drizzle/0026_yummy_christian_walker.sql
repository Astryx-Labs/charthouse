CREATE TABLE "observed_release_images" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"cluster_id" uuid NOT NULL,
	"managed_by" text NOT NULL,
	"namespace" text NOT NULL,
	"name" text NOT NULL,
	"image" text NOT NULL,
	"registry" text,
	"repository" text,
	"tag" text,
	"digest" text,
	"containers" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"init" boolean DEFAULT false NOT NULL,
	"observed_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "observed_release_images" ADD CONSTRAINT "observed_release_images_cluster_id_clusters_id_fk" FOREIGN KEY ("cluster_id") REFERENCES "public"."clusters"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "observed_release_images_release_idx" ON "observed_release_images" USING btree ("cluster_id","managed_by","namespace","name");--> statement-breakpoint
CREATE INDEX "observed_release_images_digest_idx" ON "observed_release_images" USING btree ("digest");