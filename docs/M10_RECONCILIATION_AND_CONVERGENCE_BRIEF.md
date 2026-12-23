# SyncDesk — M10 Reconciliation, Data Safety & Convergence Brief

**Project:** *Design and Evaluation of a Lightweight CRDT-Based Synchronization Layer for Intermittent-Connectivity Retail Systems in Low-Infrastructure Markets*  
**Repository:** `Lamarimohamed/SyncDeskFrontendDevelopment`  
**Branch:** `main` (fast-forwarded from `integrate/m10` @ `a1e3095`)  
**Date:** 2026-12-23

---

## 1. Executive Summary

This document records the complete engineering execution across **Phase 0 (Branch Reconciliation)**, **Phase 1 (Data Loss & Safety: F1–F5)**, and **Phase 2 (Client/Server Convergence: F6–F9)**, together with verified test evidence, formal protocol assumptions, known limitations, and the remaining work for Phases 3–5.

All changes were implemented incrementally in single-task commits on `integrate/m10`, verified against `npm run typecheck`, `npm run build`, `git diff --check`, and the full automated test suite (**43 test files / 289 tests passing**, including **1,000-seed** OR-Set GC resurrection property tests and **1,000-seed** real-client convergence property tests), and cleanly fast-forward merged into `main` without force-pushes or history loss.

---

## 2. Git Lineage & Commit Record

| Commit | Phase / Task | Summary |
|---|---|---|
| `fbaf320` | Historical branch | `origin/fix/m6-p0-correctness` (preserved untouched) |
| `84794f1` | Previous `main` | Milestones 1–3 CRDT hardening, `fsyncSync`, V2 experiment pipeline |
| `4612cd0` | **Phase 0** | Reconciled `fbaf320` and `84794f1` on `integrate/m10` across 6 conflicted files |
| `cadb08d` | **Phase 1 — F1 (`A1`)** | Rejected legacy hardcoded `'replica-a7f2'` during installation identity migration |
| `c03f0d7` | **Phase 1 — F2 (`A8`), F3 (`A7`)** | Enforced atomic batch pre-validation and startup poisoned-log quarantine |
| `9ca2101` | **Phase 1 — F4 (`A2`)** | Chunked offline versioned sync pushes by count (`100`) and byte size (`512 KiB`) with per-chunk ack |
| `471e737` | **Phase 1 — F5 (`A4`)** | Prevented empty-snapshot catalog wipe, separated snapshot absence from delete, chunked bootstrap seed |
| `434d73a` | **Phase 1 — F4 tests** | Supplied required `crdt` and `discardable` fields on `ChangeDraft` test fixtures |
| `277e806` | **Phase 2 — F6 (`A5, A6`)** | Unified client and server merge rules in pure, order-independent `src/domain/retailProjection.ts` |
| `a076e7e` | **Phase 2 — F7 (`A3`)** | Shipped bootstrap `cursor` + `stockStates`, prevented fake token minting, surfaced ignored stock ops |
| `0eac1d3` | **Phase 2 — F8 (`A9`)** | Tracked `collectedRemoveFrontier` in `OrSet` to reject delayed pre-GC snapshots without resurrection |
| `a1e3095` | **Phase 2 — F9** | Added 1,000-seed real-client property convergence suite + 3-client real HTTP convergence test |

---

## 3. System Architecture (Verified)

1. **Shared Pure Projection Module — `src/domain/retailProjection.ts`**
   - Exports `projectRetailState(input)`, a pure, side-effect-free, order-independent projection over an initial baseline (`initialProducts`, `initialCategories`, `initialStockStates`) and an unordered set of `VersionedRetailOperation`s.
   - Deduplicates by `operationId` (throwing on conflicting payload reuse), sorts canonically by `compareRetailVersions(a.version, b.version)`, and applies product LWW/tombstone/restore, category LWW/tombstone, and escrowed stock ledger transitions.
   - Executed identically by both the server (`VersionedRetailRuntime`) and the browser client (`MockRepository`), eliminating client/server merge drift by construction.

