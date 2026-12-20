import "server-only";

import { cache } from "react";

import { api } from "./rpc";

/** The hub's (API's) version, once per request; null when the API can't say (pages still render). */
export const getHubVersion = cache(async (): Promise<string | null> => {
  try {
    return (await api().system.version()).version;
  } catch {
    return null;
  }
});

/** This web build's version (apps/web/Dockerfile VERSION build arg); null for a local build. */
export function webVersion(): string | null {
  const v = process.env.CHARTHOUSE_VERSION?.replace(/^v/, "");
  return v || null;
}
