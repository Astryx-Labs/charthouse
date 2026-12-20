/**
 * Where a "?next=" parameter may send someone after sign-in: a path on this
 * site only, never another site. Browsers are lenient with URLs (they drop
 * tabs and newlines, read `\` as `/`, treat `//host` as another host), so the
 * value is parsed the way a browser would and must stay on the same origin.
 * Returns path + query + hash, or "/" when the value isn't safe.
 */
const BASE = "https://charthouse.invalid";

export function safeNextPath(next: string | null | undefined): string {
  if (typeof next !== "string" || next.length === 0 || next.length > 2048) return "/";
  // Control characters (tab, CR, LF, NUL…) and backslashes: browsers strip or rewrite them, so "/\t/evil.com"
  // or "/\\evil.com" would become "//evil.com". Nothing legitimate carries them unencoded.
  if (/[\u0000-\u001f\u007f\\]/.test(next)) return "/";
  if (!next.startsWith("/") || next.startsWith("//")) return "/";
  let url: URL;
  try {
    url = new URL(next, BASE);
  } catch {
    return "/";
  }
  if (url.origin !== BASE) return "/";
  // Dot segments can collapse into a leading "//" ("/.//evil.com" → "//evil.com"): that would be another host.
  if (url.pathname.startsWith("//")) return "/";
  return `${url.pathname}${url.search}${url.hash}`;
}
