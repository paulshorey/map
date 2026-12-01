# POI Map

A multi-provider interactive map application built with React, MapLibre GL JS, and PostgreSQL. Browse points of interest on a configurable basemap with clustering, viewport-driven loading, and a detail drawer.

## Features

- **14 basemap providers** — OpenFreeMap (default), Stadia Maps, Stamen Terrain, CARTO, OpenTopoMap, Thunderforest (premium)
- **Config-driven provider registry** — add a new provider by adding one object to an array
- **Viewport-driven POI loading** — debounced fetch on pan/zoom, backed by bounding box spatial queries
- **Built-in clustering** — MapLibre's native supercluster with expandable clusters
- **POI detail drawer** — click a point to see name, category, description
- **Provider persistence** — choice saved to server, `localStorage`, and URL `?basemap=` param
- **Guest user by default** — no login required; map loads immediately with a mock guest account. Preferences (basemap choice, viewport position) are persisted server-side. When real auth is added, guest preferences merge into the new account.
- **Reload-on-switch** — simplest strategy, avoids `setStyle()` edge cases

## Tech Stack

| Layer    | Technology                                        |
| -------- | ------------------------------------------------- |
| App      | Next.js 15, React 19, TypeScript, Tailwind CSS v4 |
| Map      | MapLibre GL JS 5.24, react-map-gl/maplibre 8.x    |
| Data     | TanStack Query 5                                  |
| Database | PostgreSQL 16+ with `pg_trgm`                     |

## Monorepo Layout

```
├── apps/
│   └── map/              # Next.js + Capacitor POI map app
├── lib/
│   ├── config/           # Shared TypeScript configs
│   └── db-map/           # Database migrations, contracts, SQL layer
├── scripts/              # Repo-level helper scripts
├── package.json          # Root workspace scripts
├── pnpm-workspace.yaml
└── turbo.json
```

## Quick Start

### Prerequisites

- Node.js 20+
- pnpm 10+
- PostgreSQL 16+

### 1. Install dependencies

```bash
pnpm install
```

Run `pnpm test` from the repository root to check the unit tests and shell fixtures.

### 2. Set up the database

```bash
pnpm --filter @lib/db-map db:migrate
```

`DB_MAP_URL` must already be present in the shell environment. This repo does not use `.env`
files; `.env.example` is only a reference list of expected variables.

After a schema change, run the full sync and commit the generated files:

```bash
cd lib/db-map && pnpm db:sync
```

### 3. Start the dev server

```bash
pnpm dev
```

