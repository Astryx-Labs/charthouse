CREATE TABLE "exception_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"exception_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"actor_id" text,
	"actor_name" text NOT NULL,
	"note" text,
	"expires_at" timestamp with time zone,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "exception_policies" (
	"organization_id" text PRIMARY KEY NOT NULL,
	"max_days_high" integer DEFAULT 90 NOT NULL,
	"max_days_other" integer DEFAULT 180 NOT NULL,
	"second_approver" text DEFAULT 'high_in_production' NOT NULL,
	"chart_scope" text DEFAULT 'admins' NOT NULL,
	"updated_by" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "exceptions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"kind" text DEFAULT 'misconfiguration' NOT NULL,
	"rule" text NOT NULL,
	"severity" text NOT NULL,
	"scope" text NOT NULL,
	"chart" text NOT NULL,
	"chart_id" uuid,
	"cluster_id" uuid,
	"managed_by" text,
	"namespace" text,
	"release" text,
	"object_kind" text,
	"object_name" text,
	"object_namespace" text,
	"container" text,
	"reason_kind" text NOT NULL,
	"reason" text NOT NULL,
	"environment" text,
	"production" boolean DEFAULT false NOT NULL,
	"second_approver" boolean DEFAULT false NOT NULL,
	"state" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"requested_by" text NOT NULL,
	"requested_by_name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"approved_by" text,
	"approved_by_name" text,
	"approved_at" timestamp with time zone,
	"solo_owner" boolean DEFAULT false NOT NULL,
	"pending_renewal" jsonb,
	"revoked_at" timestamp with time zone,
	"revoked_by_name" text,
	"revoke_note" text,
	"expiry_recorded_at" timestamp with time zone,
	"unmatched_since" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "exception_events" ADD CONSTRAINT "exception_events_exception_id_exceptions_id_fk" FOREIGN KEY ("exception_id") REFERENCES "public"."exceptions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "exception_policies" ADD CONSTRAINT "exception_policies_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "exceptions" ADD CONSTRAINT "exceptions_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "exceptions" ADD CONSTRAINT "exceptions_chart_id_charts_id_fk" FOREIGN KEY ("chart_id") REFERENCES "public"."charts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "exceptions" ADD CONSTRAINT "exceptions_cluster_id_clusters_id_fk" FOREIGN KEY ("cluster_id") REFERENCES "public"."clusters"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "exception_events_exception_idx" ON "exception_events" USING btree ("exception_id");--> statement-breakpoint
CREATE INDEX "exceptions_org_rule_idx" ON "exceptions" USING btree ("organization_id","rule");--> statement-breakpoint
CREATE INDEX "exceptions_org_expires_idx" ON "exceptions" USING btree ("organization_id","expires_at");