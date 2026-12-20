/**
 * Email: the message shapes Charthouse sends (notifications and invitations)
 * and the transport they go through.
 *
 * The transport (`Mailer`) is built by the API from its environment (SMTP_URL,
 * or SMTP_HOST/PORT/USER/PASSWORD_FILE, and SMTP_FROM: apps/api/src/mailer.ts).
 * SMTP credentials come from env or a mounted file only, never the database,
 * and never appear in messages, errors or logs. The SMTP server is chosen by
 * the operator, not by users, so it isn't subject to the user-URL SSRF guard
 * (safe-fetch.ts); what users choose is only who receives the messages.
 *
 * Messages carry what Charthouse already shows in its UI (titles, links,
 * facts): never credentials, release values or file contents. The only
 * sensitive thing an email ever carries is an invitation's single-use link.
 */

export type MailMessage = { to: string[]; subject: string; text: string; html: string };

export type Mailer = {
  /** The From address, shown in Settings. */
  from: string;
  /** The SMTP server's host, shown in Settings (no user, no password). */
  host: string;
  send(message: MailMessage): Promise<void>;
};

/** What Settings shows about SMTP: configured or not, and where mail comes from. Never credentials. */
export type MailStatus = { configured: boolean; from: string | null; host: string | null };

export const mailStatus = (mailer: Mailer | null | undefined): MailStatus => (mailer ? { configured: true, from: mailer.from, host: mailer.host } : { configured: false, from: null, host: null });

/** Recipients per email channel. */
export const MAX_RECIPIENTS = 20;

// A pragmatic address check (no display names, no comments, no quoted local parts, no CR/LF).
const ADDRESS = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

export const isEmailAddress = (s: string): boolean => s.length <= 254 && ADDRESS.test(s);

/** Lower-cased, trimmed, unique; throws with the first bad address. */
export function normalizeRecipients(list: string[]): string[] {
  const out = [...new Set(list.map((s) => s.trim().toLowerCase()).filter(Boolean))];
  const bad = out.find((s) => !isEmailAddress(s));
  if (bad) throw new Error(`${bad} isn't an email address`);
  return out;
}

/** Subjects are one line: no CR/LF (header injection), and not absurdly long. */
export const subjectLine = (s: string): string => s.replace(/[\r\n]+/g, " ").trim().slice(0, 200);

export const escapeHtml = (s: string): string => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");

/** A small, plain HTML layout: a heading, paragraphs, an optional facts table and one button-ish link. */
export function htmlLayout(opts: { heading: string; paragraphs: string[]; facts?: { label: string; value: string }[]; link?: { href: string; label: string } | null; footer: string }): string {
  const p = opts.paragraphs.map((x) => `<p style="margin:0 0 12px">${escapeHtml(x)}</p>`).join("");
  const facts = opts.facts?.length
    ? `<table style="border-collapse:collapse;margin:0 0 16px">${opts.facts.map((f) => `<tr><td style="padding:2px 12px 2px 0;color:#666">${escapeHtml(f.label)}</td><td style="padding:2px 0">${escapeHtml(f.value)}</td></tr>`).join("")}</table>`
    : "";
  const link = opts.link ? `<p style="margin:0 0 16px"><a href="${escapeHtml(opts.link.href)}" style="color:#8a6a1f;font-weight:600">${escapeHtml(opts.link.label)}</a></p>` : "";
  return `<!doctype html><html><body style="font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;font-size:14px;line-height:1.5;color:#1d1d1f;margin:0;padding:24px"><div style="max-width:560px"><h1 style="font-size:17px;margin:0 0 12px">${escapeHtml(opts.heading)}</h1>${p}${facts}${link}<p style="margin:24px 0 0;color:#888;font-size:12px">${escapeHtml(opts.footer)}</p></div></body></html>`;
}

/** The invitation email: who invited whom to what, and the single-use link. Nothing else. */
export function invitationMessage(i: { email: string; organization: string; inviter: string; role: string; url: string; expiresAt: Date }): MailMessage {
  const expires = i.expiresAt.toISOString().slice(0, 16).replace("T", " ") + " UTC";
  const intro = `${i.inviter} invited you to join ${i.organization} on Charthouse as ${i.role === "admin" ? "an admin" : `a ${i.role}`}.`;
  const how = `Open this link to accept (it works once and expires ${expires}):`;
  return {
    to: [i.email],
    subject: subjectLine(`You're invited to ${i.organization} on Charthouse`),
    text: `${intro}\n\n${how}\n${i.url}\n\nIf you weren't expecting this, ignore this email: nothing happens unless the link is opened.\n`,
    html: htmlLayout({
      heading: `Join ${i.organization} on Charthouse`,
      paragraphs: [intro, `The link works once and expires ${expires}.`],
      link: { href: i.url, label: "Accept the invitation" },
      footer: "If you weren't expecting this, ignore this email: nothing happens unless the link is opened.",
    }),
  };
}

/**
 * A per-key sliding window in memory (per replica, like Better Auth's own
 * limits): at most `max` hits per `windowMs`.
 */
export function slidingWindow(max: number, windowMs: number, clock: () => number = Date.now) {
  const hits = new Map<string, number[]>();
  return {
    /** Records a hit and says whether it was allowed. */
    take(key: string): boolean {
      const now = clock();
      const recent = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
      if (recent.length >= max) {
        hits.set(key, recent);
        return false;
      }
      recent.push(now);
      hits.set(key, recent);
      return true;
    },
  };
}
