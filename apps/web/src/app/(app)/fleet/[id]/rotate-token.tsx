"use client";

import { useActionState } from "react";

import { ConfirmSubmit } from "@/components/confirm-dialog";

import { rotateToken, type TokenState } from "../actions";
import { AgentInstall } from "../agent-install";

export function RotateToken({ id, name, hubUrl, direct }: { id: string; name: string; hubUrl: string; direct?: { publicKey: string; clusterId: string } }) {
  const [state, action, pending] = useActionState<TokenState, FormData>(rotateToken, { status: "idle" });
  if (state.status === "done") return <AgentInstall name={name} token={state.agentToken} hubUrl={hubUrl} direct={direct} />;
  return (
    <form action={action} className="space-y-2">
      <input type="hidden" name="id" value={id} />
      <p className="text-muted">Lost the token, or the agent&apos;s Secret was exposed? Issue a new one; the old token stops working.</p>
      {state.status === "error" && <p className="text-sm text-break">{state.message}</p>}
      <ConfirmSubmit
        disabled={pending}
        confirm={{ body: `Issue a new agent token for ${name}? The current one stops working right away.`, confirmLabel: "Rotate token" }}
        className="inline-flex min-h-10 items-center rounded-md border border-line-strong px-3.5 font-medium hover:bg-hover disabled:opacity-60"
      >
        {pending ? "Issuing…" : "Rotate agent token"}
      </ConfirmSubmit>
    </form>
  );
}
