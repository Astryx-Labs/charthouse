import type { Mailer, MailMessage } from "../mail";

/** A Mailer that records messages instead of sending them (or fails with `fail`). Tests never send real email. */
export function fakeMailer(opts: { fail?: string } = {}) {
  const sent: MailMessage[] = [];
  const state = { fail: opts.fail ?? null };
  const mailer: Mailer = {
    from: "Charthouse <charthouse@example.test>",
    host: "smtp.example.test",
    async send(m) {
      if (state.fail) throw new Error(state.fail);
      sent.push(m);
    },
  };
  return { mailer, sent, state };
}
