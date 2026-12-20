ALTER TABLE "agent_commands" ADD COLUMN "progress" jsonb;--> statement-breakpoint
ALTER TABLE "cluster_direct_settings" ADD COLUMN "migrate_storage" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "cluster_direct_settings" ADD COLUMN "migrate_storage_by" text;--> statement-breakpoint
ALTER TABLE "cluster_direct_settings" ADD COLUMN "migrate_storage_at" timestamp with time zone;