2. **CRDT Primitives — `src/backend/crdt/` & `src/domain/`**
   - `OrSet` (`src/backend/crdt/orSet.ts`): Add-wins OR-Set with causal-stability tombstone garbage collection and an $O(|M|)$ `collectedRemoveFrontier` version vector preventing delayed pre-GC snapshot resurrection.
   - `LwwRegister` & `HybridLogicalClock` (`src/backend/crdt/lwwRegister.ts`, `src/backend/crdt/clock.ts`).
   - `PnCounter` (`src/backend/crdt/pnCounter.ts`).
   - `EscrowedStock` (`src/domain/stock.ts`): Token-based non-negative inventory rights ledger supporting `inventory.restock`, `inventory.decrement`, `inventory.transfer`, and bootstrap rights allocation (`allocate`).

3. **Client Synchronization & Persistence — `src/services/` & `src/repositories/`**
   - `SyncEngine` (`src/services/sync/SyncEngine.ts`): Persisted offline queue, FIFO chunked versioned push (`MAX_SYNC_BATCH_OPS = 100`, `MAX_SYNC_BATCH_BYTES = 512 KiB`), immediate per-chunk acknowledgement, HTTP `409` conflict isolation, paginated cursor pull (`setCursor`), and visible conflict activity logging for ignored stock operations.
   - `MockRepository` (`src/repositories/MockRepository.ts`): Local workspace store maintaining `base` snapshot + `versionedLog`, reprojected via `projectRetailState`.
   - `installationIdentity.ts` (`src/lib/installationIdentity.ts`): Unique persisted UUID generation per browser installation.
   - `container.ts` (`src/services/container.ts`): `initializeBackendBootstrap` handling empty-server seeding (chunked), rights registration, catalog/ledger hydration, and cursor advancement.

4. **Backend HTTP Sync Server — `src/backend/api/server.ts`**
   - Endpoints: `GET /health`, `GET /v1/bootstrap`, `POST /v1/bootstrap`, `POST /v1/sync/operations`, `GET /v1/sync/operations`, `GET /v1/sync/catalog`, `GET /v1/sync/metrics` (plus legacy V1 endpoints).
   - Persistence: `DurableOperationLog` (`src/backend/sync/operationLog.ts`) + `FileReplicaStore` (`src/backend/persistence/ReplicaStore.ts`, atomic temp-file + `fsyncSync` + rename).

---

## 4. Detailed Record of Implemented Fixes

### Phase 0 — Reconciling `fbaf320` and `84794f1` (`4612cd0`)
Resolved all 6 conflicted files (`scripts/run-distributed-experiment.mjs`, `scripts/validate-docker.ps1`, `src/domain/stock.ts`, `src/backend/api/server.ts`, `src/backend/sync/versionedRetailRuntime.ts`, `src/repositories/MockRepository.ts`), preserving:
- `fbaf320`'s installation identity, bootstrap protocol, `serve-frontend.mjs`, and multi-replica/recovery integration tests.
- `84794f1`'s out-of-order replay, error sanitization, `fsyncSync` durability, and `/v1/sync/metrics`.
- `allocateRights` token allocations and post-rebuild `stockOutcome` across out-of-order replays in `VersionedRetailRuntime`.

### Phase 1 — Data Loss & Safety (F1–F5)

- **F1 — Replica Identity (`cadb08d`):**
  - *Problem:* `SyncEngine` fell back to `'replica-a7f2'`, causing multiple browsers to share one replica ID and double-spend escrowed stock.
  - *Fix:* `loadOrCreateInstallationIdentity` rejects `'replica-a7f2'` during legacy migration and generates a unique persisted UUID.
  - *Migration Note:* Historical operations already written under `'replica-a7f2'` remain intact in the log; all new operations use the new installation UUID.
  - *Validation:* `src/lib/installationIdentity.test.ts` (7/7 PASS).

- **F2 — Poisoned-Log Startup Quarantine (`c03f0d7`):**
  - *Problem:* A single invalid persisted operation bricked server startup during log replay.
  - *Fix:* Startup log replay validates and applies each entry inside a `try/catch`; invalid schema or domain entries are isolated into `quarantinedEntries` (exposed as `quarantinedCount` and `quarantinedEntries` on `GET /v1/sync/metrics`) rather than crashing or silently dropping.
  - *Validation:* `src/backend/api/phase1Safety.test.ts` (`F2`).

- **F3 — Atomic Batch Pre-Validation (`c03f0d7`):**
  - *Problem:* Submitting `[valid, invalid]` returned HTTP `400` while persisting `valid`.
  - *Fix:* `applyVersionedBatch` validates the entire batch first (schema, intra-batch & durable-log `operationId` conflicts via `DurableOperationLog.checkConflict` → `409`, and domain/CRDT replay against `versionedRuntime.clone()` → `400`) before durably appending or applying any operation.
  - *Validation:* `src/backend/api/phase1Safety.test.ts` (`F3`) and `src/services/backendApi.test.ts` (19/19 PASS).

