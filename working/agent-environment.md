# Cloud AI agent environment

Portable bootstrap for a second agent host (Codex Cloud, Claude Code Cloud, and
similar). This Cursor environment already injects secrets and runs `pnpm install`;
the other service needs an explicit setup script.

## What to paste into the other service

Setup / install field (repository already checked out):

```bash
bash scripts/agent-env.sh setup
```

Optional maintenance field (cached container / resume):

```bash
bash scripts/agent-env.sh maintenance
```

Optional start field, if the host keeps processes running:

```bash
bash scripts/agent-env.sh start
```

`setup` is idempotent. It does **not** start a blocking dev server; Codex/Claude
setup scripts must exit. Use `start` only when the host has a separate start hook.

## Host configuration

Set these as environment variables that remain available after setup. On Codex,
prefer environment variables over secrets: Codex secrets are setup-only. This
script copies present values into `~/.config/poi-map/agent.env` (mode 600) and
sources that file from `~/.bashrc` / `~/.profile`.

Required:

- `DB_MAP_URL` — same shared PostgreSQL this project already uses

For ingestion work, also inject:

- `LOCATIONIQ_API_KEY`
- `JINA_API_KEY`
- `FIREWORKS_API_KEY`

The default LLM is Fireworks GLM Flash with a 256-token thinking allowance. Remove old
`LLM_PROVIDER=deepinfra`, `LLM_MODEL`, and DeepInfra `LLM_BASE_URL` overrides from the
host's injected/persisted configuration when switching. The setup script preserves
explicit overrides; it cannot safely guess which existing values should be replaced.
Provider behavior and token/cost limits are documented in the
[ingestion runbook](../data/poi-ingestion.md#fireworks-deepseek-configuration).

Older generated `agent.env` files can retain the previous DeepSeek model and 2,048-token
thinking setting. An explicit value cannot reliably be distinguished from an old default,
so ordinary setup preserves it. To deliberately migrate just model/thinking settings to
the current code defaults, use `bash scripts/agent-env.sh setup --reset-llm-defaults`.
This opt-in resets `LLM_MODEL` and `LLM_THINKING_BUDGET_TOKENS`, preserves credentials and
other provider settings, and rewrites the managed environment through normal setup. It does
not run on this Mac during repository validation. `bash scripts/agent-env.test.sh` checks
preservation and migration using only temporary files and fake values.

Optional:

- `RAILWAY_TOKEN` — task-injected `dev` project token for authorized Railway operations, with `RAILWAY_API_TOKEN` unset; never persist it in `agent.env`, print or commit
- `THUNDERFOREST_API_KEY`
- `NEXT_PUBLIC_API_URL` — only for Capacitor/mobile builds

Allow outbound network to the database host during the agent phase. Agent-phase
internet is often off by default; a remote `DB_MAP_URL` will fail without it.

Isolated fallback when the shared database cannot be reached:

```bash
bash scripts/agent-env.sh setup --local-db
```

`--local-db` deliberately overrides an injected `DB_MAP_URL`. Use it on cloud
hosts whose HTTP/HTTPS egress proxy cannot carry PostgreSQL TCP traffic. The
remote value is not printed or used, and the generated agent environment points
at the isolated local database.

`--seed` runs `pnpm db:seed:replace-manual-pois`: it replaces directly inserted
(`origin = 'manual'`) POIs with the sample set and never deletes pipeline-built
ones. It is refused against a remote URL. Combine it with `--local-db` only.

`setup` applies only unrecorded migration filenames. The shared database already
has the current files applied; the rewritten baseline checksum does not match
`schema_migrations_cursor`. The script skips remigrating in that case and
checks that the required map tables exist.

## After setup

```bash
bash scripts/agent-env.sh check
pnpm --filter @lib/db-map ingest:status
pnpm dev                    # map at http://127.0.0.1:4200
pnpm dev:ingestion          # dashboard at http://127.0.0.1:5001
```

Do not launch full ingestion from an expensive model. Follow root `AGENTS.md`.

## Implementation

- The JavaScript install normally runs the frozen pnpm install. If Railway
  CLI's binary downloader fails behind a cloud host's HTTP proxy, the bootstrap
  repeats the install without lifecycle scripts, rebuilds the approved
  `esbuild` and `sharp` packages, and downloads the exact CLI version pinned
  in `package.json` with proxy-aware `curl`. It verifies
  `railway --version`; do not replace it with an unpinned global CLI install.
- [scripts/agent-env.sh](../scripts/agent-env.sh) — install, persist env, migrate, build, run
- [scripts/sql-check-postgres-client-version.sh](../scripts/sql-check-postgres-client-version.sh) — `pg_dump` must match the server major (currently 18)
