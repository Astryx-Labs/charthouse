import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import * as schema from "./schema";

export { schema };
export type { BootstrapState } from "./schema/setup";
export type { ChartVersionProvenance, ReportDigests } from "./schema";
export type Db = PostgresJsDatabase<typeof schema> & { $client: postgres.Sql };

export type CreateDbOptions = { applicationName?: string; max?: number };

export function createDb(url: string, options: CreateDbOptions = {}): Db {
  const client = postgres(url, {
    max: options.max ?? 10,
    connection: { application_name: options.applicationName ?? "charthouse" },
    onnotice: () => {},
  });
  return drizzle(client, { schema }) as Db;
}
