"use client";

import type { ValuesLayer } from "@charthouse/contracts";
import type { Values } from "@charthouse/core/values";
import { useActionState, useEffect, useRef, useState } from "react";

import { ConfirmSubmit } from "@/components/confirm-dialog";
import { inputClass } from "@/components/ui";

import type { Problem } from "@/lib/values-lint";

import { LayerValuesEditor, ProblemList } from "./layer-editor";
import { deleteLayer, saveLayer, type LayerState } from "./values-actions";

const KIND_LABEL = { environment: "Environment", label: "Label group", cluster: "Cluster" } as const;

export function LayerEditor({ chartId, layer, canEdit, defaults, schemaJson }: { chartId: string; layer: ValuesLayer; canEdit: boolean; defaults: Values; schemaJson: string | null }) {
  const [state, action, pending] = useActionState<LayerState, FormData>(saveLayer, { status: "idle", error: null });
  const [delState, delAction, deleting] = useActionState<LayerState, FormData>(deleteLayer, { status: "idle", error: null });
  const [text, setText] = useState(layer.valuesYaml);
  const [saved, setSaved] = useState(layer.valuesYaml);
  const [problems, setProblems] = useState<Problem[]>([]);
  const formRef = useRef<HTMLFormElement>(null);
  const submitted = useRef<string | null>(null);
  const dirty = text !== saved;
  const errors = problems.filter((p) => p.severity === "error").length;
  const warnings = problems.length - errors;

  // The baseline becomes exactly what was submitted, once the server accepts it.
  useEffect(() => {
    if (state.status === "saved" && !state.error && submitted.current !== null) setSaved(submitted.current);
  }, [state]);

  return (
    <div className="overflow-hidden rounded-md border border-line">
      <div className="flex flex-wrap items-center justify-between gap-2 bg-panel-2 px-3 py-2">
        <span className="font-medium">{layer.label}</span>
        <span className="text-xs text-muted">
          {layer.updatedBy ? `${layer.updatedBy} · ` : ""}
          {layer.updatedAt.slice(0, 10)}
        </span>
      </div>
      <form
        ref={formRef}
        action={action}
        onSubmit={(e) => {
          if (errors) e.preventDefault();
          else submitted.current = text;
        }}
      >
        <input type="hidden" name="chartId" value={chartId} />
        <input type="hidden" name="kind" value={layer.scope.kind} />
        <input type="hidden" name="value" value={layer.scope.value} />
        <input type="hidden" name="valuesYaml" value={text} />
        <LayerValuesEditor
          id={layer.id}
          value={text}
          onChange={setText}
          onSave={() => canEdit && !errors && formRef.current?.requestSubmit()}
          defaults={defaults}
          schemaJson={schemaJson}
          readOnly={!canEdit}
          onProblems={setProblems}
        />
        <ProblemList problems={problems} />
        {canEdit && (
          <div className="flex flex-wrap items-center gap-3 border-t border-line px-3 py-2">
            <button
              type="submit"
              disabled={pending || !!errors || !dirty}
              className="rounded-md bg-accent px-3 py-1 text-sm font-medium text-on-accent hover:bg-accent/90 disabled:opacity-50"
            >
              {pending ? "Saving…" : "Save"}
            </button>
            <span className="text-xs text-muted">⌘S</span>
            {errors > 0 && <span className="text-xs text-break">{errors} {errors === 1 ? "error" : "errors"}</span>}
            {warnings > 0 && <span className="text-xs text-warn">{warnings} {warnings === 1 ? "warning" : "warnings"}</span>}
            {dirty && !errors && <span className="text-xs text-warn">unsaved</span>}
            {!dirty && state.status === "saved" && !state.error && <span className="text-xs text-safe">saved</span>}
            {state.error && <span className="text-xs text-break">{state.error}</span>}
            <span className="flex-1" />
            <ConfirmSubmit
              formAction={delAction}
              formNoValidate
              disabled={deleting}
              confirm={{ body: `Delete the ${layer.label} layer?`, confirmLabel: "Delete layer" }}
              className="text-xs text-muted hover:text-break"
            >
              Delete layer
            </ConfirmSubmit>
            <input type="hidden" name="id" value={layer.id} />
            {delState.error && <span className="text-xs text-break">{delState.error}</span>}
          </div>
        )}
      </form>
    </div>
  );
}

export function AddLayer({ chartId, clusters, environments }: { chartId: string; clusters: { id: string; name: string }[]; environments: string[] }) {
  const [state, action, pending] = useActionState<LayerState, FormData>(saveLayer, { status: "idle", error: null });
  const [kind, setKind] = useState<"environment" | "label" | "cluster">("environment");
  return (
    <form action={action} className="space-y-2 rounded-md border border-dashed border-line-strong p-3">
      <input type="hidden" name="chartId" value={chartId} />
      <input type="hidden" name="valuesYaml" value="" />
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">Add a layer for</span>
        <select name="kind" value={kind} onChange={(e) => setKind(e.target.value as typeof kind)} aria-label="Layer scope" className={`${inputClass.replace("w-full", "w-auto")} py-1`}>
          {(Object.keys(KIND_LABEL) as (keyof typeof KIND_LABEL)[]).map((k) => (
            <option key={k} value={k}>
              {KIND_LABEL[k]}
            </option>
          ))}
        </select>
        {kind === "cluster" ? (
          <select name="value" aria-label="Cluster" className={`${inputClass.replace("w-full", "w-auto")} py-1`} defaultValue="">
            <option value="" disabled>
              pick a cluster
            </option>
            {clusters.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        ) : (
          <>
            <input
              name="value"
              list={kind === "environment" ? "known-environments" : undefined}
              placeholder={kind === "environment" ? "prod" : "tier=edge"}
              aria-label={kind === "environment" ? "Environment" : "Label (key=value)"}
              className={`${inputClass.replace("w-full", "w-48")} py-1 font-mono`}
            />
            <datalist id="known-environments">
              {environments.map((e) => (
                <option key={e} value={e} />
              ))}
            </datalist>
          </>
        )}
        <button type="submit" disabled={pending} className="rounded-md border border-line-strong px-3 py-1 font-medium hover:bg-hover disabled:opacity-60">
          {pending ? "Adding…" : "Add"}
        </button>
      </div>
      {state.error && <p className="text-xs text-break">{state.error}</p>}
      <p className="text-xs text-muted">Precedence, low to high: chart defaults → environment → label groups (by key) → cluster. Lists replace; null removes a key.</p>
    </form>
  );
}
