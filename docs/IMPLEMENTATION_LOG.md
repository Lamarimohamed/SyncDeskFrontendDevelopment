# Implementation Log

## 2026-12-22 — Forensic Audit, CRDT/Sync Defect Fixes, Distributed Tests, & Docker Validation

### Changes Made
1. **`docs/ENGINEERING_AUDIT.md`**: Recorded Phase Zero forensic audit, source-of-truth decision register (noting missing external `RQ1–RQ4` / `graduation_project_brief.md` documents), baseline test/build verification, and 11 verified defects.
2. **`src/domain/retailSync.ts`**:
   - Fixed unreachable `category.delete` branch nested inside `if (operation.kind === 'category.patch')` after a `return`.
   - Added `hasOnlyKeys` checks to `product.patch` and `category.patch`.
   - Added duplicate `tokenIds` rejection on `inventory.restock`, `inventory.decrement`, and `inventory.transfer`.
   - Enforced `fromReplicaId === replicaId` on `inventory.transfer`.
3. **`src/domain/stock.ts`**:
   - Enforced conflict detection when a duplicate `transferId` carries a differing payload.
   - Enforced `fromReplicaId === replicaId` in `isStructurallyValid`.
   - Avoided in-place mutation of `this.state.operations` inside `recompute()`.
4. **`src/backend/sync/versionedRetailRuntime.ts`**:
   - Made `VersionedRetailRuntime` permutation-invariant under arbitrary out-of-order delivery by replaying stored operations in `compareRetailVersions` order whenever an out-of-order operation arrives.
   - Fixed initial escrowed stock token ownership on `product.restore` to use deterministic IDs (`${productId}:${operationId}:initial:${index}`) owned by `operation.replicaId`.
   - Added conflicting-payload rejection on duplicate `operationId`.
   - Added `tombstonedProductIds()` and `tombstonedCategoryIds()`.
5. **`src/repositories/MockRepository.ts`**:
   - Eliminated wall-clock `Date.now()` local stock version mismatch by applying local stock operations via `applyVersionedOperation` using `SyncEngine`'s logical-clock version.
   - Fixed double-application of stock delta in `adjustStock` by using `adjustment.resultingStock`.
   - Handled `delta === 0` safely and aligned `product.restore` initial token ownership with `VersionedRetailRuntime`.
6. **`src/backend/sync/operationLog.ts`** & **`src/backend/api/server.ts`**:
   - Rejected conflicting payloads for existing `operationId` (`409 conflicting_operation`).
   - Wrapped versioned store writes in `PersistenceError` (`503 persistence_failed`, no internal path leakage).
   - Excluded tombstoned V2 products/categories from `GET /v1/retail/catalog` legacy merge.
   - Replaced 500-capped cursor in `POST /v1/retail/operations` with `log.lastPosition()`.
7. **`src/backend/crdt/clock.ts`**, **`pnCounter.ts`**, **`lwwRegister.ts`**:
   - Replaced locale-dependent `localeCompare` in `HybridLogicalClock.compare` with deterministic UTF-8 byte comparison.
   - Added non-negative safe integer delta validation in `PnCounter.increment` / `decrement`.
   - Added full HLC timestamp validation in `LwwRegister.fromJSON`.
8. **Automated Tests**:
   - Added `src/backend/crdt/properties.test.ts` (seeded algebraic & permutation-invariance tests).
   - Added `src/backend/sync/distributedConvergence.test.ts` (3-replica HTTP + `FileReplicaStore` end-to-end convergence & server error-handling tests).
9. **Docker Fault-Injection Validation**:
   - Created `scripts/validate-docker.sh` and fixed `scripts/validate-docker.ps1` (`--no-deps` during partition + `--alias replica-c` on reconnect).
   - Updated `scripts/run-distributed-experiment.mjs` oracle for multi-run persistent volume validation.
   - Executed full 3-container Docker Compose validation (restart + network disconnect/reconnect) with exit code `0`.

### Remaining Known Limitations
- External `RQ1–RQ4` and `graduation_project_brief.md` documents are absent from the repository.
- Backend HTTP API has no authentication/authorization middleware (local research prototype boundary).
- Client-server LWW baseline has no HTTP application transport (`docs/BASELINE_COMPARISON.md`).
- Direct peer-to-peer / LAN fallback synchronization is not implemented.
- Escrowed stock token ledger compaction is intentionally deferred pending static-membership causal stability + snapshot resync.

## 2026-12-22 (Milestone 3) — Engineering Fixes, V2 Docker Experiment Pipeline, & 40-Trial Execution

### Changes Made
1. **`src/backend/persistence/ReplicaStore.ts`**: Added `fsyncSync(fd)` before atomic `renameSync` in `FileReplicaStore.writeRecords` and exposed `fileSizeBytes()`.
2. **`src/backend/api/server.ts`**: Added `GET /v1/sync/metrics` exposing real `operationLogBytes`, `catalogBytes`, `projectionStateBytes`, `tombstoneCount`, `escrowStats`, and `persistentStorageBytes`.
3. **`src/services/sync/SyncEngine.ts`**: Handled HTTP `409` permanent identity conflicts separately from transient failures (logging `conflict` and marking pending item discardable).
4. **`src/repositories/MockRepository.ts`**: Added `deferredProductOps` buffering so remote `product.patch` and `inventory.*` operations arriving before `product.restore` are replayed deterministically upon restore.
5. **`src/backend/sync/distributedConvergence.test.ts`**: Added regression test for `/v1/sync/metrics` and `MockRepository` remote out-of-order replay.
6. **`scripts/run-v2-experiment.mjs`**, **`scripts/run-v2-matrix.mjs`**, **`scripts/analyze-v2-results.mjs`**, **`package.json`**: Implemented full V2 CRDT Docker experiment pipeline (`npm run experiment:v2`) and statistical analyzer generating `results/{raw,processed,statistics,figures,reports}`.
7. **Execution**: Ran `npm run experiment:v2` — 40/40 real Docker trials passed (`100%` convergence, `0` lost updates, `0` escrow violations) across 4 conditions.
