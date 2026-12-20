/**
 * The SMTP transport (nodemailer, which runs under Bun) behind email
 * notifications and invitation emails, configured from the environment only:
 *
 *   SMTP_URL=smtp://user:pass@mail.example.com:587     STARTTLS (required)
 *   SMTP_URL=smtps://user:pass@mail.example.com:465    implicit TLS
 *   or SMTP_HOST, SMTP_PORT (587), SMTP_USER, SMTP_PASSWORD_FILE (a mounted secret)
 *   SMTP_FROM="Charthouse <charthouse@example.com>"     required with either
 *   SMTP_TLS=tls|starttls|none                           override; `none` only without
 *                                                        credentials or to localhost
 *
 * The password (from the URL or the file, re-read on every send so a rotated
 * secret needs no restart) is never stored, logged or returned: Settings only
 * shows the From address and the host. The host is the operator's choice, not
 * a user's, so it isn't behind the user-URL SSRF guard.
 */
import { readFile } from "node:fs/promises";

import type { Mailer, MailMessage } from "@charthouse/domain";
import nodemailer from "nodemailer";

export type SmtpTls = "tls" | "starttls" | "none";

export type SmtpConfig = {
  host: string;
  port: number;
  tls: SmtpTls;
  user: string | null;
  /** The password, read when a message is sent; null without authentication. */
  password: () => Promise<string | null>;
  from: string;
};

export type SmtpEnv = {
  SMTP_URL?: string;
  SMTP_HOST?: string;
  SMTP_PORT?: number;
  SMTP_USER?: string;
  SMTP_PASSWORD_FILE?: string;
  SMTP_TLS?: SmtpTls;
  SMTP_FROM?: string;
};

const LOCAL = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

async function readPasswordFile(path: string): Promise<string | null> {
  try {
    return (await readFile(path, "utf8")).trim() || null;
  } catch {
    throw new Error("the SMTP password file isn't readable");
  }
}

/** The SMTP settings from the environment, or null when SMTP isn't configured. Throws on a contradictory setup. */
export function smtpConfigFromEnv(env: SmtpEnv): SmtpConfig | null {
  if (!env.SMTP_URL && !env.SMTP_HOST) return null;
  if (!env.SMTP_FROM) throw new Error("SMTP_FROM is required when SMTP is configured");
  let host: string;
  let port: number;
  let tls: SmtpTls;
  let user: string | null;
  let urlPassword: string | null = null;
  if (env.SMTP_URL) {
    const u = new URL(env.SMTP_URL);
    if (u.protocol !== "smtp:" && u.protocol !== "smtps:") throw new Error("SMTP_URL must start with smtp:// or smtps://");
    host = u.hostname;
    port = u.port ? Number(u.port) : u.protocol === "smtps:" ? 465 : 587;
    tls = env.SMTP_TLS ?? (u.protocol === "smtps:" ? "tls" : "starttls");
    user = u.username ? decodeURIComponent(u.username) : (env.SMTP_USER ?? null);
    urlPassword = u.password ? decodeURIComponent(u.password) : null;
  } else {
    host = env.SMTP_HOST!;
    port = env.SMTP_PORT ?? 587;
    tls = env.SMTP_TLS ?? (port === 465 ? "tls" : "starttls");
    user = env.SMTP_USER ?? null;
  }
  if (!host) throw new Error("SMTP host is empty");
  const file = env.SMTP_PASSWORD_FILE;
  if (tls === "none" && (user || urlPassword || file) && !LOCAL.has(host)) throw new Error("SMTP_TLS=none would send the SMTP password in the clear; use TLS or STARTTLS");
  const password = file ? () => readPasswordFile(file) : async () => urlPassword;
  return { host, port, tls, user, password, from: env.SMTP_FROM };
}

/** The nodemailer options for a config and a password (exported for tests; contains the password, never log it). */
export function transportOptions(cfg: SmtpConfig, password: string | null) {
  return {
    host: cfg.host,
    port: cfg.port,
    secure: cfg.tls === "tls",
    requireTLS: cfg.tls === "starttls",
    ignoreTLS: cfg.tls === "none",
    auth: cfg.user ? { user: cfg.user, pass: password ?? "" } : undefined,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
    // Nothing about the conversation goes to the logs (it would include AUTH).
    logger: false,
    debug: false,
  };
}

type Transport = { sendMail(m: { from: string; to: string[]; subject: string; text: string; html: string }): Promise<unknown>; close?: () => void };

/** A Mailer over SMTP. A fresh connection per message: notifications are few, and the password may have rotated. */
export function smtpMailer(cfg: SmtpConfig, opts: { createTransport?: (options: ReturnType<typeof transportOptions>) => Transport } = {}): Mailer {
  const create = opts.createTransport ?? ((o) => nodemailer.createTransport(o) as unknown as Transport);
  return {
    from: cfg.from,
    host: cfg.host,
    async send(m: MailMessage) {
      const password = await cfg.password();
      const transport = create(transportOptions(cfg, password));
      try {
        await transport.sendMail({ from: cfg.from, to: m.to, subject: m.subject, text: m.text, html: m.html });
      } catch (err) {
        // nodemailer's messages carry the server's reply (e.g. "Invalid login: 535 ..."); scrub the password anyway.
        const message = (err as Error).message;
        throw new Error((password ? message.replaceAll(password, "***") : message).slice(0, 300));
      } finally {
        transport.close?.();
      }
    },
  };
}
