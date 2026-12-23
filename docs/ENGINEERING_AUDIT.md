# Engineering Forensic Audit & Source-of-Truth Baseline

**Audit date:** 2026-12-22  
**Repository:** `Lamarimohamed/SyncDeskFrontendDevelopment`  
**Branch:** `main`  
**Commit:** `e822203` (`Merge pull request #1 from Lamarimohamed/wip/milestone-2`, merging `cbb6b48` *"WIP: Milestone 2 escrow stock (unaudited)"*)  
**Working tree at audit start:** Clean (`git status` clean, zero uncommitted changes).

---

## 1. Source of Truth & Document Control

### Missing external research documents
A repository-wide search confirmed that the following documents are **NOT PRESENT** in this repository:
- `INSTRUCTIONS.md` / `INSTRUCTIONS.txt`
- `graduation_project_brief.md`
- `progress_log.md`
- Formal definitions of `RQ1`, `RQ2`, `RQ3`, and `RQ4`

Per project governance rules, `RQ1–RQ4` are **not invented** here. All engineering work is strictly anchored to the confirmed in-repository technical specifications and verified code.

### Decision Register

| Topic | Status | Classification | Evidence |
| --- | --- | --- | --- |
| Server-mediated HTTP synchronization (`POST/GET /v1/sync/operations`) with durable ordered log & per-client cursor | Confirmed current decision | VERIFIED | `docs/SERVER_MEDIATED_SYNC_PROTOCOL.md`, `src/backend/api/server.ts`, `src/backend/sync/operationLog.ts`, commit `1e5eb6d` |
| Log-authoritative startup crash recovery (`recovering` / `complete` checkpoint) | Confirmed current decision | VERIFIED | `docs/SERVER_MEDIATED_SYNC_PROTOCOL.md`, `src/backend/api/server.ts` lines 196–208, commit `729b26a` |
| Field-level versioned retail CRDT (`schemaVersion: 2`, `product.patch`, `product.delete`, `product.restore`, `category.patch`, `category.delete`) | Confirmed current decision | PARTIALLY VERIFIED (defects found) | `src/domain/retailSync.ts`, `src/backend/sync/versionedRetailRuntime.ts`, `src/repositories/MockRepository.ts` |
| Escrowed token-ledger stock protocol (`inventory.restock`, `inventory.decrement`, `inventory.transfer`) | Confirmed current WIP (unaudited) | PARTIALLY VERIFIED (critical defects found) | Commit `cbb6b48`, `src/domain/stock.ts`, `docs/SERVER_MEDIATED_SYNC_PROTOCOL.md` lines 200–227 |
| Generic state-based CRDTs (HLC, LWW-Register, OR-Set with causal-stability GC, PN-Counter) & deterministic simulator | Confirmed research foundation | VERIFIED (minor defects found) | `src/backend/crdt/*`, `src/backend/sync/simulator.ts`, `src/backend/research/*` |
| Authoritative client-server LWW baseline | Confirmed research baseline | VERIFIED | `src/backend/baseline/clientServerLww.ts`, `src/backend/RESEARCH_PROTOCOL.md` |
| Direct peer-to-peer / LAN fallback synchronization | Historical / out of current scope | NOT IMPLEMENTED | `docs/SYNCHRONIZATION_ARCHITECTURE_AUDIT.md`, `docs/SERVER_MEDIATED_SYNC_PROTOCOL.md` line 8 |
| Baseline application transport byte metrics | Unresolved | NOT IMPLEMENTED | `src/backend/RESEARCH_PROTOCOL.md` lines 70–72 (reported as `null`) |
| Formal `RQ1–RQ4` mapping to experimental hypotheses | Unresolved (external doc missing) | BLOCKED | Missing `graduation_project_brief.md` / `INSTRUCTIONS.md` |

---

## 2. Repository State & Baseline Verification

