import type { ImageWatch } from "@charthouse/contracts";
import { headers } from "next/headers";
import Link from "next/link";

import { RelativeTime } from "@/components/time";
import { Badge, ErrorNotice, Panel, Table, fmtDate } from "@/components/ui";
import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";
import { getViewer } from "@/lib/session";

import { deleteWatch, setWatchEnabled } from "./images-actions";
import { CheckNow, RotateWebhookToken, WatchForm } from "./images-controls";

const short = (digest: string | null) => (digest ? digest.replace(/^sha256:/, "").slice(0, 12) : null);
const policyLabel = (w: ImageWatch) => (w.policy.kind === "semver" ? `semver ${w.policy.range}` : `track ${w.policy.tag}`);
const EVENT_TONE = { published: "safe", waiting: "warning", failed: "breaking" } as const;

function resultTone(r: string | null): string {
  if (!r) return "text-muted";
  if (r.startsWith("published")) return "text-safe";
  if (r.startsWith("waiting")) return "text-warn";
  if (r.startsWith("up to date") || r.includes("already")) return "text-muted";
  return "text-break";
}

/** The web app's own origin, as the browser sees it (the webhook is proxied from here to the API). */
async function origin(): Promise<string> {
  const h = await headers();
  const host = h.get("x-forwarded-host") ?? h.get("host") ?? "localhost:3000";
  const proto = h.get("x-forwarded-proto") ?? (host.startsWith("localhost") ? "http" : "https");
  return `${proto}://${host}`;
}

