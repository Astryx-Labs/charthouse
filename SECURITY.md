# Security policy

## Supported versions

Charthouse is pre-1.0. Security fixes go into the latest minor release line
only (currently 0.3.x); upgrade to the newest patch release to receive them.

| Version | Supported |
| ------- | --------- |
| latest minor (0.3.x) | yes |
| older | no |

## Reporting a vulnerability

Please **do not** report security vulnerabilities through public issues,
discussions or pull requests.

Report them privately through GitHub Security Advisories: on the repository
page, open the **Security** tab and choose **Report a vulnerability**
(<https://github.com/Astryx-Labs/charthouse/security/advisories/new>).

Include as much as you can:

- the affected component (API, web, agent, renderer, scanner, charts) and version
- steps to reproduce, or a proof of concept
- the impact you expect (for example cross-organization data access, credential
  exposure, code execution in the renderer, unsigned commands accepted by an agent)

## What to expect

- An acknowledgement within 3 business days.
- An initial assessment (confirmed or not, and severity) within 10 business days.
- Updates as the fix progresses. We aim to release a fix for critical and high
  severity issues within 30 days of confirmation.
- A published GitHub Security Advisory (with a CVE where appropriate) once a fix
  is available, crediting you unless you prefer otherwise.

Please give us a reasonable chance to fix the issue before disclosing it.

## Security model

How Charthouse is meant to be deployed and what it protects (trust boundaries,
credentials, the sandboxed renderer, signed agent commands) is described in
[docs/handbook/security.md](docs/handbook/security.md).