### Toolchain & Environment
- **Node.js:** `v22.23.5` (VERIFIED)
- **npm / pnpm:** `npm 12.2.2`, `pnpm 12.21.0` (VERIFIED)
- **Docker / Compose:** Docker `29.10.0`, Docker Compose `v5.8.0`, `docker compose config --quiet` valid (VERIFIED; no containers running at audit start)

### Baseline Checks (Before Any Code Changes)
- `pnpm install --frozen-lockfile`: **PASS** (128 packages installed, lockfile verified)
- `npm test`: **PASS** — 32 test files, 214 tests passed (`vitest 5.0.3`)
- `npm run typecheck`: **PASS** — `tsc --noEmit` exited with code 0
- `npm run build`: **PASS** — `vite build` succeeded in 722 ms
- `BACKEND_PORT=0 npm run backend`: **PASS** — server booted and bound to `http://127.0.0.1:<port>` on Node 22

---

## 3. Actual Architecture (From Source Code)

The repository contains three distinct layers:

1. **Frontend React/Vite PWA (`src/app/`, `src/pages/`, `src/components/`, `src/repositories/MockRepository.ts`, `src/services/sync/SyncEngine.ts`, `src/services/backendApi.ts`)**
   - Offline-first UI backed by browser `localStorage` (`syncdesk.data.v1`, `syncdesk.sync.v1`).
   - `SyncEngine` assigns monotonically increasing local `logicalTime` versions (`schemaVersion: 2`), persists pending queue + pull cursor + `appliedOperationIds`, pushes to `POST /v1/sync/operations`, and pulls paginated ranges from `GET /v1/sync/operations`.
   - When `VITE_BACKEND_URL` is unset, runs as a local offline-first simulation with simulated remote price changes.

2. **Backend HTTP Server (`src/backend/api/server.ts`)**
   - Node `http.createServer` with serialized mutation queue (`requestChain`).
   - Exposes:
     - `GET /health`
     - `GET /v1/replica` & `POST /v1/sync/messages` (generic full-state CRDT endpoint via `ReliableSyncEndpoint` + `ReplicaRuntime`)
     - `GET /v1/retail/catalog`, `GET /v1/retail/state`, `POST /v1/retail/operations` (legacy V1 authoritative retail runtime + V2 dispatch)
     - `GET /v1/sync/operations`, `POST /v1/sync/operations`, `GET /v1/sync/catalog` (Milestone 4 server-mediated durable operation log + `VersionedRetailRuntime`)
   - Persistence: `ReplicaStore` (in-memory) or `FileReplicaStore` (JSON file with atomic `.tmp` rename and `.lock` sidecar file).

3. **Research Simulator, Generic CRDTs, & Evaluation Harnesses (`src/backend/crdt/`, `src/backend/sync/`, `src/backend/baseline/`, `src/backend/research/`, `scripts/run-distributed-experiment.mjs`)**
   - State-based CRDT primitives: `HybridLogicalClock`, `LwwRegister`, `OrSet` (with static-membership causal-stability GC), `PnCounter`, `ReplicaRuntime`.
   - Deterministic virtual-time simulator (`ReplicaSimulator`) and retail 3-replica simulator (`retailSimulator.ts`).
   - Matrix runners (`experimentRunner.ts`, `retailExperimentRunner.ts`, `gcExperiment.ts`) and 3-process HTTP experiment runner (`scripts/run-distributed-experiment.mjs`).

---

## 4. Feature Status Classification

