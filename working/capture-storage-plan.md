# Plan: move large captures out of Git

Status: proposal, 2026-11-28. Nothing here is implemented. No data was moved, no
history was rewritten and no code was changed.

## Recommendation

Store every capture of 1 MiB or more in a private S3-compatible bucket
(Cloudflare R2), keyed by the SHA-256 of its bytes. Keep a small manifest in Git
that lists each of those files with its path, size and hash. A script fetches the
files into their existing `data/poi/...` paths, so the pipeline keeps reading the
same paths. Captures under 1 MiB stay in Git.

Today the rule selects 47 files that total 715 MiB, which is 98% of the bytes under
`data/poi/`.

Three reasons this fits the project better than Git LFS:

1. **The pipeline already identifies a file by its SHA-256.** The inventory scan and
   every run record the file's hash in the database, and the import queue compares
   the file on disk against it. A hash-keyed bucket uses the same identity from
   capture to run.
2. **Worktrees stop copying the data.** Each worktree checks out 729 MiB under
   `data/` today. A shared local cache makes extra worktrees nearly free.
3. **The goal is to collect far more data.** 715 MiB fits anywhere. The next
   country-scale extract will not fit in Git, and LFS meters every download.

Do not rewrite Git history. GitHub holds 151 MB in total and captures are about
106 MiB of it, so that is the most a rewrite could save. It would break every open
pull request, worktree and recorded commit ID.

## Decisions for the owner

Phase 0 cannot start until the first four are answered. The last two are
independent of the migration.

