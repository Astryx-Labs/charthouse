CREATE TABLE "chart_publications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"chart_version_id" uuid NOT NULL,
	"registry_id" uuid NOT NULL,
	"ref" text NOT NULL,
	"digest" text NOT NULL,
	"published_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oci_registries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"url" text NOT NULL,
	"credentials_ref" text,
	"pull_secret_name" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "chart_publications" ADD CONSTRAINT "chart_publications_chart_version_id_chart_versions_id_fk" FOREIGN KEY ("chart_version_id") REFERENCES "public"."chart_versions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chart_publications" ADD CONSTRAINT "chart_publications_registry_id_oci_registries_id_fk" FOREIGN KEY ("registry_id") REFERENCES "public"."oci_registries"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "chart_publications_key" ON "chart_publications" USING btree ("chart_version_id","registry_id");--> statement-breakpoint
CREATE UNIQUE INDEX "oci_registries_name_key" ON "oci_registries" USING btree ("name");