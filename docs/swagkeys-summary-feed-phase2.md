# SWAGKEYS summary feed — Phase 2A isolated contract

Status: inactive prototype. No production integration, no new branch in runtime storage, no change to existing Discord, Keepodd, Pickle or schedules.

## Contract
- Future path `swagkeys-summary-feed.json` on the existing `watcher-state` branch. State, Keepodd and feed must be committed together, with existing restore/persist baseline guard extended to all relevant files. Never use a second runtime branch for an atomic update.
- Version 1: epoch (explicit SHA-256 enrollment identity), ordered entries. Each entry has contiguous seq, deterministic id from epoch + exact pre-change state SHA-256 + canonical legacy summary payload, baseline, detectedAt UTC, payload, discord=accepted (HTTP acceptance, not user receipt).
- Use the actual existing SWAGKEYS_SUMMARY_JSON payload; preserve announcement, quarters, row changes, starts, reservations, instock and closings. Only real notification batches, no baseline/empty/pending/failed Discord batches, no historical backfill.
- Caller must establish the authoritative pre-change snapshot and successful completion of all Discord posts. Retrying identical batch is idempotent; changed payload for already consumed baseline is rejected. A later legitimate repeated transition must have a new baseline.
- Explicit cursor enrollment at tail for rollout. Head is for isolated replay tests or approved recovery only. Cursor includes epoch, seq, id. Fetch never acknowledges; acknowledge each next event only after positive delivery evidence. Restart repeats pending events. Delivery vs cursor write is not an atomic transaction; consumer must persist pending/ack and handle uncertain receipt separately.
- Phase 2A has no automatic retention or pruning. Explicit capacity error at 1000 entries or 8 MiB; production retention, archive and gap recovery are activation gates, not silent truncation. Missing/corrupt feed or cursor mismatch is a blocked state, not empty or recovery.

## Next gates
1. Independent fixture QA: legacy summary parity, replay, partial failure, cursor/gap, capacity, no side effects.
2. Design and test atomic remote commit + local failure handling: current seed path can advance state before Discord and current Git push is separate from Discord POST. Do not introduce a feed/state inconsistency; resolve seed path and crash/partial sends, stale remote races, retry/restart. No claim of exactly-once Discord.
3. Explicit opt-in shadow producer; existing Pickle collection/notifications remain enabled. Verify same committed state, feed completeness, no baseline history backfill, separate observation timestamp from change-only health updatedAt, freshness on no-change runs; no consumer switch.
4. Pickle consumer isolated validation, pending/ack recovery, gap/retention and fallback policy. Compare real cards for 1–2 weeks or sufficient representative coverage before approved cutover. Current automation untouched until gates pass.

Phase 2A only introduces pure contract code and offline fixtures; it is not imported by the collector or workflows. Existing live alert delivery and state writes are unchanged. Do not enable by merging this prototype alone.
