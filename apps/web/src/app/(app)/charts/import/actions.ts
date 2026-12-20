"use server";

import type { ImportResult, OciChartVersions } from "@charthouse/contracts";
import { isDefinedError, ORPCError } from "@orpc/client";

import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";

export type ImportState =
  | { status: "idle" }
  | { status: "done"; result: ImportResult; git?: { commit: string; source: string } }
  | { status: "error"; message: string; problems?: { field: string; message: string }[] };

/** Matches the API's archive cap (packages/domain/src/archive.ts). */
const MAX_ARCHIVE_BYTES = 20 * 1024 * 1024;

export async function importChart(_prev: ImportState, form: FormData): Promise<ImportState> {
  const kind = form.get("kind");
  try {
    if (kind === "repo") {
      const repoUrl = String(form.get("repoUrl") ?? "").trim();
      const chart = String(form.get("chart") ?? "").trim();
      const version = String(form.get("version") ?? "").trim() || undefined;
      const credentialsRef = String(form.get("credentialsRef") ?? "").trim() || undefined;
      if (!repoUrl || !chart) return { status: "error", message: "Enter the repository URL and the chart name." };
      const result = await api().charts.importFromRepo({ repoUrl, chart, version, credentialsRef });
      return { status: "done", result };
    }
    if (kind === "git") {
      const repoUrl = String(form.get("repoUrl") ?? "").trim();
      const ref = String(form.get("ref") ?? "").trim();
      const path = String(form.get("path") ?? "").trim();
      const authRaw = String(form.get("auth") ?? "none");
      const auth = authRaw === "token" || authRaw === "app" ? authRaw : "none";
      const credentialsRef = auth === "token" ? String(form.get("credentialsRef") ?? "").trim() || undefined : undefined;
      if (!repoUrl || !ref) return { status: "error", message: "Enter the repository URL and the ref (branch, tag or commit)." };
      if (auth === "token" && !credentialsRef) return { status: "error", message: "Token auth needs the name of the secret holding the token.", problems: [{ field: "credentialsRef", message: "secret name" }] };
      const result = await api().charts.importFromGit({ repoUrl, ref, path, auth, credentialsRef });
      return { status: "done", result, git: { commit: result.commit, source: result.source } };
    }
    if (kind === "oci") {
      const ref = String(form.get("ref") ?? "").trim();
      const version = String(form.get("version") ?? "").trim() || undefined;
      if (!ref) return { status: "error", message: "Enter the chart reference." };
      const result = await api().charts.importFromOci({ ref, version });
      return { status: "done", result };
    }
    if (kind === "upload") {
      const file = form.get("archive");
      if (!(file instanceof File) || file.size === 0) return { status: "error", message: "Choose a packaged chart (.tgz)." };
      if (file.size > MAX_ARCHIVE_BYTES) return { status: "error", message: "That archive is over the 20 MiB limit." };
      const base64 = Buffer.from(await file.arrayBuffer()).toString("base64");
      const result = await api().charts.importArchive({ filename: file.name.slice(0, 255), base64 });
      return { status: "done", result };
    }
    return { status: "error", message: "Unknown import type." };
  } catch (err) {
    if (err instanceof ORPCError && isDefinedError(err) && err.code === "INVALID_CHART") {
      const data = err.data as { problems?: { field: string; message: string }[] } | undefined;
      return { status: "error", message: err.message, problems: data?.problems };
    }
    return { status: "error", message: errorMessage(err) };
  }
}

export type OciVersionsResult = { error: string | null; data?: OciChartVersions };

/** A chart's versions in an OCI registry, newest first, for the Version field. */
export async function loadOciVersions(ref: string): Promise<OciVersionsResult> {
  try {
    if (!ref.trim()) return { error: "Enter the chart reference first." };
    return { error: null, data: await api().charts.ociVersions({ ref: ref.trim() }) };
  } catch (err) {
    return { error: errorMessage(err) };
  }
}
