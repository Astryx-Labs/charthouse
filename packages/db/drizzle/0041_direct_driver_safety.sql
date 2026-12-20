CREATE TABLE "org_direct_settings" (
	"organization_id" text PRIMARY KEY NOT NULL,
	"single_operator" boolean DEFAULT false NOT NULL,
	"single_operator_by" text,
	"single_operator_at" timestamp with time zone,
	"off_reason" text
);
--> statement-breakpoint
ALTER TABLE "org_direct_settings" ADD CONSTRAINT "org_direct_settings_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;