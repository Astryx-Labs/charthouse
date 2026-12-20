CREATE TABLE "blob_gc_candidates" (
	"digest" text PRIMARY KEY NOT NULL,
	"unreferenced_since" timestamp with time zone DEFAULT now() NOT NULL
);
