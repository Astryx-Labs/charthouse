ALTER TABLE "rollout_events" ADD COLUMN "kind" text;--> statement-breakpoint
CREATE INDEX "rollout_events_created_idx" ON "rollout_events" USING btree ("created_at");