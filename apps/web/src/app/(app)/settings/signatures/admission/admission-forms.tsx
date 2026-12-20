"use client";

import type { AdmissionCluster, AdmissionPreview } from "@charthouse/contracts";
import { plural } from "@charthouse/core/format";
import { ADMISSION_ENGINE_LABEL, STATUS_LABEL, type AdmissionEngine, type AdmissionMode } from "@charthouse/core/signatures";
import { useRouter } from "next/navigation";
import { useId, useState, useTransition, type ReactNode } from "react";

import { useConfirm } from "@/components/confirm-dialog";
import { Dialog } from "@/components/exception-dialogs";
import { DANGER_BTN, PRIMARY_BTN, SECONDARY_BTN } from "@/components/signatures";
import { Badge, inputClass } from "@/components/ui";
import { deliverAdmission, previewAdmission, setAdmission, setAdmissionOptIn } from "@/lib/signature-actions";

const DRIVER: Record<AdmissionCluster["driver"], string> = { flux: "Flux", argocd: "Argo CD", helm: "Helm", managed: "Managed" };
const DELIVERY: Record<AdmissionCluster["delivery"]["status"], { label: string; tone: "safe" | "warning" | "breaking" | "muted" | "info" }> = {
  not_delivered: { label: "Not delivered", tone: "muted" },
  proposed: { label: "PR open", tone: "info" },
  queued: { label: "Queued for the agent", tone: "info" },
  applied: { label: "Applied", tone: "safe" },
  held: { label: "Held", tone: "warning" },
  failed: { label: "Failed", tone: "breaking" },
};
const DETECTED: Record<AdmissionCluster["detectedEngine"], string> = { "policy-controller": "policy-controller", kyverno: "Kyverno", both: "both", none: "none", unknown: "unknown" };

