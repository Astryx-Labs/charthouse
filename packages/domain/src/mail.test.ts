/**
 * Email: message shapes, the email branch of deliver(), invitation emails
 * (sent when SMTP is configured, link fallback otherwise) and the limiter.
 * Every transport here is a fake: nothing is ever sent.
 */
import { describe, expect, test } from "bun:test";

import { inviteUrl, sendInvitationEmail } from "./invitations";
import { invitationMessage, isEmailAddress, mailStatus, normalizeRecipients, slidingWindow, subjectLine, type Mailer } from "./mail";
import { deliver, emailMessage, type NotifyDeps, type NotifyEvent } from "./notify";
import { fakeMailer } from "./testing/mail";

const event: NotifyEvent = {
  type: "agent.offline",
  title: "Agent on prod-a is offline\r\nBcc: someone@evil.test",
  text: "Last report <2 h> ago & counting",
  link: "/fleet/abc",
  facts: [{ label: "Cluster", value: "prod-a" }],
};

const deps = (mailer: Mailer | null): NotifyDeps => ({ resolveSecret: async () => null, publicUrl: "https://charthouse.example.test", mailer });

describe("addresses", () => {
  test("recipients are trimmed, lower-cased, unique and checked", () => {
    expect(normalizeRecipients([" Ada@Example.com ", "ada@example.com", "ops@corp.example.test", ""])).toEqual(["ada@example.com", "ops@corp.example.test"]);
    expect(() => normalizeRecipients(["ada@example.com", "not-an-address"])).toThrow("not-an-address isn't an email address");
    expect(() => normalizeRecipients(["a@b.com\r\nBcc: x@y.com"])).toThrow();
    expect(isEmailAddress("Ada <ada@example.com>")).toBe(false);
  });

  test("subjects are one line", () => {
    expect(subjectLine("a\r\nBcc: x@y.z")).toBe("a Bcc: x@y.z");
  });
});

describe("notification emails", () => {
  test("subject, text and escaped HTML with an absolute link", () => {
    const m = emailMessage(event, "https://charthouse.example.test", ["ops@example.test"]);
    expect(m.to).toEqual(["ops@example.test"]);
    expect(m.subject).not.toMatch(/[\r\n]/);
    expect(m.subject.startsWith("[Charthouse] Agent on prod-a is offline")).toBe(true);
    expect(m.text).toContain("Last report <2 h> ago & counting");
    expect(m.text).toContain("Cluster: prod-a");
    expect(m.text).toContain("Open in Charthouse: https://charthouse.example.test/fleet/abc");
    expect(m.html).toContain("&lt;2 h&gt; ago &amp; counting");
    expect(m.html).toContain('href="https://charthouse.example.test/fleet/abc"');
  });

  test("deliver sends to the channel's recipients through the mailer", async () => {
    const { mailer, sent } = fakeMailer();
    await deliver({ kind: "email", secretRef: null, recipients: ["a@example.test", "b@example.test"] }, event, "d1", deps(mailer));
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toEqual(["a@example.test", "b@example.test"]);
  });

  test("deliver fails with a reason without SMTP, without recipients, or when the server refuses", async () => {
    await expect(deliver({ kind: "email", secretRef: null, recipients: ["a@example.test"] }, event, "d1", deps(null))).rejects.toThrow("SMTP isn't configured");
    await expect(deliver({ kind: "email", secretRef: null, recipients: [] }, event, "d1", deps(fakeMailer().mailer))).rejects.toThrow("no recipients");
    await expect(deliver({ kind: "email", secretRef: null, recipients: ["a@example.test"] }, event, "d1", deps(fakeMailer({ fail: "550 mailbox unavailable" }).mailer))).rejects.toThrow("smtp.example.test: 550 mailbox unavailable");
  });

  test("SMTP status shows the From address and host, nothing else", () => {
    expect(mailStatus(null)).toEqual({ configured: false, from: null, host: null });
    expect(mailStatus(fakeMailer().mailer)).toEqual({ configured: true, from: "Charthouse <charthouse@example.test>", host: "smtp.example.test" });
  });
});

describe("invitation emails", () => {
  const invite = { id: "inv_123", email: "new@example.test", role: "admin", organizationId: "org-1", organizationName: "Acme", inviterName: "Ada", expiresAt: new Date("2026-12-07T10:00:00Z") };

  test("the message carries the single-use link and who invited whom, nothing more", () => {
    const m = invitationMessage({ email: invite.email, organization: "Acme", inviter: "Ada", role: "admin", url: inviteUrl("https://charthouse.example.test", invite.id), expiresAt: invite.expiresAt });
    expect(m.to).toEqual(["new@example.test"]);
    expect(m.subject).toBe("You're invited to Acme on Charthouse");
    expect(m.text).toContain("Ada invited you to join Acme on Charthouse as an admin.");
    expect(m.text).toContain("https://charthouse.example.test/invite/inv_123");
    expect(m.text).toContain("2026-12-07 10:00 UTC");
    expect(m.html).toContain('href="https://charthouse.example.test/invite/inv_123"');
  });

  test("sent when SMTP is configured", async () => {
    const { mailer, sent } = fakeMailer();
    expect(await sendInvitationEmail({ mailer, publicUrl: "https://charthouse.example.test/" }, invite)).toEqual({ emailed: true });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain("https://charthouse.example.test/invite/inv_123");
  });

  test("not configured: no email, the link is copied instead", async () => {
    const out = await sendInvitationEmail({ mailer: null, publicUrl: "https://charthouse.example.test" }, invite);
    expect(out).toMatchObject({ emailed: false, reason: "not_configured" });
  });

  test("a failing server never throws", async () => {
    const out = await sendInvitationEmail({ mailer: fakeMailer({ fail: "connection refused" }).mailer, publicUrl: "https://charthouse.example.test" }, invite);
    expect(out).toEqual({ emailed: false, reason: "failed", message: "connection refused" });
  });

  test("rate limited per organization", async () => {
    const { mailer, sent } = fakeMailer();
    const limiter = slidingWindow(2, 60_000);
    const d = { mailer, publicUrl: "https://charthouse.example.test", limiter };
    expect((await sendInvitationEmail(d, invite)).emailed).toBe(true);
    expect((await sendInvitationEmail(d, invite)).emailed).toBe(true);
    expect(await sendInvitationEmail(d, invite)).toMatchObject({ emailed: false, reason: "rate_limited" });
    // Another organization has its own budget.
    expect((await sendInvitationEmail(d, { ...invite, organizationId: "org-2" })).emailed).toBe(true);
    expect(sent).toHaveLength(3);
  });
});

describe("sliding window", () => {
  test("allows max hits per window, then frees up as hits age out", () => {
    let now = 0;
    const w = slidingWindow(2, 1000, () => now);
    expect([w.take("a"), w.take("a"), w.take("a")]).toEqual([true, true, false]);
    now = 1001;
    expect(w.take("a")).toBe(true);
  });
});
