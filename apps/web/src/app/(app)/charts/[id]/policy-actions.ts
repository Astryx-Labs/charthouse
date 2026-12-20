"use server";

import { revalidatePath } from "next/cache";

import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";

export type PolicyState = { error: string | null; ok?: boolean };

const lines = (form: FormData, k: string) =>
  String(form.get(k) ?? "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

/** EOL lines are written `<line> <date>` (or `<line>: <date>`), one per line. */
export async function saveChartPolicy(_prev: PolicyState, form: FormData): Promise<PolicyState> {
  const chartId = String(form.get("chartId") ?? "");
  const skew = String(form.get("maxMinorSkew") ?? "").trim();
  const eol: { line: string; date: string }[] = [];
  for (const l of lines(form, "eol")) {
    const [line = "", date = ""] = l.split(/[\s:=]+/, 2);
    if (!date) return { error: `EOL "${l}": write the version line and a date, like 1.4 2027-06-30` };
    eol.push({ line, date });
  }
  try {
    await api().lifecycle.saveChartPolicy({
      chartId,
      policy: {
        allowed: lines(form, "allowed"),
        blocked: lines(form, "blocked"),
        maxMinorSkew: skew === "" ? null : Number(skew),
        skewEnvironments: String(form.get("skewEnvironments") ?? "")
          .split(/[\s,]+/)
          .filter(Boolean),
        eol,
      },
    });
  } catch (err) {
    return { error: errorMessage(err) };
  }
  revalidatePath(`/charts/${chartId}`);
  revalidatePath("/");
  return { error: null, ok: true };
}
