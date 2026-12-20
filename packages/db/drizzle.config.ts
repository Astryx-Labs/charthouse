import { defineConfig } from "drizzle-kit";

// Drizzle Kit owns migrations. `generate` diffs src/schema against the newest
// snapshot in ./drizzle and needs no database. Production runs src/migrate.ts
// (bundled to dist/migrate.js) from an init container on deploy.
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/schema/index.ts",
  out: "./drizzle",
  dbCredentials: {
    url: process.env.DATABASE_URL ?? "postgresql://postgres:postgres@localhost:55434/charthouse",
  },
  schemaFilter: ["public"],
  migrations: { schema: "drizzle", table: "__drizzle_migrations" },
  strict: true,
  verbose: true,
});
