# POI ingestion and map roadmap

The goal is to help someone find a place worth visiting by category, location and, for events, date. The next release should bring reviewed botanical gardens to the public map while preserving its campground coverage. This roadmap supersedes the October and November work orders. Use the [operations runbook](../data/ingestion-agents.md) for current queue state, commands and recovery.

## Next work order for development

**Recover MusicBrainz shard 1 first.** This unblocks the existing two-file queue and exercises the same matching and publication path that RIDB needs. Then verify what a map user can find before adding another shard. The [private dashboard](../apps/ingestion/README.md#triage-a-stopped-run) exposes the run, its verifier, and queue ownership.

At 8:24 p.m. Central on December 2, map-dev reported zero confirmed workers. Queue `98786f50-83ea-4e28-827d-7e9a1c516b12` had one entry needing attention and one pending. The dashboard showed five unresolved runs and eleven recoveries. The work below follows the queue dependencies. Read-only HERDS, Critical Stages and BGCI reviews can proceed in parallel.

### 1. Confirm the failed match and its pending inputs

- [ ] Pin MusicBrainz run `030ce4b1-1f33-4142-8960-fb106d7cb2db` (2,000 records), execution `f615578a-d416-4e97-b1bf-8b890ce8f0c5`, supervisor job `b34d7d4e-7204-44cd-806d-b0df5b836463` and failed attempt `af1a9a61-433e-451b-80fe-2998a7cb47d2`. Refresh the overview before acting. These starting commands are read-only.

  ```sh
  pnpm --silent --filter @lib/db-map ingest:overview --json
  pnpm --silent --filter @lib/db-map ingest:status --run 030ce4b1-1f33-4142-8960-fb106d7cb2db --json
  pnpm --silent --filter @lib/db-map ingest:trace --source musicbrainz --record f1f76003-118b-4f5c-bbb1-a5999581a541 --json
  ```

- [x] The failed `match` attempt reached the [chosen canonical's rebuild](../lib/db-map/scripts/ingest/match.ts) and threw `lineage_invalid` while [assessing one of its active members](../lib/db-map/scripts/ingest/merge.ts). The run's `normalize` label reflects the earliest open stage. The incoming record's normalization matches its current observation. Its prior membership in Hamilton canonical `ea9bb6ef-d9fa-47c6-9242-14b094bb45ad` was retired for `normalization_changed`. Hamilton has six active POI members in the failed cohort, each pinned to its current observation with a pending normalize task. Five show `active_stale` and a normalization tied to an earlier observation. This fits the scheduler reaching match before sibling normalization. The rolled-back attempt did not persist the chosen canonical or offending member ID.
- [ ] Refresh that evidence against attempt timestamps. Check the [assessment's observation and normalization ownership rules](../lib/db-map/sql/location-assessments.ts) for the affected members. Also check existing memberships and last serving builds touched by the frozen cohort for stale active members outside it. The run can refresh its own pending tasks. An out-of-cohort dependency, mismatched pinned observation, or failed or quarantined normalization needs a specific disposition before proceeding. If the observed state does not support the scheduling explanation, reproduce the failure in isolation and capture the canonical, member and failed predicate.

### 2. Recover the existing shard with a normalization checkpoint

- [ ] Confirm the original file hash, extractor, frozen observations, [checkpoint compatibility](../data/poi-ingestion.md#outdated-data-re-ingest-never-upgrade), worker locks and queue ownership. A queue resume on `failed / stage_error` stops again. If the preflight confirms pending in-scope refreshes, use the managed supervisor on the same run. The first command can normalize the full 2,000-record cohort and make provider requests. It is a staged full-file continuation.

  | When the preceding gate has passed | Command |
  | --- | --- |
  | The preflight supports a normalization-first continuation and worker admission is open | `pnpm --silent --filter @lib/db-map ingest:supervise start -- --resume 030ce4b1-1f33-4142-8960-fb106d7cb2db --stop-after normalize --unlimited` |
  | That execution paused at `stop_after_normalize`, the relevant active members have current inputs or a recorded disposition, and no normalization issue blocks the cohort | `pnpm --silent --filter @lib/db-map ingest:supervise start -- --resume 030ce4b1-1f33-4142-8960-fb106d7cb2db --unlimited` |
  | Inventory is import-ready with no diagnostic hold, and MusicBrainz has verified whole-file coverage or the quota handoff below is ready | `pnpm --silent --filter @lib/db-map ingest:import-queue resume --queue 98786f50-83ea-4e28-827d-7e9a1c516b12` |

- [ ] Record each supervisor job and execution ID. At the normalization checkpoint, confirm the cohort stayed fixed. Check that each relevant active member's active normalization references its active observation, and reconcile changes to the five stale Hamilton memberships. Stop on a new lineage or provider failure, changed input, quarantine, or failed checkpoint. Keep the existing queue stopped until the blocker has a disposition. If the unrestricted continuation hits the daily geocoding quota, confirm the original queue still points to the same run and that its workers have stopped. Wait for the recorded reset plus the queue's two-minute grace before resuming the queue, then verify it continues that run. The stopped entry may lack the reset deadline and can relaunch immediately.
- [ ] After successful verification, reconcile the 2,000-record cohort against the verification receipt, exclusions and current coverage. Keep the MusicBrainz supervisor receipt, since the queue will record the separately verified file as `skipped_complete` and advance to RIDB.

### 3. Verify discoverability on map-dev

- [ ] Check Hamilton's known venue point and city alternative in the music-festival category, the failed record's resulting canonical or documented exclusion, and date filtering on a dated example.
- [ ] Reconcile RIDB's 5,979 raw facilities and 4,590 campground-type candidates with distinct source IDs, exclusions, verified items and published canonicals. Check category and viewport search and the detail responses for Cove Creek's street-address point and Moore's country fallback. Confirm precision flags and RIDB provenance through the [map API](../apps/map/src/app/api/pois/route.ts).
- **Ready to choose the next file when** MusicBrainz and RIDB have terminal receipts and current whole-file coverage. Save representative map query results, published category counts and any source-ID discrepancies. Production promotion remains an operator decision after testing.

### 4. Prevent another stop before the next festival refresh

- [ ] In disposable PostgreSQL, reproduce a current match joining a canonical with an active stale sibling, and repeat with the sibling already refreshed. Exercise the failed match followed by same-run continuation through verification. Verify that stale inputs cannot publish a new build, current inputs produce the correct assessment and build IDs, and a repeated match preserves canonical identity. Include a quarantined sibling and test that genuinely invalid lineage still fails. Use `pnpm test`, `pnpm --filter @lib/db-map ingest:test-location-assessment:integration` and `pnpm --filter @lib/db-map ingest:test-recovery` with the [isolated test setup](../lib/db-map/AGENTS.md#tests).
- [ ] Use that fixture to evaluate a dependency check before match. Any deferral needs to keep its task retryable, allow the sibling's prerequisites to advance under backpressure, and preserve the previous serving snapshot. A terminal blocked result quarantines the match today, and claiming success with an unchanged build can fail canonical verification. Keep the lineage check for corruption and use the [existing retry and exclusion workflow](../data/poi-ingestion.md#shared-agent-and-human-observability) for a sibling that cannot advance. Enter [maintenance](../data/poi-ingestion.md#process-control-and-maintenance) before modifying worker-visible code or data. After static and isolated checks, reopen admission with `pnpm --filter @lib/db-map ingest:control maintenance exit --token <owned-token>`. A live smoke, if needed, should use a separate bounded fixture with 1–5 records and all required inputs. The failed record alone cannot refresh its five siblings.

### 5. Close the other review decisions

| Review | Next decision |
| --- | --- |
| HERDS | Compare the 15 differing record–observation pairs in each of three 43-item frozen cohorts with their later verifiers. Deduplicate the review across runs. Record revised, intentionally removed and unexplained items, and keep exact-verification rules. |
| Critical Stages | Apply the [existing historical-row review](critical-stages-repair.md) to the 241 rows. Keep the old run pinned and use a new run for eligible rows on the current extractor. |
| BGCI | Review the five remaining retired records below as preparation for the garden release. |
| Next file | After shard 1 and RIDB, compare published places, location quality, duplicates, failures and provider use. Prefer shard 2 if the festival results justify it and the refresh ordering is covered. Otherwise measure one ready-to-verify file before expanding. |
| Dashboard | After a real recovery, add canonical and member identifiers to the run drawer if operators needed private logs to locate them. Consider a browser resume action once the drawer distinguishes failure, pause, quota wait and a verified file ready for queue advancement. |

## Development baseline on December 1, 2026

The checkout contains all 248 cataloged captures. At the last scan 154 present files were classified for import, 15 needed an eligibility or category decision, and 79 were supporting, alternate or ignored. Four historical campground test paths were absent. The following counts include the Biennale.com verification below. They measure whole-file structural coverage. Sample-based quality decisions are tracked separately.

| Import category | Unstarted | Partial | Ready to verify | Complete |
| --- | ---: | ---: | ---: | ---: |
| Music festival | 31 | 1 | 10 | 0 |
| Art fair | 2 | 0 | 13 | 10 |
| Art parade | 1 | 0 | 18 | 19 |
| Carnival | 3 | 0 | 25 | 11 |
| Botanical garden | 2 | 0 | 2 | 1 |
| Arboretum | 1 | 0 | 0 | 0 |
| Campground | 2 | 0 | 0 | 0 |
| Hostel | 0 | 0 | 0 | 2 |
| **Total** | **42** | **1** | **68** | **43** |

At that baseline, development published 14,002 POIs, including 4,246 botanical gardens and zero campgrounds. Production published 40,898, including one botanical garden and 38,371 campgrounds. Recompute these in each database by counting `canonical_pois` with `status = 'published'`, grouped by `canonical_categories.slug` via `canonical_pois.primary_category_id`. Use the [capture catalog](../data/poi-research/expected-captures.json) for expected files and `ingest:inventory --json` for current classifications and coverage.

## 1. Make the backlog actionable and prove the verification path

- **Implemented.** The overview reports present and missing totals. The private dashboard opens on present captures and keeps historical paths in the Missing view. Required captures absent at the last scan raise interventions. Those with an inventory entry also appear in Needs attention.
- **Verified on map-dev.** Ran the inventory's report-stage command for Biennale.com on December 1. Run `e5237c21-91b1-4d96-905d-66f382d712a3` finished with whole-file verification. A fresh inventory read showed 43/43 verified, 43 linked and zero exclusions. The run's provider ledger had zero calls. A Venice viewport search in the art-fair category returned the captured point for April–November 2024 and excluded this edition in December 2026. The colocated detail endpoint returned Venice. The detail API also preserved the captured dates, category and supplied point for São Paulo and Documenta. Documenta exposes a separate region-level point about 19 km from its supplied point. Inspect how alternate locations appear to a visitor before recording editorial acceptance.
- **Next.** Select the next verification file from current inventory. Prioritize files that share canonicals after their inputs settle. Read back file version, verified/total, exclusions and global verification after each run. Rebuilding a shared POI can invalidate an earlier receipt. Route BGCI to the targeted repair below. Make any grouped verification an explicit, finite file selection.
- Reconcile the catalog and audited inventory for the held Irish events, garden and campground sources. Preserve explicit operator decisions. Confirm both the expected disposition and category before flagging a mismatch.

## 2. Validate the two repairs before expanding their scope

| Source | First action | Evidence required to advance |
| --- | --- | --- |
| MusicBrainz shard 1 | Run `b20b8008-b5e5-40a8-ba6c-c7c5026a5b69` verified the Hamilton sample on map-dev, reused normalization, embedding and match evidence, and recorded zero provider calls. The map retained POI `ea9bb6ef-d9fa-47c6-9242-14b094bb45ad` and now shows the venue as the primary point, with the city-level point still visible. | Recover the existing whole-file v2 run using the work order above. Extractor v1 verified 2,000 records, and the v2 shard is still partial. Confirm whole-file coverage and sample venue and city fallback results before choosing the next shard. [Venue repair](https://github.com/paulshorey/map/pull/106) |
| BGCI GardenSearch | A bounded replay of Prague record 3903 on December 1 (run `fc5e80dd-c795-45c8-8693-0b0778a8cf84`) reactivated its original observation and verified its published garden. Development map detail shows BGCI attribution, the source point (50.12193, 14.41251) and the separate address-derived point. The first normalization succeeded with 6,232 input / 1,034 completion tokens. The compact truncation retry was unnecessary on this run. The file kept its 3,649-row extraction receipt and all six historical normalization exclusions. The inventory showed 3,614 published source records and five remaining normalization failures. | Review the five remaining retired records and apply the [single-record recovery procedure](../data/poi-ingestion.md#recover-one-reviewed-exclusion) to approved IDs. A fresh whole-file verification stops at a still-retired record because operator exclusions apply to the runs that recorded them. Resolve each remaining disposition before starting that verification. Check field-level provenance, especially survey attributes that can remain only in the original observation. [Normalization repair](https://github.com/paulshorey/map/pull/105) |

## 3. Filter raw captures before provider work

Build a provider-free intake report on the existing extractor. For each file, show its hash, extractor version, entity type, raw rows, stable identities, identity collisions, exclusions by reason and coverage of venue, locality, coordinates and dates. Keep the original row and citation for every disposition. Check the counts against hand-reviewed fixtures for a flat source, a wrapped source and a mixed source.

Use address-enriched RIDB as the first new development category. Of 5,979 facilities, 4,590 carry the Campground type. Keep individual campsite rows as child evidence. Two December 1 samples reached map-dev and were verified through the map detail API. Cove Creek (`10054711`, run `6ef5b2b8-a326-411c-8ca0-9a23101e78f4`) published a Quitman street-address point. Moore (`236553`, run `1b52baec-f1e8-4c5c-bf87-1c41aaffc1c6`) published a country-level fallback flagged `general_location` and `missing_address`. The reviewed facility file is already second in the stopped queue. Inspect its coverage and overlap after it finishes, then estimate geocoding demand for The Dyrt’s 43,272 rows. [RIDB assessment](ridb-addresses-20261106.md)

Next candidates are ArbNet (2,733 rows), IABG (2,115) and the international Wikipedia gardens capture (3,293). Group Wikidata rows by entity and recover OSM way/relation centers before their garden imports. Keep Irish mixed events and historical Critical Stages listings in review pending row-level category and location evidence. [Source readiness](source-ingestion-readiness.md) · [Critical Stages review](critical-stages-repair.md)

## 4. Release a reviewed category to the client map

1. Sample gardens across sources, countries and location precision, including suspected duplicates. Inspect category, name, sources, merged identity and coordinates against the capture. Record the sampled source IDs and a quality decision via the [review workflow](../data/poi-ingestion.md).
2. Design a category-scoped promotion with stable public identities, source attribution, a preview of inserts/updates/removals, and a tested rollback. Compare representative API responses and published counts in both environments. Inspect affected shared POIs and preserve existing campground identities and coverage. Preview the actual production delta before a release.
3. On the map, distinguish unknown event dates from confirmed dates and preserve permanent places in date-filtered searches. At the audit, 1,048 of 1,162 development carnivals had no start date. Test overlapping, out-of-window, unknown-date and permanent examples. Clarify whether a cluster counts places or markers. One world viewport returned 2,123 markers for 500 selected POIs. Keep source and inferred coordinates available in detail.
4. Record before/after counts by category, sampled IDs, inclusion in viewport/category/date searches and drawer evidence. A successful deployment alone does not establish category coverage.

## 5. Expand collection where it improves discovery

Prioritize dated organizer programmes and venue evidence for current events. Track category and country coverage, precise locations, confirmed future occurrences and source freshness to select the next captures. After the first reviewed category release, pilot parks and visitor sites in one region with the [National Park Service API](https://www.nps.gov/subjects/developer). Preserve the distinction between a park and its visitor sites. Measure how many distinct, locatable places the pilot adds before scaling it.