| Capability | Status | Evidence / Notes |
| --- | --- | --- |
| Generic CRDT primitives (`HLC`, `LWW`, `OR-Set`, `PN-Counter`) | VERIFIED | Covered by unit & simulator tests; minor input-validation & locale-tiebreak defects identified below |
| OR-Set causal-stability GC under static membership | VERIFIED | `src/backend/crdt/orSet.ts`, `orSet.gc.test.ts`, `gcExperiment.test.ts` |
| Durable operation log & cursor pagination | VERIFIED | `src/backend/sync/operationLog.ts`, `server.test.ts`; lacks conflicting-payload check on duplicate ID |
| Log-authoritative startup crash recovery | VERIFIED | `src/backend/api/server.ts`, `server.test.ts` |
| Versioned retail field-level merge (`product.patch`, `product.delete`, `product.restore`) | PARTIALLY VERIFIED | Works in-order; **diverges under out-of-order delivery** when delete/patch arrives before restore |
| Versioned `category.delete` validation | **DEFECTIVE** | Unreachable dead code inside `if (operation.kind === 'category.patch')` in `src/domain/retailSync.ts` |
| Escrowed stock token ledger (`cbb6b48` WIP) | **DEFECTIVE** | Critical multi-replica divergence & clock-mismatch defects (see Section 5) |
| Docker 3-replica distributed validation | NOT VERIFIED | `docker-compose.yml` valid; Docker Engine available in this environment, not yet executed |
| Authentication / authorization on backend HTTP API | NOT IMPLEMENTED | No auth middleware on `server.ts`; frontend `AuthService` is local demo-only |
| Direct P2P / LAN fallback | NOT IMPLEMENTED | Explicitly out of current milestone scope |

---

## 5. Verified Defects & Risks

### Critical Severity
1. **Unreachable `category.delete` validation (`src/domain/retailSync.ts:299–319`)** — **VERIFIED**
   - `if (operation.kind === 'category.delete')` is nested inside `if (operation.kind === 'category.patch')` *after* a `return` statement. Every `category.delete` V2 operation is rejected with `Invalid versioned retail operation: kind is invalid`.
2. **Escrowed stock logical-clock divergence (`src/repositories/MockRepository.ts:583–587` vs `src/services/sync/SyncEngine.ts:453`)** — **VERIFIED**
   - `MockRepository.recordAdjustment` applies the stock operation locally with `version.logicalTime = Date.now()` (wall-clock ms), whereas `SyncEngine.toVersionedOperation` emits the same `operationId` with `version.logicalTime = ++this.logicalTime` (small logical integer).
   - Because `EscrowedStock.recompute()` sorts operations by `compareRetailVersions(left.version, right.version)`, the originating replica orders its own operation differently from the server and all remote replicas, breaking convergence.
   - Additionally, `delta === 0` produces `tokenIds: []`, throwing `Invalid stock operation`.
3. **Escrowed stock initial token ownership mismatch across replicas (`src/backend/sync/versionedRetailRuntime.ts:40,76` & `src/repositories/MockRepository.ts:476,569`)** — **VERIFIED**
   - When a product is created/restored, each replica mints initial tokens under *its own* `this.replicaId` and different prefixes (`${id}:restore` on server vs `${id}:${replicaId}` on clients).
   - Consequently, a decrement of an initial token by Replica A references a token ID that does not exist on the server or Replica B (silently ignored -> divergence), while Replica B believes it also owns a full copy of the initial stock (enabling overselling across partitioned replicas).
4. **Out-of-order divergence in `VersionedRetailRuntime` (`src/backend/sync/versionedRetailRuntime.ts:50–101`)** — **VERIFIED**
   - If `product.delete` or `product.patch` arrives before `product.restore` (or `category.delete` before `category.patch`), the operation is silently dropped because `record` is `undefined`. Replicas receiving operations in different orders diverge.

### High Severity
5. **Stock validation gap can corrupt the durable operation log (`src/domain/retailSync.ts:345–374`)** — **VERIFIED**
   - `validateVersionedRetailOperation` does not reject duplicate `tokenIds` in `inventory.restock`/`decrement`/`transfer`, nor does it verify `operation.replicaId === operation.fromReplicaId` on `inventory.transfer`.
   - `POST /v1/sync/operations` appends the operation to `DurableOperationLog` *before* `versionedRuntime.apply` calls `EscrowedStock.apply`, which then throws `Invalid stock operation` — leaving a poison entry in the durable log that crashes future restarts.
