/**
 * Pre-filled imports: every "Import chart" link carries what the agents report (chart name, the version
 * running, the repo or OCI URL clusters pull from) as query params on /charts/import, and the import page
 * turns them into the right tab with its fields filled. Pure: no I/O.
 *
 *   /charts/import?chart=cilium&version=1.16.5&repo=https://helm.cilium.io     one chart, Helm repo tab
 *   /charts/import?chart=podinfo&repo=oci://ghcr.io/stefanprodan/charts/podinfo  one chart, OCI tab
 *   /charts/import?chart=a&chart=b                                             "Import N charts": a batch view
 *
 * A link that doesn't know the URL passes the chart alone; the page asks the API what the agents report
 * (imports.hints). Nothing is ever invented: an unknown URL stays empty for a person to fill in.
 */

export type ImportPrefill = { chart: string; version?: string | null; repo?: string | null };

/** The import page for one chart, pre-filled with what's known. */
export function importHref(p: ImportPrefill): string {
  const q = new URLSearchParams({ chart: p.chart });
  if (p.version) q.set("version", p.version);
  if (p.repo) q.set("repo", p.repo);
  return `/charts/import?${q}`;
}

/** The import page for several charts (a batch view); one chart is the single pre-filled form. */
export function importBatchHref(charts: string[]): string {
  const names = [...new Set(charts.filter(Boolean))];
  if (names.length === 1) return importHref({ chart: names[0]! });
  if (!names.length) return "/charts/import";
  const q = new URLSearchParams();
  for (const c of names) q.append("chart", c);
  return `/charts/import?${q}`;
}

export type ImportForm =
  | { tab: "repo"; repoUrl: string; chart: string; version: string }
  | { tab: "oci"; ref: string; version: string };

/**
 * The tab and fields for a prefill. An oci:// URL that already ends in the chart's name is the chart's
 * reference (Flux OCIRepository, or an OCI HelmRepository with the chart appended); otherwise the chart name
 * is appended. Anything else is a Helm repository URL.
 */
export function importForm(p: ImportPrefill): ImportForm {
  const version = p.version ?? "";
  const repo = (p.repo ?? "").trim().replace(/\/+$/, "");
  if (repo.startsWith("oci://")) {
    const ref = repo.split("/").pop() === p.chart ? repo : `${repo}/${p.chart}`;
    return { tab: "oci", ref, version };
  }
  return { tab: "repo", repoUrl: /^https?:\/\//.test(repo) ? repo : "", chart: p.chart, version };
}

/** Chart names from the page's `chart` params (repeated or one), de-duplicated, at most 50. */
export function prefillCharts(v: string | string[] | undefined): string[] {
  const list = Array.isArray(v) ? v : v ? [v] : [];
  return [...new Set(list.map((c) => c.trim()).filter((c) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/.test(c)))].slice(0, 50);
}
