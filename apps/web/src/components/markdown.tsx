import Link from "next/link";
import type { ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";

import { CopyButton } from "./copy-button";

/**
 * Handbook Markdown, rendered on the server. react-markdown never renders raw
 * HTML from the source (it's dropped) and its default URL transform removes
 * unsafe protocols, so the output is safe without a separate sanitizer.
 * Styles: .doc-prose in app/(app)/docs/docs.css, on the app's tokens.
 */
type HastNode = { type: string; value?: string; children?: HastNode[] };

const textOf = (node: HastNode | undefined): string => (node ? (node.value ?? (node.children ?? []).map(textOf).join("")) : "");

const plain = (children: ReactNode): string =>
  typeof children === "string" || typeof children === "number"
    ? String(children)
    : Array.isArray(children)
      ? children.map(plain).join("")
      : children && typeof children === "object" && "props" in children
        ? plain((children.props as { children?: ReactNode }).children)
        : "";

export const slugify = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .trim()
    .replace(/\s+/g, "-");

/** `quick-start.md#x` → `/docs/quick-start#x`; other links unchanged. */
function docHref(href: string): string {
  const m = href.match(/^(?:\.\/)?([a-z0-9][a-z0-9-]*)\.md(#.*)?$/);
  return m ? `/docs/${m[1]}${m[2] ?? ""}` : href;
}

function heading(Tag: "h2" | "h3" | "h4") {
  return function Heading({ children }: { children?: ReactNode }) {
    const id = slugify(plain(children));
    return (
      <Tag id={id} className="group scroll-mt-6">
        {children}
        <a href={`#${id}`} aria-label="Link to this section" className="ml-2 text-muted no-underline opacity-0 group-hover:opacity-100">
          #
        </a>
      </Tag>
    );
  };
}

const components: Components = {
  h1: heading("h2"),
  h2: heading("h2"),
  h3: heading("h3"),
  h4: heading("h4"),
  a({ href = "", children }) {
    const to = docHref(href);
    if (/^https?:\/\//.test(to)) {
      return (
        <a href={to} target="_blank" rel="noopener noreferrer">
          {children}
        </a>
      );
    }
    // In-app pages go through the router; API-served pages (e.g. /api/reference) need a full load.
    if (to.startsWith("/docs")) return <Link href={to}>{children}</Link>;
    return <a href={to}>{children}</a>;
  },
  pre({ node, children }) {
    const text = textOf(node as HastNode | undefined).replace(/\n$/, "");
    return (
      <div className="doc-code relative">
        <CopyButton text={text} />
        <pre>{children}</pre>
      </div>
    );
  },
  table({ children }) {
    return (
      <div className="doc-table">
        <table>{children}</table>
      </div>
    );
  },
};

export function Markdown({ source }: { source: string }) {
  return (
    <div className="doc-prose">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
        {source}
      </ReactMarkdown>
    </div>
  );
}
