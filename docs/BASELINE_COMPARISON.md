# Baseline Comparison — CRDT vs. Client-Server LWW

## Current Comparison Status

- **V2 CRDT Synchronization Layer**: **IMPLEMENTED & MEASURED** across 40 real Docker trials (`docs/EXPERIMENTAL_RESULTS.md`).
- **Client-Server LWW Baseline (`src/backend/baseline/clientServerLww.ts`)**: **IN-PROCESS ONLY (NO HTTP TRANSPORT)** — transport byte metrics remain `null`.
- **Formal Research Specification (`RQ1–RQ4`)**: **BLOCKED (ABSENT FROM REPOSITORY)** — see `docs/RESEARCH_SPECIFICATION_GAPS.md`.

Per experimental governance rules:
1. Null baseline bandwidth measurements are **never** compared against measured V2 CRDT HTTP bytes.
2. An arbitrary baseline HTTP protocol was **not** invented without confirming the thesis specification (e.g. whether whole-record HTTP LWW, Yjs, or both are required).

## Verified Semantic Differences (From Existing Code & Tests)

| Behavior | V2 CRDT Layer (`VersionedRetailRuntime` + `EscrowedStock`) | Authoritative Client-Server LWW (`ClientServerLwwBaseline`) | Evidence |
| --- | --- | --- | --- |
| Concurrent different-field product edits (`name` vs. `price` vs. `description`) | **Both/all edits preserved** via per-field `RetailVersion` registers | Whole-record LWW overwrites concurrent non-winning fields | `versionedRetailRuntime.test.ts`, `v2-matrix` (0 lost updates across 40 trials) |
| Concurrent offline stock decrements | **Non-overselling enforced** by local escrowed token ownership (`EscrowedStock`) | Single-register / naive counter does not enforce local stock bounds offline | `stock.test.ts`, `distributedConvergence.test.ts` |
| Out-of-order & duplicate delivery | Permutation-invariant replay & `operationId` deduplication (`409` on payload conflict) | Authoritative server applies in arrival order with HLC comparison | `properties.test.ts`, `clientServerLww.test.ts` |
| Bandwidth & storage overhead | Measured (`~14–21 KB` sent per trial; `~361 B/op` log growth; `~2.49 KB` escrow ledger per product) | **NOT MEASURED** (no HTTP transport implemented) | `results/statistics/summary.json` |

## Acceptance Criteria for Implementing Fair Baseline Transport (Once Confirmed)

1. Expose `ClientServerLwwBaseline` over HTTP with the same JSON schema boundary and 3-container Docker setup.
2. Replay the exact same 4 conditions × 10 seeds (`300100–300409`) and fault schedules.
3. Measure identical `bytesSent`, `bytesReceived`, `convergenceTimeMs`, `lostUpdates`, and `escrowConstraintViolations`.
4. Perform statistical comparison (e.g., Mann-Whitney U / Welch's t-test) only after both datasets contain N ≥ 10 matched trials.