function YamlDialog({ open, onClose, preview, title, footer }: { open: boolean; onClose: () => void; preview: AdmissionPreview | null; title: string; footer?: ReactNode }) {
  return (
    <Dialog
      open={open}
      onClose={onClose}
      wide
      title={title}
      intro={preview ? <span className="break-all font-mono text-[12px]">{preview.path}</span> : undefined}
      footer={
        footer ?? (
          <button type="button" className={SECONDARY_BTN} onClick={onClose}>
            Close
          </button>
        )
      }
    >
      {preview && (
        <div className="space-y-3">
          {preview.rejects.length > 0 && (
            <div className="space-y-1.5">
              <p className="font-medium">Enforce would reject {plural(preview.rejects.length, "image")} running here now:</p>
              <ul className="max-h-40 space-y-1 overflow-y-auto text-xs">
                {preview.rejects.map((r) => (
                  <li key={r.digest ?? r.display} className="flex flex-wrap items-center gap-2">
                    <Badge tone={r.status === "untrusted" ? "breaking" : "warning"}>{STATUS_LABEL[r.status]}</Badge>
                    <span className="break-all font-mono">{r.display}</span>
                    <span className="text-muted">{r.releases.join(", ")}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {preview.yaml ? (
            <pre className="max-h-80 overflow-auto rounded-md border border-line bg-panel-2 p-3 font-mono text-[12px] leading-relaxed">{preview.yaml}</pre>
          ) : (
            <p className="text-muted">Nothing to generate: no signer is trusted for images, or the environment requires nothing.</p>
          )}
          <ul className="list-disc space-y-0.5 pl-5 text-xs text-muted">
            {preview.notes.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
        </div>
      )}
    </Dialog>
  );
}

/** One cluster's row: engine and mode (Enforce lists what it would reject first), YAML preview, deliver, and the helm/managed opt-in. */
export function AdmissionRow({ c, canEdit }: { c: AdmissionCluster; canEdit: boolean }) {
  const [engine, setEngine] = useState<AdmissionEngine>(c.engine);
  const [mode, setMode] = useState<AdmissionMode>(c.mode);
  const [preview, setPreview] = useState<AdmissionPreview | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const { ask, dialog } = useConfirm();
  const router = useRouter();
  const id = useId();
  const direct = c.driver === "helm" || c.driver === "managed";
  const dirty = engine !== c.engine || mode !== c.mode;

  const showYaml = () =>
    start(async () => {
      setError(null);
      const p = await previewAdmission({ clusterId: c.clusterId, engine, mode });
      if (p.error || !p.data) return setError(p.error ?? "Couldn't generate it");
      setPreview(p.data);
    });
  const save = (confirmed: boolean) =>
    start(async () => {
      setError(null);
      const r = await setAdmission({ clusterId: c.clusterId, engine, mode, confirmed });
      if (r.error) return setError(r.error);
      setConfirming(false);
      setPreview(null);
      setMessage(r.message ?? null);
      router.refresh();
    });
  const submit = () =>
    start(async () => {
      if (mode !== "enforce" || c.mode === "enforce") return save(false);
      const p = await previewAdmission({ clusterId: c.clusterId, engine, mode });
      if (p.error || !p.data) return setError(p.error ?? "Couldn't preview it");
      setPreview(p.data);
      setConfirming(true);
    });
  const deliver = () =>
    start(async () => {
      setError(null);
      const r = await deliverAdmission(c.clusterId);
      if (r.error) return setError(r.error);
      setMessage(r.data?.delivery.note ?? "Delivered.");
      router.refresh();
    });
  const toggleOptIn = async () => {
    const on = !c.optIn?.on;
    if (
      on &&
      !(await ask({
        title: `Let ${c.name}'s agent apply admission policies?`,
        body: "The agent gets a signed apply-admission-policy command to create or update a cluster-scoped ClusterImagePolicy or Kyverno ClusterPolicy. It needs RBAC for that kind, and the newer agent.",
        confirmLabel: "Turn on",
        danger: false,
      }))
    )
      return;
    start(async () => {
      const r = await setAdmissionOptIn(c.clusterId, on);
      if (r.error) setError(r.error);
      else router.refresh();
    });
  };

  return (
    <tr className="align-top">
      <td>
        <div className="font-medium">{c.name}</div>
        <div className="font-mono text-xs text-muted">{c.environment ?? "no environment"}</div>
      </td>
      <td className="text-sm">{DRIVER[c.driver]}</td>
      <td className="text-sm">
        {DETECTED[c.detectedEngine]}
        {c.detectedEngine === "unknown" && <div className="text-xs text-muted">reported by the newer agent</div>}
      </td>
      <td>
        <label htmlFor={`${id}-engine`} className="sr-only">
          Engine for {c.name}
        </label>
        <select id={`${id}-engine`} value={engine} disabled={!canEdit} onChange={(e) => setEngine(e.target.value as AdmissionEngine)} className={`${inputClass} w-auto`}>
          {(["policy-controller", "kyverno"] as const).map((e) => (
            <option key={e} value={e}>
              {ADMISSION_ENGINE_LABEL[e]}
            </option>
          ))}
        </select>
      </td>
      <td>
        <label htmlFor={`${id}-mode`} className="sr-only">
          Mode for {c.name}
        </label>
        <select id={`${id}-mode`} value={mode} disabled={!canEdit} onChange={(e) => setMode(e.target.value as AdmissionMode)} className={`${inputClass} w-auto`}>
          <option value="off">Off</option>
          <option value="warn">Warn</option>
          <option value="enforce">Enforce</option>
        </select>
      </td>
      <td className="text-sm">
        <Badge tone={DELIVERY[c.delivery.status].tone}>{DELIVERY[c.delivery.status].label}</Badge>
        {c.delivery.outdated && <Badge tone="warning">policy changed since</Badge>}
        {c.delivery.prUrl && (
          <div>
            <a href={c.delivery.prUrl} target="_blank" rel="noreferrer" className="text-xs text-info hover:underline">
              pull request
            </a>
          </div>
        )}
        {c.delivery.note && <div className="max-w-xs text-xs text-muted">{c.delivery.note}</div>}
        {direct && (
          <div className="mt-1 text-xs">
            <span className={c.optIn?.on ? "text-safe" : "text-muted"}>Opt-in {c.optIn?.on ? "on" : "off"}</span>
            {c.agentSupports !== true && <span className="text-warn"> · needs the newer agent</span>}
          </div>
        )}
        {c.problem && <div className="max-w-xs text-xs text-warn">{c.problem}</div>}
      </td>
      <td className="text-right">
        <div className="inline-flex flex-wrap justify-end gap-2">
          <button type="button" className={SECONDARY_BTN} onClick={showYaml} disabled={pending}>
            Preview YAML
          </button>
          {canEdit && dirty && (
            <button type="button" className={PRIMARY_BTN} onClick={submit} disabled={pending}>
              Save
            </button>
          )}
          {canEdit && !dirty && c.mode !== "off" && (
            <button type="button" className={PRIMARY_BTN} onClick={deliver} disabled={pending || (direct && !c.optIn?.on)}>
              {direct ? "Send to agent" : "Open PR"}
            </button>
          )}
          {canEdit && direct && (
            <button type="button" className={c.optIn?.on ? DANGER_BTN : SECONDARY_BTN} onClick={toggleOptIn} disabled={pending}>
              {c.optIn?.on ? "Turn opt-in off" : "Turn opt-in on"}
            </button>
          )}
        </div>
        {error && (
          <p role="alert" className="mt-1 text-left text-xs text-break">
            {error}
          </p>
        )}
        {message && <p className="mt-1 text-left text-xs text-safe">{message}</p>}
        <YamlDialog
          open={!!preview}
          onClose={() => {
            setPreview(null);
            setConfirming(false);
          }}
          preview={preview}
          title={confirming ? `Switch ${c.name} to Enforce?` : `${ADMISSION_ENGINE_LABEL[preview?.engine ?? engine]} for ${c.name}`}
          footer={
            confirming ? (
              <>
                <button type="button" className={SECONDARY_BTN} onClick={() => (setPreview(null), setConfirming(false))}>
                  Cancel
                </button>
                <button type="button" className={DANGER_BTN} onClick={() => save(true)} disabled={pending}>
                  Enforce
                </button>
              </>
            ) : undefined
          }
        />
        {dialog}
      </td>
    </tr>
  );
}
