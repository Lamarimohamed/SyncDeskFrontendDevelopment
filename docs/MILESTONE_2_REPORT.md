# Milestone 2 — Independent Verification & Engineering Report

**Date:** 2026-12-22  
**Branch / Commit:** `main` @ `e822203` (+ Milestone 1 & Milestone 2 working-tree changes preserved)

## 1. Independent Verification Summary

| Verification Item | Status | Evidence |
| --- | --- | --- |
| Milestone 1 test suite (`npm test`) | **PASS** | Reproduced 34 files, 221 tests passing (now 34 files, 222 tests after Milestone 2 regression additions) |
| TypeScript typecheck (`npm run typecheck`) | **PASS** | Exited 0 |
| Production build (`npm run build`) | **PASS** | `vite build` succeeded |
| Git hygiene (`git diff --check`) | **PASS** | Exited 0 |
| Docker 3-container validation (`bash scripts/validate-docker.sh`) | **PASS** (with scope caveat) | All 4 stages exited 0 with `converged: true`; caveat: exercises V1 endpoint & hit deduplicated state on preserved volumes |
| Formal RQ1–RQ4 alignment | **BLOCKED** | External research specification documents remain absent from workspace |

## 2. Defects Discovered & Fixed in Milestone 2

1. **`ReplicaRuntime.writeRegister` HLC causality defect (`src/backend/crdt/replica.ts`, `src/backend/crdt/lwwRegister.ts`)**:
   - `writeRegister` ticked `this.clock` and discarded the timestamp, writing to `LwwRegister` using local `Date.now()`. Under remote clock skew, this broke causality between `ReplicaRuntime.clock` and `ReplicaRuntime.register`.
   - **Fix**: Added `LwwRegister.writeAtTimestamp` and updated `ReplicaRuntime.writeRegister` to write using the ticked `this.clock` timestamp. Added clock-skew regression test.
2. **`SyncEngine.finishSync` mid-sync offline race (`src/services/sync/SyncEngine.ts`)**:
   - Going offline while `pushVersionedOperations` or `pullVersionedOperations` was awaiting still allowed `finishSync` to log `'Replicas converged'` and clear `inFlight`.
   - **Fix**: Added `if (this.snapshot.connectivity !== 'online') return` guard after `await` calls.
3. **Additional Regression Coverage (`src/backend/crdt/properties.test.ts`)**:
   - Added tests for `ReplicaRuntime` clock-skew causality, concurrent equal-`logicalTime` `product.delete` vs. `product.restore` tie-breaking, and `FileReplicaStore` corrupted JSON & `.lock` contention errors.

## 3. Deliverables Produced
- `docs/MILESTONE_2_BASELINE.md`
- `docs/CRDT_CORRECTNESS_REVIEW.md`
- `docs/SYNC_PROTOCOL_REVIEW.md`
- `docs/EXPERIMENTAL_VALIDITY_REVIEW.md`
- `docs/RESEARCH_SPECIFICATION_GAPS.md`
- `docs/MILESTONE_2_REPORT.md`

## 4. Recommended Next Milestone (Milestone 3)
1. **Supply formal `RQ1–RQ4` & `graduation_project_brief.md`** to unblock thesis alignment and confirm whether LWW HTTP baseline / Yjs comparison / LAN fallback are required.
2. **Build a V2 multi-trial Docker experiment runner** that exercises `POST/GET /v1/sync/operations` (field-level LWW + `EscrowedStock` + cursor pagination) across 10–30 fresh seeds with descriptive statistics (mean, median, IQR, std dev, min, max).
3. **Implement HTTP transport for `ClientServerLwwBaseline`** (once confirmed) so CRDT vs. LWW bandwidth and conflict-loss rates can be compared fairly under identical workloads and faults.
