# POI ingestion and map roadmap

The goal is to help someone find a place worth visiting by category, location and, for events, date. The next release should bring reviewed botanical gardens to the public map while preserving its campground coverage. This roadmap supersedes the October and November work orders. Use the [operations runbook](../data/ingestion-agents.md) for current queue state, commands and recovery.

## Next work order for development

**Check the saved development import queue first.** The December 12 inspection confirmed successful imports for MusicBrainz shards 1–8, RIDB campgrounds, Viberate and Resident Advisor. The saved queue stopped on shard 9, with shards 10–16 pending. The [private dashboard](../apps/ingestion/README.md#triage-a-stopped-run) exposes runs, verifiers and queue ownership.

### 0. Import queue `f6b41cc2-78c1-4cf5-8c4f-aca5429fa355` (handoff, December 4)

The queue runs as a detached process on the Mac. It needs no agent and survives a closed terminal or ended agent session, but not a reboot, a closed lid or loss of power; each import worker holds `caffeinate -i -s` while it runs. It waits out the daily LocationIQ quota (5,000 requests, reset 00:00 UTC) by itself, and each file's worker starts from the current checkout.

- **Order:** MusicBrainz shard 2, Viberate, Resident Advisor, then MusicBrainz shards 03–16, one file at a time.
- [x] **MusicBrainz shard 2** (run `79e3487f-bdaf-4267-8503-27e516e8ee7c`): `complete` at 09:08 UTC; 1,953 published, 47 unlocated drops, 148 located from related events. Three records quarantined on truncated model answers were retried in the same run and published.
- [x] **Viberate** (run `00b50fca-76f5-4588-914a-d3615c60f743`): `complete` at 18:58 UTC. All 8,582 records are verified and published at Viberate's own points, with 0 excluded and 0 quarantined. 1,509 joined POIs that already had records from other sources and 7,073 are new, in 8,434 distinct POIs; 3,637 are dated 2025 or later. Normalization made 8,579 model requests, about $5.15. Extraction rejected two blank rows as `missing_source_record_id`.
- [x] **Resident Advisor** (run `d1e15abd-1578-4b10-8959-e5bde1d464d4`) and **MusicBrainz shards 03–08** recorded success in the queue. Recheck current coverage after later canonical builds.
- [ ] **MusicBrainz shard 09** (run `4d8c7ba4-6ca5-4423-b60e-3ff41295310d`, execution `705919d4-18ad-49f3-b464-34189db9e7c1`, job `b0e8479a-d818-4b20-a984-479e08b5192d`) stopped with two match records quarantined on truncated description fusion. Of 2,000 verify tasks, 1,810 had succeeded, 188 were skipped and two were pending. Check the two issues by ID `706610f5-f765-43b1-9b3b-5fcf637e66c8` and `2e2ff012-2911-4683-bb60-140a53cf0d46`. The issues CLI lists the latest 20, which can omit open issues when there are many recorded exclusions. Resume this run after resolving the two open quarantines and confirming the file and checkpoints. Require current whole-file coverage before handing back to the queue.
- [ ] **MusicBrainz shards 10–16** remain at their saved positions in the queue.
- **Check state:** `pnpm --silent --filter @lib/db-map ingest:overview --json` (read `import_queue` and `worker_liveness`), or the dashboard on port 4201. The queue journal is `lib/db-map/.ingest-queues/f6b41cc2-78c1-4cf5-8c4f-aca5429fa355/` and each job's receipt is `lib/db-map/.ingest-jobs/<job>/result.json`. Agent shells need `DB_MAP_URL="$DB_MAP_DEV"`.
- **If it stops as `needs_attention`:** run these from the primary checkout (queue start and resume refuse a worktree). Read the run's issues with `ingest:issues list --run <run> --json` and act only on those with `status: open`; the list also returns resolved issues, and retrying one resets finished work.
  - Records quarantined with "Completion truncated by max_tokens" (about 1 in 1,000 MusicBrainz records):
    1. Enter owned maintenance with `ingest:control maintenance enter --reason … --json`; the token is `maintenance.maintenance_token`.
    2. Resolve each open issue with `ingest:issues resolve --issue <id> --maintenance-token <token> --action retry --reason …`.
    3. Exit with `ingest:control maintenance exit --token <token>` (this command's flag is `--token`).
    4. Resume the run with `ingest:supervise start -- --resume <run> --unlimited`.
    5. Resume the queue with `ingest:import-queue resume --queue f6b41cc2-78c1-4cf5-8c4f-aca5429fa355` only after the job's `result.json` shows `succeeded` and inventory reads the file `complete`. If the same record truncates again, inspect it before another retry.
  - A database connection timeout or SQLSTATE 53100: see the runbook's [troubleshooting table](../data/poi-ingestion.md#troubleshooting-and-optimization); confirm the inputs are unchanged and resume the same run.
  - Anything else: diagnose before resuming.
- [ ] **After the queue finishes, verify the files that slipped back.** When a later file's records join a POI, that POI gets a newer build than the earlier file's verification, and the earlier file drops from `complete` to `ready_to_verify`; shard 2 read 1,218 of 2,000 verified after Viberate. This is expected. Start one import queue listing only the files imported since December 3 (MusicBrainz shards 1–16, RIDB `facilities_with_addresses.csv`, Viberate and Resident Advisor) that inventory reads as `ready_to_verify` at that moment: the queue runs a `--from report` verification for each, reusing existing work without model calls. Check inventory first and leave out any file that reads `partial`, which the queue would treat as a full import. The 68 older `ready_to_verify` files from the December 1 baseline need their own review before verification.
- [ ] Then update this roadmap with the Resident Advisor and MusicBrainz results and choose the next sources.

**Fixes merged on December 4.**
- [#123](https://github.com/paulshorey/map/pull/123): the description prefetch finds members by index, so the parallel-query workaround is no longer needed.
- [#125](https://github.com/paulshorey/map/pull/125): the generic extractor reads a nested `coordinates` object, giving Viberate its points.
- [#126](https://github.com/paulshorey/map/pull/126): a canonical rebuild writes its member rows in one statement per table. A match went from about 72 to 9 seconds, and throughput from about 180 to 1,400 records an hour.
- [#127](https://github.com/paulshorey/map/pull/127): a truncated normalization's repair gets four times the first allowance.

**Candidates reviewed and held.**
- Festival Atlas (1,690) has no genre field, so it would file non-music festivals as music festivals.
- ArbNet (2,733), IABG (2,115) and the international Wikipedia gardens (3,293) carry little or no location: ArbNet none, IABG only a country, and Wikipedia mostly a country, with non-gardens mixed in. Each record links to a page that has the location, so a capture pass would make them importable.
- `unesco_ich_carnivals.json` takes its nested points only through a re-run with `--reprocess extract`.

### 1. What stopped the shard, and what the recovery showed

- [x] **Lineage mismatch at match.** The capture refresh changed 53 of the 2,000 records. The scheduler drains downstream work first, so a changed record reached match while five siblings in Hamilton canonical `ea9bb6ef-d9fa-47c6-9242-14b094bb45ad` still carried a normalization of their older observation, and [the rebuild's member assessment](../lib/db-map/sql/location-assessments.ts) threw `lineage_invalid`. Before the recovery, 50 active members across 24 canonicals were in that state. All 50 belonged to the run with normalization pending, and no member outside the run was affected.
- [x] **Normalization checkpoint.** Supervisor job `ad3ef364-68e8-4546-8522-357eb59551e5` (execution `2769f773-58ff-4ba0-b5f6-16ae28047d4e`) resumed the run with `--stop-after normalize`. It reused 1,600 current normalizations, made 51 model requests (about $0.07) and left no stale member anywhere in the database. The cohort stayed fixed at 2,000 pinned observations.
- [x] **Second stop: `systemic_unlocated`.** The first full continuation (job `84b1ab78-8a4e-4d86-8e25-a262b752b3a6`) matched the failed record into Hamilton, then stopped after 25 unlocatable records in a row. The drops follow the owner policy: none of the dropped records had ever been a canonical member, and 109 of the final 123 have neither a place nor an area relation in the capture. The guard fired because records with a current location are reused at seeding and never reach its counter, so on a resume the unlocatable remainder looked consecutive.
- [x] **Verified.** Job `f488c584-adfd-4078-ad2a-eea1d8b15549` (execution `5ca6a8aa-5cee-4725-8e30-332a74ee39ba`) finished the run. The receipt covers 1,877 `ready` records and 123 `unlocated_dropped` exclusions, all on their pinned observations. The 1,877 live records are linked into 431 published canonicals. All 50 formerly stale records are located and linked. Hamilton has seven active members.

### 2. RIDB campgrounds

- [x] [PR #121](https://github.com/paulshorey/map/pull/121) merged at 04:20 UTC on December 3. It makes the scheduler normalize changed captures first, makes the unlocated guard count located records between misses in either order, and counts a record as verified by the later of its own and its run's verification.
- [x] Queue `98786f50-83ea-4e28-827d-7e9a1c516b12` recorded MusicBrainz shard 1 as `skipped_complete` and started RIDB run `3bc52447-5c0c-427c-bc52-6a52a8cffaf6` at 04:23 UTC.
- [x] **Stop at 09:27 UTC: SQLSTATE 53100**, "could not resize shared memory segment … No space left on device", with 3,748 records verified. Two concurrent matches ran the description prefetch in `merge.ts`, which scanned every research row in a parallel hash join and exhausted the database server's `/dev/shm`. The server stayed up and the same query succeeded afterwards. The file and pinned cohort were unchanged, so supervisor job `2603907b-6e4c-4544-81c4-124c4878611f` resumed the same run at about 11:05 UTC with `PGOPTIONS='-c max_parallel_workers_per_gather=0'` for its connections only. It finished `succeeded / requested_scope_verified` at 11:52 UTC with 78 model requests (about $0.07).
- [x] **Reconciled.** Inventory reads `complete`: 5,979 rows, 5,979 distinct facility IDs, all verified on their pinned observations.
  - 4,581 records are published as 4,409 POIs (172 merged into another POI). 4,368 use RIDB's own point; 125 were geocoded to a point, 16 to a city and 72 to a country.
  - 1,398 were classified non-POI: the 1,389 rows that are not campground-type, plus nine campground-type rows that are area-wide listings (for example "Mi Wok Ranger District Campgrounds" and "Upper Current District Backcountry Campsites").
  - No record was dropped as unlocatable or quarantined. The file has 219 campground rows without coordinates.
  - On `dev.festival.earth`, Cove Creek (`10054711`) publishes at 734 Cove Creek Road, Quitman, from a precise address lookup. Moore (`236553`) publishes at the country fallback, flagged `general_location` and `missing_address`. 4,182 campgrounds are in the continental US viewport, 86 of them flagged `general_location`.
- [x] **Country-level campground points stay** (owner decision, December 3). The 72 country-precision campgrounds all sit on one point near the centre of the United States. They carry `general_location`, so they can be found and improved later with the map API's `review=general_location` filter or the stored coordinate precision.
- [x] [PR #123](https://github.com/paulshorey/map/pull/123) merged on December 4: the description prefetch finds members by index, so imports no longer need parallel query turned off.
- [ ] Known gaps, none observed, listed under "Not covered" in PR #121: a changed record that normalizes as a non-POI or is quarantined, a snapshot retirement during extraction finalization, or `--from` past normalize can leave a stale sibling, and a sibling's rebuild then fails with `lineage_invalid` naming both IDs.

### 3. Verify discoverability on map-dev

- [x] Hamilton (`dev.festival.earth`, December 3): Hamtown Smakdown appears under Music Festival in the Hamilton viewport with MusicBrainz attribution, a precise primary point at 9 Ward Lane and a second venue point at the Meteor Theatre, and no review flags. Two findings, not yet acted on:
  - **Date filtering ignores past editions.** The canonical stores four occurrences (2016, 2017 and two in June 2018), but the map's `from`/`to` filter reads only the canonical row's representative dates, so the festival is returned for June 2018 and not for 2016 or 2017. `canonical_poi_occurrences` is not read by the map query. This is a map query change.
  - **One festival, two venues.** The canonical merges seven records across three editions. Its displayed address is The Meteor (1 Victoria Street) while its primary point is geocoded from Zeal (9 Ward Lane).
- [x] RIDB: see section 2.
- [x] Next files chosen on December 4; see section 0. Production promotion remains an operator decision after testing.

### 4. MusicBrainz events located from related events

Shard 1 had dropped 123 of 2,000 events as unlocatable. 48 have no place, area or related event in the capture, and MusicBrainz itself has none today. Most of the rest were festival days and stages whose venue is recorded only on the festival, or on its days. Across all 16 shards, 5,079 of 30,276 events have no location of their own.

- [x] Decisions on December 3: carry a location over from related events in the dump; accept region-level points for festivals, published with the `general_location` review flag; leave events with no location anywhere in the dump dropped, for other festival sources to supply.
- [x] [PR #122](https://github.com/paulshorey/map/pull/122) merged as `6802f51`: extractor v3 fills an event's missing location from its nearest located parent event, else its own ISO-coded area, else the locality its located child events share, reading all 16 shards. Across the dump it locates 2,266 more events. Its review counted 30 of the 1,586 parent-point events under a festival with several venues, which may take another venue's point; no rule was added for those.
- [x] **One-record smoke:** run `6c82cbc6-775c-4d46-b31a-1453f3b46fa7` extracted only "Bloodstock Open Air 2009, Day 2", which published at its festival's point (52.732, -1.696), recorded the parent in `attributes.musicbrainz_location_from`, and merged into the published "Bloodstock Open Air" POI, for one model request.
- [x] **Shard 1 re-import:** queue `0d750bf8-db3a-4277-9204-7e2e23924c9a`, run `50e6a5d3-fba4-4148-91dd-9dd0bae75e4d`, finished `succeeded / requested_scope_verified` at 12:43 UTC. Inventory reads `complete` on extractor 3: 2,000 verified, 1,930 published, 70 excluded.
  - 53 observations were rewritten and 1,947 reused; the smoke had already rewritten Bloodstock, making the expected 54. Normalization used 53 model requests (about $0.12).
  - All 54 records with an inherited location are published: 45 from a parent (35 at a point, 10 at a city), 6 at the city their days share, and 3 at a region from their own area.
  - Unlocated drops fell from 123 to 70.
  - On `dev.festival.earth`, Alice's Wicked Tea Party publishes at a Dorset region point, and Cheyenne Frontier Days 2016, Day 2 moved from Niverville, Manitoba to Cheyenne, Wyoming. Both are flagged `general_location` and `missing_address`.
- [ ] Shards 2–16 extract on v3 when imported. Across all 16 shards 2,266 events (7%) gain a location from related events, unevenly: shard 1 had 54 (3%).
- [ ] The refresh-ordering regression cases live in `refresh-ordering.integration.test.ts` and `inventory-verification.integration.test.ts`, run with `pnpm --filter @lib/db-map test:integration` against the [isolated test database](../lib/db-map/AGENTS.md#tests).

### 5. Close the other review decisions

| Review | Next decision |
| --- | --- |
| HERDS | December 12 read-back found 15 distinct replacement observations across the three predecessor runs. All 15 match the original raw and captured content hashes and are currently active. The later verifier marked 13 as ready and published and two as non-POI. The historical run receipts still refer to earlier observation IDs. No record repair is indicated by this comparison. |
| Critical Stages | Apply the [existing historical-row review](critical-stages-repair.md) to the 241 rows. Keep the old run pinned and use a new run for eligible rows on the current extractor. |
| BGCI | Review the five remaining retired records below as preparation for the garden release. |
| Next file | See section 0: continue queue `f6b41cc2-78c1-4cf5-8c4f-aca5429fa355` from shard 9. After it, compare published places, location quality, duplicates, failures and provider use before choosing more sources. |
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
| MusicBrainz shard 1 | Run `b20b8008-b5e5-40a8-ba6c-c7c5026a5b69` verified the Hamilton sample on map-dev, reused normalization, embedding and match evidence, and recorded zero provider calls. The map retained POI `ea9bb6ef-d9fa-47c6-9242-14b094bb45ad` and now shows the venue as the primary point, with the city-level point still visible. | Re-imported on extractor v3 (run `50e6a5d3-fba4-4148-91dd-9dd0bae75e4d`): inventory reads `complete`, with 1,930 records published and 70 dropped as unlocatable. See section 4 of the work order above. [Venue repair](https://github.com/paulshorey/map/pull/106) |
| BGCI GardenSearch | A bounded replay of Prague record 3903 on December 1 (run `fc5e80dd-c795-45c8-8693-0b0778a8cf84`) reactivated its original observation and verified its published garden. Development map detail shows BGCI attribution, the source point (50.12193, 14.41251) and the separate address-derived point. The first normalization succeeded with 6,232 input / 1,034 completion tokens. The compact truncation retry was unnecessary on this run. The file kept its 3,649-row extraction receipt and all six historical normalization exclusions. The inventory showed 3,614 published source records and five remaining normalization failures. | Review the five remaining retired records and apply the [single-record recovery procedure](../data/poi-ingestion.md#recover-one-reviewed-exclusion) to approved IDs. A fresh whole-file verification stops at a still-retired record because operator exclusions apply to the runs that recorded them. Resolve each remaining disposition before starting that verification. Check field-level provenance, especially survey attributes that can remain only in the original observation. [Normalization repair](https://github.com/paulshorey/map/pull/105) |

## 3. Filter raw captures before provider work

Build a provider-free intake report on the existing extractor. For each file, show its hash, extractor version, entity type, raw rows, stable identities, identity collisions, exclusions by reason and coverage of venue, locality, coordinates and dates. Keep the original row and citation for every disposition. Check the counts against hand-reviewed fixtures for a flat source, a wrapped source and a mixed source.

Use address-enriched RIDB as the first new development category. Of 5,979 facilities, 4,590 carry the Campground type. Keep individual campsite rows as child evidence. Two December 1 samples reached map-dev and were verified through the map detail API. Cove Creek (`10054711`, run `6ef5b2b8-a326-411c-8ca0-9a23101e78f4`) published a Quitman street-address point. Moore (`236553`, run `1b52baec-f1e8-4c5c-bf87-1c41aaffc1c6`) published a country-level fallback flagged `general_location` and `missing_address`. The reviewed facility file was imported and verified on December 3 (section 2 of the work order above). Next, estimate geocoding demand for The Dyrt’s 43,272 rows. [RIDB assessment](ridb-addresses-20261106.md)

Next candidates are ArbNet (2,733 rows), IABG (2,115) and the international Wikipedia gardens capture (3,293). Group Wikidata rows by entity and recover OSM way/relation centers before their garden imports. Keep Irish mixed events and historical Critical Stages listings in review pending row-level category and location evidence. [Source readiness](source-ingestion-readiness.md) · [Critical Stages review](critical-stages-repair.md)

## 4. Release a reviewed category to the client map

1. Sample gardens across sources, countries and location precision, including suspected duplicates. Inspect category, name, sources, merged identity and coordinates against the capture. Record the sampled source IDs and a quality decision via the [review workflow](../data/poi-ingestion.md).
2. Design a category-scoped promotion with stable public identities, source attribution, a preview of inserts/updates/removals, and a tested rollback. Compare representative API responses and published counts in both environments. Inspect affected shared POIs and preserve existing campground identities and coverage. Preview the actual production delta before a release.
3. On the map, distinguish unknown event dates from confirmed dates and preserve permanent places in date-filtered searches. At the audit, 1,048 of 1,162 development carnivals had no start date. Test overlapping, out-of-window, unknown-date and permanent examples. Clarify whether a cluster counts places or markers. One world viewport returned 2,123 markers for 500 selected POIs. Keep source and inferred coordinates available in detail.
4. Record before/after counts by category, sampled IDs, inclusion in viewport/category/date searches and drawer evidence. A successful deployment alone does not establish category coverage.

## 5. Expand collection where it improves discovery

Prioritize dated organizer programmes and venue evidence for current events. Track category and country coverage, precise locations, confirmed future occurrences and source freshness to select the next captures. After the first reviewed category release, pilot parks and visitor sites in one region with the [National Park Service API](https://www.nps.gov/subjects/developer). Preserve the distinction between a park and its visitor sites. Measure how many distinct, locatable places the pilot adds before scaling it.
