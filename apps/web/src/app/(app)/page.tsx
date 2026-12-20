import type { PostureOverview } from "@charthouse/contracts";
import { plural } from "@charthouse/core/format";
import Link from "next/link";

import { ChartPanels } from "@/components/list-panels";
import { LiveRefresh } from "@/components/realtime";
import { Button, ErrorNotice, PageHeader } from "@/components/ui";
import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";

import { CategoryCards, ChartsByRisk, DeliveryAndFleet, EnvironmentMatrix, NeedsYou, PostureCard, RiskCombinations, TrendCard } from "./overview-sections";

export const dynamic = "force-dynamic";

type SP = Record<string, string | string[] | undefined>;
type Props = { searchParams: Promise<SP> };

const RANGES = [7, 30, 90] as const;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v)?.trim() || undefined;

/** `/?env=prod&days=7`, defaults left out. */
function overviewHref(env: string | undefined, days: number) {
  const p = new URLSearchParams();
  if (env) p.set("env", env);
  if (days !== 30) p.set("days", String(days));
  const s = p.toString();
  return s ? `/?${s}` : "/";
}

function Segmented({ label, items }: { label: string; items: { key: string; label: string; href: string; on: boolean }[] }) {
  return (
    <nav aria-label={label} className="inline-flex max-w-full overflow-x-auto rounded-md border border-line-strong text-xs">
      {items.map((i) => (
        <Link
          key={i.key}
          href={i.href}
          aria-current={i.on ? "page" : undefined}
          className={`border-r border-line-strong px-3 py-1.5 whitespace-nowrap last:border-r-0 ${i.on ? "bg-hover font-medium text-fg" : "text-muted hover:text-fg"}`}
        >
          {i.label}
        </Link>
      ))}
    </nav>
  );
}

export default async function Overview({ searchParams }: Props) {
  const sp = await searchParams;
  const env = one(sp.env)?.slice(0, 63);
  const parsedDays = Number(one(sp.days));
  const days = RANGES.find((d) => d === parsedDays) ?? 30;

  let o: PostureOverview | null = null;
  let error: string | null = null;
  try {
    o = await api().overview.posture({ environment: env, days });
  } catch (err) {
    error = errorMessage(err);
  }

  const environments = o?.environments ?? [];
  const controls = o && (
    <div className="flex flex-wrap gap-2">
      <Segmented
        label="Environment"
        items={[{ key: "", label: "All environments", href: overviewHref(undefined, days), on: !env }, ...environments.map((e) => ({ key: e, label: e, href: overviewHref(e, days), on: env === e }))]}
      />
      <Segmented label="Time range" items={RANGES.map((d) => ({ key: String(d), label: `${d} d`, href: overviewHref(env, d), on: d === days }))} />
    </div>
  );
  const empty = o !== null && !env && (o.clusters === 0 || o.charts === 0);

  return (
    <ChartPanels names={Object.fromEntries((o?.chartsByRisk ?? []).map((r) => [r.chartId, r.name]))}>
    <div className="space-y-4">
      <LiveRefresh match={{ rollouts: true, clusters: true, issues: true }} poll={!!o && o.categories.delivery.inFlight > 0} />
      <PageHeader
        title="Overview"
        subtitle={
          o
            ? `${plural(o.charts, "chart")} deployed on ${plural(o.clusters, "cluster")}${env ? ` in ${env}` : ""} · security and chart health together`
            : "Security and chart health across the fleet."
        }
        actions={!empty && controls}
      />

      {error && (
        <ErrorNotice>
          {error}. Is <code className="font-mono">bun run api dev</code> running? For UI work without it, start the web app with <code className="font-mono">MOCK_API=1</code>.
        </ErrorNotice>
      )}

      {empty && o && (
        <section aria-labelledby="getting-started" className="rounded-lg border border-dashed border-line-strong bg-panel px-6 py-10 text-center">
          <h2 id="getting-started" className="text-lg font-semibold">
            {o.clusters === 0 && o.charts === 0 ? "Nothing to show yet" : o.clusters === 0 ? "No clusters reporting yet" : "No charts running yet"}
          </h2>
          <p className="mx-auto mt-2 max-w-xl text-muted">
            The Overview scores the charts your clusters run: their CVEs, CRD drift, versions and delivery. Import a chart into the catalog and register a cluster so its agent can report what runs there.
          </p>
          <div className="mt-5 flex flex-wrap justify-center gap-2">
            <Button href="/charts/import" variant={o.charts === 0 || o.clusters > 0 ? "primary" : "secondary"}>
              Import a chart
            </Button>
            <Button href="/fleet/new" variant={o.clusters === 0 && o.charts > 0 ? "primary" : "secondary"}>
              Register cluster
            </Button>
          </div>
        </section>
      )}

      {o && !empty && (
        <>
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(300px,340px)_1fr]">
            <PostureCard o={o} />
            <CategoryCards o={o} />
          </div>
          <div className="grid grid-cols-1 items-start gap-4 2xl:grid-cols-[1fr_340px]">
            <ChartsByRisk o={o} />
            <RiskCombinations o={o} />
          </div>
          <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-2">
            <EnvironmentMatrix o={o} />
            <TrendCard o={o} />
          </div>
          <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-2">
            <NeedsYou o={o} />
            <DeliveryAndFleet o={o} />
          </div>
        </>
      )}
    </div>
    </ChartPanels>
  );
}