6. **Duplicate `operationId` with conflicting payload not rejected in `DurableOperationLog` (`src/backend/sync/operationLog.ts:34–35`)** — **VERIFIED**
   - `DurableOperationLog.append` returns `{ status: "duplicate" }` without verifying payload equality, contradicting `docs/SERVER_MEDIATED_SYNC_PROTOCOL.md` line 211.
7. **Duplicate `transferId` with conflicting payload silently accepted in `EscrowedStock` (`src/domain/stock.ts:100–106`)** — **VERIFIED**
   - A different `operationId` reusing an existing `transferId` with different `tokenIds`/`fromReplicaId`/`toReplicaId` silently returns `'duplicate'` instead of throwing a conflict error.

### Medium Severity
8. **Persistence errors in `POST /v1/sync/operations` return HTTP 400 and leak internal messages (`src/backend/api/server.ts:327–330`)** — **VERIFIED**
   - Unlike `/v1/sync/messages` and `/v1/retail/operations`, `/v1/sync/operations` does not wrap store saves in `PersistenceError` and returns raw `error.message` with status `400` instead of sanitized `503 persistence_failed`.
9. **`GET /v1/retail/catalog` leaks products deleted via V2 sync (`src/backend/api/server.ts:258–277`)** — **VERIFIED**
   - Tombstoned products in `versionedRuntime` are absent from `versionedProductIds`, causing `legacyCatalog` to still expose them.
10. **`POST /v1/retail/operations` V2 cursor truncated at 500 (`src/backend/api/server.ts:361`)** — **VERIFIED**
    - Uses `log.after(0, 500).nextCursor`, which caps at 500 when the log grows beyond 500 operations.
11. **Locale-dependent HLC tie-breaking (`src/backend/crdt/clock.ts:64`) & unchecked `PnCounter` deltas (`src/backend/crdt/pnCounter.ts:37,47`)** — **VERIFIED**
    - `a.nodeId.localeCompare(b.nodeId)` varies across locales instead of deterministic UTF-8 comparison.
    - `PnCounter.increment`/`decrement` accept negative or non-integer deltas, violating monotonicity.
    - `LwwRegister.fromJSON` skips validating `wallClock` and `logicalCounter`.

---

## 6. Recommended Implementation Order

1. **P2 — Fix CRDT & Sync Correctness Defects (Items 1–11)**
   - Fix `retailSync.ts` (`category.delete`, `hasOnlyKeys`, unique `tokenIds`, `fromReplicaId === replicaId`).
   - Fix `EscrowedStock`, `VersionedRetailRuntime`, and `MockRepository` so initial token ownership, version assignment, out-of-order product/category operations, and conflict checks are deterministic and convergent.
   - Fix `DurableOperationLog` conflicting-payload detection and `server.ts` error/tombstone/cursor bugs.
   - Fix `HybridLogicalClock` UTF-8 tie-breaking, `PnCounter` delta validation, and `LwwRegister.fromJSON` validation.
2. **P4 — Comprehensive Automated, Property-Based, & Multi-Replica Distributed Tests**
   - Add regression tests for every fixed defect.
   - Add deterministic seeded property-based tests for `LwwRegister`, `OrSet`, `PnCounter`, `EscrowedStock`, and `VersionedRetailRuntime` (commutativity, associativity, idempotence, permutation invariance).
   - Add 3-replica end-to-end tests with independent persistence, partition, out-of-order replay, restart, and convergence oracle.
3. **P5 — Real Multi-Process & Docker Fault-Injection Validation**
   - Execute real 3-process and Docker Compose distributed validation (including container restart and network disconnect/reconnect) and record raw machine-readable outputs.
4. **P6 — Documentation & Quality Gates**
   - Create/update `docs/ARCHITECTURE.md`, `docs/CRDT_DESIGN.md`, `docs/TESTING.md`, `docs/EXPERIMENTAL_PROTOCOL.md`, `docs/IMPLEMENTATION_LOG.md`, and `README.md`.
   - Re-run full test suite, typecheck, build, and diff audit.
