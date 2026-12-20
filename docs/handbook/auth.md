---
title: Authentication and roles
order: 5
---

# Authentication and roles

Auth is [Better Auth](https://better-auth.com) on the API
(`apps/api/src/auth.ts`, tables in `packages/db/src/schema/auth.ts`), served
at `/api/auth` and proxied by the web app on its own origin so session
cookies are first-party.

## Sign-in methods

- **Email and password.** Passwords are at least 12 characters.
- **SSO over OIDC** (optional), when `OIDC_DISCOVERY_URL`, `OIDC_CLIENT_ID` and
  `OIDC_CLIENT_SECRET` are all set. The sign-in page then shows
  **Continue with SSO**. Register Charthouse with your identity provider as a
  confidential client with the scopes `openid email profile` and the redirect
  URI `https://<web origin>/api/auth/oauth2/callback/sso`. OAuth tokens are
  encrypted at rest. SSO **never creates accounts** (whatever
  `AUTH_ALLOW_SIGNUP` says): an identity without a Charthouse account is sent
  back to the sign-in page with a message. Invited people accept their
  invitation first; SSO then signs them in, linked by their (IdP-verified)
  email. On a fresh install SSO can't create a user before the first owner.

`GET /api/auth-options` (public) tells the sign-in page which methods are on.

Every `/api/auth` route is rate-limited per client address: 100 requests a
minute, and 5 a minute for email sign-in (also sign-up and password change;
10 for SSO). The counters are in memory, per API replica: with more than one
replica each keeps its own, so the effective limit multiplies. The client
address is the entry the ingress appended to `X-Forwarded-For`
(`TRUSTED_PROXY_HOPS`, see [Configuration](configuration.md)).

Sessions last 7 days and are refreshed daily. Each new session starts in the
user's first organization.

## Sign-up is off: invitations

`AUTH_ALLOW_SIGNUP` defaults to `false`. People get in one of two ways:

1. **The first owner**, created at `/setup` with the one-time setup code the
   API logs while no user exists (see [Installing on Kubernetes](kubernetes.md)),
   or with the `auth:create-owner` script (see [Quick start](quick-start.md)).
2. **An invitation.** Owners and admins invite by email and role under
   **Settings → Members** and copy the invitation link (invitation emails are
   planned). The link's id is a random token: whoever holds it can see the
   invitation and accept it.
   - A new user sets a name and password; the account is created with the
     invited email, joins the organization and is signed in.
   - Someone who already has an account signs in, then opens the link again.

Accepting checks the request origin against `PUBLIC_URL`. Expired, canceled
or already-used invitations are refused. Never turn sign-up on for
convenience.

## Organizations and roles

Every API call needs a **signed-in member of an organization**. A user without
a membership can sign in but sees nothing and gets `403` from the API.

| Role | Can |
| --- | --- |
| `member` | Read everything. Import and author charts (drafts, publish versions), compute rollout plans, check policies. |
| `admin` | Everything a member can, plus: register clusters and rotate agent tokens; manage values layers, registries, GitOps repos, environments, freezes and version policies; publish to registries; create, acknowledge, approve, start, advance, pause, abort, redeliver and revert rollouts; invite and manage members. |
| `owner` | Same as admin; the organization's creator. |

Approvals have one more rule: **the person who drafted a rollout never
approves it**, except a solo owner on GitOps-only plans (see
[Rollouts](rollouts.md#approvals)).

## Audit log

**Audit** lists who did what across the organization: people, automation,
agents and API tokens, with filters, and exports as CSV or JSON (up to 10,000
events). It is append-only, and snapshots are sanitized before they're
stored, so it never holds credentials, values or ciphertext. The
direct-delivery trail (opt-ins, signed commands, agent results) shows in the
same timeline.

Planned: role scoping by cluster labels (e.g. `team=payments, env in (dev,
staging)`), a read-only viewer role, and API tokens scoped to fewer rights
than their creator.

## Calling the API

Every procedure is available two ways, with the same session check:

- `POST /api/rpc/<namespace>/<procedure>`: the oRPC wire format used by the web
  app (`{"json": <input>}`).
- `POST /api/v1/<namespace>/<procedure>`: plain JSON, the input as the body,
  described at `/api/openapi.json` and in the **API reference**.

```sh
curl -s https://charthouse.example.com/api/v1/charts/list \
  -H 'content-type: application/json' -H "cookie: $CHARTHOUSE_COOKIE" -d '{}'
```

Today calls authenticate with the session cookie. API tokens for CI and
automation are being added (see [Automation](automation.md)); they plug into
the same `resolveSession` hook in `apps/api/src/session.ts`, so every surface
(`/api/rpc`, `/api/v1`, archive downloads) accepts them at once.
