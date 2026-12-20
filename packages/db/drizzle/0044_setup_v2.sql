CREATE TABLE "agent_bootstrap_tokens" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"cluster_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_bootstrap_tokens_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "cluster_install_settings" (
	"cluster_id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"flux_source_namespace" text DEFAULT 'flux-system' NOT NULL,
	"flux_source_name" text DEFAULT 'flux-system' NOT NULL,
	"sops_secret" text,
	"namespaces" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"apply_crds" boolean DEFAULT false NOT NULL,
	"helm_history" boolean DEFAULT false NOT NULL,
	"migrate_storage" boolean DEFAULT false NOT NULL,
	"sops_age_key" boolean DEFAULT false NOT NULL,
	"in_cluster_hub" boolean DEFAULT false NOT NULL,
	"updated_by" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "clusters" ADD COLUMN "flux_sources" jsonb;--> statement-breakpoint
ALTER TABLE "setup_progress" ADD COLUMN "drivers" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "setup_progress" ADD COLUMN "team_size" text;--> statement-breakpoint
ALTER TABLE "setup_progress" ADD COLUMN "chart_secrets" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "setup_progress" ADD COLUMN "authoring" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_bootstrap_tokens" ADD CONSTRAINT "agent_bootstrap_tokens_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_bootstrap_tokens" ADD CONSTRAINT "agent_bootstrap_tokens_cluster_id_clusters_id_fk" FOREIGN KEY ("cluster_id") REFERENCES "public"."clusters"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cluster_install_settings" ADD CONSTRAINT "cluster_install_settings_cluster_id_clusters_id_fk" FOREIGN KEY ("cluster_id") REFERENCES "public"."clusters"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cluster_install_settings" ADD CONSTRAINT "cluster_install_settings_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_bootstrap_tokens_cluster_idx" ON "agent_bootstrap_tokens" USING btree ("cluster_id");