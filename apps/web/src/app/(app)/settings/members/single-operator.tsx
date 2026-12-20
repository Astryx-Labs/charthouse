"use client";

import type { SingleOperator } from "@charthouse/contracts";
import { useActionState } from "react";

import { ConfirmSubmit } from "@/components/confirm-dialog";

import { setSingleOperator, type MemberActionState } from "./actions";

const BTN = "inline-flex min-h-10 items-center rounded-md px-3.5 font-medium disabled:opacity-50";

/**
 * Single-operator mode (Settings → Members): a one-person organization's owner may approve their own helm/managed
 * plans, each time with their password and the cluster names. Off by default; the owner turns it on only while
 * they're the only member; an invitation or a new member turns it off.
 */
export function SingleOperatorPanel({ mode, isOwner }: { mode: SingleOperator; isOwner: boolean }) {
  const [state, action, pending] = useActionState<MemberActionState, FormData>(setSingleOperator, { error: null });
  return (
    <form action={action} className="space-y-2.5">
      <p className="text-fg-2">
        Helm and managed clusters have no Git review behind them, so a second person approves every plan for them. In a one-person organization nobody else can: single-operator mode lets the owner approve their own direct-driver plans,
        re-entering their password and typing the cluster names each time.
      </p>
      {mode.enabled ? (
        <p role="status" className="rounded-md border border-break/40 bg-break/10 px-3 py-2 text-break">
          On{mode.by ? ` (turned on by ${mode.by})` : ""}. Every direct-driver plan shows a warning while it&apos;s on. It turns off by itself when you invite someone.
        </p>
      ) : (
        <p className="text-muted">Off.{mode.offReason ? ` Turned off by Charthouse: ${mode.offReason}. Direct-driver plans need a second approver again.` : ""}</p>
      )}
      {isOwner && (
        <>
          <input type="hidden" name="enabled" value={mode.enabled ? "off" : "on"} />
          {mode.enabled ? (
            <ConfirmSubmit
              disabled={pending}
              confirm={{ body: "Turn off single-operator mode? Direct-driver plans you draft then need another member's approval.", confirmLabel: "Turn off", danger: false }}
              className={`${BTN} border border-line-strong hover:bg-hover`}
            >
              Turn off
            </ConfirmSubmit>
          ) : (
            <ConfirmSubmit
              disabled={pending || !mode.canEnable}
              confirm={{
                title: "Turn on single-operator mode?",
                body: "You'll be able to approve your own plans for helm and managed clusters, so nobody else reviews what Charthouse runs there. Each approval needs your password and the cluster names, and is recorded in the audit log as a single-operator approval. Inviting someone turns it off.",
                confirmLabel: "Turn on",
                danger: true,
              }}
              className={`${BTN} border border-break/50 text-break hover:bg-break/10`}
            >
              Turn on single-operator mode
            </ConfirmSubmit>
          )}
          {!mode.enabled && mode.problem && <p className="text-xs text-muted">{mode.problem}</p>}
        </>
      )}
      {!isOwner && <p className="text-xs text-muted">Only the organization&apos;s owner can change it.</p>}
      {pending && <p className="text-xs text-muted">Saving…</p>}
      {state.error && <p className="text-sm text-break">{state.error}</p>}
    </form>
  );
}
