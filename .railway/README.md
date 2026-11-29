# Railway Infrastructure as Code

[`railway.ts`](railway.ts) is the source of truth for the map deployments in project
**Map**. It owns the GitHub source, Railpack commands, watch paths, healthcheck, and
the names of variables whose values remain stored in Railway with `preserve()`.

| Environment  | Service    | Git branch | Environment ID                         |
| ------------ | ---------- | ---------- | -------------------------------------- |
| `dev`        | `apps/map` | `main`     | `01e37c22-5804-4b63-80a3-5d00255951e4` |
| `production` | `map`      | `prod`     | `a77c64bc-8e82-46b7-8634-7b72453ebfd8` |

The definition uses `ctx.isEnvironment("production")` for the service name and
branch. All other declared behavior is shared.

Railway Infrastructure as Code (IaC) is applied configuration. Railway does not
load this TypeScript file as part of an ordinary GitHub deployment. The Railway CLI
or the official [`railwayapp/config`](https://github.com/railwayapp/config) action
evaluates it and writes the resulting configuration to the selected environment.
The populated fields in the service Settings page are therefore expected: they show
the live state produced by IaC. Do not clear them.

The dashboard's **Railway Config File** field belongs to deprecated Config as Code
(`railway.json` / `railway.toml`) and must remain unset. New services cannot opt into
that system.

## Repository tooling

The root package pins:

- `railway`: the TypeScript `railway/iac` SDK;
- `@railway/cli`: the CLI used locally and pinned in CI; and
- a pnpm build allowlist entry for the CLI's official native-binary installer.

Use Node.js 22.6 or newer when evaluating IaC. The official action uses Node 24.
Application builds remain compatible with the version selected by Railpack.

Install and validate without contacting Railway:

```bash
pnpm install --frozen-lockfile
pnpm railway:config:check
```

## Local workspace access

Start in a shell with the intended workspace credential already exported. Keep
credential values outside the repository and select the target explicitly.

```bash
unset RAILWAY_TOKEN RAILWAY_SERVICE_ID
test -n "${RAILWAY_API_TOKEN:-}" || exit 1
export RAILWAY_PROJECT_ID=d25b93f2-bea9-4f05-a6c0-4a045e8b18ac
export RAILWAY_ENVIRONMENT_ID=01e37c22-5804-4b63-80a3-5d00255951e4
pnpm exec railway api 'query($id:String!){project(id:$id){id name workspaceId}}' \
  --raw-var id="$RAILWAY_PROJECT_ID"
pnpm railway:status
```

Use `RAILWAY_API_TOKEN` exported from `~/.secrets.sh` on Paul’s Mac. A clean
noninteractive shell needs explicit injection or trusted profile loading. A valid
workspace token can fail account-level `whoami` or `link`; the scoped read above
checks the actual project. Set production’s exact environment ID from the table
for production work. Interactive login/link scripts are alternatives only when no
token is set; do not require them for workspace-token access.

Inspect the live graph without overwriting the authoring file:

```bash
pnpm railway:config:export
```

Avoid `railway config pull --force` during normal development because it replaces
the authoring file. If a new resource was created outside IaC and must be imported,
first preserve the current file, inspect the live JSON export, then reconcile all
resources and variables. A whole-project IaC apply treats an omitted managed resource
or variable as a deletion.

Plan first. The current default dev graph has a destructive-plan blocker documented
below; do not apply it until that graph is reconciled. For a reviewed, authorized
configuration change:

```bash
pnpm railway:config:check
pnpm railway:config:plan
pnpm railway:config:apply
pnpm railway:config:plan
```

The first plan is read-only. Review the target environment, every change, and all
destructive operations before applying. The final plan must report that Railway is
already up to date. Then verify the new deployment and:

```bash
curl --fail --show-error https://appsmap-dev-cb30.up.railway.app/api/health
```

Direct local apply is reserved for the initial CI bootstrap and deliberate recovery.
Normal IaC changes use the pull-request workflow below.

## Cloud agents

Cloud agents cannot complete an interactive browser login. Give an authorized agent
a Railway project token scoped to the one intended environment as the secret
environment variable `RAILWAY_TOKEN`. A project token selects its project and
environment, so the agent can run the check, export, and plan commands without
`railway link`. Use separate credentials for dev and production; never reuse an
environment token to imply a different target.

Never place a token in `.env`, source files, command output, prompts, issue comments,
or artifacts. An agent may plan without changing Railway. It should apply only for an
explicit bootstrap/recovery task; routine application belongs to reviewed CI.

## Pull-request plans and merge applies

`.github/workflows/railway-config.yml` uses the official
`railwayapp/config@v1` action and CLI version `5.59.0`.

For same-repository pull requests that affect IaC or its tooling, the workflow:

1. evaluates the proposed `.railway/` tree against `Map/dev`;
2. posts the plan on the pull request;
3. stores a pinned artifact containing the exact change set, environment etag, and
   `.railway/` Git tree; and
4. after merge, applies that artifact without replanning.

If the environment drifts, merge resolution changes `.railway/`, or no matching plan
artifact exists, apply fails. Refresh the pull request plan rather than bypassing the
guard. Automatic applies use `confirm-destructive: false`; a merge cannot approve
resource deletion. Reconcile a destructive plan before merging rather than enabling
destructive confirmation.

The default Map/dev definition is not safe to apply to the current live graph:
it proposes creating `apps/map`, deleting `map`, and deleting the existing `DB_MAP`
database and `Postgres-PITR` bucket. Reconcile application identity and database/bucket
ownership in a reviewed infrastructure change before merging an IaC plan against
that environment. The Experimental partial also proposes creating `apps/map`; that is a
provisioning change requiring review, not a credential verification no-op.

Fork pull requests are skipped because GitHub does not expose repository secrets to
fork workflows. The Railway GitHub App and `id-token: write` let plans post under the
Railway identity; the action falls back to `github-actions` if that identity is not
available.

CI currently targets only `dev`. It requires a Railway project token for `dev` stored
as the GitHub Actions repository secret `RAILWAY_TOKEN`. Rotate the project token and
replace the GitHub secret together. Never reuse a personal account token. Production
plans and applies are manual until a separately scoped production workflow and secret
are deliberately added.

The first workflow merge cannot apply itself because no workflow on the default branch
created its pinned artifact. Bootstrap once with a reviewed local
`pnpm railway:config:apply`; subsequent IaC changes use pull requests.

## Preview deployments

Railway project settings currently use:

| Setting                 | Value   |
| ----------------------- | ------- |
| PR Environments         | Enabled |
| Base environment        | `dev`   |
| Focused PR Environments | Enabled |
| Bot PR Environments     | Enabled |

Opening an eligible PR clones `dev`, including its preserved variables, and creates
an isolated environment. Watch paths in `railway.ts` limit the `apps/map` preview to
changes affecting the app, its shared libraries, or workspace configuration. Railway
deletes the environment when the PR closes.

PR environments clone the _already applied_ base configuration. A change to
`railway.ts` receives a plan but is not applied to the ephemeral preview before merge.
If the base configuration changes while a preview exists, sync the preview from `dev`
in Railway or recreate it. Source-code changes still build from the PR branch.

Railway refuses to deploy a PR branch from a contributor outside the Railway workspace
unless that contributor's GitHub account is invited to the project. Bot previews apply
only to Railway's supported bot identities.

## Live service contract

| Setting            | Dev                                   | Production                            |
| ------------------ | ------------------------------------- | ------------------------------------- |
| Service            | `apps/map`                            | `map`                                 |
| Source             | `paulshorey/map`, branch `main`       | `paulshorey/map`, branch `prod`       |
| Root directory     | unset; build from monorepo root       | unset; build from monorepo root       |
| Builder            | Railpack                              | Railpack                              |
| Build              | `pnpm --filter ./apps/map build`      | `pnpm --filter ./apps/map build`      |
| Pre-deploy         | `pnpm --filter @lib/db-map db:migrate:deploy` | `pnpm --filter @lib/db-map db:migrate:deploy` |
| Start              | `pnpm --filter ./apps/map start`      | `pnpm --filter ./apps/map start`      |
| Watch paths        | app, shared libs, workspace manifests | app, shared libs, workspace manifests |
| Healthcheck        | `/api/health`, 30 seconds             | `/api/health`, 30 seconds             |
| Preserved variable | `DB_MAP_URL`                          | `DB_MAP_URL`                          |

Health endpoints:

- dev: `https://appsmap-dev-cb30.up.railway.app/api/health`
- production: `https://map-production-5966.up.railway.app/api/health`

The pre-deploy command applies pending database migrations before a new deployment
starts, and only in the `dev` and `production` environments; pull-request previews
(`map-pr-<number>`) skip it. A failed migration fails the deployment and the previous one
keeps serving. It refuses to run while an ingestion worker is active. See
[migrations](../lib/db-map/migrations/README.md). Apply this setting to production only
after `prod` contains the `db:migrate:deploy` script, or its deployments will fail.

As planned on 2026-11-28, merging applies the pre-deploy command to Experimental/dev
`apps/map` only, where it skips because that service has no `DB_MAP_URL`. Map/dev `map`,
which uses the shared ingestion database, receives it only after the destructive-plan
blocker above is reconciled.

The app start script binds to Railway's `PORT`. Generated Railway domains and platform
defaults are omitted from the authoring file as recommended by Railway's importer.

References: [Railway IaC](https://docs.railway.com/infrastructure-as-code),
[Railway config CLI](https://docs.railway.com/cli/config),
[official config action](https://github.com/railwayapp/config), and
[PR Environments](https://docs.railway.com/guides/preview-deployments-with-pr-environments).

## Experimental deployment

This repository also has the `apps/map` service in the **Experimental** project
(`c6260c51-8b01-4934-8ccb-9cf32456744c`). Its configuration lives in
`webarts.ts`, exports the `map` partial, and owns only `apps/map`. The default
`railway.ts` and the `railway-config.yml` workflow target the **Map** project.
Never use the default authoring file to manage Experimental. Databases, volumes,
domains, and other repositories in Experimental remain under their existing ownership.
On Paul’s Mac, use the workspace token `RAILWAY_API_TOKEN` exported from
`~/.secrets.sh`. Clean noninteractive shells must receive it explicitly;
`~/.shortcuts.sh` defines shell helpers, not Railway credentials. Unset
`RAILWAY_TOKEN` for workspace operations and require a nonempty API token.

```bash
unset RAILWAY_TOKEN
test -n "${RAILWAY_API_TOKEN:-}" || exit 1
export RAILWAY_PROJECT_ID=c6260c51-8b01-4934-8ccb-9cf32456744c
export RAILWAY_ENVIRONMENT_ID=4e7d33aa-1de0-441f-a105-352bbe3b6697
pnpm railway:webarts:check
pnpm railway:webarts:plan
pnpm railway:webarts:apply
pnpm exec railway config plan --file .railway/webarts.ts --detailed-exit-code
```

`.github/workflows/railway-webarts.yml` plans same-repository PRs and applies pinned
plans on main pushes or manual dispatch using `WEBARTS_RAILWAY_TOKEN_DEV`, scoped
only to Experimental dev. The workflow checks types and the latest branch head, rejects
destructive changes, and checks for a clean plan afterward. A concurrent apply from
another repository can make a saved plan stale; review and rerun it.

New previews inherit dev. Existing Experimental previews need an explicit apply with their
exact environment ID and `RAILWAY_IAC_BRANCH` set to the current Map preview branch.
The file rejects missing preview branches and the wrong project. It targets dev and
previews; do not apply it to Experimental production. Keep the legacy Config File
field empty.
A normal GitHub build does not evaluate IaC. Check the new deployment and its
`/api/health` after applying configuration.
