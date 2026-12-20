ALTER TABLE "rollout_targets" ADD COLUMN "pr_state" text;--> statement-breakpoint
ALTER TABLE "rollout_targets" ADD COLUMN "pr_merge_commit" text;--> statement-breakpoint
ALTER TABLE "rollout_targets" ADD COLUMN "pr_checks" text;--> statement-breakpoint
ALTER TABLE "rollout_targets" ADD COLUMN "pr_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "rollout_targets" ADD COLUMN "pr_etag" text;--> statement-breakpoint
ALTER TABLE "last_known_good" ADD COLUMN "revision" integer;