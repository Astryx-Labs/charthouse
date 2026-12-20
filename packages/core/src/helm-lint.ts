/**
 * `helm lint` output → structured messages. Pure; the sandboxed renderer runs helm and calls this.
 *
 *   ==> Linting chart.tgz
 *   [INFO] Chart.yaml: icon is recommended
 *   [ERROR] templates/: values don't meet the specifications of the schema(s) in the following chart(s):
 *   demo:
 *   - at '/replicas': got string, want integer
 *
 *   Error: 1 chart(s) linted, 1 chart(s) failed
 *
 * A message runs from its `[LEVEL]` line to the next one (helm wraps schema and template errors over
 * several lines). The summary and the `==>` header aren't messages. helm 4 also logs some findings to
 * stderr instead (`level=WARN msg="missing required value" message="…"`: lint is lenient about `required`);
 * those become warnings.
 */
export type HelmLintSeverity = "error" | "warning" | "info";
export type HelmLintMessage = { severity: HelmLintSeverity; path: string; message: string };

const LEVEL = /^\[(ERROR|WARNING|INFO)\]\s+(.*)$/;
const NOISE = /^(==> Linting |Error: \d+ chart\(s\) linted|\d+ chart\(s\) linted)/;
const MAX_MESSAGES = 200;
const MAX_MESSAGE_CHARS = 2000;

const STDERR_WARN = /level=WARN\s+msg="((?:[^"\\]|\\.)*)"(?:\s+message="((?:[^"\\]|\\.)*)")?/;

export function parseHelmLint(output: string, stderr = ""): HelmLintMessage[] {
  const out: HelmLintMessage[] = [];
  let cur: { severity: HelmLintSeverity; path: string; lines: string[] } | null = null;
  const flush = () => {
    if (!cur) return;
    const message = cur.lines.join("\n").trim().slice(0, MAX_MESSAGE_CHARS);
    if (out.length < MAX_MESSAGES) out.push({ severity: cur.severity, path: cur.path, message });
    cur = null;
  };
  for (const raw of output.replace(/\r/g, "").split("\n")) {
    const line = raw.trimEnd();
    const m = LEVEL.exec(line);
    if (m) {
      flush();
      const rest = m[2]!;
      // "path: message"; a path has no spaces (Chart.yaml, templates/, templates/x.yaml).
      const p = /^([^\s:]+):\s*(.*)$/.exec(rest);
      cur = { severity: m[1]!.toLowerCase() as HelmLintSeverity, path: p ? p[1]! : "", lines: [p ? p[2]! : rest] };
      continue;
    }
    if (NOISE.test(line)) {
      flush();
      continue;
    }
    if (cur && line.trim()) cur.lines.push(line);
  }
  flush();
  for (const line of stderr.split("\n")) {
    const w = STDERR_WARN.exec(line);
    if (w && out.length < MAX_MESSAGES) out.push({ severity: "warning", path: "templates/", message: (w[2] ? `${w[1]}: ${w[2]}` : w[1]!).replaceAll('\\"', '"').slice(0, MAX_MESSAGE_CHARS) });
  }
  return out;
}
