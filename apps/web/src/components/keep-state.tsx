"use client";

/**
 * The release state view (release panel, "Keep current" tab): what runs, who changes it, and the
 * adopt-and-keep-current steps. Every step is a person's explicit action behind an in-page confirm dialog:
 * adopting and catching up open the existing adoption and rollout planners; handing images over and turning
 * the policy on call the API.
 */
import type { KeepReleaseState } from "@charthouse/contracts";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";

import { handOverImagesAction, loadKeepState, planKeepCurrentNow, saveKeepCurrentRows } from "@/app/(app)/keep-current/actions";
import { useConfirm } from "@/components/confirm-dialog";
import { Badge, ErrorNotice } from "@/components/ui";

type Ref = { clusterId: string; namespace: string; name: string; managedBy: "helm" | "flux" | "argocd" };
const AUTOMATION = { flux: "Flux image automation", "argocd-image-updater": "Argo CD Image Updater" } as const;
const STATUS_TONE = { current: "safe", behind: "warning", "templates-behind": "warning", unknown: "muted" } as const;
const STATUS_LABEL = { current: "current", behind: "behind", "templates-behind": "templates behind", unknown: "unknown" } as const;
const STEP_TONE = { done: "safe", next: "brass", waiting: "muted", "in-progress": "info", "not-needed": "muted", blocked: "warning" } as const;
const STEP_LABEL = { done: "done", next: "next", waiting: "after adopting", "in-progress": "in progress", "not-needed": "not needed", blocked: "blocked" } as const;

function Step({ n, title, state, children, action }: { n: number; title: string; state: KeepReleaseState["steps"]["adopt"]; children: ReactNode; action?: ReactNode }) {
  return (
    <li className="flex gap-3">
      <span aria-hidden="true" className={`mt-0.5 grid size-6 shrink-0 place-items-center rounded-full text-xs font-semibold ${state === "done" ? "bg-safe/15 text-safe" : "bg-hover text-fg-2"}`}>
        {n}
      </span>
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <b className="font-medium">{title}</b>
          <Badge tone={STEP_TONE[state]}>{STEP_LABEL[state]}</Badge>
        </div>
        <div className="text-sm text-fg-2">{children}</div>
        {action}
      </div>
    </li>
  );
}

const btn = "inline-flex min-h-9 items-center rounded-md px-3 text-sm font-medium disabled:opacity-50";