1. **Provider.** R2 is recommended. Git LFS is the second choice and Railway
   buckets the third; the reasons are under [Options compared](#options-compared).
2. **What decides where a capture lives: size alone, or the source too.** The
   recommended rule is size alone. Under it, a new capture smaller than 1 MiB is
   still committed to a public repository. If some sources should not be published
   at any size, say which, and the manifest will list those folders whole.
3. **Bucket visibility.** Private is recommended. Public read would let cloud
   agents and CI fetch without a credential, but keeps publishing the data, so it
   cannot be combined with keeping any source private under decision 2.
4. **Threshold.** 1 MiB is recommended. Moving every capture out is simpler to
   describe, but small captures would no longer show as diffs in pull requests, and
   a test or script that reads one would need a fetch or a fixture.
5. **Repository visibility.** The repository is public while the project is
   described as a private experiment. Every capture in it is published today.
6. **Local cleanup.** Whether to reclaim 706 MiB of unreferenced objects in the
   primary checkout. See [Local cleanup](#local-cleanup-separate-from-this-plan).

## What was measured

Measured on `main` at `51b6e81` on 2026-11-28. Sizes are binary: 1 MiB is
1,048,576 bytes. GitHub reports its own figure in MB.

| Fact                                               | Value                                                                                                       |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Tracked files under `data/` and `lib/db-map/data/` | 283 files, 773 MiB                                                                                          |
| Files of 1 MiB or more                             | 49 files, 759 MiB                                                                                           |
| Of those, captures under `data/poi/`               | 47 files, 715 MiB (749,503,187 bytes). These are the files to move                                          |
| Of those, GeoNames reference data                  | 2 files, 44 MiB, under `lib/db-map/data/geonames`. These stay                                               |
| Files under 1 MiB                                  | 234 files, 14 MiB                                                                                           |
| Largest file                                       | `rv_campgrounds_data/ridb/campsites_rv_hookup.csv`, 77.3 MiB                                                |
| Largest folder                                     | `data/poi/music-festivals`, 557 MiB. Its 16 MusicBrainz shards are 470 MiB                                  |
| Repository size reported by GitHub                 | 151 MB (`gh api repos/paulshorey/map --jq .size` returns 151130 KB)                                         |
| Reachable history of `main` in the local clone     | 146 MiB packed. Captures of 1 MiB or more, past and present, are 106 MiB of that; GeoNames files are 35 MiB |
| Local `.git` in the primary checkout               | 858 MiB (900 MB)                                                                                            |
| Data checked out into each worktree                | 729 MiB under `data/`                                                                                       |
| Repository visibility on GitHub                    | Public                                                                                                      |

Captures compress about ten times in Git: the 47 files are 715 MiB on disk and
71 MiB in the pack.

Two findings change the picture from the earlier review:

- **Most of the local `.git` is not capture history.** 706 MiB of the 858 MiB is one
  blob that no branch, stash or reflog refers to. GitHub's 151 MB shows it is not
  part of the pushed history. See
  [Local cleanup](#local-cleanup-separate-from-this-plan).
- **The remote is small.** The pressure comes from the per-file limit, worktree
  copies and future growth, not from today's clone size.

GitHub warns at 50 MiB per file, blocks at 100 MiB, and recommends repositories
ideally under 1 GB
([large files](https://docs.github.com/en/repositories/working-with-files/managing-large-files/about-large-files-on-github)).
It recommends single objects of 1 MB or less
([repository limits](https://docs.github.com/en/repositories/creating-and-managing-repositories/repository-limits)).
One capture is already past the warning, and 49 tracked files are past the
recommended object size.

## Options compared

| Option                             | Cost at 715 MiB                                           | What it solves                                                         | What it does not                                                                                                                          |
| ---------------------------------- | --------------------------------------------------------- | ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Keep in Git, add a size check      | Free                                                      | Stops an accidental file over 100 MiB                                  | Worktree copies, growth, and the 100 MiB ceiling itself                                                                                   |
| Git LFS on GitHub                  | Free up to 10 GiB stored and 10 GiB downloaded per month  | The file limit; checkout stays automatic; worktrees share one download | Every worktree still holds a full copy; each full download uses 0.7 GiB of the quota, and on a public repository anyone's download counts |
| **R2 bucket plus manifest in Git** | Free up to 10 GB; then $0.015 per GB-month; no egress fee | File limit, worktree copies, growth; same hash as the database         | Needs a small script and a credential; fetch is an explicit step                                                                          |
| DVC with an R2 remote              | Same storage cost                                         | Same as above, with an existing tool                                   | Adds a Python toolchain; its pointer files use MD5, not the SHA-256 the pipeline records                                                  |
| Railway bucket plus manifest       | $0.015 per GB-month; free egress and operations           | Same as R2                                                             | Lives in the project whose IaC plan currently proposes deleting its bucket (see below); no object locks                                   |

Notes on the options:

- **Git LFS.** Free and Pro accounts include 10 GiB of storage and 10 GiB of
  bandwidth per month. Beyond that it is $0.07 per GiB stored and $0.0875 per GiB
  downloaded, or LFS is disabled until the next month if no payment method is set
  ([LFS billing](https://docs.github.com/en/billing/concepts/product-billing/git-lfs)).
  Downloads by anyone, including forks and GitHub Actions, count against the
  repository owner. About 14 full downloads a month would use the bandwidth quota.
  Files can be up to 2 GB each on Free and Pro
  ([LFS limits](https://docs.github.com/en/repositories/working-with-files/managing-large-files/about-git-large-file-storage)).
  LFS objects in a public repository are public. LFS is the least work to adopt and
  a reasonable second choice.
- **R2.** The free tier is 10 GB-months of storage, 1 million write and 10 million
  read requests a month. Egress is free
  ([R2 pricing](https://developers.cloudflare.com/r2/pricing/)). At 100 GB the bill
  would be about $1.35 a month.
- **Railway buckets.** Storage costs the same as R2 and the API is S3-compatible,
  but versioning, object locks and lifecycle rules are not supported
  ([billing](https://docs.railway.com/storage-buckets/billing),
  [buckets](https://docs.railway.com/storage-buckets)). The deciding factor is
  local: [.railway/README.md](../.railway/README.md) records that the default
  Map/dev IaC plan proposes deleting the existing database and `Postgres-PITR`
  bucket, and that a whole-project apply treats an omitted resource as a deletion.
  Automatic applies cannot approve a deletion, but raw captures should not depend
  on that plan staying reconciled.
- **DVC.** It supports S3-compatible remotes through `endpointurl`
  ([DVC S3 remotes](https://doc.dvc.org/user-guide/data-management/remote-storage/amazon-s3)),
  and its pointer files record MD5 only
  ([.dvc files](https://doc.dvc.org/user-guide/project-structure/dvc-files)).
  It would work. The custom script is small because the pipeline already does the
  hashing, and it keeps one identity instead of two.
- **git-annex** was not evaluated in depth. Its symlinked working tree is a poor
  fit for the scan, which skips symlinks.

Because the script uses only the S3 API, the objects can be copied to another
S3-compatible provider later and the script pointed there with four environment
variables. The protection against deletion would need a replacement: Railway
buckets, for one, have no locks.

## Design

### Bucket layout

One private bucket, for example `poi-map-captures`. Each object key is
`sha256/<first two hex characters>/<full hash>` and holds the raw bytes. The
tooling never overwrites or deletes an object. A refreshed capture is a new object,
and the old version stays fetchable by the hash stored in
`research_source_file_versions.file_sha256`.

Two things enforce "never overwritten or deleted":

- Uploads send `If-None-Match: *`, which R2 supports, so a second upload to an
  existing key fails instead of replacing it.
- A [bucket lock rule](https://developers.cloudflare.com/r2/buckets/bucket-locks/)
  on the `sha256/` prefix with indefinite retention. R2 has no token that can write
  but not delete: the "Object Read & Write" permission includes deletion
  ([tokens](https://developers.cloudflare.com/r2/api/tokens/)). The lock rule is
  what stops a leaked or misused credential from deleting captures. Removing an
  object later, for example on a source owner's request, means lifting the rule in
  the dashboard first.

Objects are stored uncompressed in the first version. Identity is the hash of the
raw bytes, so compression can be added later without changing any hash.

### Manifest

One file, `data/capture-manifest.jsonl`, tracked in Git. It sits outside
`data/poi/` on purpose: the inventory scan treats every `.json`, `.jsonl`, `.csv`,
`.kml` and `.kmz` file under `data/poi/` as a capture.

One line per externalized file, sorted by path, so a refreshed capture is a
one-line diff:

```text
{"path":"data/poi/music-festivals/apis/musicbrainz_festivals_01_of_16.json","bytes":38384116,"sha256":"<64 hex>","captured_at":"2026-10-14"}
```

| Field         | Meaning                                                                              |
| ------------- | ------------------------------------------------------------------------------------ |
| `path`        | Repository-relative path; the same value as `research_ingest_inventory.logical_path` |
| `bytes`       | Exact size; the same value as `byte_size`                                            |
| `sha256`      | Hash of the raw bytes; the same value as `file_sha256`. This is the capture version  |
| `captured_at` | Optional date the source was captured, for people reading a diff                     |

Only the script writes the manifest. Every `path` is under `data/poi/`.

Size decides only for a file the manifest does not list yet. Once a path is in the
manifest it stays there, even if a later version is smaller than 1 MiB, until
someone removes it with `captures remove`.

The manifest does not replace
[`expected-captures.json`](../data/poi-research/expected-captures.json). That
catalog is reviewed by hand and says which captures should exist and how to treat
them. The manifest is generated and says exactly which bytes they are.

### What stays in Git

- The 213 files under 1 MiB in `data/poi/` (13 MiB): 201 captures and 12 notes and
  scripts. They stay reviewable as diffs in pull requests.
- READMEs, notes, the catalog and the manifest.
- `lib/db-map/data/geonames` (44 MiB) for now. It is reference data that code
  loads, not a capture, and the inventory scan never sees it. Moving it is a
  possible follow-up.

Manifest paths are listed in a generated block of the root `.gitignore`, which
`captures add` and `captures remove` maintain from phase 1 on. Ignoring a file that
Git still tracks changes nothing, so the block is harmless before the cutover.
After it, two checks keep the rule true:

- In CI: no tracked file under `data/poi/` is 1 MiB or larger, and Git tracks no
  path that the manifest lists. The second half catches a capture that was added to
  the manifest while its old version stayed in Git.
- In the checkout that holds the files: no extra file. A file under `data/poi/` is
  extra when the scan would read it and it is neither tracked by Git nor in the
  manifest, or when it is 1 MiB or more and not in the manifest. CI cannot see
  untracked files, so this one is done by `captures status` and by the scan guard
  below. A new small capture therefore has to be staged with `git add` before a
  scan.

### Commands

A root script, `scripts/captures.mjs`, run as `pnpm captures <command>`. It has no
database dependency. It uses `@aws-sdk/client-s3`, added as a root development
dependency, with region `auto`.

| Command                                         | What it does                                                                                                                                                               |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm captures status`                          | Lists each manifest file as present, absent or changed, and each extra file as defined above. Reads nothing remote.                                                        |
| `pnpm captures fetch [path...]`                 | Downloads absent files into the local cache, verifies the hash, then places them at their paths. Leaves a changed file alone and reports it. `--no-cache` skips the cache. |
| `pnpm captures fetch --replace [path]`          | For a changed file: moves the existing file into the cache under its own hash, then places the manifest version.                                                           |
| `pnpm captures fetch --version <sha256> <path>` | Places an earlier version of a capture from the bucket, for resuming a run that recorded that hash. Moves the existing file into the cache first, as `--replace` does.     |
| `pnpm captures verify`                          | Hashes every manifest file on disk. Exits non-zero on any absent, changed or extra file.                                                                                   |
| `pnpm captures add <path>`                      | Hashes a new or refreshed capture, uploads it, reads it back and compares the hash, then updates the manifest and the ignore block.                                        |
| `pnpm captures remove <path>`                   | Drops the path from the manifest and the ignore block. Leaves the file on disk and the object in the bucket.                                                               |
| `pnpm captures verify --remote`                 | Confirms every manifest object exists in the bucket with the right size. With `--hash`, downloads each object and compares its SHA-256.                                    |

Details an implementer needs:

- **Snapshot first.** `add` copies the file into the cache, then hashes and uploads
  that copy and nothing else. The key, the `Content-MD5` and the uploaded bytes
  therefore all come from the same bytes even if the file in the worktree changes
  afterwards. It compares the file's size, modified time and change time before
  and after the copy and stops if any differ, as the inventory scan does. That
  catches a change during the copy. It cannot tell that a writer has finished, so
  `add` is run only on a finished capture. In phase 1 the copy must also equal the
  tracked Git blob before it is uploaded. This matters because a wrong object
  under a locked key cannot be replaced.
- **Upload.** One `PutObject` per file with `Content-MD5` and `If-None-Match: *`.
  R2 lists both as supported on `PutObject`
  ([S3 compatibility](https://developers.cloudflare.com/r2/api/s3/api/)), so R2
  rejects an upload that was damaged in transit. Do not use multipart upload: a
  single upload can be 5 GiB
  ([limits](https://developers.cloudflare.com/r2/platform/limits/)) and the largest
  capture is 77 MiB.
- **Read-back.** After every upload `add` downloads the object and compares its
  SHA-256 with the file's. This is the check the design relies on; egress is free.
  An object that already exists counts as uploaded only after the same read-back.
- **SHA-256 on upload, if R2 takes it.** R2's documentation disagrees with itself.
  Its [release notes](https://developers.cloudflare.com/r2/platform/release-notes/)
  for 2023-06-16 say `PutObject` supports SHA-256 checksums, while the compatibility
  table does not list a checksum header for `PutObject` and marks SHA-256 as
  supported only for multipart composites. Phase 0 tries `ChecksumSHA256` with a
  correct and a wrong value. Only if R2 accepts the first and rejects the second
  does `add` send the header as well.
- **Placing a file.** `fetch` downloads to a temporary name in the cache, verifies
  the hash, then renames. It places the file in the worktree under a temporary name
  and renames it, so a scan never reads a half-written capture.
- **A refreshed capture.** After a pull changes a manifest line, the old file is
  still on disk and shows as changed. `fetch --replace` swaps it. Plain `fetch`
  will not, so a capture someone edited locally is never overwritten silently.
- **A removed or renamed capture.** `captures remove <old path>`, then delete the
  file or `captures add <new path>`. In another checkout that pulls the change, the
  old file is no longer ignored and shows as extra; delete it there.
- **The Git index.** The script never stages, unstages or untracks anything. Before
  the cutover the 47 files stay tracked. After it, a tracked capture that grows past
  1 MiB needs `captures add <path>` and then `git rm --cached <path>`; `add` prints
  that command when the path is tracked, and CI fails if it is skipped because Git
  still tracks a manifest path. A capture that shrinks below 1 MiB stays in the
  manifest.
- **A capture a run is reading.** `add`, `fetch --replace` and `fetch --version`
  change the bytes at a path. A run hashes the file when it starts and opens it
  again to extract, so a swap in between would let it record one version and read
  another. Treat these commands as a change to an in-use source: run them only when
  no import of that file is running, as the process-control procedure already
  requires.

Configuration comes from the shell, never from `.env`:
`CAPTURES_S3_ENDPOINT`, `CAPTURES_S3_BUCKET`, `CAPTURES_S3_ACCESS_KEY_ID` and
`CAPTURES_S3_SECRET_ACCESS_KEY`. On the Mac they live in `~/.secrets.sh`; cloud
agents receive them the same way they receive `DB_MAP_URL`. `status` and `verify`
need none of them.

`add` uploads before it writes the manifest line, so Git never names an object
that is not in the bucket.

### Local cache and worktrees

`fetch` stores each object once in `~/.cache/poi-map/captures/` (override with
`POI_CAPTURE_CACHE`) and places it in the worktree as a copy-on-write clone
(Node's `COPYFILE_FICLONE`). Cached objects are read-only; the copy placed in the
worktree is made writable, because scripts such as
`scripts/ridb-facility-addresses.py` rewrite a capture in place. On the Mac, where
APFS supports clones and the worktrees live, a second worktree then costs almost
no disk. Only a worktree that runs ingestion or needs a capture for a test has to
fetch at all.

On a filesystem without clones, which includes ext4 on most Linux hosts, the same
call makes a plain copy. A full fetch then holds the bytes twice, about 1.4 GiB:
once in the cache and once in the checkout, and again for each further worktree
that fetches. Hard links would avoid that but let an edit in one worktree change
the cache, so they are not used. A host with a single checkout can run
`captures fetch --no-cache`, which verifies each download and moves it straight
into place, for 715 MiB in total.

### How the pipeline verifies a file before use

The hashing already exists. The change is to compare against the manifest in one
shared helper, placed beside `hashSourceFile` in
`lib/db-map/scripts/ingest/source-file.ts`, and call it in three places:

| Place                                              | Today                                                                                                       | Added check                                                                                                                             |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Inventory scan (`lib/ingestion/inventory-scan.ts`) | Hashes every file; marks every inventory path it did not see missing                                        | After discovery and before any inventory write, fail the scan when the manifest and the disk disagree                                   |
| Import queue (`fileState` in `import-queue.ts`)    | Hashes the file and compares with the scanned hash                                                          | Also require the manifest hash; otherwise stop the entry as `needs_attention` with a named reason                                       |
| Run start and resume (`orchestrator.ts`)           | Hashes the file and records the version; a resume refuses a file whose hash is not the one the run recorded | A new run refuses to start when the hash is not the manifest's, and records the hash that passed the check. A resume keeps today's rule |

"The manifest and the disk disagree" means any of: a manifest file is absent, a
manifest file has a different hash, or there is an extra file as defined under
[What stays in Git](#what-stays-in-git). The error names the files and the command
to run (`captures fetch`, `captures fetch --replace` or `captures add`). The failed
scan is still recorded in `research_ingest_inventory_scans`, as scan failures are
today.

The scan guard matters most. The inventory is shared: without the guard, a refresh
from a worktree that has not fetched would mark the 47 captures missing for
everyone. The ingestion dashboard's refresh calls the same `refreshInventory`
function as `ingest:inventory --refresh`, so one guard covers both. A scan therefore
needs every manifest file present. Fetching only some paths is enough for tests and
for importing one file whose inventory row is current.

The guard checks a checkout against its own manifest. It does not make a scan from
a branch with a different set of captures safe for the shared inventory, which is
true today as well. Keep refreshing inventory from the primary checkout on `main`.

At run start, the hash that passed the manifest check is the one passed on to
create the run's file version, instead of hashing the path a second time.

A resume is checked against the hash its run recorded, not against the manifest.
Today a run cannot resume once its capture has been refreshed, because the old
bytes are gone from the working tree. With the bucket they are not. Both swaps
below change an in-use source, so each is done under the [process-control
procedure](../data/poi-ingestion.md#process-control-and-maintenance), with no
worker running:

1. `captures fetch --version <sha256> <path>` places the recorded version.
2. `ingest:supervise start -- --resume <run id> --unlimited` resumes the run with
   its checkpoints, as the
   [agent operations guide](../data/ingestion-agents.md) describes. Resume it
   directly: the import queue also requires the manifest's hash and would stop on
   the older version.
3. Wait until that run has finished or been stopped and its worker has exited. The
   start command returns while the job is still running, and the worker opens the
   file again to extract. Then `captures fetch --replace <path>` puts the current
   version back.

While the old version is in place the path shows as changed and scans stop, which
is the intended signal.

The bucket keeps every version that was ever added, and a run of a manifest capture
starts only when the file's hash is the manifest's. So a run of one of those
captures, made after the migration, can be repeated from the same bytes. That does
not extend to the smaller captures: a run reads whatever is on disk, and Git keeps
only what was committed, as today. Versions that were replaced before the
migration are not in the bucket, so `fetch --version` cannot supply them. A run
that recorded one can resume only if those exact bytes were committed, by restoring
the file from Git history, which this plan leaves intact. That is the same
condition as today. The scan's `git_commit` is recorded when Git is
available and is not needed for this.

### Tests and CI

Measured by moving the 47 files aside in a worktree and running the six unit test
files that name one of them, with no database or provider configured. Eight tests
fail, each with `ENOENT` on a capture:

| Test file                                            | Failing tests | Capture it needs                                                       |
| ---------------------------------------------------- | ------------- | ---------------------------------------------------------------------- |
| `lib/ingestion/registered-captures.test.ts`          | 2 of 2        | Festival Atlas JSON; RIDB facilities CSV, then OSM `caravan_sites.csv` |
| `lib/ingestion/source-file.test.ts`                  | 1 of 1        | The Dyrt CSV                                                           |
| `scripts/ingest/database-source-controls.test.ts`    | 1 of 1        | JamBase JSON                                                           |
| `scripts/ingest/extractors/musicbrainz.test.ts`      | 2 of 11       | MusicBrainz shard 01                                                   |
| `scripts/ingest/extractors/thatfestivalsite.test.ts` | 1 of 4        | That Festival Site JSON                                                |
| `scripts/ingest/location.test.ts`                    | 1 of 27       | JamBase JSON, then That Festival Site JSON                             |

Each test stops at its first missing file, so the second capture in a row was read
from the test's source, not seen in the failure. `scripts/ingest/test-extractors.ts`
(`ingest:test-extractors`) also stops, at the BGCI JSON. Even a test that only
resolves a path fails, because `resolveSourceFile` calls `stat` on the file.

The `Location regression` workflow runs `musicbrainz.test.ts` on every pull
request to `main` that touches `lib/db-map/`, so CI would turn red after the
cutover unless these tests change first. CI gets no bucket credential. Phase 2
therefore changes the tests:

- **Small committed fixtures** for the assertions a few records can carry: a
  handful of records cut from the capture, under 1 MiB, kept outside `data/poi/` so
  the inventory scan does not treat them as captures.
- **A way to supply fixture bytes under the registered path.** `resolveSourceFile`
  both calls `stat` on the real path and picks the extractor from it, so a test
  cannot simply point at a different file. The tests need a small seam for this,
  such as an optional root directory, which the scan already accepts.
- **Full-capture tests that skip when the capture is absent.** The That Festival
  Site test asserts exactly 1,415 records and that every ID is unique, which no
  small fixture can show. It and the BGCI smoke script keep reading the real file,
  report a skip when it is not there, and run in the phase 3 check with the
  captures fetched.

Only the test files that name a large capture were run this way. Phase 2's
acceptance check covers the rest: every unit test and the CI workflow pass in a
checkout with none of the 47 files.

### Privacy and licensing

- The repository is public, so every capture in it is published today. That
  includes listings collected from commercial sites such as The Dyrt, JamBase and
  Songkick.
- A private bucket stops new captures of 1 MiB or more from being published.
  Smaller captures are still committed, so they are still published while the
  repository is public. Decisions 2 and 5 cover this.
- Moving a file out does not unpublish what is already in Git history.
- No capture was reviewed for personal data as part of this plan.
- Source notes should keep recording the source URL and licence, as
  [data/AGENTS.md](../data/AGENTS.md) already asks.

## Git history

Leave it. Captures of 1 MiB or more, past and present, take 106 MiB of the 146 MiB
of packed history on `main`, so removing them would save at most that much of a 151
MB repository. It would also change every commit ID. That breaks open pull requests
and worktrees, the commit IDs stored in
`research_ingest_inventory_scans.git_commit`, and links in merged pull requests.
Old captures staying in history is also a free backup of today's files.

Rewrite only if a source owner asks for removal or the published captures become a
licensing problem. That is a separate decision with its own plan.

### Local cleanup, separate from this plan

One blob accounts for 706 MiB of the primary checkout's 858 MiB `.git`
(`21ae84e193330ad290cab2008c1f0fbd3418757e`). It starts with a ZIP header but does
not open as an archive, so it is probably a truncated download that was once
staged. `git fsck --unreachable` lists it: no branch, stash, reflog or index refers
to it.

`git gc --prune=now` would reclaim the space. No reflog needs expiring first, so
the two old stashes and the reflogs are unaffected. The command also permanently
deletes about 130 other unreferenced objects, including 15 commits that no branch
or reflog reaches. They total under 1 MiB. The count moves while agents use the
repository, so list them again with `git fsck --unreachable` at a quiet moment
before pruning. This needs the owner's confirmation and is not part of the
migration.

## Phased migration

The table assumes the recommended answers: R2, size alone, a private bucket and a
1 MiB threshold. A different threshold or a source rule changes which files phases
1 to 3 handle, including which tests need a fixture, so the list is recomputed
from the approved rule before phase 1. Another
S3-compatible provider changes phase 0 and how objects are protected from deletion.
Git LFS is a different migration, with tracked pointer files instead of a script
and a manifest, and would need its own plan.

Each phase is its own pull request. The pipeline was idle when this was written;
phases 2 and 3 follow the [process-control
procedure](../data/poi-ingestion.md#process-control-and-maintenance).

| Phase | Change                                                                                                                                                                                                                | Check                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Rollback                                                |
| ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------- |
| 0     | Owner answers decisions 1 to 4. Create the bucket, the lock rule on `sha256/` and an "Object Read & Write" token scoped to that bucket.                                                                               | With the token: one test object uploads and downloads; an upload with a wrong `Content-MD5` is rejected; a second upload to the same key is rejected both with and without `If-None-Match`, and so is a delete; `ChecksumSHA256` is tried with a correct and a wrong value, and the header is used only if R2 accepts the first and rejects the second.                                                                                                                                                      | Lift the lock rule and delete the bucket.               |
| 1     | Add the script and the manifest. Upload every tracked file under `data/poi/` of 1,048,576 bytes or more: 47 files, 749,503,187 bytes at `51b6e81`. They stay tracked in Git; the script does not touch the Git index. | Each manifest hash equals the hash of the tracked blob (`git cat-file blob HEAD:<path>`). `captures verify --remote --hash` passes, so every object was downloaded and re-hashed.                                                                                                                                                                                                                                                                                                                            | Revert the pull request. Nothing depends on it yet.     |
| 2     | Add the shared manifest check to the scan, import queue and run start. Change the tests listed above: small fixtures, and a skip for the two that need a whole capture.                                               | Unit tests for the guard with temporary folders. Every unit test and the CI workflow pass with the 47 files moved aside. One bounded smoke of 1 to 5 records with the files in place.                                                                                                                                                                                                                                                                                                                        | Revert the pull request.                                |
| 3     | Cut over: untrack the 47 files with `git rm --cached` and add the two CI checks. Update `data/AGENTS.md`, which says to keep raw source files committed, and the scripts that write a large capture.                  | Before merging, in the cutover branch's worktree: every manifest hash still equals the hash of the tracked blob, so a capture refreshed since phase 1 has been added again; `captures verify --remote --hash` passes again; then, with the 47 files moved aside and an empty cache, `captures fetch` restores them, `captures verify` passes and the full-capture tests pass. After merging, in the primary checkout: `captures fetch`, `captures verify`, refresh inventory, zero missing or changed files. | Revert the commit. Git restores the files from history. |
| 4     | Follow-ups: optional `captures fetch` in `scripts/agent-env.sh setup`, compression, the GeoNames reference data.                                                                                                      | Per change.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Per change.                                             |

Cautions for phase 3:

- When a checkout pulls the cutover commit, Git deletes the 47 files from that
  working tree because they are no longer tracked. Run `captures fetch` straight
  afterwards. The bytes and hashes are identical, so inventory coverage is
  unaffected; only the modified time changes.
- The same happens each time a worktree switches from a commit before the cutover
  to one after it. With the cache filled, the fetch is a local copy.
- A branch that changed one of the 47 files before the cutover gets a conflict when
  it merges `main`. Resolve it by deleting the file from Git and running
  `captures add` on the new version.
- Do the cutover with no import running.

## Checked for this plan

These were open questions in the first draft and are now answered:

- **Does R2 validate an upload against a SHA-256?** Its documentation is not
  consistent on this, so the design does not depend on it. `Content-MD5` covers the
  transfer and a read-back covers the stored bytes. Multipart uploads do not carry a
  whole-file SHA-256 at all, so the script uploads in one request.
- **Can an R2 token be denied delete?** No. A bucket lock rule gives the protection
  instead.
- **Git LFS per-file limit.** 2 GB on Free and Pro, 4 GB on Team, 5 GB on
  Enterprise Cloud.
- **Which tests read large captures.** Listed under [Tests and CI](#tests-and-ci).

## Not verified

- R2 behaviour on the real account: that a wrong `Content-MD5` is rejected, whether
  `ChecksumSHA256` is accepted on `PutObject`, and that the lock rule rejects
  deletes and overwrites made through the S3 API. All three are phase 0 checks.
  Cloudflare's documentation does not say whether lock rules cost anything.
- Whether the Cloudflare account already has R2 enabled.
- Railway's free allowance. Its billing page gives the free plan 10 GB-months
  against the plan's $1 credit and describes no allowance on paid plans. Its
  changelog was not re-read.
- Tests that depend on a large capture without naming it.
- Whether any capture holds personal data.
