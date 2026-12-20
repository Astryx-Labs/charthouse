/**
 * The hub's own version: the release tag compiled into the API image
 * (apps/api/Dockerfile VERSION build arg → `bun build --define
 * process.env.CHARTHOUSE_VERSION=...`), else "0.0.0-dev" for a local run.
 * Agents report theirs; core/version decides when the two are too far apart.
 */
import { buildVersion, versionSkew, type VersionSkew } from "@charthouse/core/version";

export function hubVersion(): string {
  return buildVersion(process.env.CHARTHOUSE_VERSION, "0.0.0");
}

export function systemVersion(): { version: string; dev: boolean } {
  const version = hubVersion();
  return { version, dev: version.endsWith("-dev") };
}

/** An agent's skew against this hub. */
export function agentSkew(agentVersion: string | null | undefined, hub = hubVersion()): VersionSkew {
  return versionSkew(agentVersion, hub);
}
