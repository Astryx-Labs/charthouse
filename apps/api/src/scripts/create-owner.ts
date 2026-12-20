/**
 * Create the first user and their organization (as owner), for scripted
 * installs: interactively, /setup does the same with the one-time setup code
 * the API logs while no user exists. Sign-up is off by
 * default, so this is how a new Charthouse gets its first account; everyone
 * else is invited from Settings → Members. Data is scoped per organization;
 * the first organization also receives any data that existed before scoping
 * (migration 0015), and is the one dev:seed-fleet seeds by default.
 *
 *   bun run --cwd apps/api auth:create-owner -- --email you@example.com --name "Your Name" --org Platform
 *
 * The password comes from OWNER_PASSWORD, or is asked for interactively; it is
 * never taken as an argument (shell history).
 */
import { createDb } from "@charthouse/db";
import { parseArgs } from "node:util";

import { createAuth } from "../auth";
import { loadEnv } from "../env";

const { values } = parseArgs({
  options: { email: { type: "string" }, name: { type: "string" }, org: { type: "string", default: "Platform" } },
});
if (!values.email || !values.name) {
  console.error('Usage: auth:create-owner -- --email you@example.com --name "Your Name" [--org Platform]');
  process.exit(1);
}

const password = process.env.OWNER_PASSWORD ?? prompt("Password (12+ characters):");
if (!password || password.length < 12) {
  console.error("A password of at least 12 characters is required (OWNER_PASSWORD or the prompt).");
  process.exit(1);
}

const env = loadEnv();
const db = createDb(env.DATABASE_URL, { applicationName: "charthouse-create-owner", max: 1 });
// Sign-up is allowed for this one call only.
const auth = createAuth(db, { secret: env.BETTER_AUTH_SECRET, baseURL: env.PUBLIC_URL, trustedOrigins: [env.PUBLIC_URL], allowSignUp: true });

try {
  const { user } = await auth.api.signUpEmail({ body: { email: values.email, password, name: values.name } });
  const slug =
    values.org
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "org";
  const org = await auth.api.createOrganization({ body: { name: values.org, slug, userId: user.id } });
  console.log(`Created ${user.email} as owner of ${org?.name} (${org?.slug}). Sign in at ${env.PUBLIC_URL}/sign-in`);
} catch (err) {
  console.error("Could not create the owner:", (err as Error).message);
  process.exitCode = 1;
} finally {
  await db.$client.end({ timeout: 5 });
}
