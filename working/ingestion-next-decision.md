# POI ingestion and map roadmap

The goal is to help someone find a place worth visiting by category, location and, for events, date. The next release should bring reviewed botanical gardens to the public map while preserving its campground coverage. This roadmap supersedes the October and November work orders. Use the [operations runbook](../data/ingestion-agents.md) for current queue state, commands and recovery.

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

Development published 14,002 POIs, including 4,246 botanical gardens and zero campgrounds. Production published 40,898, including one botanical garden and 38,371 campgrounds. Track production and development independently. Use the [capture catalog](../data/poi-research/expected-captures.json) for expected files and `ingest:inventory --json` for current classifications and coverage.

## 1. Make the backlog actionable and prove the verification path

- **Implemented.** The overview reports present and missing totals. The private dashboard opens on present captures and keeps a separate Missing view. Historical paths remain available for diagnosis. Required captures missing from the scan still raise interventions.
- **Verified on map-dev.** Ran the inventory's report-stage command for Biennale.com on December 1. Run `e5237c21-91b1-4d96-905d-66f382d712a3` finished with whole-file verification. A fresh inventory read showed 43/43 verified, 43 linked and zero exclusions. The run's provider ledger had zero calls. A Venice viewport search in the art-fair category returned the captured point for April–November 2024 and excluded this edition in December 2026. The colocated detail endpoint returned Venice. The detail API also preserved the captured dates, category and supplied point for São Paulo and Documenta. Documenta exposes a separate region-level point about 19 km from its supplied point. Inspect how alternate locations appear to a visitor before recording editorial acceptance.
- **Next.** Select the next verification file from current inventory. Prioritize files that share canonicals after their inputs settle. Read back file version, verified/total, exclusions and global verification after each run. Rebuilding a shared POI can invalidate an earlier receipt. Route BGCI to the targeted repair below. Make any grouped verification an explicit, finite file selection.
- Reconcile the catalog and audited inventory for the held Irish events, garden and campground sources. Preserve explicit operator decisions. Confirm both the expected disposition and category before flagging a mismatch.

## 2. Validate the two repairs before expanding their scope

| Source | First action | Evidence required to advance |
| --- | --- | --- |
| MusicBrainz shard 1 | Recheck the Hamilton record with the merged venue-locality change. Extractor v1 verified 2,000 records. The latest v2 execution covered one record and paused at matching. | Inspect the named venue or documented city fallback, source relationship, selected point, map detail and cache reuse. Start a fresh whole-file v2 run after acceptance. Process shards 2–16 sequentially. [Venue repair](https://github.com/paulshorey/map/pull/106) |
| BGCI GardenSearch | Use one of the six excluded token-truncated observations to exercise the compact repair. 3,613 records already link to published POIs. | Check actual provider outcome, cited fields, token usage, location and canonical lineage. Make an explicit decision for each remaining exclusion, then verify the whole file and sample the gardens for release. [BGCI repair](https://github.com/paulshorey/map/pull/105) |

## 3. Filter raw captures before provider work

Build a provider-free intake report on the existing extractor. For each file, show its hash, extractor version, entity type, raw rows, stable identities, identity collisions, exclusions by reason and coverage of venue, locality, coordinates and dates. Keep the original row and citation for every disposition. Check the counts against hand-reviewed fixtures for a flat source, a wrapped source and a mixed source.

Use address-enriched RIDB as the first new development category. Of 5,979 facilities, 4,590 carry the Campground type. Keep individual campsite rows as child evidence. Check a sentinel coordinate and an address-poor facility from extraction through map detail. Queue the reviewed facility file, inspect coverage and overlap, then estimate geocoding demand for The Dyrt’s 43,272 rows. [RIDB assessment](ridb-addresses-20261106.md)

Next candidates are ArbNet (2,733 rows), IABG (2,115) and the international Wikipedia gardens capture (3,293). Group Wikidata rows by entity and recover OSM way/relation centers before their garden imports. Keep Irish mixed events and historical Critical Stages listings in review pending row-level category and location evidence. [Source readiness](source-ingestion-readiness.md) · [Critical Stages review](critical-stages-repair.md)

## 4. Release a reviewed category to the client map

1. Sample gardens across sources, countries and location precision, including suspected duplicates. Inspect category, name, sources, merged identity and coordinates against the capture. Record the sampled source IDs and a quality decision via the [review workflow](../data/poi-ingestion.md).
2. Design a category-scoped promotion with stable public identities, source attribution, a preview of inserts/updates/removals, and a tested rollback. Compare representative API responses and published counts in both environments. Inspect affected shared POIs and preserve existing campground identities and coverage. Preview the actual production delta before a release.
3. On the map, distinguish unknown event dates from confirmed dates and preserve permanent places in date-filtered searches. At the audit, 1,048 of 1,162 development carnivals had no start date. Test overlapping, out-of-window, unknown-date and permanent examples. Clarify whether a cluster counts places or markers. One world viewport returned 2,123 markers for 500 selected POIs. Keep source and inferred coordinates available in detail.
4. Record before/after counts by category, sampled IDs, inclusion in viewport/category/date searches and drawer evidence. A successful deployment alone does not establish category coverage.

## 5. Expand collection where it improves discovery

Prioritize dated organizer programmes and venue evidence for current events. Track category and country coverage, precise locations, confirmed future occurrences and source freshness to select the next captures. After the first reviewed category release, pilot parks and visitor sites in one region with the [National Park Service API](https://www.nps.gov/subjects/developer). Preserve the distinction between a park and its visitor sites. Measure how many distinct, locatable places the pilot adds before scaling it.
