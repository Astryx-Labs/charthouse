CREATE TABLE "saved_view_defaults" (
	"organization_id" text NOT NULL,
	"user_id" text NOT NULL,
	"page" text NOT NULL,
	"view_id" uuid NOT NULL,
	CONSTRAINT "saved_view_defaults_organization_id_user_id_page_pk" PRIMARY KEY("organization_id","user_id","page")
);
--> statement-breakpoint
CREATE TABLE "saved_views" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"page" text NOT NULL,
	"name" text NOT NULL,
	"query" text NOT NULL,
	"user_id" text NOT NULL,
	"shared" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "saved_view_defaults" ADD CONSTRAINT "saved_view_defaults_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "saved_view_defaults" ADD CONSTRAINT "saved_view_defaults_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "saved_view_defaults" ADD CONSTRAINT "saved_view_defaults_view_id_saved_views_id_fk" FOREIGN KEY ("view_id") REFERENCES "public"."saved_views"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "saved_views" ADD CONSTRAINT "saved_views_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "saved_views" ADD CONSTRAINT "saved_views_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "saved_views_org_page_idx" ON "saved_views" USING btree ("organization_id","page","user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "saved_views_owner_name_key" ON "saved_views" USING btree ("organization_id","page","user_id","name");--> statement-breakpoint
-- The fleet table's saved views move into saved_views (page "fleet"), as the query string the filter bar reads.
INSERT INTO "saved_views" ("organization_id", "page", "name", "query", "user_id", "created_at", "updated_at")
SELECT v."organization_id", 'fleet', v."name",
  concat_ws('&',
    CASE WHEN coalesce(v."filter"->>'q', '') <> '' THEN 'q=' || replace(replace(replace(replace(v."filter"->>'q', '%', '%25'), '&', '%26'), '+', '%2B'), ' ', '+') END,
    CASE WHEN coalesce(v."filter"->>'environment', '') <> '' THEN 'env=' || replace(replace(v."filter"->>'environment', '%', '%25'), '&', '%26') END,
    CASE WHEN coalesce(v."filter"->>'health', '') <> '' THEN 'health=' || (v."filter"->>'health') END,
    CASE WHEN coalesce(v."filter"->>'driver', '') <> '' THEN 'driver=' || (v."filter"->>'driver') END,
    CASE WHEN coalesce(v."filter"->>'region', '') <> '' THEN 'region=' || replace(replace(v."filter"->>'region', '%', '%25'), '&', '%26') END,
    CASE WHEN coalesce(v."filter"->>'label', '') <> '' THEN 'label=' || replace(replace(replace(v."filter"->>'label', '%', '%25'), '&', '%26'), '=', '%3D') END,
    CASE WHEN v."filter"->>'drift' = 'true' THEN 'drift=1' END,
    CASE WHEN v."filter"->>'silent' = 'true' THEN 'silent=1' END,
    CASE WHEN coalesce(v."filter"->>'chart', '') <> '' THEN 'chart=' || replace(replace(v."filter"->>'chart', '%', '%25'), '&', '%26') END
  ),
  v."user_id", v."created_at", v."created_at"
FROM "fleet_views" v
ON CONFLICT DO NOTHING;