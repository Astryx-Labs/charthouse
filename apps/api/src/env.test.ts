import { describe, expect, test } from "bun:test";

import { loadEnv, SECRET_ENV_KEYS } from "./env";

const real = "r".repeat(40);
const base = { DATABASE_URL: "postgres://charthouse:pw@db/charthouse", BETTER_AUTH_SECRET: real };
const dev = {
  DATABASE_URL: "postgresql://charthouse:charthouse-dev-only@db:5432/charthouse",
  BETTER_AUTH_SECRET: "charthouse-dev-only-auth-secret-0000000000",
  RENDERER_URL: "http://renderer:8090",
  RENDERER_TOKEN: "charthouse-dev-only-renderer-token-000000",
  SCANNER_URL: "http://scanner:8091",
  SCANNER_TOKEN: "charthouse-dev-only-scanner-token-0000000",
};

describe("development secrets in production", () => {
  test("NODE_ENV=production refuses each known dev secret, naming it", () => {
    let message = "";
    try {
      loadEnv({ ...dev, NODE_ENV: "production" });
    } catch (e) {
      message = (e as Error).message;
    }
    for (const k of ["DATABASE_URL", "BETTER_AUTH_SECRET", "RENDERER_TOKEN", "SCANNER_TOKEN"]) expect(message).toContain(`${k}: ${k} is a development value`);
  });

  test("one dev secret among real ones is enough to refuse", () => {
    expect(() => loadEnv({ ...base, NODE_ENV: "production", BETTER_AUTH_SECRET: "x-dev-only-".padEnd(40, "0") })).toThrow("BETTER_AUTH_SECRET is a development value");
    expect(() =>
      loadEnv({ ...base, NODE_ENV: "production", METRICS_TOKEN: "dev-only".padEnd(40, "0") }),
    ).toThrow("METRICS_TOKEN is a development value");
  });

  test("CHARTHOUSE_INSECURE_DEV_SECRETS=1 allows them (compose.full.yaml)", () => {
    const env = loadEnv({ ...dev, NODE_ENV: "production", CHARTHOUSE_INSECURE_DEV_SECRETS: "1" });
    expect(env.CHARTHOUSE_INSECURE_DEV_SECRETS).toBe(true);
    expect(() => loadEnv({ ...dev, NODE_ENV: "production", CHARTHOUSE_INSECURE_DEV_SECRETS: "0" })).toThrow("development value");
    expect(() => loadEnv({ ...dev, NODE_ENV: "production", CHARTHOUSE_INSECURE_DEV_SECRETS: "true" })).toThrow();
  });

  test("development and test accept them; production accepts real secrets", () => {
    expect(loadEnv({ ...dev }).NODE_ENV).toBe("development");
    expect(loadEnv({ ...dev, NODE_ENV: "test" }).NODE_ENV).toBe("test");
    expect(loadEnv({ ...base, NODE_ENV: "production" }).CHARTHOUSE_INSECURE_DEV_SECRETS).toBe(false);
  });

  test("covers every secret the schema reads", () => {
    expect([...SECRET_ENV_KEYS].sort() as string[]).toEqual(
      ["BETTER_AUTH_SECRET", "DATABASE_URL", "METRICS_TOKEN", "OIDC_CLIENT_SECRET", "RENDERER_TOKEN", "S3_SECRET_ACCESS_KEY", "SCANNER_TOKEN", "SMTP_URL"].sort(),
    );
  });
});
