CREATE TABLE "agent_commands" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"cluster_id" uuid NOT NULL,
	"rollout_id" uuid,
	"target_id" uuid,
	"purpose" text NOT NULL,
	"kind" text NOT NULL,
	"payload" jsonb NOT NULL,
	"depends_on" uuid,
	"status" text DEFAULT 'queued' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"signed" jsonb,
	"payload_sha256" text,
	"leased_at" timestamp with time zone,
	"lease_expires_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"result" jsonb,
	"summary" text NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cluster_direct_settings" (
	"cluster_id" uuid PRIMARY KEY NOT NULL,
	"direct_apply" boolean DEFAULT false NOT NULL,
	"direct_apply_by" text,
	"direct_apply_at" timestamp with time zone,
	"apply_crds" boolean DEFAULT false NOT NULL,
	"apply_crds_by" text,
	"apply_crds_at" timestamp with time zone,
	"agent_rights" jsonb,
	"rights_reported_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "command_audit" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"cluster_id" uuid NOT NULL,
	"command_id" uuid,
	"rollout_id" uuid,
	"actor" text NOT NULL,
	"action" text NOT NULL,
	"message" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agent_commands" ADD CONSTRAINT "agent_commands_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_commands" ADD CONSTRAINT "agent_commands_cluster_id_clusters_id_fk" FOREIGN KEY ("cluster_id") REFERENCES "public"."clusters"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_commands" ADD CONSTRAINT "agent_commands_rollout_id_rollouts_id_fk" FOREIGN KEY ("rollout_id") REFERENCES "public"."rollouts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_commands" ADD CONSTRAINT "agent_commands_target_id_rollout_targets_id_fk" FOREIGN KEY ("target_id") REFERENCES "public"."rollout_targets"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cluster_direct_settings" ADD CONSTRAINT "cluster_direct_settings_cluster_id_clusters_id_fk" FOREIGN KEY ("cluster_id") REFERENCES "public"."clusters"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "command_audit" ADD CONSTRAINT "command_audit_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "command_audit" ADD CONSTRAINT "command_audit_cluster_id_clusters_id_fk" FOREIGN KEY ("cluster_id") REFERENCES "public"."clusters"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_commands_cluster_status_idx" ON "agent_commands" USING btree ("cluster_id","status");--> statement-breakpoint
CREATE INDEX "agent_commands_rollout_idx" ON "agent_commands" USING btree ("rollout_id");--> statement-breakpoint
CREATE INDEX "agent_commands_target_idx" ON "agent_commands" USING btree ("target_id");--> statement-breakpoint
CREATE INDEX "command_audit_cluster_idx" ON "command_audit" USING btree ("cluster_id","created_at");