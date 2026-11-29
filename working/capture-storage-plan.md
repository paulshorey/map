# Plan: move large captures out of Git

Status: proposal, 2026-11-28. Nothing here is implemented. No data was moved, no
history was rewritten and no code was changed.

## Recommendation

Store every capture of 1 MiB or more in a private S3-compatible bucket
(Cloudflare R2), keyed by the SHA-256 of its bytes. Keep a small manifest in Git
that lists each of those files with its path, size and hash. A script fetches the
files into their existing `data/poi/...` paths, so the pipeline keeps reading the
same paths. Captures under 1 MiB stay in Git.

Three reasons this fits the project better than Git LFS:

1. **The pipeline already identifies a file by its SHA-256.** The inventory scan,
   the import queue and the orchestrator each hash the file and store the hash in
   the database. A hash-keyed bucket uses the same identity from capture to run.
2. **Worktrees stop copying the data.** Each worktree checks out 729 MB of captures
   today. A shared local cache makes extra worktrees nearly free.
3. **The goal is to collect far more data.** 0.76 GB fits anywhere. The next
   country-scale extract will not fit in Git, and LFS meters every download.

Do not rewrite Git history. It would save about 170 MB on GitHub and break every
open pull request, worktree and recorded commit ID.

## What was measured

| Fact                                         | Value                                                                           |
| -------------------------------------------- | ------------------------------------------------------------------------------- |
| Tracked data under `data/` and `lib/db-map/data/` | 773 MB in 284 files                                                        |
| Files of 1 MiB or more                       | 49 files, 759 MB (98% of the bytes)                                             |
| Files under 1 MiB                            | 235 files, 14 MB                                                                |
| Largest file                                 | `rv_campgrounds_data/ridb/campsites_rv_hookup.csv`, 77.3 MiB                    |
| Largest folder                               | `data/poi/music-festivals`, 557 MB (sixteen MusicBrainz shards of about 33 MB)  |
| Repository size reported by GitHub           | 151 MB                                                                          |
| Reachable history in the local clone         | 223 MB on disk (captures compress 6 to 11 times)                                |
| Local `.git`                                 | 1.4 GB                                                                          |
| Data copied into each new worktree           | 729 MB                                                                          |
| Repository visibility on GitHub              | Public                                                                          |

Two findings change the picture from the earlier review:

