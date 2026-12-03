# POI ingestion and map roadmap

The goal is to help someone find a place worth visiting by category, location and, for events, date. The next release should bring reviewed botanical gardens to the public map while preserving its campground coverage. This roadmap supersedes the October and November work orders. Use the [operations runbook](../data/ingestion-agents.md) for current queue state, commands and recovery.

## Next work order for development

**Recover MusicBrainz shard 1 first.** This unblocks the existing two-file queue and exercises the same matching and publication path that RIDB needs. Then verify what a map user can find before adding another shard. The [private dashboard](../apps/ingestion/README.md#triage-a-stopped-run) exposes the run, its verifier, and queue ownership.

At 8:24 p.m. Central on December 2, map-dev reported zero confirmed workers. Queue `98786f50-83ea-4e28-827d-7e9a1c516b12` had one entry needing attention and one pending. The dashboard showed five unresolved runs and eleven recoveries. The open work below is ordered by dependency. The HERDS and Critical Stages reviews can proceed read-only while the queue runs.

### 1. Identify the failing canonical member

- [ ] Pin MusicBrainz run `030ce4b1-1f33-4142-8960-fb106d7cb2db` (2,000 records), execution `f615578a-d416-4e97-b1bf-8b890ce8f0c5`, supervisor job `b34d7d4e-7204-44cd-806d-b0df5b836463`, and failed attempt `af1a9a61-433e-451b-80fe-2998a7cb47d2`. Refresh the overview before acting. These are the read-only starting commands from the primary checkout.

  ```sh
  pnpm --silent --filter @lib/db-map ingest:overview --json
  pnpm --silent --filter @lib/db-map ingest:status --run 030ce4b1-1f33-4142-8960-fb106d7cb2db --json
  pnpm --silent --filter @lib/db-map ingest:trace --source musicbrainz --record f1f76003-118b-4f5c-bbb1-a5999581a541 --json
  ```

- [ ] Follow the attempt stack. The run recorded `normalize`, but the record attempt recorded `match`. The stack enters [canonical rebuilding](../lib/db-map/scripts/ingest/merge.ts) from the [matcher](../lib/db-map/scripts/ingest/match.ts). The builder calls `ensureLocationAssessment` for **each** active member. The stored `lineage_invalid` error identifies the incoming record but leaves the offending member unknown.
- [x] The read-only record trace supplies a concrete candidate. The incoming record's active normalization references its current observation. Its prior membership in Hamilton canonical `ea9bb6ef-d9fa-47c6-9242-14b094bb45ad` was retired for `normalization_changed`. Of six active, nonretired POI members on that canonical, five are MusicBrainz records in `active_stale` whose active normalizations reference earlier observations. One member's inputs agree. All six belong to the failed run and are pinned to their current observations. These are current database observations; the failed transaction did not record the offending member ID.
- [ ] Start with Hamilton. For the candidate canonical, compare each selected member's research POI, membership normalization, active normalization, the observation referenced by that normalization, and active observation. Check ownership of both artifacts using the joins in [location assessment](../lib/db-map/sql/location-assessments.ts). Compare those IDs to the frozen run item, last accepted build inputs, and attempt timestamps. A failed transaction can roll back the proposed match. If its candidate or member cannot be reconstructed, add their IDs and the failed predicate to the diagnostic error and reproduce on an isolated fixture.
- **Ready to proceed when** the investigation identifies the exact broken relationship and the point at which it became invalid. If the cause is still unknown, keep the diagnostic fixture as the next open task. A consistent record in today's database cannot establish which member failed during that transaction.

### 2. Repair the cause and prove the match path

- [ ] Enter [ingestion maintenance](../data/poi-ingestion.md#process-control-and-maintenance) before changing worker-visible code or data. Fix the writer that created the wrong relationship, or the reader that selected an ineligible member, according to the evidence from step 1. First test whether matching a refreshed festival can reach a sibling that is still awaiting normalization in the same import. If confirmed, defer publication until the required sibling inputs are current, allow their normalization tasks to make progress, and retry the build once eligible. A permanently missing input needs a record-level intervention. Bound retries and preserve the previous serving snapshot under the existing publication rules. Preserve the source observation, historical attempts and last valid build. Keep the lineage check in place.
- [ ] In disposable PostgreSQL, reproduce the failure with a refreshed festival and a sibling whose observation has advanced, both sharing one canonical. Run the test in both completion orders. Assert that an invalid pair cannot publish a new build, a corrected pair builds with the expected normalization and observation IDs, and repeating the match preserves the canonical identity. Exercise rollback and retry if the diagnosis involves a transaction or competing update.
- [ ] Run `pnpm test` and the relevant location-assessment/matching integration tests against the disposable database. After reopening maintenance with the owned token, use the [bounded smoke recipe](../data/ingestion-agents.md#bounded-checks-smoke) with a new one-record cohort, the pinned MusicBrainz record and `--stop-after match`. Check the actual selected record, whether matching and canonical rebuilding executed or were reused, publication lineage, and provider usage. A stop at the requested checkpoint is expected. If the smoke reuses the step, retain the integration fixture as proof of the rebuild and record which live path was exercised.
- **Ready to resume when** the regression fails before the repair and passes afterward, and the single-record read-back confirms membership, build inputs and source attribution. Stop here on a new global lineage failure.

### 3. Finish the existing queue and verify the map

- [ ] After the fix, check the original file hash, extractor, frozen cohort, worker locks and queue state. A `failed / stage_error` run requires a diagnosed same-run continuation. Use the managed supervisor to resume the original run after the gates above pass. Then read back whole-file inventory coverage. Once MusicBrainz is complete, resume the original queue so it can advance to RIDB. The commands belong to **two different points** in recovery.

  | When the preceding gate has passed | Command |
  | --- | --- |
  | Original failed run is safe to continue, no competing worker, source version still matches | `pnpm --silent --filter @lib/db-map ingest:supervise start -- --resume 030ce4b1-1f33-4142-8960-fb106d7cb2db --unlimited` |
  | Same run has verified and current whole-file coverage reads complete | `pnpm --silent --filter @lib/db-map ingest:import-queue resume --queue 98786f50-83ea-4e28-827d-7e9a1c516b12` |

- [ ] Record the new execution and supervisor IDs. Reconcile MusicBrainz's 2,000-record cohort against verification, exclusions and current file coverage. Check Hamilton's known venue point and city alternative in the development music-festival category, the repaired record's resulting canonical or documented exclusion, and date filtering on a dated example.
- [ ] For RIDB, reconcile the 5,979 raw facilities against the 4,590 campground-type candidates, then record distinct source IDs, exclusions, verified items and published canonicals. These totals measure different things. On the development map, check category/viewport search and detail for Cove Creek's street-address point and Moore's country fallback. Confirm that precision flags and RIDB provenance survive through the [map API](../apps/map/src/app/api/pois/route.ts).
- **Ready to expand when** both queue entries have terminal receipts and current whole-file coverage, with any discrepancy recorded against a source ID. Save representative map query results and a comparison of published category counts. Production promotion remains the operator's decision after testing.

### 4. Resolve the historical reviews and choose the next import

| Checklist | Implementation and decision |
| --- | --- |
| [ ] Reconcile the three HERDS stops together | Each frozen cohort has 43 items. In each case the later verifier differs on 15 record–observation pairs. Join the old and verified run items by source record ID and compare observation IDs, source evidence and current publication. Separate revised observations, intentionally removed records and unexplained gaps. Record the disposition once per distinct difference and link all affected runs. Preserve the recovery view's exact-verification rule. Schedule a targeted repair only for a confirmed gap. |
| [ ] Decide Critical Stages eligibility | Keep the old run pinned to its extractor. Follow the [existing source review](critical-stages-repair.md) for the 241 historical guide rows. Check category fit, dated edition evidence, usable locality and eligible POI identity on the current extractor. Record which rows qualify, which stay in review, and why. An approved import needs a new run for the current version. |
| [ ] Pick one file for the next queue | After shard 1 and RIDB pass, use their measured unique published places, location precision, duplicates, failures and provider use to choose one next file. Prefer MusicBrainz shard 2 if shard 1 added discoverable festivals at acceptable quality and cost. If new extraction is yielding little, select one ready-to-verify file from current inventory and measure its publication gain. Record the chosen file, expected category benefit and actual result before expanding the queue. |
| [ ] Revisit dashboard controls after a real recovery | Walk through the MusicBrainz incident using the run drawer. If the offending canonical/member was discoverable only from private logs, expose those bounded identifiers and a trace link for that attempt. Consider a browser resume action only after the UI can distinguish a failed run, a deliberate pause, a quota wait and a verified file whose stopped queue can advance. |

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
| MusicBrainz shard 1 | Run `b20b8008-b5e5-40a8-ba6c-c7c5026a5b69` verified the Hamilton sample on map-dev, reused normalization, embedding and match evidence, and recorded zero provider calls. The map retained POI `ea9bb6ef-d9fa-47c6-9242-14b094bb45ad` and now shows the venue as the primary point, with the city-level point still visible. | Recover the existing whole-file v2 run using the work order above. Extractor v1 verified 2,000 records, and the v2 shard is still partial. Confirm whole-file coverage and sample venue and city fallback results before processing shards 2–16 sequentially. [Venue repair](https://github.com/paulshorey/map/pull/106) |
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
