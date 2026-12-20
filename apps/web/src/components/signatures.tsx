"use client";

/**
 * Signature verification in the UI: the status badge (Verified / Untrusted signer / Unsigned / Not checked),
 * an image's signature section (signer, identity or key, Rekor entry, attestations, per-environment decision,
 * Re-check now and Request exception) and a rollout plan's signature section (Re-check signatures).
 * Dialogs are our own in-page ones (exception-dialogs Dialog); never window.confirm/prompt.
 */

import type { ImageSignature, PlanSignatures, SignatureCheck, SignatureStatus } from "@charthouse/contracts";
import { plural } from "@charthouse/core/format";
import { ATTESTATION_LABEL, MODE_LABEL, STATUS_LABEL } from "@charthouse/core/signatures";
import { useRouter } from "next/navigation";
import { useEffect, useId, useState, useTransition, type ReactNode } from "react";

import { approveSignatureException, loadImageSignature, recheckImage, recheckRollout, requestSignatureException, revokeSignatureException } from "@/lib/signature-actions";

import { useConfirm } from "./confirm-dialog";

import { Dialog } from "./exception-dialogs";
import { RelativeTime } from "./time";
import { Tooltip } from "./tooltip";
import { Badge, inputClass } from "./ui";

const BTN = "inline-flex min-h-10 items-center justify-center rounded-md px-3.5 font-medium disabled:opacity-50";
export const SECONDARY_BTN = `${BTN} border border-line-strong bg-panel text-fg hover:bg-hover`;
export const PRIMARY_BTN = `${BTN} bg-accent text-on-accent hover:bg-accent/90`;
export const DANGER_BTN = `${BTN} border border-break/50 bg-break/10 text-break hover:bg-break/20`;

const TONE: Record<SignatureStatus, "safe" | "breaking" | "warning" | "muted"> = { verified: "safe", untrusted: "breaking", unsigned: "warning", not_checked: "muted" };
const DECISION: Record<"pass" | "warn" | "block", { label: string; tone: "safe" | "warning" | "breaking" }> = {
  pass: { label: "Allowed", tone: "safe" },
  warn: { label: "Warns", tone: "warning" },
  block: { label: "Blocked", tone: "breaking" },
};

/** The status of a check; without one (older API), the old `signed` field: signed (by someone), unsigned, unknown. */
export function statusOf(check: SignatureCheck | null | undefined, signed?: boolean | null): SignatureStatus {
  if (check) return check.status;
  return signed === false ? "unsigned" : "not_checked";
}

export function SignatureBadge({ check, signed }: { check?: SignatureCheck | null; signed?: boolean | null }) {
  const status = statusOf(check, signed);
  // Signed by someone, but no result against the trust policy yet: say only what's known.
  if (!check && signed === true) return <Badge>Signed (not verified)</Badge>;
  const badge = <Badge tone={TONE[status]}>{STATUS_LABEL[status]}</Badge>;
  const why = status === "verified" && check?.signer ? `Verified: ${check.signer.name}` : status === "not_checked" && check?.error ? `Not checked: ${check.error}` : check?.stale ? "Checked against an older trust policy: a re-check is queued" : null;
  return why ? (
    <Tooltip label={why} side="top" wrap>
      <span tabIndex={0} className="inline-flex rounded focus-visible:ring-2 focus-visible:ring-info">
        {badge}
      </span>
    </Tooltip>
  ) : (
    badge
  );
}

const H3 = ({ children }: { children: ReactNode }) => <h3 className="text-[11px] font-medium tracking-wider text-muted uppercase">{children}</h3>;

