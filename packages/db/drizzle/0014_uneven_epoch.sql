CREATE TABLE "image_watch_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"watch_id" uuid NOT NULL,
	"tag" text,
	"digest" text,
	"chart_version_id" uuid,
	"result" text NOT NULL,
	"message" text NOT NULL,
	"actor" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "image_watches" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"chart_id" uuid NOT NULL,
	"registry_id" uuid NOT NULL,
	"repository" text NOT NULL,
	"policy_kind" text NOT NULL,
	"policy_value" text NOT NULL,
	"tag_path" text DEFAULT 'image.tag' NOT NULL,
	"digest_path" text,
	"mode" text DEFAULT 'inline' NOT NULL,
	"set_app_version" boolean DEFAULT true NOT NULL,
	"bump" text DEFAULT 'patch' NOT NULL,
	"publish_registry_id" uuid,
	"enabled" boolean DEFAULT true NOT NULL,
	"interval_minutes" integer DEFAULT 15 NOT NULL,
	"webhook_token_sha256" text,
	"draft_id" uuid,
	"last_checked_at" timestamp with time zone,
	"last_tag" text,
	"last_digest" text,
	"last_result" text,
	"last_chart_version_id" uuid,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "image_watch_events" ADD CONSTRAINT "image_watch_events_watch_id_image_watches_id_fk" FOREIGN KEY ("watch_id") REFERENCES "public"."image_watches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "image_watch_events" ADD CONSTRAINT "image_watch_events_chart_version_id_chart_versions_id_fk" FOREIGN KEY ("chart_version_id") REFERENCES "public"."chart_versions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "image_watches" ADD CONSTRAINT "image_watches_chart_id_charts_id_fk" FOREIGN KEY ("chart_id") REFERENCES "public"."charts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "image_watches" ADD CONSTRAINT "image_watches_registry_id_oci_registries_id_fk" FOREIGN KEY ("registry_id") REFERENCES "public"."oci_registries"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "image_watches" ADD CONSTRAINT "image_watches_publish_registry_id_oci_registries_id_fk" FOREIGN KEY ("publish_registry_id") REFERENCES "public"."oci_registries"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "image_watches" ADD CONSTRAINT "image_watches_draft_id_chart_versions_id_fk" FOREIGN KEY ("draft_id") REFERENCES "public"."chart_versions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "image_watches" ADD CONSTRAINT "image_watches_last_chart_version_id_chart_versions_id_fk" FOREIGN KEY ("last_chart_version_id") REFERENCES "public"."chart_versions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "image_watch_events_watch_idx" ON "image_watch_events" USING btree ("watch_id","at");--> statement-breakpoint
CREATE UNIQUE INDEX "image_watch_events_published_digest_key" ON "image_watch_events" USING btree ("watch_id","digest") WHERE "image_watch_events"."result" = 'published';--> statement-breakpoint
CREATE UNIQUE INDEX "image_watches_chart_tag_path_key" ON "image_watches" USING btree ("chart_id","tag_path");--> statement-breakpoint
CREATE INDEX "image_watches_due_idx" ON "image_watches" USING btree ("enabled","last_checked_at");