export function KeepStateView({ release, canManage }: { release: Ref; canManage: boolean }) {
  const router = useRouter();
  const { ask, dialog } = useConfirm();
  const [data, setData] = useState<Awaited<ReturnType<typeof loadKeepState>> | null>(null);
  const [message, setMessage] = useState<{ tone: "safe" | "break"; text: string; link?: string } | null>(null);
  const [pending, setPending] = useState(false);
  // Not a transition: the confirm dialog's state must update while we wait for the answer.
  const start = (fn: () => Promise<void>) => {
    setPending(true);
    fn().finally(() => setPending(false));
  };
  const [reload, setReload] = useState(0);
  const { clusterId, namespace, name, managedBy } = release;
  useEffect(() => {
    let live = true;
    loadKeepState({ clusterId, namespace, name, managedBy }).then((x) => live && setData(x));
    return () => {
      live = false;
    };
  }, [clusterId, namespace, name, managedBy, reload]);

  if (!data)
    return (
      <p className="text-sm text-muted" role="status">
        Loading…
      </p>
    );
  if (!data.ok) return <ErrorNotice>{data.error}</ErrorNotice>;
  const s = data.state;
  const env = s.release.environment;
  const auto = s.automation ? AUTOMATION[s.automation.kind] : null;
  const adoptHref = `/rollouts/adopt?${new URLSearchParams({ cluster: s.release.clusterId, ns: s.release.namespace, name: s.release.name, managedBy: s.release.managedBy })}`;
  const catchUpHref = s.chart ? `/rollouts/new?${new URLSearchParams({ chart: s.chart.id, cluster: s.release.clusterId })}` : null;

  const adopt = async () => {
    const ok = await ask({
      title: `Adopt ${s.release.name} on ${s.release.cluster}?`,
      body: `${s.release.driver === "flux" || s.release.driver === "argocd" ? "Charthouse proposes moving its object under Charthouse's path in pull requests; nothing on the cluster changes." : "Charthouse records that it delivers this release; nothing is sent to the cluster."} Next you review the adoption plan, then it goes through approval like any rollout.`,
      confirmLabel: "Review the adoption",
      danger: false,
    });
    if (ok) router.push(adoptHref);
  };
  const catchUp = async () => {
    if (!catchUpHref) return;
    const ok = await ask({
      title: `Catch ${s.release.name} up to ${s.latest?.version ?? "the newest version"}?`,
      body: `One rollout ${s.release.version} → ${s.latest?.version ?? "newest"} brings the chart's template and default value changes${s.status.kind === "templates-behind" ? " (the images already match)" : ""}. Next you review the plan; it goes through ${env ?? "the environment"}'s approvals, bake time and freezes.`,
      confirmLabel: "Review the plan",
      danger: false,
    });
    if (ok) router.push(catchUpHref);
  };
  const handOver = (giveBack: boolean) =>
    start(async () => {
      const ok = await ask(
        giveBack
          ? { title: `Give the images back to ${auto}?`, body: `Charthouse keeps the ${s.automation?.kind === "flux" ? "$imagepolicy markers" : "Image Updater annotations"} in its own files again, and keep-current moves only the chart.`, confirmLabel: "Give back", danger: false }
          : {
              title: `Hand ${s.release.name}'s images over to Charthouse?`,
              body: `${s.automation?.kind === "flux" ? "Charthouse removes the $imagepolicy markers from its own files (the adoption's move PR, or the next keep-current PR); it doesn't touch other files." : "Charthouse stops carrying the Image Updater annotations in its own Application (from the next keep-current PR)."} From then on chart and images move as one version.${s.automation?.policies.length ? ` You can delete the ImagePolicies ${s.automation.policies.join(", ")} afterwards; Charthouse never deletes them.` : ""}`,
              confirmLabel: "Hand over images",
              danger: false,
            },
      );
      if (!ok) return;
      const res = await handOverImagesAction({ clusterId, namespace, name, managedBy, handOver: !giveBack });
      setMessage(res.ok ? { tone: "safe", text: giveBack ? `Images are with ${auto} again.` : `Images handed over.${res.policies.length ? ` You may delete the ImagePolicies ${res.policies.join(", ")}; Charthouse never deletes them.` : ""}` } : { tone: "break", text: res.error });
      setReload((n) => n + 1);
    });
  const enable = () =>
    start(async () => {
      if (!s.chart || !env) return;
      const ok = await ask({
        title: `Keep ${s.chart.name} current in ${env}?`,
        body: `Each new ${s.chart.name} version (patch and minor) plans a rollout for ${env}'s clusters that Charthouse delivers, and waits for approval (Propose). Choose Auto-start or another range on the Keep current page.`,
        confirmLabel: "Turn on (Propose)",
        danger: false,
      });
      if (!ok) return;
      const [res] = await saveKeepCurrentRows([{ chartId: s.chart.id, chart: s.chart.name, environment: env, mode: "propose", follow: s.policy?.follow ?? "minor" }]);
      if (!res || res.error) {
        setMessage({ tone: "break", text: res?.error ?? "Not saved" });
        return;
      }
      setMessage({ tone: "safe", text: `Keep current is on for ${s.chart.name} in ${env} (Propose).` });
      if (res.behind > 0) {
        const plan = await ask({ title: `${res.behind} ${res.behind === 1 ? "cluster is" : "clusters are"} behind; plan now?`, body: `Plan ${s.chart.name} ${res.target ?? ""} for ${env} now; it waits for approval.`, confirmLabel: "Plan now", danger: false });
        if (plan) {
          const out = await planKeepCurrentNow({ chartId: s.chart.id, environment: env });
          setMessage(out.ok ? { tone: "safe", text: out.outcome.message, link: out.outcome.ref ? `/rollouts/${out.outcome.ref}` : undefined } : { tone: "break", text: out.error });
        }
      }
      setReload((n) => n + 1);
    });

  return (
    <div className="space-y-4">
      {dialog}
      <section aria-label="Running now" className="space-y-2 rounded-lg border border-line p-3.5">
        <h3 className="text-[11px] font-medium tracking-wider text-muted uppercase">Running now</h3>
        <dl className="grid grid-cols-[7rem_minmax(0,1fr)] gap-x-3 gap-y-2 text-sm">
          <dt className="text-muted">Chart</dt>
          <dd>
            <span className="font-mono">{s.release.version}</span>
            {s.latest && s.latest.version !== s.release.version && <span className="text-muted"> · newest {s.latest.version}</span>}
          </dd>
          <dt className="text-muted">Images</dt>
          <dd>
            {s.images?.version ? <span className="font-mono">{s.images.version}</span> : <span className="text-muted">{s.images ? "mixed or digest only" : "not reported"}</span>}
            {auto && s.imageOwner !== "charthouse" && <span className="text-muted"> · set by {auto}</span>}
            {s.images?.differsFromChartDefaults === false && !auto && <span className="text-muted"> · the chart&apos;s defaults</span>}
          </dd>
          <dt className="text-muted">Delivered by</dt>
          <dd>{s.deliveredBy.kind === "charthouse" ? `Charthouse${s.deliveredBy.rolloutRef ? ` (${s.deliveredBy.rolloutRef})` : ""}` : s.deliveredBy.kind === "gitops" ? `${s.deliveredBy.owner ?? "a GitOps repo"} (your repo)` : "outside Git"}</dd>
          <dt className="text-muted">Status</dt>
          <dd>
            <Badge tone={STATUS_TONE[s.status.kind]}>{STATUS_LABEL[s.status.kind]}</Badge> <span className="text-fg-2">{s.status.text}</span>
          </dd>
        </dl>
      </section>

      <section aria-label="Changed outside Charthouse" className="space-y-2 rounded-lg border border-line p-3.5">
        <h3 className="text-[11px] font-medium tracking-wider text-muted uppercase">Changed outside Charthouse</h3>
        {s.automation ? (
          <p className="text-sm">
            <b className="font-medium">images by {auto}</b>
            {s.automation.kind === "flux" && s.automation.policies.length > 0 && <span className="text-fg-2">: ImagePolicies {s.automation.policies.join(", ")}</span>}
            {s.automation.kind === "argocd-image-updater" && s.automation.images && <span className="text-fg-2">: {s.automation.images}</span>}
            {s.imageOwner === "charthouse" && <span className="text-fg-2"> (handed over to Charthouse)</span>}
          </p>
        ) : (
          <p className="text-sm text-muted">No image automation detected for this release.</p>
        )}
        <p className="text-xs text-muted">Detected from the agent&apos;s report (Flux ImagePolicies for the images it runs, Argo CD Image Updater annotations). Charthouse never fights them: it shows what they do and moves only the chart until you hand the images over.</p>
      </section>

      <section aria-label="Let Charthouse keep it current" className="space-y-3 rounded-lg border border-line p-3.5">
        <h3 className="text-[11px] font-medium tracking-wider text-muted uppercase">Let Charthouse keep it current</h3>
        <ol className="space-y-3">
          <Step
            n={1}
            title="Adopt"
            state={s.steps.adopt}
            action={canManage && s.steps.adopt === "next" ? <button type="button" onClick={adopt} className={`${btn} bg-accent text-on-accent hover:bg-accent/90`}>Adopt…</button> : null}
          >
            {s.steps.adopt === "done" ? "Charthouse delivers this release." : s.adoptRefusals.length ? s.adoptRefusals.join(" ") : s.release.driver === "flux" || s.release.driver === "argocd" ? "Pull requests move its object under Charthouse; nothing on the cluster changes." : "Ownership is recorded; nothing is sent to the cluster."}
            {s.pending.filter((p) => p.kind === "adopt").map((p) => (
              <Link key={p.ref} href={`/rollouts/${p.ref}`} className="ml-1 text-brass hover:underline">
                {p.ref}
              </Link>
            ))}
          </Step>
          <Step
            n={2}
            title="Catch up"
            state={s.steps.catchUp}
            action={canManage && s.steps.catchUp === "next" ? <button type="button" onClick={catchUp} className={`${btn} border border-line-strong hover:bg-hover`}>Plan the catch-up…</button> : null}
          >
            {s.latest ? `One rollout ${s.release.version} → ${s.latest.version}${s.status.kind === "templates-behind" ? " brings the missing template changes (images already match)" : ""}.` : "Nothing to catch up to."}
            {s.pending.filter((p) => p.kind === "upgrade").map((p) => (
              <Link key={p.ref} href={`/rollouts/${p.ref}`} className="ml-1 text-brass hover:underline">
                {p.ref} ({p.status})
              </Link>
            ))}
          </Step>
          <Step
            n={3}
            title="Hand over images"
            state={s.steps.handOver}
            action={
              canManage && s.automation ? (
                s.imageOwner === "charthouse" ? (
                  <button type="button" disabled={pending} onClick={() => handOver(true)} className={`${btn} border border-line-strong hover:bg-hover`}>
                    Give back to {auto}…
                  </button>
                ) : (
                  <button type="button" disabled={pending} onClick={() => handOver(false)} className={`${btn} border border-line-strong hover:bg-hover`}>
                    Hand over images…
                  </button>
                )
              ) : null
            }
          >
            {!s.automation ? "No image automation to hand over." : s.imageOwner === "charthouse" ? `Chart and images move as one version.${s.handedOverPolicies.length ? ` You may delete ${s.handedOverPolicies.join(", ")}.` : ""}` : `Optional. Charthouse removes the image automation markers in its own files, so chart and images move as one version from then on.`}
          </Step>
          <Step
            n={4}
            title="Keep current"
            state={s.steps.keepCurrent}
            action={canManage && s.steps.keepCurrent === "next" && s.chart && env ? <button type="button" disabled={pending} onClick={enable} className={`${btn} border border-line-strong hover:bg-hover`}>Turn on…</button> : null}
          >
            {s.policy && s.policy.mode !== "off" ? `On in ${env}: ${s.policy.mode === "auto" ? "Auto-start" : "Propose"}, follow ${s.policy.follow === "patch" ? "patch only" : s.policy.follow === "minor" ? "patch and minor" : "any version"}.` : env ? `Each new chart version plans a rollout per ${env}'s policy.` : "The cluster has no environment: keep-current works per environment."}{" "}
            <Link href="/keep-current" className="text-brass hover:underline">
              Keep current
            </Link>
          </Step>
        </ol>
        {s.notes.map((n) => (
          <p key={n} className="text-xs text-muted">
            {n}
          </p>
        ))}
        {message && (
          <p aria-live="polite" className={`text-sm ${message.tone === "break" ? "text-break" : "text-safe"}`}>
            {message.text}
            {message.link && (
              <>
                {" "}
                <Link href={message.link} className="text-brass hover:underline">
                  Open the rollout
                </Link>
              </>
            )}
          </p>
        )}
      </section>
    </div>
  );
}