- **F4 — Chunked Offline Queue Sync (`9ca2101`, `434d73a`):**
  - *Problem:* Sending >100 offline ops (server limit `1..100`) or >1 MiB restock batches permanently stuck the client queue.
  - *Fix:* Added `chunkByBatchLimits` (`MAX_SYNC_BATCH_OPS = 100`, `MAX_SYNC_BATCH_BYTES = 512 * 1024`) in `SyncEngine.ts`. Each chunk is acknowledged and removed from `pending` immediately upon success; mid-way failures resume cleanly from the failed chunk, and HTTP `409` marks only the failing chunk `discardable: true`.
  - *Validation:* `src/backend/api/phase1Safety.test.ts` (`F4a`: 150 offline ops, `F4b`: 6 restocks >1.2 MiB, `F4c`: mid-way failure on chunk 2 resumes at op 101).

- **F5 — First-Sync Bootstrap & Absence ≠ Delete (`471e737`):**
  - *Problem:* `hydrateCatalog` against an empty server wiped all 11 local seeded products and fabricated tombstones for absent products.
  - *Fix:*
    - `hydrateCatalog` preserves local data on empty snapshots unless `authoritativeEmpty: true` (passed by `hydrateBootstrap` only when `logLength > 0`).
    - Snapshot absence never adds tombstones; only explicit `tombstonedProductIds` (returned by `GET`/`POST /v1/bootstrap`) or `product.delete` operations create tombstones.
    - `initializeBackendBootstrap` chunks seed operations via `chunkByBatchLimits`.
  - *Validation:* `src/backend/api/phase1Safety.test.ts` (`F5a`, `F5b`, `F5c`) and `src/repositories/MockRepository.test.ts` (11/11 PASS).

### Phase 2 — Client/Server Convergence (F6–F9)

- **F6 — Single Pure Projection Module (`277e806`):**
  - *Problem:* `MockRepository.applyVersionedOperation` and `VersionedRetailRuntime` duplicated merge logic and diverged on deleted categories (`A5`) and LWW price ordering (`A6`).
  - *Fix:* Created `src/domain/retailProjection.ts` (`projectRetailState`) and wired both `VersionedRetailRuntime` and `MockRepository` to it, removing ~215 lines of divergent client merge code.
  - *Validation:* `src/backend/sync/phase2Convergence.test.ts` (`F6a`, `F6b`, `F6c`).

- **F7 — Late-Joiner Stock Ledger, Bootstrap Cursor & Ignored-Op Visibility (`a076e7e`):**
  - *Problem:* A late joiner hydrating without stock rights minted unknown local token IDs; the server ignored its decrement (`no-effect`) and the first pull silently overwrote it.
  - *Fix:*
    - `GET`/`POST /v1/bootstrap` now returns `cursor` (`logLength`) alongside `stockStates`.
    - `SyncEngine.setCursor` advances the client cursor after bootstrap hydration and persists `latestStockOutcome`.
    - `MockRepository.hydrateCatalog` initializes unallocated `'server'`-owned ledgers when `stockStates` is missing (never minting fake client rights).
    - `SyncEngine.finishSync` logs a visible `'conflict'` activity event for any server `stockOutcome` with status `no-effect`, `rejected`, or `conflict`.
  - *Validation:* `src/backend/sync/phase2Convergence.test.ts` (`F7a`, `F7b`, `F7c`).

- **F8 — OR-Set Causal-Stability GC Resurrection Safety (`0eac1d3`):**
  - *Problem:* A snapshot delayed in flight from before garbage collection resurrected a collected element when merged post-GC.
  - *Fix:* Added `collectedRemoveFrontier: Record<string, number>` ($O(|M|)$ space, persisted across restarts and max-merged on `merge()`). `OrSet.garbageCollect` advances `collectedRemoveFrontier` for every collected remove event; `OrSet.merge` returns `false` and rejects any incoming snapshot whose `removeVector` is strictly behind `collectedRemoveFrontier`.
  - *Formal Assumptions Documented in Code:*
    1. **Static membership $M$:** All active/offline replicas belong to `membership`; newly joining replicas must bootstrap from a current member before merging.
    2. **Monotonic durable replica state:** Replicas persist `removeVector` and `collectedRemoveFrontier` across restarts without rollback.
    3. **Asynchronous network delivery:** Messages may be arbitrarily delayed, reordered, duplicated, or dropped (FIFO/causal transport is **not** required).
  - *Validation:* `src/backend/crdt/orSet.gc.test.ts` — `F8a` direct regression (restart + frontier propagation) and `F8b` **1,000-seed property test** with delayed pre-GC snapshots, partitions, concurrent add/remove, GC cycles, and replica rejoin verified against an uncollected ground-truth OR-Set.

