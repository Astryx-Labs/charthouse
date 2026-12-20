---
title: GitOps repositories
order: 7
---

# GitOps repositories

Flux and Argo CD clusters receive rollouts through a GitOps repository on
GitHub, GitLab or Gitea/Forgejo. Charthouse writes a `charthouse/…` branch
and opens a pull request (a merge request on GitLab); **merging it is the
deploy**. It never pushes the repo's base branch (it refuses to).

## Connect a repository

**Settings → GitOps repos** (owners and admins):

| Field | Notes |
| --- | --- |
| Name | Shown in the UI. |
| Provider | `github` (GitHub or GitHub Enterprise), `gitlab` (gitlab.com or self-managed), `gitea` (Gitea or Forgejo) or `local` (development). |
| URL | `https://github.com/<owner>/<repo>`, `https://gitlab.com/<group>/<subgroup>/<project>`, `https://gitea.example.com/<owner>/<repo>`. |
| API URL | Optional. Defaults: `https://api.github.com` (GHE: `https://<host>/api/v3`), `https://<host>/api/v4` (GitLab), `https://<host>/api/v1` (Gitea). Its host must be allowed (see [Allowed hosts](#allowed-hosts)). |
| Base branch | Where PRs go, default `main`. |
| Path prefix | Prepended to every file Charthouse writes (e.g. `clusters-managed/`). |
| Auth | GitHub: `app` (GitHub App, recommended) or `token`. GitLab and Gitea: always `token`. |
| Credentials ref | For `token`: the name of the secret holding the token. |

Then **Check** the repo (can Charthouse reach it and push branches?) and
assign it to each Flux / Argo CD cluster (one repo per cluster). Clusters
with no repo are **held** by rollouts, never silently passed.

## GitHub App (recommended)

With an App, PRs are authored by the App rather than a person, and nothing
per repo is stored: Charthouse mints a 1-hour installation token scoped to the
one repo it is writing, with only the permissions it needs, cached until near
expiry.

### Create it from Charthouse (manifest flow)

Owners see **Settings → GitOps repos → Charthouse GitHub App**. Enter the
GitHub organization (blank for your personal account) and a name, then
**Create the Charthouse GitHub App**:

1. Charthouse posts a GitHub App manifest to
   `github.com/organizations/<org>/settings/apps/new` (or
   `github.com/settings/apps/new`): private, no webhook, no events,
   repository permissions Contents and Pull requests (read and write) and
   Metadata (read). A random state goes with it; Charthouse keeps only its
   hash, tied to you and your organization. It works once and expires after
   10 minutes.
2. GitHub asks you to confirm and creates the App, then sends you back to
   `/settings/gitops/github-app` (or `/setup/github-app` when you started from
   the setup wizard), which exchanges GitHub's one-time code.
3. That page shows the App ID, slug and **private key, once**, with Copy,
   Download and snippets for a Kubernetes Secret, External Secrets and SOPS.
   Charthouse never stores the key (nor the client secret, which it drops).
   The **App ID is saved for the organization** (it isn't a secret), so the
   API needs only the key file: put the key in the `charthouse-github-app`
   Secret and the API picks it up without a restart. Then install the App on
   your GitOps repositories from the page's link.

Reloading the page can't show the key again. If it's lost, generate a new
key in the App's settings on GitHub. The manifest flow is for github.com;
on GitHub Enterprise, create the App by hand.

### Create it by hand

1. Create a GitHub App (organization settings → Developer settings → GitHub
   Apps). No webhook is needed. **Repository permissions:**

   | Permission | Access |
   | --- | --- |
   | Contents | Read and write |
   | Pull requests | Read and write |
   | Metadata | Read-only (mandatory) |

   No organization or account permissions.
2. Generate a private key and store it as a secret (e.g.
   `charthouse-github-app`, key `private-key.pem`).
3. Install the App on the GitOps repositories (only those).
4. Save the App ID in **Setup → Git provider** (or set `GITHUB_APP_ID` on the
   API, which wins over the saved one). The key file defaults to
   `/var/run/secrets/charthouse/github-app/private-key.pem`
   (`GITHUB_APP_PRIVATE_KEY_FILE` to change it).
5. Connect each repo with **Auth: app**. If the App isn't installed on a repo,
   the check says so.

### Key file hot reload and live checks

The API reads the key file on first use and again whenever its mtime or size
changes, caching the parsed key in memory; neither the App ID nor the file is
needed to start. Mounting or rotating the Secret needs no restart. The setup
wizard's Git provider step polls three checks: the App ID is saved, the key is
readable and parses (an RSA PEM), and an installation token can be minted for
the installed repo with `contents: write`. The mint is the write test: GitHub
refuses it when the installation can't push (the collaborator `push` flag
means nothing for an App).

`gitops.config` (and the settings page) shows whether an App is configured for
your organization. The App ID is per organization; the key file is per API,
so organizations sharing an API share one App.

## Token fallback

Without an App, use a token per repo: a fine-grained personal access token
(or a bot account's) limited to the repo, with **Contents: read and write**
and **Pull requests: read and write**.

Store it in a secret mounted at
`/var/run/secrets/charthouse/gitops/<credentialsRef>/token` (see
`deploy/charthouse/api.yaml`) and connect the repo with **Auth: token** and
that credentials ref. The token never passes through the API or the
database. For local development, `GITOPS_TOKEN_<REF>` works too.

## GitLab

gitlab.com or self-managed GitLab (REST API v4). Each proposal is **one
commit** with every file through the Commits API (create/update actions),
with `start_branch` set to the base and `force`, so the `charthouse/…` branch
is rebuilt on the base each time. Then Charthouse opens a merge request
(`remove_source_branch` on) or reuses the one already open for that branch.

Token: a **project access token** (or a group access token for several
projects) with the **`api`** scope and at least the **Developer** role, so it
can push non-protected branches and open merge requests. Keep the base branch
protected. Store it like any GitOps token (`<credentialsRef>/token`, see
[Token fallback](#token-fallback)). **Check access** reports a token that can read but not push.

Self-managed hosts must be listed in `GITOPS_GITLAB_API_HOSTS`;
`gitlab.com` is always allowed.

## Gitea and Forgejo

Gitea or Forgejo (REST API v1). Each proposal is one commit through the batch
contents endpoint (`POST /repos/{owner}/{repo}/contents`, Gitea 1.20+ and
Forgejo); older servers get one commit per file. Then a pull request, or the
open one for the branch is reused.

Gitea's API can't force-move a branch, so: when no pull request is open on
the `charthouse/…` branch, it's deleted and recreated from the base; when one
is open, the new commit goes on top of it (so the PR isn't closed).

Token: an access token with the **`write:repository`** scope, from a bot user
with write access to the repo (and only that). The host must be listed in
`GITOPS_GITEA_API_HOSTS`; none is allowed by default.

## Allowed hosts

Charthouse calls only `api.github.com`, `gitlab.com` and the hosts in
`GITOPS_GITHUB_API_HOSTS`, `GITOPS_GITLAB_API_HOSTS` and
`GITOPS_GITEA_API_HOSTS`, with timeouts, response caps and no redirects. Any
other API URL is refused.

## Local repositories (development)

Set `GITOPS_LOCAL_ROOT` to a directory; bare repos under it can be connected
with provider `local`. `dev:seed-fleet` creates
`<root>/infrastructure.git` for you. Inspect what a rollout wrote:

```sh
git -C "$GITOPS_LOCAL_ROOT/infrastructure.git" branch --list 'charthouse/*'
git -C "$GITOPS_LOCAL_ROOT/infrastructure.git" show charthouse/<ref>/wave-1 --stat
```

Local repos are refused with `NODE_ENV=production`.

## Flux: bootstrap one Kustomization per cluster

For a Flux cluster, Charthouse writes `<prefix>/clusters/<cluster>/kustomization.yaml`,
an index whose `resources:` lists every `<chart>.flux.yaml` it delivers to that
cluster, sorted. Each of those files holds the chart's own Flux Kustomizations
(CRDs, then the release), and those apply the overlay
`clusters/<cluster>/<chart>/`. The overlay in turn references the shared
`apps/<chart>/<version>/` base.

Apply this once per cluster (or commit it to your Flux bootstrap path, e.g.
`clusters/<cluster>/flux-system/`):

```yaml
apiVersion: kustomize.toolkit.fluxcd.io/v1
kind: Kustomization
metadata:
  name: charthouse
  namespace: flux-system
spec:
  interval: 10m
  path: ./<prefix>/clusters/<cluster>   # ./clusters/<cluster> with no path prefix
  prune: true
  sourceRef:
    kind: GitRepository
    name: flux-system                  # the GitRepository for this GitOps repo
  # Only if chart secrets use SOPS:
  decryption:
    provider: sops
    secretRef:
      name: sops-age
```

The child Kustomizations Charthouse writes use the source `GitRepository/flux-system`,
so name the bootstrap's source the same (Flux's default).
After this, you don't need to edit the repo for new charts. Each delivery adds
its `<chart>.flux.yaml` to the index in the same pull request.

- The index is **merged, not overwritten**. A delivery reads the index from the
  base branch and adds its own entry. Other charts' entries stay, and so do
  entries, fields and comments you added by hand. This works the same on every
  writer (GitHub, GitLab, Gitea, local).
- The index never lists the overlay directories. Without an index,
  kustomize-controller would generate one that also walks into
  `clusters/<cluster>/<chart>/`. Each HelmRelease would then be applied twice,
  by two owners.
- If a cluster has no index yet, the first one Charthouse writes also lists the
  `.flux.yaml` files it delivered there earlier. That way, adding the index
  doesn't prune charts that are already running.
- Two open pull requests for different charts on the same cluster both add a
  line to the index. If the second one conflicts after the first is merged,
  **Redeliver** it: the branch is rebuilt on the new base.
- An index that isn't a YAML map with a list of `resources` holds the
  delivery with a message. Fix the file, then redeliver.
- A [remove rollout](rollouts.md#removing-a-release) drops the chart's entry
  in the same pull request that deletes its `.flux.yaml` and overlay. Argo CD
  removals delete the cluster's Application file; the Applications Charthouse
  generates have no `resources-finalizer.argocd.argoproj.io`, so by default
  the workloads keep running. On `helm` / `managed` clusters a removal is a
  signed `helm uninstall` through the agent.

## Hand edits

Charthouse records the digest of every file it writes. If someone edits one of
those files on the base branch, the next delivery three-way merges (base: what
Charthouse wrote; theirs: the repo; ours: the new render). Clean merges go
through with a note in the PR; real conflicts **hold that cluster** and show
both sides. Nothing is overwritten.

## Planned

PR state (merged / closed) on the rollout (today a GitOps target waits for the
agent to report the new version); ApplicationSet output; sync through the
Argo CD API.

## Bootstrapping a cluster (setup wizard)

Flux and Argo CD clusters need one-time wiring before Charthouse's pull
requests are applied. **Setup → First cluster** opens one pull request on
`charthouse/bootstrap-<cluster>` (never the base branch) with, under the
repo's path prefix:

- **Flux:** `clusters/<cluster>/kustomization.yaml`, the cluster's index
  (merged with an existing one; empty resources on a new cluster), and
  `bootstrap/<cluster>.yaml`, a Flux Kustomization `charthouse-<cluster>` in
  `flux-system` applying `./<prefix>/clusters/<cluster>` from the
  `flux-system` GitRepository with `prune: true` (and SOPS decryption with the
  `sops-age` secret when the organization has age keys).
- **Argo CD:** `bootstrap/<cluster>.yaml`, an Application
  `charthouse-<cluster>` in `argocd` that syncs the `*.application.yaml` files
  in `<prefix>/clusters/<cluster>`.
- Optional `namespaces/<ns>.yaml` Namespace objects (listed in the Flux index
  as `../../namespaces/<ns>.yaml`; Argo CD gets a second Application for
  them). They are annotated so Flux never prunes them and Argo CD never
  deletes them. System namespaces are refused.

After merging, include the bootstrap file in your Flux root once (the wizard
shows the line, `- ../../<prefix>/bootstrap/<cluster>.yaml`) or
`kubectl apply -f` it. The wizard notices the merge by reading the bootstrap
file from the base branch (or you confirm it), and since the agent doesn't
report Flux Kustomizations or Argo CD Applications, you confirm Ready after
checking with the `kubectl get` it shows.
