CREATE TABLE "org_job_settings" (
	"organization_id" text NOT NULL,
	"job_name" text NOT NULL,
	"enabled" boolean NOT NULL,
	"updated_by" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "org_job_settings" ADD CONSTRAINT "org_job_settings_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "org_job_settings_key" ON "org_job_settings" USING btree ("organization_id","job_name");