/** Who signed it, how it was found, and the transparency-log entry. */
export function CheckFacts({ check }: { check: SignatureCheck }) {
  const rows: [string, ReactNode][] = [];
  if (check.signer) rows.push(["Trusted signer", <span key="s" className="font-medium">{check.signer.name}</span>]);
  if (check.keyRef) rows.push(["Key", <span key="k" className="font-mono text-[13px]">{check.keyRef}</span>]);
  if (check.identity) rows.push(["Identity", <span key="i" className="break-all font-mono text-[12px]">{check.identity}</span>]);
  if (check.issuer) rows.push(["Issuer", <span key="o" className="break-all font-mono text-[12px]">{check.issuer}</span>]);
  if (check.rekor)
    rows.push([
      "Rekor entry",
      <span key="r">
        {check.rekor.logIndex !== null ? <span className="font-mono text-[13px]">#{check.rekor.logIndex}</span> : "recorded"}
        {check.rekor.integratedAt && <span className="text-muted"> · <RelativeTime iso={check.rekor.integratedAt} /></span>}
      </span>,
    ]);
  if (check.method) rows.push(["Found as", check.method === "referrers" ? "OCI 1.1 referrer (Sigstore bundle)" : "legacy .sig tag"]);
  if (check.status === "not_checked" && check.error) rows.push(["Why not", <span key="e" className="text-break">{check.error}</span>]);
  rows.push(["Checked", check.checkedAt ? <RelativeTime key="c" iso={check.checkedAt} /> : <span className="text-muted">not yet</span>]);
  return (
    <dl className="grid grid-cols-[7.5rem_minmax(0,1fr)] gap-x-3 gap-y-2 text-sm">
      {rows.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-muted">{k}</dt>
          <dd className="min-w-0 break-words">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

export function Attestations({ check }: { check: SignatureCheck }) {
  if (!check.attestations.length) return <p className="text-sm text-muted">{check.status === "not_checked" ? "Known once it's verified." : "None found (no SBOM or SLSA provenance attestation signed by a trusted signer)."}</p>;
  return (
    <ul className="space-y-1.5 text-sm">
      {check.attestations.map((a) => (
        <li key={a.type} className="flex flex-wrap items-center gap-2">
          <Badge tone={a.verified ? "safe" : "warning"}>{ATTESTATION_LABEL[a.type]}</Badge>
          <span className="text-muted">{a.verified ? "verified" : "present, not signed by a trusted signer"}</span>
          {a.slsaLevel !== null && <span>SLSA Build L{a.slsaLevel}</span>}
          {a.source && <span className="break-all font-mono text-[12px] text-muted">{a.source}</span>}
        </li>
      ))}
    </ul>
  );
}

/** Ask to let one digest through one environment: reason (20+ characters) and an expiry; someone else approves. */
function RequestExceptionButton({ digest, display, environments, onDone }: { digest: string; display: string; environments: string[]; onDone: (m: string) => void }) {
  const [open, setOpen] = useState(false);
  const [env, setEnv] = useState(environments[0] ?? "");
  const [reason, setReason] = useState("");
  const [days, setDays] = useState(14);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const id = useId();
  const short = reason.trim().length < 20;
  const submit = () =>
    start(async () => {
      const r = await requestSignatureException({ digest, environment: env, reason: reason.trim(), days });
      if (r.error) return setError(r.error);
      setOpen(false);
      onDone(r.message ?? "Asked.");
    });
  return (
    <>
      <button type="button" className={SECONDARY_BTN} onClick={() => setOpen(true)} disabled={!environments.length} aria-haspopup="dialog">
        Request exception
      </button>
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        title="Request a signature exception"
        intro={
          <>
            Lets <span className="break-all font-mono text-[12px]">{display}</span> through one environment&apos;s signature requirement until it expires. An Approver, Admin or Owner who isn&apos;t you approves it; it&apos;s audited.
          </>
        }
        footer={
          <>
            {error && (
              <p role="alert" className="mr-auto max-w-xs text-xs text-break">
                {error}
              </p>
            )}
            <button type="button" className={SECONDARY_BTN} onClick={() => setOpen(false)}>
              Cancel
            </button>
            <button type="button" className={PRIMARY_BTN} disabled={pending || short || !env} onClick={submit}>
              {pending ? "Asking…" : "Ask for approval"}
            </button>
          </>
        }
      >
        <div className="space-y-1.5">
          <label htmlFor={`${id}-env`} className="block font-medium">
            Environment
          </label>
          <select id={`${id}-env`} value={env} onChange={(e) => setEnv(e.target.value)} className={inputClass}>
            {environments.map((e) => (
              <option key={e}>{e}</option>
            ))}
          </select>
        </div>
        <div className="space-y-1.5">
          <label htmlFor={`${id}-reason`} className="block font-medium">
            Why
          </label>
          <textarea id={`${id}-reason`} rows={3} maxLength={2000} value={reason} onChange={(e) => setReason(e.target.value)} className={inputClass} placeholder="Why it's safe to run unverified here, and until when" aria-describedby={`${id}-hint`} />
          <p id={`${id}-hint`} className={`text-xs ${short && reason ? "text-warn" : "text-muted"}`}>
            At least 20 characters ({reason.trim().length} so far).
          </p>
        </div>
        <fieldset>
          <legend className="mb-1.5 text-[11px] font-medium tracking-wider text-muted uppercase">Expires after</legend>
          <div role="radiogroup" className="flex flex-wrap gap-1.5">
            {[7, 14, 30, 90].map((d) => (
              <label key={d} className="inline-flex min-h-9 cursor-pointer items-center rounded-md border border-line-strong bg-panel px-3 text-sm text-fg-2 hover:bg-hover has-[:checked]:border-info has-[:checked]:bg-info/10 has-[:checked]:text-fg has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-info">
                <input type="radio" name={`${id}-days`} className="sr-only" checked={days === d} onChange={() => setDays(d)} />
                {d} days
              </label>
            ))}
          </div>
        </fieldset>
      </Dialog>
    </>
  );
}

/**
 * The image panel's signature section: the result (from the list row), then per environment what the policy
 * says, loaded from the API (signatures.image), with Re-check now and Request exception.
 */
export function ImageSignatureSection({ digest, check }: { digest: string | null; check: SignatureCheck | null }) {
  const [data, setData] = useState<ImageSignature | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const router = useRouter();
  useEffect(() => {
    if (!digest) return;
    let live = true;
    loadImageSignature(digest).then((r) => {
      if (!live) return;
      if (r.data) setData(r.data);
      else setError(r.error);
    });
    return () => {
      live = false;
    };
  }, [digest]);
  const current = data?.check ?? check;
  const recheck = () =>
    start(async () => {
      if (!digest) return;
      setMessage(null);
      const r = await recheckImage(digest);
      if (r.data) {
        setData(r.data);
        setMessage("Checked again.");
        router.refresh();
      } else setError(r.error);
    });
  const blockedEnvs = data?.environments.filter((e) => e.decision !== "pass" && !e.exception).map((e) => e.environment) ?? [];
  return (
    <section className="space-y-3" aria-label="Signature">
      <div className="flex flex-wrap items-center gap-2">
        <H3>Signature</H3>
        <SignatureBadge check={current} />
        {current?.stale && <Badge>re-check pending</Badge>}
      </div>
      {!digest ? (
        <p className="text-sm text-muted">No digest reported yet: signatures are verified per digest.</p>
      ) : current ? (
        <CheckFacts check={current} />
      ) : (
        <p className="text-sm text-muted">Not verified yet: the signature-verify job checks running images against the trust policy.</p>
      )}
      {current && (
        <div className="space-y-1.5">
          <H3>Attestations</H3>
          <Attestations check={current} />
        </div>
      )}
      {data && data.environments.length > 0 && (
        <div className="space-y-1.5">
          <H3>Trust policy</H3>
          <ul className="space-y-1 text-sm">
            {data.environments.map((e) => (
              <li key={e.environment} className="flex flex-wrap items-center gap-2">
                <span className="font-mono text-[13px]">{e.environment}</span>
                <span className="text-muted">{MODE_LABEL[e.mode]}</span>
                <Badge tone={DECISION[e.decision].tone}>{DECISION[e.decision].label}</Badge>
                {e.exception && <Badge tone="info">{e.exception.status === "pending_approval" ? "exception waiting for approval" : `exception until ${e.exception.expiresAt.slice(0, 10)}`}</Badge>}
                {e.decision !== "pass" && <span className="text-xs text-muted">{e.reason}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}
      {error && (
        <p role="alert" className="text-xs text-break">
          {error}
        </p>
      )}
      {message && <p className="text-xs text-safe">{message}</p>}
      {digest && (
        <div className="flex flex-wrap gap-2">
          <button type="button" className={SECONDARY_BTN} onClick={recheck} disabled={pending}>
            {pending ? "Checking…" : "Re-check now"}
          </button>
          {data && blockedEnvs.length > 0 && <RequestExceptionButton digest={digest} display={data.display} environments={blockedEnvs} onDone={setMessage} />}
        </div>
      )}
    </section>
  );
}

/** A rollout plan's signature section: each image (and OCI chart) with its result, each wave's verdict, and Re-check signatures. */
export function PlanSignaturesSection({ section, rolloutRef }: { section: PlanSignatures | null; rolloutRef?: string }) {
  const [s, setS] = useState(section);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const router = useRouter();
  if (!s || (!s.items.length && !rolloutRef)) return null;
  const recheck = () =>
    start(async () => {
      if (!rolloutRef) return;
      setError(null);
      const r = await recheckRollout(rolloutRef);
      if (r.data) {
        setS(r.data);
        router.refresh();
      } else setError(r.error);
    });
  const blocked = s.waves.filter((w) => w.decision === "block");
  const warned = s.waves.filter((w) => w.decision === "warn");
  return (
    <section className="space-y-3 rounded-lg border border-line bg-panel p-4" aria-label="Signatures">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="font-semibold">Signatures</h2>
        {blocked.length ? <Badge tone="breaking">{plural(blocked.length, "wave")} blocked</Badge> : warned.length ? <Badge tone="warning">warns in {plural(warned.length, "wave")}</Badge> : s.items.length ? <Badge tone="safe">meets the trust policy</Badge> : null}
        {s.checkedAt && (
          <span className="text-xs text-muted">
            judged <RelativeTime iso={s.checkedAt} />
          </span>
        )}
        <span className="flex-1" />
        {rolloutRef && (
          <button type="button" className={SECONDARY_BTN} onClick={recheck} disabled={pending}>
            {pending ? "Checking…" : "Re-check signatures"}
          </button>
        )}
      </div>
      {error && (
        <p role="alert" className="text-xs text-break">
          {error}
        </p>
      )}
      {s.items.length === 0 ? (
        <p className="text-sm text-muted">This version lists no images yet (they&apos;re resolved when it&apos;s scanned).</p>
      ) : (
        <ul className="divide-y divide-line text-sm">
          {s.items.map((i) => (
            <li key={`${i.subject}:${i.ref}`} className="flex flex-wrap items-center gap-2 py-1.5">
              <SignatureBadge check={i.check} />
              {i.subject === "chart" && <Badge tone="info">OCI chart</Badge>}
              <span className="break-all font-mono text-[12px]">{i.ref}</span>
              {i.check.signer && <span className="text-xs text-muted">· {i.check.signer.name}</span>}
              {!i.digest && <span className="text-xs text-warn">no digest</span>}
            </li>
          ))}
        </ul>
      )}
      {s.waves.some((w) => w.decision !== "pass" || w.excepted.length) && (
        <ul className="space-y-1.5 text-sm">
          {s.waves
            .filter((w) => w.decision !== "pass" || w.excepted.length)
            .map((w) => (
              <li key={`${w.n}:${w.environment}`} className="rounded-md border border-line px-3 py-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">Wave {w.n}</span>
                  <span className="font-mono text-[13px] text-muted">{w.environment ?? "no environment"}</span>
                  <Badge tone={DECISION[w.decision].tone}>{DECISION[w.decision].label}</Badge>
                  <span className="text-xs text-muted">
                    images {MODE_LABEL[w.mode.images]} · charts {MODE_LABEL[w.mode.charts]} · attestations {MODE_LABEL[w.mode.attestations]}
                  </span>
                </div>
                {[...w.blocking, ...w.warnings].map((m) => (
                  <p key={m} className={`mt-1 text-xs ${w.blocking.includes(m) ? "text-break" : "text-warn"}`}>
                    {m}
                  </p>
                ))}
                {w.excepted.length > 0 && <p className="mt-1 text-xs text-muted">{plural(w.excepted.length, "digest")} let through by a signature exception</p>}
              </li>
            ))}
        </ul>
      )}
      <p className="text-xs text-muted">The same gate for every driver: a blocked wave opens no GitOps PR and queues no signed command. Helm and Managed commands carry the expected results for agents that re-verify.</p>
    </section>
  );
}

/** A signature exception's actions in the shared Exceptions list: approve (someone other than the requester) or revoke. */
export function SignatureExceptionActions({ id, status, label }: { id: string; status: string; label: string }) {
  const { ask, askText, dialog } = useConfirm();
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const router = useRouter();
  if (status === "revoked" || status === "expired") return null;
  const approve = async () => {
    if (!(await ask({ title: "Approve this signature exception?", body: `${label} runs unverified there until it expires. Recorded with your name in the audit log.`, confirmLabel: "Approve", danger: false }))) return;
    start(async () => {
      const r = await approveSignatureException(id);
      if (r.error) setError(r.error);
      else router.refresh();
    });
  };
  const revoke = async () => {
    const note = await askText({ title: "Revoke this signature exception?", body: "The requirement applies again at the next plan or wave.", label: "Why", placeholder: "Signed build available", confirmLabel: "Revoke", danger: true });
    if (!note || note.trim().length < 3) return;
    start(async () => {
      const r = await revokeSignatureException(id, note.trim());
      if (r.error) setError(r.error);
      else router.refresh();
    });
  };
  return (
    <div className="mt-1.5 flex flex-wrap gap-1.5">
      {status === "pending_approval" && (
        <button type="button" className="rounded-md border border-line-strong bg-panel px-2 py-1 text-xs hover:bg-hover disabled:opacity-50" onClick={approve} disabled={pending}>
          Approve
        </button>
      )}
      <button type="button" className="rounded-md border border-break/50 bg-break/10 px-2 py-1 text-xs text-break hover:bg-break/20 disabled:opacity-50" onClick={revoke} disabled={pending}>
        Revoke
      </button>
      {error && (
        <p role="alert" className="w-full text-xs text-break">
          {error}
        </p>
      )}
      {dialog}
    </div>
  );
}