- **The 1.4 GB local `.git` is not capture history.** About 1.2 GB of it is two ZIP
  files (740 MB and 516 MB) that were once added to the object store and are in no
  branch. They were never pushed. See [Local cleanup](#local-cleanup-separate-from-this-plan).
- **The remote is small.** GitHub holds 151 MB. The pressure comes from the file
  limit, worktree copies and future growth, not from today's clone size.

GitHub warns at 50 MiB per file and blocks at 100 MiB. It recommends single objects
of 1 MB or less, and repositories ideally under 1 GB
([large files](https://docs.github.com/en/repositories/working-with-files/managing-large-files/about-large-files-on-github),
[repository limits](https://docs.github.com/en/repositories/creating-and-managing-repositories/repository-limits)).
One capture is already past the warning, and 49 are past the recommended object size.

## Options compared

| Option                              | Cost at 0.76 GB                                                    | What it solves                                                           | What it does not                                                                                                   |
| ----------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| Keep in Git, add a size check       | Free                                                               | Stops an accidental file over 100 MiB                                    | Worktree copies, growth, and the 100 MiB ceiling itself                                                            |
| Git LFS on GitHub                   | Free up to 10 GiB stored and 10 GiB downloaded per month           | The file limit; checkout stays automatic; worktrees share one LFS store  | Each fresh clone or CI checkout downloads 0.76 GiB against the monthly quota; objects on a public repo are public  |
| **R2 bucket plus manifest in Git**  | Free up to 10 GB; then $0.015 per GB-month; no egress fee          | File limit, worktree copies, growth; same hash as the database           | Needs a small script and a credential; fetch is an explicit step                                                   |
| DVC with an R2 remote               | Same storage cost                                                  | Same as above, with an existing tool                                     | Adds a Python toolchain; its pointer files use MD5, not the SHA-256 the pipeline records                           |
| Railway bucket plus manifest        | $0.015 per GB-month; free egress and operations                    | Same as R2                                                               | Lives in the project whose IaC plan currently proposes deleting its bucket (see below)                             |

Notes on the options:

- **Git LFS.** Free and Pro accounts include 10 GiB of storage and 10 GiB of
  bandwidth per month. Beyond that it is $0.07 per GiB stored and $0.0875 per GiB
  downloaded, or LFS stops until the next month if no payment method is set
  ([LFS billing](https://docs.github.com/en/billing/concepts/product-billing/git-lfs)).
  About 13 full downloads a month would use the bandwidth quota. LFS is the least
  work to adopt and a reasonable second choice.
- **R2.** The free tier is 10 GB-months of storage, 1 million write and 10 million
  read requests a month. Egress is free
  ([R2 pricing](https://developers.cloudflare.com/r2/pricing/)). At 100 GB the bill
  would be about $1.35 a month.
- **Railway buckets.** Pricing matches R2 and the API is S3-compatible, but
  versioning, object locks and lifecycle rules are not supported
  ([billing](https://docs.railway.com/storage-buckets/billing),
  [buckets](https://docs.railway.com/storage-buckets)). The deciding factor is
  local: [.railway/README.md](../.railway/README.md) records that the default IaC
  plan proposes deleting the existing database and `Postgres-PITR` bucket, and that
  a whole-project apply treats an omitted resource as a deletion. Raw captures
  should not sit inside that blast radius.
- **DVC.** It supports S3-compatible remotes through `endpointurl`
  ([DVC S3 remotes](https://doc.dvc.org/user-guide/data-management/remote-storage/amazon-s3)).
  It would work. The custom script is small because the pipeline already does the
  hashing, and it keeps one identity instead of two.
- **git-annex** was not evaluated in depth. Its symlinked working tree is a poor
  fit for the scan, which deliberately does not follow symlinks.

Because the design uses only the S3 API, the bucket provider can change later by
changing four environment variables.

## Design

### Bucket layout

One private bucket, for example `poi-map-captures`. Each object key is
`sha256/<first two hex characters>/<full hash>` and holds the raw bytes. Objects
are never overwritten or deleted by the tooling. A refreshed capture is a new
object, and the old version stays fetchable by the hash stored in
`research_source_file_versions.file_sha256`.

Objects are stored uncompressed in the first version. Identity is the hash of the
raw bytes, so compression can be added later without changing any hash.

### Manifest

One file, `data/capture-manifest.jsonl`, tracked in Git. It sits outside
`data/poi/` on purpose: the inventory scan treats every `.json`, `.jsonl` and
`.csv` file under `data/poi/` as a capture.

One line per externalized file, sorted by path, so a refreshed capture is a
one-line diff:

```json
{"path":"data/poi/music-festivals/apis/musicbrainz_festivals_01_of_16.json","bytes":38384116,"sha256":"<64 hex>","captured_at":"2026-10-14"}
```

| Field         | Meaning                                                                                   |
| ------------- | ----------------------------------------------------------------------------------------- |
| `path`        | Repository-relative path; the same value as `research_ingest_inventory.logical_path`      |
| `bytes`       | Exact size; the same value as `byte_size`                                                 |
| `sha256`      | Hash of the raw bytes; the same value as `file_sha256`. This is the capture version       |
| `captured_at` | Optional date the source was captured, for people reading a diff                          |

The manifest does not replace
[`expected-captures.json`](../data/poi-research/expected-captures.json). That
catalog is reviewed by hand and says which captures should exist and how to treat
them. The manifest is generated and says exactly which bytes they are.

### What stays in Git

- Captures under 1 MiB (235 files, 14 MB). They stay reviewable as diffs in pull
  requests, and the tests that read small captures keep working without a fetch.
- READMEs, notes, the catalog and the manifest.
- `lib/db-map/data/geonames` (44 MB) for now. It is reference data that code
  loads, not a capture. Moving it is a possible follow-up.

Externalized paths are listed in `.gitignore`. A check fails when a tracked file
under `data/` is 1 MiB or larger, or when a file on disk is that large and is
missing from the manifest.

### Commands

A root script, `scripts/captures.mjs`, with no database dependency:

| Command                          | What it does                                                                                           |
| -------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `pnpm captures status`           | Lists each manifest file as present, absent or changed. Reads nothing remote.                          |
| `pnpm captures fetch [path...]`  | Downloads absent files into the local cache, verifies the hash, then places them at their paths.       |
| `pnpm captures verify`           | Hashes every manifest file on disk. Exits non-zero on any absent or changed file.                      |
| `pnpm captures add <path>`       | Hashes a new or refreshed capture, uploads it, confirms the remote object, then updates the manifest.  |
| `pnpm captures verify --remote`  | Confirms every manifest object exists in the bucket with the right size.                               |

Configuration comes from the shell, never from `.env`:
`CAPTURES_S3_ENDPOINT`, `CAPTURES_S3_BUCKET`, `CAPTURES_S3_ACCESS_KEY_ID` and
`CAPTURES_S3_SECRET_ACCESS_KEY`. On the Mac they live in `~/.secrets.sh`; cloud
agents receive them the same way they receive `DB_MAP_URL`.

`add` uploads before it writes the manifest line, so Git never names an object
that is not in the bucket.

### Local cache and worktrees

`fetch` stores each object once in `~/.cache/poi-map/captures/` (override with
`POI_CAPTURE_CACHE`) and places it in the worktree as a copy-on-write clone, which
APFS supports. Linux hosts fall back to a plain copy. Cached objects are read-only.
A second worktree then costs almost no disk, and only a worktree that runs
ingestion needs to fetch at all.

### How the pipeline verifies a file before use

The hashing already exists. The change is to compare against the manifest in one
shared helper, placed beside `resolveSourceFile` in
`lib/db-map/scripts/ingest/source-file.ts`, and call it in three places:

| Place                                                   | Today                                                              | Added check                                                                                                         |
| ------------------------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| Inventory scan (`lib/ingestion/inventory-scan.ts`)      | Hashes every file; marks any path it does not see as missing       | Refuse to write a scan when a manifest file is absent or its hash differs, and say to run `captures fetch`          |
| Import queue (`fileState` in `import-queue.ts`)         | Hashes the file and compares with the scanned hash                 | Also require the manifest hash; otherwise stop the entry as `needs_attention` with a named reason                   |
| Run start and resume (`orchestrator.ts`)                | Hashes the file; a resume refuses a changed file                   | Refuse to start when the hash is not the manifest's                                                                 |

The scan guard matters most. Without it, refreshing inventory from a worktree that
has not fetched would mark 49 captures as missing.

Each scan already records its Git commit. Commit, manifest and hash together
reconstruct the exact inputs of any past run.

### Tests and CI

Several tests name large captures, including a MusicBrainz shard and the RIDB and
OSM campground files. Most appear to resolve paths without reading content; that
was checked by search only, not by running them without the files. Phase 2 audits
each one. A test that needs real bytes either moves to a small committed fixture or
runs only where captures are fetched. CI should not need bucket credentials for
unit tests.

### Privacy and licensing

- The repository is public, so every capture in it is published today. That
  includes listings collected from commercial sites such as The Dyrt, JamBase and
  Songkick.
- A private bucket stops new captures from being published. It does not unpublish
  what is already in Git history.
- No capture was reviewed for personal data as part of this plan.
- Source notes should keep recording the source URL and licence, as
  [data/AGENTS.md](../data/AGENTS.md) already asks.

## Git history

Leave it. Rewriting would remove at most about 170 MB from GitHub and would change
every commit ID. That breaks open pull requests and worktrees, the commit IDs
stored in `research_ingest_inventory_scans.git_commit`, links in merged pull
requests, and 84 local tool references. Old captures staying in history is also a
free backup of today's files.

Rewrite only if a source owner asks for removal or the published captures become a
licensing problem. That is a separate decision with its own plan.

### Local cleanup, separate from this plan

The two ZIP blobs account for about 1.2 GB of the local `.git`. One is reachable
only from a reflog entry and the other from nothing. Expiring reflogs and running
`git gc --prune=now` would reclaim the space. It also permanently deletes any
other unreferenced work, and the checkout holds two old stashes, so this needs the
owner's confirmation and is not part of the migration.

## Phased migration

Each phase is its own pull request. The pipeline was idle when this was written;
phases 2 and 3 follow the
[process-control procedure](../data/poi-ingestion.md#process-control-and-maintenance).

| Phase | Change                                                                                                                                                                   | Check                                                                                               | Rollback                                                           |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| 0     | Owner decides the open questions below. Create the bucket and a scoped credential.                                                                                       | Credential can write and read one test object.                                                      | Delete the bucket.                                                 |
| 1     | Add the script and the manifest. Upload all 49 files. They stay tracked in Git.                                                                                          | `captures verify --remote` passes. Manifest hashes equal the hashes of the tracked files.           | Revert the pull request. Nothing depends on it yet.                |
| 2     | Add the shared manifest check to the scan, import queue and run start. Audit the tests that name large captures.                                                         | Unit tests with temporary folders. One bounded smoke of 1 to 5 records.                             | Revert the pull request.                                           |
| 3     | Cut over: untrack the 49 files, add ignore rules and the size check. Update `data/AGENTS.md`, which currently says to keep raw source files committed.                   | In the primary checkout: `captures fetch`, `captures verify`, refresh inventory, zero missing or changed files. | Revert the commit. Git restores the files from history.  |
| 4     | Follow-ups: optional `captures fetch` in `scripts/agent-env.sh setup`, compression, the GeoNames reference data.                                                         | Per change.                                                                                         | Per change.                                                        |

One caution for phase 3: when a checkout pulls the cutover commit, Git deletes the
49 files from that working tree because they are no longer tracked. Run
`captures fetch` straight afterwards. The bytes and hashes are identical, so
inventory coverage is unaffected; only the modified time changes. Do the cutover
with no import running.

## Decisions for the owner

1. **Provider.** R2 is recommended. Railway buckets and LFS are the alternatives.
2. **Bucket visibility.** Private is recommended. Public read would let cloud
   agents and CI fetch without a credential, but keeps publishing the data.
3. **Repository visibility.** The repository is public while the project is
   described as a private experiment. Making it private is independent of this plan.
4. **Threshold.** 1 MiB is recommended. Moving every capture out is simpler to
   describe but loses diffs and makes every test fetch.
5. **Local cleanup.** Whether to reclaim the 1.2 GB of unreferenced objects.

## Not verified

- Whether R2 validates an upload against a supplied SHA-256 checksum, and whether
  an API token can be denied delete permission. Both affect how `add` protects
  objects and should be checked in phase 0.
- Git LFS per-file size limits were not looked up.
- The Railway free allowance differs between its changelog and billing page.
- Which tests read the content of large captures, as noted above.
