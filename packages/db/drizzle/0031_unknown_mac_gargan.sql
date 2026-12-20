DROP INDEX "clusters_org_name_key";--> statement-breakpoint
ALTER TABLE "clusters" ADD COLUMN "deregistered_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "clusters" ADD COLUMN "deregistered_by" text;--> statement-breakpoint
CREATE UNIQUE INDEX "clusters_org_name_key" ON "clusters" USING btree ("organization_id","name") WHERE "clusters"."deregistered_at" is null;