Open [http://localhost:4200](http://localhost:4200).

### Cloud AI agent environment

Use [scripts/agent-env.sh](scripts/agent-env.sh) as the setup/start script in another
cloud agent host (Codex Cloud, Claude Code Cloud, and similar). After the repository
is checked out, the host should run:

```bash
bash scripts/agent-env.sh setup
```

That installs Node/pnpm and a matching `psql`/`pg_dump`, persists injected secrets
into `~/.config/poi-map/agent.env` (mode 600, never committed), verifies `DB_MAP_URL`
without printing it, applies migrations, seeds the code-owned taxonomy, and builds
`apps/map`. To launch the map afterward:

```bash
bash scripts/agent-env.sh start
```

Configure these as **environment variables that survive into the agent phase**
(not setup-only secrets unless the script is allowed to persist them):

| Variable                | Required                 | Purpose                                                        |
| ----------------------- | ------------------------ | -------------------------------------------------------------- |
| `DB_MAP_URL`            | yes, unless `--local-db` | Shared PostgreSQL (same database this Cursor environment uses) |
| `LOCATIONIQ_API_KEY`    | ingestion                | Geocoding                                                      |
| `JINA_API_KEY`          | ingestion                | Embeddings                                                     |
| `FIREWORKS_API_KEY`     | ingestion                | GLM 5.3 Flash for normalization / match LLM                    |
| `RAILWAY_TOKEN`         | Railway IaC only         | Project token scoped to `dev`                                  |
| `THUNDERFOREST_API_KEY` | optional                 | Premium tiles                                                  |

The host must allow outbound network to the database host during agent work.
`--local-db` provisions isolated PostgreSQL 16+ with `pg_trgm` when a remote URL
is not available. Do not seed sample POIs into the shared remote database.
`setup` applies only unrecorded migration filenames. The shared database already
has the current files; a rewritten baseline checksum is skipped after the
required tables are verified.

See the [agent environment notes](working/agent-environment.md) for Codex/Claude
setup fields, maintenance, and checks.

### Railway development and deployment

Railway Infrastructure as Code lives in [`.railway/railway.ts`](.railway/railway.ts).
The repository pins both the `railway/iac` TypeScript SDK and Railway CLI, so humans,
local agents, cloud agents, and CI evaluate the same configuration.

For local workspace-token access on Paul’s Mac:

```bash
pnpm install
unset RAILWAY_TOKEN RAILWAY_SERVICE_ID
test -n "${RAILWAY_API_TOKEN:-}" || exit 1
export RAILWAY_PROJECT_ID=d25b93f2-bea9-4f05-a6c0-4a045e8b18ac
export RAILWAY_ENVIRONMENT_ID=01e37c22-5804-4b63-80a3-5d00255951e4
pnpm railway:status
pnpm railway:config:plan
```

`~/.secrets.sh` exports `RAILWAY_API_TOKEN`; clean noninteractive shells need it
injected explicitly. Use production’s environment ID from the Railway runbook for
production work. Interactive login/link scripts are optional alternatives when no
token is supplied. Verify the exact project/environment before planning.

Map/dev serves `main` from the `map` service and uses the ingestion database `DB_MAP`.
Its whole-project definition includes the PostgreSQL volume and the `Postgres-PITR`
backup bucket. The pre-deploy migration is enabled in dev first.

The plan is read-only. Use `pnpm railway:config:apply` only after reviewing it.
Cloud agents should receive only the intended environment’s `RAILWAY_TOKEN` through
their secret store, with `RAILWAY_API_TOKEN` unset; never persist it in the runtime
environment file or repository.

Pull requests that change `.railway/` receive a pinned Railway plan. Merging applies
that exact reviewed plan to `Map/dev`; drift or a changed `.railway/` tree causes
the apply to fail. Automatic destructive confirmation is disabled. Railway PR Environments clone `dev`, deploy only affected services,
and include supported bot-authored PRs. See the [Railway runbook](.railway/README.md)
for setup, production operations, agent rules, CI behavior, preview limitations, and
recovery steps. Agents should follow the repository's
[Railway IaC skill](.agents/skills/railway-iac/SKILL.md).

### Environment Variables

| Variable                | Default                                                 | Description                                                                        |
| ----------------------- | ------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `DB_MAP_URL`            | `postgresql://postgres:postgres@localhost:5432/poi_map` | PostgreSQL connection string (used by `@lib/db-map`)                               |
| `THUNDERFOREST_API_KEY` | —                                                       | Required for premium Thunderforest tiles                                           |
| `NEXT_PUBLIC_API_URL`   | —                                                       | Remote API origin for Capacitor mobile builds (e.g. `https://poi-map.example.com`) |

### Database commands

| Command                    | Description                                        |
| -------------------------- | -------------------------------------------------- |
| `pnpm db:migrate`          | Apply pending migrations (one run at a time; refused while an import is running) |
| `pnpm db:migrate:deploy`   | Railway's pre-deploy step: the same, only in the `dev` and `production` environments |
| `pnpm db:migrate:baseline` | Mark baseline migration applied (legacy DBs)       |
| `pnpm db:verify`           | Migrate, regenerate types/contracts, assert schema |
| `pnpm db:seed:replace-manual-pois` | Local sample data: replace directly inserted (`origin = 'manual'`) POIs with the sample set. Never deletes pipeline-built POIs |

## POI Ingestion

The [POI roadmap](working/ingestion-next-decision.md) tracks the current source backlog, verified milestones, and next category release.

To see what ingestion is doing, start with the [discovery procedure](AGENTS.md#discover-and-coordinate-ingestion-jobs). Whole files are imported with `ingest:import-queue`; [agent ingestion operations](data/ingestion-agents.md) covers its commands and recovery.

You usually launch full imports manually. AI agents share ownership of every stage and may
stop/resume your runs, migrate schema, and repair experimental data as needed. They normally
validate fixes with short runs. Before changing a running pipeline, use the shared
[process-control workflow](data/poi-ingestion.md#process-control-and-maintenance) to enter
maintenance and confirm shutdown. `pnpm --filter @lib/db-map ingest:control list --json`
shows worker evidence and maintenance state.

Raw source files live in `data/poi/`. The pipeline preserves source records and their history
in `research_*`, then merges them into the `canonical_*` POIs shown on the map.

Run these commands from the repository root. Replace `<file>` with a path under `data/poi/`
and `<category>` with a slug from the [taxonomy](lib/db-map/scripts/ingest/taxonomy.ts).
Category must be explicit; it is never inferred from the file or its records.

```bash
# Once initially, and whenever the code-owned taxonomy changes.
pnpm --filter @lib/db-map ingest:taxonomy:seed

# Record category state before the import.
pnpm --filter @lib/db-map ingest:report --category <category>

# Whole-file import: extraction, normalization, geocoding, embedding, matching and reporting.
# The queue runs one file at a time, waits out the daily geocoding quota, resumes an
# interrupted run of the same file, and stops for a decision on anything else.
pnpm --silent --filter @lib/db-map ingest:inventory --refresh
pnpm --silent --filter @lib/db-map ingest:import-queue start -- <file>=<category>
pnpm --silent --filter @lib/db-map ingest:import-queue status

# Bounded diagnostic in the foreground (not a whole-file import):
pnpm --filter @lib/db-map ingest:run <file> --category <category> --limit 3 --stop-after normalize

# Check category state after the import; repeat for its other source files.
pnpm --filter @lib/db-map ingest:report --category <category>
```

The command prints a run UUID. Inspect it, request a graceful pause from another terminal,
or resume it after fixing a failure:

```bash
pnpm --filter @lib/db-map ingest:status
pnpm --filter @lib/db-map ingest:status --run <uuid> --json
pnpm --filter @lib/db-map ingest:pause --run <uuid>
pnpm --filter @lib/db-map ingest:run --resume <uuid>
```

The first `Ctrl-C` also requests a graceful stop. Resume uses the same file and fixed record
selection, preserves errors from previous attempts, and selects unfinished steps directly in
PostgreSQL. New runs check existing artifacts in batches, without reactivating valid cache hits.
Resume continues past an earlier `--stop-after` unless you supply a new stop point. Changed file bytes require
a new file run. Keep the printed local journal path for diagnosing database/network outages.

Agents can run `ingest:run <file> --category <category> --record <source-record-id>
--stop-after normalize` or `--limit 3` to debug a small selection, then resume that same
selection through downstream stages. A successful run means its selected scope passed the
pipeline and lineage checks; it does not certify the entire category. Other source files,
blocked records, and data quality still need review.

Global consolidation is a separate, explicit choice: add `--consolidate` to a full file run.
It cannot be combined with `--record` or `--limit`. Do not use `--recluster` to resume.

The [ingestion runbook](data/poi-ingestion.md) owns command semantics, failure investigation,
category completeness, cleanup, and reprocessing. New source data should follow the
[capture spec](data/poi-research/capture-spec.md).

### Ingestion dashboard and file inventory

```bash
pnpm --filter @lib/db-map ingest:inventory --refresh
pnpm dev:ingestion
```

Open [the local ingestion dashboard](http://127.0.0.1:5001) to see every discovered file,
including files without an ingest run. Filter unfinished work, inspect errors, leave notes,
classify alternate/supporting files, and copy the exact next command. Full imports still run
in your terminal. File coverage, current execution, and changed/missing files are shown separately.
See the [dashboard guide](apps/ingestion/README.md) for completion semantics and controls.

## Mobile (Capacitor)

This app supports **web**, **iOS**, and **Android** from one codebase using [Capacitor 8](https://capacitorjs.com/).

### How it differs from Vite + Capacitor

Your Vite app (`gopass/apps/webapp`) builds a static `dist/` folder that Capacitor wraps in a native WebView. Next.js can do the same, but with an important constraint:

|                   | Vite + Capacitor                       | Next.js + Capacitor                                  |
| ----------------- | -------------------------------------- | ---------------------------------------------------- |
| Build output      | `dist/`                                | `out/` (static export)                               |
| API routes        | External backend (`VITE_API_BASE_URL`) | Same — API routes cannot run inside the native shell |
| Web deployment    | Static hosting                         | Full Next.js server (`npm run build && npm start`)   |
| Mobile deployment | `cap sync` copies static assets        | Same workflow                                        |

Capacitor has **no Node.js server at runtime** — only static HTML/JS/CSS in a WebView. The Next.js `/api/*` route handlers stay on a deployed server; the mobile app calls them via `NEXT_PUBLIC_API_URL`.

### Prerequisites

- Xcode (iOS) and/or Android Studio (Android)
- A deployed instance of this app (or local dev server) for the mobile app to reach `/api/*`

### One-time setup

```bash
pnpm install
pnpm --filter map cap:add:ios      # if ios/ does not exist yet
pnpm --filter map cap:add:android  # if android/ does not exist yet
```

### Build for mobile

Set `NEXT_PUBLIC_API_URL` to your deployed backend, then sync:

```bash
NEXT_PUBLIC_API_URL=https://your-deployed-app.example.com pnpm --filter map cap:sync
```

Open the native IDE:

```bash
pnpm --filter map cap:ios       # builds, syncs, opens Xcode
pnpm --filter map cap:android   # builds, syncs, opens Android Studio
```

### Live reload during development

1. For direct LAN access, start Next.js with `pnpm --filter map exec next dev --hostname 0.0.0.0 --port 4200`. Ordinary `pnpm dev` binds to loopback; private phone-browser access uses [Tailscale](working/local-development-tailscale.md).
2. Uncomment the `server.url` block in `capacitor.config.ts` and set your machine's LAN IP (e.g. `http://192.168.1.10:4200`)
3. Run `npx cap run ios` or `npx cap run android`

The native app loads from your dev server instead of the static `out/` bundle.

### Scripts

| Script                           | Description                                                                              |
| -------------------------------- | ---------------------------------------------------------------------------------------- |
| `pnpm --filter map build:mobile` | Static export to `out/` + `cap sync` (temporarily excludes `/api` routes from the build) |
| `pnpm --filter map cap:sync`     | Alias for `build:mobile`                                                                 |
| `pnpm --filter map cap:ios`      | Build, sync, open Xcode                                                                  |
| `pnpm --filter map cap:android`  | Build, sync, open Android Studio                                                         |

## Architecture

### Authentication Flow

The app uses a **guest-first** approach:

1. On first visit, the frontend calls `GET /api/me`, which returns the built-in `guest` user
2. The guest user has `tier: "free"` with access to all free basemap providers
3. User preferences (basemap choice, last viewport) are persisted to the database via `PATCH /api/me/preferences`
4. No login screen is shown — the map loads immediately
5. When real auth is added later (Supabase Auth, Clerk, etc.), the `resolveUserId()` function in `src/lib/auth.ts` switches from returning `'guest'` to extracting the real user ID from a JWT/session cookie
6. Guest preferences can be merged into the authenticated user's profile at that point

### Entitlement Model

Provider access is gated by a `tier` column on the `users` table:

- **Free tier:** All OpenFreeMap, Stadia, CARTO, and OpenTopoMap providers
- **Premium tier:** Free providers + Thunderforest Outdoors/Landscape

The server computes `allowedProviders` from the tier and returns it in `/api/me`. The client never decides access — it renders what the server allows.

## Project Structure

```
├── apps/map/
│   ├── src/
│   │   ├── app/                  # Next.js App Router + API routes
│   │   ├── auth/                 # Client auth context + hooks
│   │   ├── basemap/              # Provider registry + switcher
│   │   ├── map/                  # MapLibre UI components
│   │   └── lib/                  # App helpers (auth, config)
│   ├── ios/, android/            # Capacitor native shells
│   └── scripts/build-capacitor.ts
├── lib/db-map/
│   ├── migrations/               # Forward-only SQL migrations
│   ├── contracts/map-app.ts      # App-facing TypeScript contracts
│   ├── generated/                # Auto-generated types + JSON schemas
│   ├── sql/                      # Shared SQL query modules
│   └── scripts/                  # migrate, verify, seed tooling
└── scripts/                      # Repo-level helpers
```

## Adding a New Provider

Add an entry to the `PROVIDERS` array in `apps/map/src/basemap/providers.ts`:

```ts
{
  id: 'my-provider',
  label: 'My Provider',
  kind: 'vector',        // or 'raster'
  tier: 'free',           // or 'premium'
  maxZoom: 20,
  attribution: '© ...',
  getStyle: () => 'https://tiles.example.com/styles/my-style.json',
}
```

To change the default, update `DEFAULT_PROVIDER_ID`.

## Wiring Real Authentication

When you're ready to add real auth, the changes are minimal:

1. **Install your auth provider** (Supabase Auth, Clerk, etc.)
2. **Update `resolveUserId()`** in `apps/map/src/lib/auth.ts` to extract the real user ID from the request (JWT, session cookie, etc.)
3. **Create real users** in the `users` table when they sign up
4. **Merge guest preferences** into the new user's row on first login
5. **Update `AuthProvider.tsx`** to include auth headers in the `/api/me` fetch

The frontend auth hooks (`useAuth`, `useEntitlements`, `usePremiumKey`) already work with the server response shape — no changes needed.

## API Endpoints

| Method  | Path                                       | Description                                           |
| ------- | ------------------------------------------ | ----------------------------------------------------- |
| `GET`   | `/api/pois?bbox=w,s,e,n&zoom=N&category=X` | POIs in bounding box (GeoJSON)                        |
| `GET`   | `/api/pois/:id`                            | POI detail                                            |
| `GET`   | `/api/me`                                  | User profile + tier + allowed providers + preferences |
| `PATCH` | `/api/me/preferences`                      | Update user preferences (basemap, viewport)           |
| `GET`   | `/api/providers/:id/credentials`           | Provider API key (premium only, 403 for free)         |
| `GET`   | `/api/health`                              | Health check                                          |

### Ingestion progress and intervention

The loopback [ingestion dashboard](http://127.0.0.1:5001/) and agent CLI share one operations
snapshot. Use `pnpm --silent --filter @lib/db-map ingest:overview --json` for the current work,
interventions, next action, scan freshness, provider timing/cost and quality state. Pin a run with
`ingest:doctor --run <uuid> --json` for diagnosis. File output is paginated; summary counts cover
all discovered captures. See the [runbook](data/poi-ingestion.md#shared-agent-and-human-observability)
for the contract, drill-downs and audited record repair/quality commands.

Managed records progress concurrently through their dependencies, with a shared default of four
LLM requests, bounded embedding batches and serialized canonical writes. `--llm-concurrency N`
changes scheduling without changing a resumed cohort, normalization model or prompt. Full-file
completion requires final global verification; sampled quality acceptance is reported separately.

### Agent-operated long ingestion

Agents and humans run whole files the same way: `ingest:import-queue start` imports a list
of files one at a time. Ordinary Node owns waiting, hourly health checks and durable
results; no model is called while an import runs. The queue advances only after verified
whole-file completion, waits out the daily geocoding quota, and stops for a decision on
anything else. Full imports and resumes use `--unlimited` without an overall deadline.

See [agent operations](data/ingestion-agents.md) for the commands and recovery limits.
Manual foreground `ingest:run` remains available for bounded diagnostics. The dashboard
and audited inventory edits share classification state with the queue; no second mutable
status file is needed among captures.

## Private phone access through Tailscale

Run `pnpm dev:tailscale --background` from the repository root.
Use `pnpm dev:tailscale:status` and `pnpm dev:tailscale:stop` to manage it.
The shared tool lives in `~/git/tailscale-dev`; this project's setup and address
are in [the local Tailscale guide](working/local-development-tailscale.md).
