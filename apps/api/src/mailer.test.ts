/**
 * The SMTP transport: configuration from env, and nodemailer under Bun against
 * an in-process fake SMTP server on 127.0.0.1 (no real email leaves the test).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadEnv } from "./env";
import { smtpConfigFromEnv, smtpMailer, transportOptions } from "./mailer";

describe("SMTP configuration", () => {
  test("unset: no SMTP", () => {
    expect(smtpConfigFromEnv({})).toBeNull();
  });

  test("SMTP_URL: STARTTLS for smtp://, TLS for smtps://, credentials from the URL", async () => {
    const a = smtpConfigFromEnv({ SMTP_URL: "smtp://bot%40corp:p%40ss@mail.example.com", SMTP_FROM: "Charthouse <c@example.com>" })!;
    expect(a).toMatchObject({ host: "mail.example.com", port: 587, tls: "starttls", user: "bot@corp", from: "Charthouse <c@example.com>" });
    expect(await a.password()).toBe("p@ss");
    expect(transportOptions(a, "p@ss")).toMatchObject({ secure: false, requireTLS: true, ignoreTLS: false, auth: { user: "bot@corp", pass: "p@ss" }, logger: false });
    const b = smtpConfigFromEnv({ SMTP_URL: "smtps://mail.example.com", SMTP_FROM: "c@example.com" })!;
    expect(b).toMatchObject({ port: 465, tls: "tls", user: null });
    expect(transportOptions(b, null)).toMatchObject({ secure: true, auth: undefined });
  });

  test("host, port and a password file read at send time (rotation needs no restart)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "smtp-"));
    try {
      await writeFile(join(dir, "password"), "first\n");
      const c = smtpConfigFromEnv({ SMTP_HOST: "mail.example.com", SMTP_PORT: 465, SMTP_USER: "bot", SMTP_PASSWORD_FILE: join(dir, "password"), SMTP_FROM: "c@example.com" })!;
      expect(c).toMatchObject({ host: "mail.example.com", port: 465, tls: "tls", user: "bot" });
      expect(await c.password()).toBe("first");
      await writeFile(join(dir, "password"), "second");
      expect(await c.password()).toBe("second");
      const missing = smtpConfigFromEnv({ SMTP_HOST: "mail.example.com", SMTP_USER: "bot", SMTP_PASSWORD_FILE: join(dir, "nope"), SMTP_FROM: "c@example.com" })!;
      await expect(missing.password()).rejects.toThrow("isn't readable");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("no plaintext credentials except to localhost; SMTP_FROM required", () => {
    expect(() => smtpConfigFromEnv({ SMTP_URL: "smtp://u:p@mail.example.com:25", SMTP_TLS: "none", SMTP_FROM: "c@example.com" })).toThrow("in the clear");
    expect(smtpConfigFromEnv({ SMTP_URL: "smtp://mail.example.com:25", SMTP_TLS: "none", SMTP_FROM: "c@example.com" })!.tls).toBe("none");
    expect(smtpConfigFromEnv({ SMTP_URL: "smtp://u:p@localhost:1025", SMTP_TLS: "none", SMTP_FROM: "c@example.com" })!.tls).toBe("none");
    expect(() => smtpConfigFromEnv({ SMTP_HOST: "mail.example.com" })).toThrow("SMTP_FROM");
  });

  test("env validation", () => {
    const base = { DATABASE_URL: "postgres://x", BETTER_AUTH_SECRET: "x".repeat(32) };
    expect(() => loadEnv({ ...base, SMTP_URL: "https://mail.example.com" })).toThrow("smtp://");
    expect(() => loadEnv({ ...base, SMTP_HOST: "mail.example.com" })).toThrow("SMTP_FROM is required");
    expect(() => loadEnv({ ...base, SMTP_HOST: "a", SMTP_URL: "smtp://b", SMTP_FROM: "c@example.com" })).toThrow("not both");
    expect(loadEnv({ ...base, SMTP_URL: "smtp://mail.example.com", SMTP_FROM: "Charthouse <c@example.com>" }).SMTP_FROM).toBe("Charthouse <c@example.com>");
  });
});

/** Just enough SMTP (EHLO, AUTH PLAIN, MAIL, RCPT, DATA, QUIT) to receive one message per connection. */
function fakeSmtpServer(opts: { password: string }) {
  const received: { from: string; to: string[]; data: string; auth: string | null }[] = [];
  const server: Server = createServer((socket: Socket) => {
    let buffer = "";
    let inData = false;
    let current = { from: "", to: [] as string[], data: "", auth: null as string | null };
    const say = (line: string) => socket.write(`${line}\r\n`);
    say("220 fake.smtp.test ESMTP");
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let i: number;
      while ((i = buffer.indexOf("\r\n")) >= 0) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 2);
        if (inData) {
          if (line === ".") {
            inData = false;
            received.push(current);
            current = { from: "", to: [], data: "", auth: current.auth };
            say("250 2.0.0 queued");
          } else current.data += `${line.startsWith("..") ? line.slice(1) : line}\n`;
          continue;
        }
        const cmd = line.slice(0, 4).toUpperCase();
        if (cmd === "EHLO" || cmd === "HELO") socket.write("250-fake.smtp.test\r\n250-AUTH PLAIN\r\n250 8BITMIME\r\n");
        else if (cmd === "AUTH") {
          const [, , b64] = line.split(" ");
          const [, user, pass] = Buffer.from(b64 ?? "", "base64").toString("utf8").split("\u0000");
          if (pass === opts.password) {
            current.auth = user ?? null;
            say("235 2.7.0 Authentication successful");
          } else say("535 5.7.8 Authentication credentials invalid");
        } else if (cmd === "MAIL") {
          current.from = line.match(/<([^>]*)>/)?.[1] ?? "";
          say("250 OK");
        } else if (cmd === "RCPT") {
          current.to.push(line.match(/<([^>]*)>/)?.[1] ?? "");
          say("250 OK");
        } else if (cmd === "DATA") {
          inData = true;
          say("354 End data with <CR><LF>.<CR><LF>");
        } else if (cmd === "QUIT") {
          say("221 Bye");
          socket.end();
        } else if (cmd === "RSET" || cmd === "NOOP") say("250 OK");
        else say("502 not implemented");
      }
    });
  });
  return { server, received };
}

