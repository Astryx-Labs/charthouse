import type { ClusterDetail } from "@charthouse/contracts";

/** `?release=<managedBy>:<namespace>/<name>`: the release whose live resources are shown. */
export const releaseKey = (r: { managedBy: string; namespace: string; name: string }) => `${r.managedBy}:${r.namespace}/${r.name}`;

/** etcd still holds objects in a version other than the storage version: a storage-version migration is due. */
export const needsMigration = (c: Pick<ClusterDetail["crds"][number], "storedVersions" | "storageVersion">) => c.storedVersions.some((v) => v !== c.storageVersion);

export const isDrift = (d: string) => d === "ahead" || d === "modified";

export const TABS = ["overview", "releases", "crds", "rollouts", "activity", "settings"] as const;
export type Tab = (typeof TABS)[number];
