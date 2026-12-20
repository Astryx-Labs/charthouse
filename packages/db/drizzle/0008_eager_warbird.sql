CREATE TABLE "gitops_repos" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"provider" text NOT NULL,
	"url" text NOT NULL,
	"api_url" text,
	"base_branch" text DEFAULT 'main' NOT NULL,
	"path_prefix" text DEFAULT '' NOT NULL,
	"credentials_ref" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "clusters" ADD COLUMN "gitops_repo_id" uuid;--> statement-breakpoint
ALTER TABLE "rollout_targets" ADD COLUMN "pr_url" text;--> statement-breakpoint
CREATE UNIQUE INDEX "gitops_repos_name_key" ON "gitops_repos" USING btree ("name");--> statement-breakpoint
ALTER TABLE "clusters" ADD CONSTRAINT "clusters_gitops_repo_id_gitops_repos_id_fk" FOREIGN KEY ("gitops_repo_id") REFERENCES "public"."gitops_repos"("id") ON DELETE set null ON UPDATE no action;