- **F9 — Real-Client Multi-Replica Property Convergence Suite (`a1e3095`):**
  - *Implementation:* `src/backend/sync/clientPropertyConvergence.test.ts`:
    - `F9a`: **1,000 deterministic seeds** driving 3 real `SyncEngine` + `MockRepository` clients against real `DurableOperationLog` + `VersionedRetailRuntime` with random offline/online periods, concurrent product/category edits, escrowed stock restocks/decrements, duplicate pushes, out-of-order pulls, client restarts, and server restarts. Oracle asserts `client1 == client2 == client3 == server == projectRetailState(acceptedOps)` and `stock >= 0`.
    - `F9b`: End-to-end real HTTP `startBackendServer` test across 3 real clients with offline edits, client restart, and mid-partition server restart.

---

## 5. Verification Evidence (Executed at `a1e3095`)

| Quality Gate | Exact Command | Observed Result |
|---|---|---|
| TypeScript typecheck | `npm run typecheck` | **PASS** (exit code 0) |
| Production build | `npm run build` | **PASS** (exit code 0; 2,087 modules built) |
| Git patch hygiene | `git diff --check` | **PASS** (exit code 0) |
| Full automated test suite | `npm test` | **PASS** — **43 test files, 289 tests passed, 0 failed** |

---

## 6. Known Limitations & NOT VERIFIED Items

- **Security Boundary:** Local research prototype. Backend HTTP endpoints have no authentication or authorization and trust client-supplied `replicaId`.
- **`acceptance-84794f1.test.ts`:** **NOT VERIFIED** — referenced as attached in the prompt, but not present in the repository or `/home/antigravity/upload`.
- **Docker Image Build & Live Container Runs at `a1e3095`:** **NOT VERIFIED** — scheduled for Phase 4.
- **Escrowed Stock Ledger Compaction:** Token ledger grows linearly with stock operations; safe compaction requires causal-stability tracking analogous to OR-Set GC and is not yet implemented.

---

## 7. Remaining Phases & Decisions Required From Author

### Remaining Engineering Phases
- **Phase 3 (E1–E6) — Research-Grade Experimental Evaluation:** Drive replicas through real `SyncEngine` + `MockRepository` code, isolate fresh storage per trial, record git commit hash (refusing dirty trees) and environment provenance, measure reconnect-to-convergence time and metadata/tombstone growth separately, implement a fair client-server LWW baseline under identical workloads/seeds/byte accounting, and archive superseded smoke-test results.
- **Phase 4 — Docker & Running Application:** Restore `syncdesk-frontend` + healthcheck in `docker-compose.yml`, migrate `scripts/validate-docker.sh` to V2, lock CORS to frontend origin, and verify container CRUD and restart persistence.
- **Phase 5 — Documentation Reconciliation:** Update `docs/ARCHITECTURE.md`, `docs/CRDT_CORRECTNESS_REVIEW.md`, `docs/EXPERIMENTAL_RESULTS.md`, and `docs/IMPLEMENTATION_LOG.md` so all claims strictly match the verified codebase.

### Author-Owned Research Decisions Needed Before Phase 3
1. **E1 Experimental Topology:**
   - **(a) Clients as replicas (`SyncEngine` + `MockRepository`) with one relay/hub server** *(recommended — matches the actual implemented SyncDesk architecture without inventing an unbuilt server-to-server anti-entropy protocol)*, OR
   - **(b) Symmetric peer servers with server-to-server anti-entropy**.
2. **E5 Baseline Scope:** Client-server LWW only, or also Yjs?
3. **Thesis Framing:** Exact wording of RQ1–RQ4 and hypotheses, and whether escrowed stock remains part of the core contribution or a secondary case study alongside OR-Set causal-stability GC.