/** Image watches for an authored chart: new images build new chart versions (never deployments). */
export async function ImagesTab({ chartId, imported, watchId }: { chartId: string; imported: boolean; watchId?: string }) {
  if (imported) {
    return (
      <Panel title="Image watches">
        <p className="text-muted">
          Image watches write new image tags into the chart and publish a new version, so they need a chart authored in Charthouse. This chart is imported: its new versions arrive by re-import from its source. To manage the image here, copy it into an
          authored chart.
        </p>
      </Panel>
    );
  }
  const client = api();
  const [viewer, watchesResult, registriesResult] = await Promise.all([getViewer(), client.images.list({ chartId }).then((w) => ({ w, error: null }), (err: unknown) => ({ w: null, error: errorMessage(err) })), client.registries.list().catch(() => [])]);
  if (!watchesResult.w) return <ErrorNotice>{watchesResult.error}</ErrorNotice>;
  const watches = watchesResult.w;
  const selected = watches.find((w) => w.id === watchId) ?? null;
  const events = selected ? await client.images.events({ id: selected.id }).catch(() => []) : [];
  const base = `/charts/${chartId}`;
  const hookUrl = selected ? `${await origin()}/api/hooks/images/${selected.id}` : "";

  return (
    <div className="space-y-6">
      <Panel title="Image watches" action={<span className="text-xs text-muted">a new image builds a new chart version; nothing is deployed</span>} flush>
        {watches.length === 0 ? (
          <p className="p-4 text-muted">No image watches yet. Watch an image and Charthouse writes each new tag (and digest) into values.yaml and publishes the next version of this chart.</p>
        ) : (
          <Table head={["Image", "Last seen", "Last result", "Chart version", "Checked", ""]} minWidth={980}>
            {watches.map((w) => (
              <tr key={w.id} className="align-top">
                <td>
                  <Link href={`${base}?tab=images&watch=${w.id}`} className={`font-mono font-medium hover:text-brass ${w.id === selected?.id ? "text-brass" : ""}`}>
                    {w.image}
                  </Link>
                  <div className="mt-1 flex flex-wrap gap-1.5">
                    <Badge>{policyLabel(w)}</Badge>
                    <Badge>
                      {w.mode === "inline" ? `${w.tagPath} = tag@digest` : `${w.tagPath}, ${w.digestPath}`}
                    </Badge>
                    {!w.enabled && <Badge tone="warning">paused</Badge>}
                    {w.publishRegistry && <Badge tone="info">push to {w.publishRegistry}</Badge>}
                  </div>
                </td>
                <td className="font-mono text-xs">{w.lastTag ? `${w.lastTag}@${short(w.lastDigest)}` : <span className="font-sans text-muted">nothing yet</span>}</td>
                <td className={`max-w-80 text-sm ${resultTone(w.lastResult)}`}>{w.lastResult ?? "not checked yet"}</td>
                <td>
                  {w.lastChartVersion ? (
                    <Link href={`${base}/versions/${w.lastChartVersion.id}`} className="font-mono text-brass hover:underline">
                      {w.lastChartVersion.version}
                    </Link>
                  ) : (
                    <span className="text-muted">—</span>
                  )}
                </td>
                <td className="whitespace-nowrap text-muted">
                  {w.lastCheckedAt ? fmtDate(w.lastCheckedAt) : "—"}
                  <div className="text-xs">every {w.intervalMinutes} min</div>
                </td>
                <td className="text-right">{viewer.canManage ? <CheckNow id={w.id} chartId={chartId} /> : null}</td>
              </tr>
            ))}
          </Table>
        )}
      </Panel>

      {selected && (
        <>
          <Panel title={<span className="font-mono">Events · {selected.image}</span>} action={<span className="text-xs text-muted">builds, waits and failures; routine up-to-date checks aren&apos;t logged</span>} flush>
            {events.length === 0 ? (
              <p className="p-4 text-muted">Nothing has happened yet.</p>
            ) : (
              <Table head={["When", "Result", "Image", "Version", "Message", "By"]} minWidth={900}>
                {events.map((e) => (
                  <tr key={e.id} className="align-top">
                    <td className="whitespace-nowrap text-muted"><RelativeTime iso={e.at} /></td>
                    <td>
                      <Badge tone={EVENT_TONE[e.result]}>{e.result}</Badge>
                    </td>
                    <td className="font-mono text-xs">{e.tag ? `${e.tag}${e.digest ? `@${short(e.digest)}` : ""}` : "—"}</td>
                    <td>
                      {e.chartVersionId && e.version ? (
                        <Link href={`${base}/versions/${e.chartVersionId}`} className="font-mono text-brass hover:underline">
                          {e.version}
                        </Link>
                      ) : (
                        <span className="text-muted">—</span>
                      )}
                    </td>
                    <td className="text-sm">{e.message}</td>
                    <td className="text-muted">{e.actor}</td>
                  </tr>
                ))}
              </Table>
            )}
          </Panel>

          {viewer.canManage && (
            <div className="flex flex-wrap items-start gap-4">
              <Panel title="Webhook" className="min-w-0 flex-[2_1_28rem]">
                <p className="mb-3 text-muted">
                  Point a registry or CI webhook here to check right away instead of waiting for the next poll. The payload is ignored: Charthouse asks the registry itself. At most one check per 30 seconds.
                </p>
                <pre className="mb-3 overflow-x-auto rounded-md border border-line bg-ink p-3 font-mono text-xs">POST {hookUrl}</pre>
                <p className="mb-3 text-xs text-muted">Header: X-Charthouse-Token. {selected.webhookConfigured ? "A token is set." : "No token yet: the webhook is off until you create one."}</p>
                <RotateWebhookToken id={selected.id} chartId={chartId} url={hookUrl} configured={selected.webhookConfigured} />
              </Panel>
              <Panel title="Manage" className="min-w-0 flex-[1_1_16rem]">
                <div className="space-y-3">
                  <form action={setWatchEnabled}>
                    <input type="hidden" name="id" value={selected.id} />
                    <input type="hidden" name="chartId" value={chartId} />
                    <input type="hidden" name="enabled" value={selected.enabled ? "false" : "true"} />
                    <button type="submit" className="inline-flex min-h-9 items-center rounded-md border border-line-strong px-3 font-medium hover:bg-hover">
                      {selected.enabled ? "Pause polling" : "Resume polling"}
                    </button>
                  </form>
                  <form action={deleteWatch}>
                    <input type="hidden" name="id" value={selected.id} />
                    <input type="hidden" name="chartId" value={chartId} />
                    <button type="submit" className="inline-flex min-h-9 items-center rounded-md border border-break/50 px-3 font-medium text-break hover:bg-break/10">
                      Delete watch
                    </button>
                  </form>
                  <p className="text-xs text-muted">Versions it already built stay in the catalog.</p>
                </div>
              </Panel>
            </div>
          )}
        </>
      )}

      {viewer.canManage ? (
        <Panel title="Watch an image">
          <WatchForm chartId={chartId} registries={registriesResult.map((r) => ({ id: r.id, name: r.name, url: r.url }))} />
        </Panel>
      ) : (
        <p className="text-muted">Owners and admins add and change image watches.</p>
      )}
    </div>
  );
}
