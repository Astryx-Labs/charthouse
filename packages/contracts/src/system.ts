/**
 * The installation itself: the hub's version (packages/domain/src/version.ts).
 * Agents are compared with it (core/version versionSkew).
 */
import { oc } from "@orpc/contract";
import { z } from "zod";

const base = oc.errors({
  UNAUTHORIZED: { status: 401, message: "Sign in required" },
  FORBIDDEN: { status: 403, message: "Not allowed" },
});

export const SystemVersion = z.object({
  /** The release this API was built from ("0.4.1"), or "<package version>-dev" for a local build. */
  version: z.string(),
  /** True for a local/dev build: skew isn't compared. */
  dev: z.boolean(),
});
export type SystemVersion = z.infer<typeof SystemVersion>;

export const systemContract = {
  system: {
    version: base.output(SystemVersion),
  },
};
