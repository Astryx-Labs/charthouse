import type { ReactNode } from "react";

/**
 * Read-only YAML with line numbers and light highlighting (keys, strings,
 * numbers/booleans, comments). Enough for viewing; the chart editor will use
 * Monaco.
 */
export function YamlView({ source, maxHeight = "36rem" }: { source: string; maxHeight?: string }) {
  const lines = source.replace(/\n$/, "").split("\n");
  return (
    <div className="overflow-auto rounded-md bg-ink font-mono text-xs leading-6" style={{ maxHeight }}>
      <table className="border-collapse">
        <tbody>
          {lines.map((line, i) => (
            <tr key={i}>
              <td className="select-none pr-4 pl-3 text-right align-top text-muted/70">{i + 1}</td>
              <td className="whitespace-pre pr-4 text-fg-2">{highlight(line)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function highlight(line: string): ReactNode {
  const commentAt = findComment(line);
  const code = commentAt >= 0 ? line.slice(0, commentAt) : line;
  const comment = commentAt >= 0 ? line.slice(commentAt) : "";
  const m = /^(\s*(?:-\s+)?)([^\s:#][^:#]*?)(:)(\s|$)(.*)$/.exec(code);
  let body: ReactNode = code;
  if (m) {
    const [, indent, key, colon, space, rest] = m;
    body = (
      <>
        {indent}
        <span className="tok-key">{key}</span>
        {colon}
        {space}
        {value(rest ?? "")}
      </>
    );
  } else if (/^\s*-\s+/.test(code)) {
    const [, dash, rest] = /^(\s*-\s+)(.*)$/.exec(code)!;
    body = (
      <>
        {dash}
        {value(rest ?? "")}
      </>
    );
  }
  return (
    <>
      {body}
      {comment && <span className="tok-com">{comment}</span>}
    </>
  );
}

function value(v: string): ReactNode {
  const t = v.trim();
  if (!t) return v;
  if (/^(true|false|null|~|-?\d+(\.\d+)?)$/.test(t)) return <span className="tok-num">{v}</span>;
  if (/^[|>{[]/.test(t)) return v;
  return <span className="tok-str">{v}</span>;
}

/** Index of a `#` that starts a comment (not inside quotes), or -1. */
function findComment(line: string): number {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#" && (i === 0 || /\s/.test(line[i - 1]!))) {
      return i;
    }
  }
  return -1;
}
