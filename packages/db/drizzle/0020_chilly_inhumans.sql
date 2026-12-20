CREATE TABLE "age_keys" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"scope_kind" text NOT NULL,
	"scope_value" text NOT NULL,
	"name" text NOT NULL,
	"recipient" text NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "backup_targets" (
	"organization_id" text PRIMARY KEY NOT NULL,
	"repo_id" uuid NOT NULL,
	"path_prefix" text DEFAULT '' NOT NULL,
	"interval_minutes" integer DEFAULT 1440 NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"last_run_at" timestamp with time zone,
	"last_status" text,
	"last_changed" boolean,
	"last_commit" text,
	"last_files" integer,
	"last_message" text,
	"updated_by" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "chart_secret_settings" (
	"chart_id" uuid PRIMARY KEY NOT NULL,
	"keys" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"editors" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"updated_by" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "chart_secrets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"chart_id" uuid NOT NULL,
	"scope_kind" text NOT NULL,
	"scope_value" text NOT NULL,
	"external" jsonb,
	"sops_document" text,
	"sops_values_document" text,
	"sops_name" text,
	"sops_namespace" text,
	"sops_keys" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"recipients" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"recipients_fingerprint" text,
	"updated_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cluster_secret_settings" (
	"cluster_id" uuid PRIMARY KEY NOT NULL,
	"decrypt_in_cluster" boolean DEFAULT false NOT NULL,
	"read_secrets_in_cluster" boolean DEFAULT false NOT NULL,
	"argocd_sops_plugin" boolean DEFAULT false NOT NULL,
	"updated_by" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "secret_stores" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"kind" text DEFAULT 'SecretStore' NOT NULL,
	"name_template" text DEFAULT '{namespace}-citadel' NOT NULL,
	"provider" text NOT NULL,
	"scope_kind" text NOT NULL,
	"scope_value" text NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "age_keys" ADD CONSTRAINT "age_keys_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "backup_targets" ADD CONSTRAINT "backup_targets_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "backup_targets" ADD CONSTRAINT "backup_targets_repo_id_gitops_repos_id_fk" FOREIGN KEY ("repo_id") REFERENCES "public"."gitops_repos"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chart_secret_settings" ADD CONSTRAINT "chart_secret_settings_chart_id_charts_id_fk" FOREIGN KEY ("chart_id") REFERENCES "public"."charts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chart_secrets" ADD CONSTRAINT "chart_secrets_chart_id_charts_id_fk" FOREIGN KEY ("chart_id") REFERENCES "public"."charts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cluster_secret_settings" ADD CONSTRAINT "cluster_secret_settings_cluster_id_clusters_id_fk" FOREIGN KEY ("cluster_id") REFERENCES "public"."clusters"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "secret_stores" ADD CONSTRAINT "secret_stores_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "age_keys_key" ON "age_keys" USING btree ("organization_id","scope_kind","scope_value","recipient");--> statement-breakpoint
CREATE UNIQUE INDEX "chart_secrets_scope_key" ON "chart_secrets" USING btree ("chart_id","scope_kind","scope_value");--> statement-breakpoint
CREATE UNIQUE INDEX "secret_stores_scope_key" ON "secret_stores" USING btree ("organization_id","scope_kind","scope_value");