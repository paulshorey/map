# POI ingestion and map roadmap

The goal is to help someone find a place worth visiting by category, location and, for events, date. The next release should bring reviewed botanical gardens to the public map while preserving its campground coverage. This roadmap supersedes the October and November work orders. Use the [operations runbook](../data/ingestion-agents.md) for current queue state, commands and recovery.

## Next work order for development

**MusicBrainz shard 1 is recovered and verified. Merge the fixes below, then hand the queue to RIDB.** Run `030ce4b1-1f33-4142-8960-fb106d7cb2db` ended `succeeded / requested_scope_verified` at 03:57 UTC on December 3 (9:57 p.m. Central, December 2). The [private dashboard](../apps/ingestion/README.md#triage-a-stopped-run) exposes the run, its verifier, and queue ownership. Read-only HERDS, Critical Stages and BGCI reviews can proceed in parallel.

### 1. What stopped the shard, and what the recovery showed

- [x] **Lineage mismatch at match.** The capture refresh changed 53 of the 2,000 records. The scheduler drains downstream work first, so a changed record reached match while five siblings in Hamilton canonical `ea9bb6ef-d9fa-47c6-9242-14b094bb45ad` still carried a normalization of their older observation, and [the rebuild's member assessment](../lib/db-map/sql/location-assessments.ts) threw `lineage_invalid`. Before the recovery, 50 active members across 24 canonicals were in that state. All 50 belonged to the run with normalization pending, and no member outside the run was affected.
- [x] **Normalization checkpoint.** Supervisor job `ad3ef364-68e8-4546-8522-357eb59551e5` (execution `2769f773-58ff-4ba0-b5f6-16ae28047d4e`) resumed the run with `--stop-after normalize`. It reused 1,600 current normalizations, made 51 model requests (about $0.07) and left no stale member anywhere in the database. The cohort stayed fixed at 2,000 pinned observations.
- [x] **Second stop: `systemic_unlocated`.** The first full continuation (job `84b1ab78-8a4e-4d86-8e25-a262b752b3a6`) matched the failed record into Hamilton, then stopped after 25 unlocatable records in a row. The drops follow the owner policy: none of the dropped records had ever been a canonical member, and 109 of the final 123 have neither a place nor an area relation in the capture. The guard fired because records with a current location are reused at seeding and never reach its counter, so on a resume the unlocatable remainder looked consecutive.
- [x] **Verified.** Job `f488c584-adfd-4078-ad2a-eea1d8b15549` (execution `5ca6a8aa-5cee-4725-8e30-332a74ee39ba`) finished the run. The receipt covers 1,877 `ready` records and 123 `unlocated_dropped` exclusions, all on their pinned observations. The 1,877 live records are linked into 431 published canonicals. All 50 formerly stale records are located and linked. Hamilton has seven active members.

### 2. Fixes merged; the queue moved on to RIDB

- [x] [PR #121](https://github.com/paulshorey/map/pull/121) merged at 04:20 UTC on December 3. It makes the scheduler normalize changed captures first, makes the unlocated guard count located records between misses in either order, and counts a record as verified by the later of its own and its run's verification. Shard 1 then read `complete` (2,000 of 2,000).
- [x] Queue `98786f50-83ea-4e28-827d-7e9a1c516b12` resumed at 04:23 UTC, recorded shard 1 as `skipped_complete` and started RIDB run `3bc52447-5c0c-427c-bc52-6a52a8cffaf6`. Expect it to wait on the daily geocoding quota.
- [ ] Known gaps, none observed, listed under "Not covered" in PR #121: a changed record that normalizes as a non-POI or is quarantined, a snapshot retirement during extraction finalization, or `--from` past normalize can leave a stale sibling, and a sibling's rebuild then fails with `lineage_invalid` naming both IDs.

### 3. Verify discoverability on map-dev

- [x] Hamilton (`dev.festival.earth`, December 3): Hamtown Smakdown appears under Music Festival in the Hamilton viewport with MusicBrainz attribution, a precise primary point at 9 Ward Lane and a second venue point at the Meteor Theatre, and no review flags. Development lists 4,334 published music festivals. Two findings, not yet acted on:
  - **Date filtering ignores past editions.** The canonical stores four occurrences (2016, 2017 and two in June 2018), but the map's `from`/`to` filter reads only the canonical row's representative dates, so the festival is returned for June 2018 and not for 2016 or 2017. `canonical_poi_occurrences` is not read by the map query. This is a map query change.
  - **One festival, two venues.** The canonical merges seven records across three editions. Its displayed address is The Meteor (1 Victoria Street) while its primary point is geocoded from Zeal (9 Ward Lane).
- [ ] Reconcile RIDB's 5,979 raw facilities and 4,590 campground-type candidates with distinct source IDs, exclusions, verified items and published canonicals. Check category and viewport search and the detail responses for Cove Creek's street-address point and Moore's country fallback. Confirm precision flags and RIDB provenance through the [map API](../apps/map/src/app/api/pois/route.ts).
- **Ready to choose the next file when** MusicBrainz and RIDB have terminal receipts and current whole-file coverage. Save representative map query results, published category counts and any source-ID discrepancies. Production promotion remains an operator decision after testing.

### 4. Recover MusicBrainz events that only their festival locates, before shard 2

Shard 1 dropped 123 of 2,000 events as unlocatable. 48 have no place, area or related event in the capture, and MusicBrainz itself has none today. Most of the rest are festival days and stages whose venue is recorded only on the festival, or on its days. Across all 16 shards, 5,079 of 30,276 events have no location of their own.

- [x] Decisions on December 3: carry a location over from related events in the dump; accept region-level points for festivals, published with the `general_location` review flag as RIDB's country fallback is; leave events with no location anywhere in the dump dropped, for other festival sources to supply.
- [ ] Merge the extractor v3 PR from branch `claude/musicbrainz-related-locations` once RIDB reaches a stopping point: its queue finished or stopped, and no worker running. It fills an event's missing location from its nearest located parent event, else its own ISO-coded area, else the locality its located child events share, reading all 16 shards because a festival and its days can sit in different ones. Across the dump that locates 2,266 more events: 1,586 at a festival's point, 540 at a city, 120 at a region and 20 at a country. In shard 1 it changes 54 records: 53 that were dropped, and "Cheyenne Frontier Days 2016, Day 2", which development now places in Niverville, Manitoba, and v3 places in Cheyenne.
- [ ] After merging, refresh the inventory, try 1–5 changed records, then import shard 1 again as a new run. The 1,946 unchanged records reuse their checkpoints; the 54 changed ones re-normalize, about 54 model requests. The run also re-activates last run's dropped records, and those still without a location drop again from cached geocoder misses, with no provider calls.

  ```sh
  pnpm --silent --filter @lib/db-map ingest:inventory --refresh
  pnpm --silent --filter @lib/db-map ingest:supervise smoke --timeout-seconds 60 -- \
    data/poi/music-festivals/apis/musicbrainz_festivals_01_of_16.json --category music_festival \
    --record 7a5a115b-676a-4be9-b370-f8dd3b1219d9 --max-llm-requests 2 --max-cost-usd 0.10
  pnpm --silent --filter @lib/db-map ingest:import-queue start -- \
    data/poi/music-festivals/apis/musicbrainz_festivals_01_of_16.json=music_festival
  ```

  The smoke record is "Bloodstock Open Air 2009, Day 2", which should publish at its festival's point (52.732, -1.696) with `attributes.musicbrainz_location_from` naming the parent. Check whether a record-pinned smoke extracts only that record before relying on it.
- [ ] Then check the Dorset event (`ade74290-c722-4555-ba0f-7b7cb7ed003b`) publishes at a Dorset region point flagged `general_location`, and that Cheyenne Frontier Days 2016, Day 2 moves to Cheyenne.
- [ ] The refresh-ordering regression cases live in `refresh-ordering.integration.test.ts` and `inventory-verification.integration.test.ts`, run with `pnpm --filter @lib/db-map test:integration` against the [isolated test database](../lib/db-map/AGENTS.md#tests).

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
| MusicBrainz shard 1 | Run `b20b8008-b5e5-40a8-ba6c-c7c5026a5b69` verified the Hamilton sample on map-dev, reused normalization, embedding and match evidence, and recorded zero provider calls. The map retained POI `ea9bb6ef-d9fa-47c6-9242-14b094bb45ad` and now shows the venue as the primary point, with the city-level point still visible. | The whole-file v2 run `030ce4b1-1f33-4142-8960-fb106d7cb2db` is verified: 1,877 records published in 431 canonicals and 123 dropped as unlocatable. Inventory reads `complete` once the verification-accounting fix in the work order above is merged. Sample venue and city fallback results on map-dev before choosing the next shard. [Venue repair](https://github.com/paulshorey/map/pull/106) |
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