describe("nodemailer under Bun", () => {
  const fake = fakeSmtpServer({ password: "s3cret-pass" });
  let port = 0;
  beforeAll(async () => {
    await new Promise<void>((resolve) => fake.server.listen(0, "127.0.0.1", resolve));
    port = (fake.server.address() as { port: number }).port;
  });
  afterAll(() => fake.server.close());

  test("sends a multipart message with AUTH to a local server", async () => {
    const cfg = smtpConfigFromEnv({ SMTP_URL: `smtp://bot:s3cret-pass@127.0.0.1:${port}`, SMTP_TLS: "none", SMTP_FROM: "Charthouse <charthouse@example.test>" })!;
    const mailer = smtpMailer(cfg);
    await mailer.send({ to: ["ops@example.test", "sre@example.test"], subject: "[Charthouse] Agent on prod-a is offline", text: "plain body", html: "<p>html body</p>" });
    expect(fake.received).toHaveLength(1);
    const m = fake.received[0]!;
    expect(m.auth).toBe("bot");
    expect(m.from).toBe("charthouse@example.test");
    expect(m.to).toEqual(["ops@example.test", "sre@example.test"]);
    expect(m.data).toContain("Subject: [Charthouse] Agent on prod-a is offline");
    expect(m.data).toContain("plain body");
    expect(m.data).toContain("<p>html body</p>");
    expect(m.data).toContain("multipart/alternative");
  });

  test("a rejected login is a readable error without the password", async () => {
    const cfg = smtpConfigFromEnv({ SMTP_URL: `smtp://bot:wrong-pass@127.0.0.1:${port}`, SMTP_TLS: "none", SMTP_FROM: "charthouse@example.test" })!;
    const err = await smtpMailer(cfg)
      .send({ to: ["ops@example.test"], subject: "x", text: "x", html: "x" })
      .then(() => null, (e: Error) => e);
    expect(err?.message).toContain("535");
    expect(err?.message).not.toContain("wrong-pass");
  });
});
