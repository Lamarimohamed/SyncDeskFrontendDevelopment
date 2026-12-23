# PFE Final Readiness Audit & Stop Decision

**Project:** *Design and Evaluation of a Lightweight CRDT-Based Synchronization Layer for Intermittent-Connectivity Retail Systems in Low-Infrastructure Markets*  
**Repository:** `Lamarimohamed/SyncDeskFrontendDevelopment`  
**Audit Date:** 2026-12-23  
**Audit Branch:** `fix/phase1-correctness` (branched from `main` @ `a2297b8`; no protected branches modified, nothing pushed or merged).

---

## A. Executive Decision

### Decision: **`BLOCKED — SUPERVISOR DECISION REQUIRED`**

**Engineering Core Status: SUFFICIENT — STOP FEATURE DEVELOPMENT.**

**Justification from Executed Evidence:**

1. **Core CRDT, synchronization, and runtime engineering are verified (`VERIFIED`):**
   - Full automated test suite passes under pinned `pnpm 10.34.3` (43 test files / 294 tests, 0 skipped, 0 failed), including **1,000-seed** OR-Set causal-stability GC anti-resurrection property tests (`src/backend/crdt/orSet.gc.test.ts`), **1,000-seed** real-client (`SyncEngine` + `MockRepository` + server) convergence property tests (`src/backend/sync/clientPropertyConvergence.test.ts`), and restored weakened assertions in `src/backend/sync/distributedConvergence.test.ts`.
   - TypeScript typecheck (`npm run typecheck`), production build (`npm run build`), and `git diff --check` all pass with exit code `0`.
   - Docker Compose application stack (`backend` + `frontend` reverse proxy + persistent volume across `docker compose restart backend`) was built and verified live (`rc=0`).
   - OR-Set GC experiment runner (`src/backend/research/gcExperiment.ts` & `runGcExperiment.ts`) now accounts for `collectedRemoveFrontier` in `metadataSizeBytes`, records `gitCommit` / environment / `rawSha256` / accurate `complete` status in `manifest.json`, and exits non-zero on any failure or invariant violation.
2. **Why the PFE cannot yet be declared `READY — STOP DEVELOPMENT`:**
   - **Supervisor approval is missing (Criterion A8):** `docs/research-spec.md` remains `DRAFT — REQUIRES SUPERVISOR APPROVAL`. External specification files (`INSTRUCTIONS.txt`, `graduation_project_brief.md`, `progress_log.md`, `متابعة المشروع بالعربية.txt`) are absent from this workspace. Ten research-scope decisions (RQ1–RQ4 wording, hypotheses & sample size $N$, topology, replica count, LWW/Yjs baseline scope, escrowed-stock role, LAN fallback) are open.
   - **Final confirmatory scientific experiments are not yet executed (Criteria D11–D12, F4–F5):** Per governance rules, final scientific experiments may not be frozen or reported as thesis findings before `docs/research-spec.md` is approved. Earlier `results/raw/v2-matrix-latest.jsonl` outputs (`40/40`, `1100.77 ms`, etc.) are classified **`REPORTED — SUPERSEDED, NOT INDEPENDENTLY REPRODUCED`**.
   - **Forensic finding on `scripts/run-distributed-experiment.mjs`:** Executing `scripts/validate-docker.sh` live revealed that `run-distributed-experiment.mjs` pushes generated workloads to independent server containers rather than running peer-to-peer anti-entropy or hub-and-spoke real clients (`SyncEngine` + `MockRepository`). Confirming Decision 3A (hub-and-spoke real clients ↔ 1 hub server) in `docs/research-spec.md` resolves this cleanly without building an unrequired server-to-server protocol.

---

## B. Actual Repository State

| Field | Verified Value |
|---|---|
| Repository path | `/home/antigravity/Lamarimohamed/SyncDeskFrontendDevelopment` |
| Current branch | `fix/phase1-correctness` |
| Protected baseline | `main` @ `a2297b833374d5b3ceb3e9abedd56d870b2200db` (untouched; fast-forward of `integrate/m10` @ `a1e3095` with docs-only diff) |
| Protected branches modified? | **No** (`main`, `origin/main`, `integrate/m10`, `fix/m6-p0-correctness` untouched; zero pushes, merges, or rebases) |
| Package manager | Pinned `pnpm 10.34.3` (`.mise.toml`) verified via `CI=true npx -y pnpm@10.34.3 install --frozen-lockfile` |
| Node.js | `v22.23.5` |
| Docker / Compose | Docker `29.10.0` / Compose `v5.8.0` (verified live) |
| Working-tree status | Clean after final audit commit (`git status --short` empty, `git diff --check` exit `0`) |

### Commits Added on `fix/phase1-correctness` (Above `a2297b8`)

1. `97e6b07` — `fix(F5,A0): enforce authoritative restore token ownership and restore weakened convergence assertions`
2. `cc3fc08` — `fix(test): remove 500ms test auth latency and split monolithic acceptance test into 5 focused tests`
3. `16bbc2c` — `chore(test): add isolated-worktree revert-check verification harness`
4. `59e17fe` — `fix(F5): account for already-owned replica rights in VersionedRetailRuntime.allocateRights`
5. `5aa9999` — `docs(research): add draft research specification for Checkpoint B supervisor approval`
6. `1bd51f9` — `fix(research): account for collectedRemoveFrontier in GC metadata, add manifest provenance, and exit non-zero on failure`
7. `21d2806` — `fix(docker): grant node ownership of /results, build/clean experiment profile, and scope experiment product IDs by seed`
8. *(final commit)* — `docs(audit): add PFE_FINAL_READINESS_AUDIT.md`

---

## C. Project Maturity Matrix (Criteria A1–F8)

### A. Research Definition

| ID | Requirement | Evidence | Status | Mandatory? | Remaining Action |
|---|---|---|---|---|---|
| A1 | Clearly defined research problem | `docs/research-spec.md` §1, `PROJECT_OVERVIEW.md` | **PASS** | Yes | None |
| A2 | Research gap supported by literature or marked for verification | `docs/RESEARCH_SPECIFICATION_GAPS.md`, `docs/research-spec.md` | **PARTIAL** | Yes | Verify formal literature citations during thesis writing |
| A3 | Specific, measurable research questions | Candidate RQ1–RQ4 drafted in `docs/research-spec.md` §3 (Decision 1) | **PARTIAL** | Yes | Supervisor approval of exact RQ1–RQ4 wording |
| A4 | Testable hypotheses | Candidate H1–H4 drafted in `docs/research-spec.md` §1.2 (Decision 2) | **PARTIAL** | Yes | Supervisor approval of hypotheses & sample size $N$ |
| A5 | Precise scientific contribution | OR-Set causal-stability GC + `collectedRemoveFrontier` + retail CRDT evaluation in `docs/research-spec.md` | **PARTIAL** | Yes | Supervisor sign-off on primary vs. secondary framing (Decisions 6–7) |
| A6 | Variables, metrics, baselines, conditions defined | 13 operational metric definitions + traceability matrix in `docs/research-spec.md` §4–5 | **PASS** | Yes | Freeze after Decisions 1–10 |
| A7 | Supervisor-dependent decisions identified | 10 explicit open decisions in `docs/research-spec.md` §3 | **PASS** | Yes | None |
| A8 | Actual supervisor approval recorded | No written approval in repo; external brief/instructions files missing | **FAIL** | Yes | **BLOCKED — obtain written supervisor approval** |

### B. Core Implementation Correctness

| ID | Requirement | Evidence | Status | Mandatory? | Remaining Action |
|---|---|---|---|---|---|
| B1 | Selected CRDTs implement documented semantics | `lwwRegister.test.ts`, `pnCounter.test.ts`, `orSet.test.ts`, `properties.test.ts` (all PASS) | **PASS** | Yes | None |
| B2 | OR-Set add/remove concurrency | `src/backend/crdt/orSet.ts` + `orSet.test.ts` + `orSet.gc.test.ts` | **PASS** | Yes | None |
| B3 | Tombstones & causal metadata tracked correctly | `removeVector`, `observedRemoveVectors`, `collectedRemoveFrontier` in `orSet.ts` | **PASS** | Yes | None |
| B4 | Safe GC does not remove needed metadata | `orSet.gc.test.ts` + revert-check `0eac1d3` (PASS) | **PASS** | Yes | None |
| B5 | Returning replica cannot resurrect removed elements after GC | `F8a` + `F8b` (1,000-seed property test, 0 resurrections) | **PASS** | Yes | None |
| B6 | Replica identity & causal ownership consistent | `installationIdentity.test.ts` (F1) + `97e6b07` & `59e17fe` (F5 restore token ownership + `allocateRights`) | **PASS** | Yes | None |
| B7 | Sync uses actual operations / protocol messages | `SyncEngine` ↔ `BackendApiClient` ↔ `server.ts` `/v1/sync/operations` & `/v1/bootstrap` | **PASS** | Yes | None |
| B8 | Duplicate & out-of-order delivery handled | `distributedConvergence.test.ts` (restored `p-ooo:ooo-restore:initial:0`), `phase1Safety.test.ts`, `clientPropertyConvergence.test.ts` | **PASS** | Yes | None |
| B9 | Reconnection causes no unexplained lost updates | `F4` chunked ack (`9ca2101`), `F5` empty-snapshot guard (`471e737`), `F9a` 1,000-seed real-client test | **PASS** | Yes | None |
| B10 | Important distributed invariants asserted by tests | All 4 weakened assertions in `distributedConvergence.test.ts` restored verbatim + strengthened (`97e6b07`); 0 skipped tests | **PASS** | Yes | None |

### C. Distributed-System Behavior

| ID | Requirement | Evidence | Status | Mandatory? | Remaining Action |
|---|---|---|---|---|---|
| C1 | Approved number of independent replicas operate | 3 real HTTP clients (`distributedConvergence.test.ts`, `F9b`) + configurable $N$ in `gcExperiment.ts` | **PASS** | Yes | Confirm final $N$ (Decision 4) |
| C2 | Offline operation acceptance | `SyncEngine` persisted offline queue + `MockRepository` + `F4` chunking (>100 ops, >1 MiB) | **PASS** | Yes | None |
| C3 | Exchange missing updates on reconnect | Cursor-paginated `GET /v1/sync/operations` + FIFO chunked `POST /v1/sync/operations` | **PASS** | Yes | None |
| C4 | Convergence checked via canonical state | `canonicalCatalog` in `distributedConvergence.test.ts`; `projectRetailState` oracle in `F9a`/`F9b` | **PASS** | Yes | None |
| C5 | Conflict scenarios exercised | Concurrent LWW price/name edits, HTTP `409` identity conflict, unauthorized escrow decrement, delete vs. patch | **PASS** | Yes | None |
| C6 | Loss, duplication, reordering, delay, partition covered | Covered in `F8b`, `F9a`, `F9b`, `distributedConvergence.test.ts`, `gcExperiment.ts` | **PASS** | Yes | Match final approved fault schedule (Decision 2/4) |
| C7 | No artificial state copying for convergence | Verified in `F9a`, `F9b`, `distributedConvergence.test.ts`, and `gcExperiment.ts` (uses real message passing / HTTP) | **PASS** | Yes | Note: `scripts/run-distributed-experiment.mjs` is server-push, not peer anti-entropy (see §E) |
| C8 | Failure cases visible and reported | `SyncEngine` conflict log for ignored stock ops (`a076e7e`), `quarantinedEntries` on `/v1/sync/metrics` (`c03f0d7`), `runGcExperiment.ts` exit code `1` (`1bd51f9`) | **PASS** | Yes | None |

### D. Experimental Methodology

| ID | Requirement | Evidence | Status | Mandatory? | Remaining Action |
|---|---|---|---|---|---|
| D1 | Real experimental runner exists | `src/backend/research/gcExperiment.ts` (`npm run research:gc`) + `scripts/run-v2-matrix.mjs` | **PASS** | Yes | None |
| D2 | Runner uses actual sync implementation | `gcExperiment.ts` uses real `OrSet` + `ReplicaSimulator` + `encodeSyncMessage`; retail HTTP runner needs hub-and-spoke real-client driver if Decision 3A is approved | **PARTIAL** | Yes | Align retail HTTP runner with Decision 3A after supervisor approval |
| D3 | Reproducible configs & fault schedules | `defaultGcExperimentConfig` + `config.json` with SHA-256 `configurationHash` | **PASS** | Yes | Freeze final matrix after Decision 2/4 |
| D4 | Trial counts & seeds explicit | Explicit `seeds[]` in `gcExperiment.ts` & `run-v2-matrix.mjs` | **PASS** | Yes | Set final $N \ge 30$ seeds after approval |
| D5 | Failed trials not silently discarded/replaced | `gcExperiment.ts` preserves failed records in `raw.jsonl` and sets `manifest.complete = false` (`1bd51f9`) | **PASS** | Yes | None |
| D6 | Timeouts & invariant failures exit non-zero | `runGcExperiment.ts` exits `1` on failed/diverged/resurrected trials (`1bd51f9`) | **PASS** | Yes | None |
| D7 | Raw measurements preserved | `writeGcExperimentArtifacts` refuses overwrite (`flag: "wx"`) and writes `raw.jsonl` | **PASS** | Yes | Preserve final approved run raw artifacts |
| D8 | Records commit, config, environment, seed, outcome | `manifest.json` records `gitCommit`, `environment`, `configurationHash`, `rawSha256`, `failedRuns`, `invariantViolationRuns`, `complete` (`1bd51f9`) | **PASS** | Yes | None |
| D9 | Results independently regenerable | Determinism verified by `gcExperiment.test.ts` + CLI smoke run (`npm run research:gc`) | **PASS** | Yes | Generate final provenance manifest (`MANIFEST.sha256`) after approved runs |
| D10 | Appropriate statistical summaries | `gcExperiment.ts` computes means; `analyze-v2-results.mjs` computes mean/median/SD/IQR/min/max; CIs & effect sizes pending final experiment run | **PARTIAL** | Yes | Add 95% CI / p95 / effect sizes to analysis script once Decision 2 is approved |
| D11 | Fair baseline comparison | `src/backend/baseline/clientServerLww.ts` is currently an in-memory single-register prototype, not full retail HTTP | **PARTIAL** | Conditional (Decision 8) | Implement fair HTTP retail LWW comparator if Decision 8A is approved |
| D12 | Experimental results answer approved RQs | Blocked on supervisor approval of `docs/research-spec.md`; historical `results/raw/v2-matrix-latest.jsonl` is **SUPERSEDED** | **FAIL** | Yes | **BLOCKED — execute final approved matrix after Checkpoint B approval** |

### E. Engineering Verification

| ID | Requirement | Evidence | Status | Mandatory? | Remaining Action |
|---|---|---|---|---|---|
| E1 | Tests pass | `npm test` → **43/43 files, 294/294 tests PASS** (`VERIFIED`) | **PASS** | Yes | None |
| E2 | Typecheck passes | `npm run typecheck` → exit `0` (`VERIFIED`) | **PASS** | Yes | None |
| E3 | Production build passes | `npm run build` → exit `0` (`VERIFIED`) | **PASS** | Yes | None |
| E4 | Distributed-system tests pass | `distributedConvergence.test.ts`, `multiReplica.test.ts`, `clientPropertyConvergence.test.ts` all PASS | **PASS** | Yes | None |
| E5 | Docker environment validated | `docker compose up -d --build backend frontend` + healthchecks + `/api` proxy + V2 sync + `restart backend` volume persistence **PASS (`rc=0`)**; `validate-docker.sh` Steps 1–3 PASS, Step 4 exposed server-push topology mismatch (see §E) | **PASS (App Stack)** / **PARTIAL (3-server script)** | Yes | Use hub-and-spoke real-client topology (Decision 3A) for final experiments |
| E6 | Clean Git working tree | `git status --short` empty, `git diff --check` exit `0` | **PASS** | Yes | None |
| E7 | Documentation matches implementation | `docs/research-spec.md` & `docs/PFE_FINAL_READINESS_AUDIT.md` grounded in verified code; older docs (`EXPERIMENTAL_RESULTS.md`, `ARCHITECTURE.md`) still reference historical superseded runs | **PARTIAL** | Yes | Reconcile older docs after final approved experiments |
| E8 | Known limitations recorded | Recorded in §G below and `docs/research-spec.md` | **PASS** | Yes | None |
| E9 | No unresolved critical correctness defect | All Phase 1 (A0, F1–F5) and Phase 2 (F6–F9, GC runner, Docker `/results`) defects resolved and revert-checked | **PASS** | Yes | None |

### F. Thesis Readiness

| ID | Requirement | Evidence | Status | Mandatory? | Remaining Action |
|---|---|---|---|---|---|
| F1 | Architecture explainable | Clear module separation (`retailProjection.ts`, `orSet.ts`, `stock.ts`, `SyncEngine.ts`, `server.ts`) | **PASS** | Yes | None |
| F2 | CRDT design & sync protocol explainable | Formal assumptions documented in `orSet.ts` + HTTP V2 endpoints verified | **PASS** | Yes | None |
| F3 | Methodology reproducible from docs | Commands verified (`pnpm@10.34.3`, `npm test`, `npm run research:gc`, `docker compose`) | **PASS** | Yes | Add final `docs/reproduction-guide.md` after approved runs |
| F4 | Raw & processed final results available | Pending approved final experiments (historical 40/40 is **SUPERSEDED**) | **FAIL** | Yes | **BLOCKED — run approved matrix** |
| F5 | Results analyzed against hypotheses | Pending F4 | **FAIL** | Yes | **BLOCKED — run after F4** |
| F6 | Threats to validity & limitations documented | Documented in §G and `docs/RESEARCH_SPECIFICATION_GAPS.md` | **PASS** | Yes | Expand in thesis chapter |
| F7 | Contribution distinguishable from demonstrator | Explicitly separated in `docs/research-spec.md` & §A | **PASS** | Yes | None |
| F8 | Major claims traceable to code/data/literature | Engineering claims traceable to commits & tests; scientific claims awaiting F4/F5 | **PARTIAL** | Yes | Complete provenance table (`MANIFEST.sha256`) after F4 |

---

## D. Completed Implementation During Audit & Phase 1

| Item | Files Changed | Commit | Verification & Actual Outcome |
|---|---|---|---|
| **A0 / F5 — Authoritative restore token ownership & restored assertions** | `src/domain/retailProjection.ts`, `src/backend/sync/versionedRetailRuntime.ts`, `src/backend/sync/distributedConvergence.test.ts` | `97e6b07` | Reproduced exact before-fix failure (`2 failed / 1 passed`); after fix `3/3 PASS`; revert-check PASS (`2 failed` when reverted). |
| **F5 — Bootstrap rights accounting for already-owned tokens** | `src/backend/sync/versionedRetailRuntime.ts` | `59e17fe` | Fixed `frontendServer.test.ts:123` (`48` vs `0`); `server.test.ts` + `frontendServer.test.ts` + `distributedConvergence.test.ts` `24/24 PASS`. |
| **Flaky acceptance test root cause & fix** | `src/services/container.ts`, `src/app/localAcceptance.test.tsx` | `cc3fc08` | Removed omitted 500 ms `LocalAuthService` test latency + pre-warmed 7 lazy route modules + split monolithic test into 5 focused tests preserving all 17 assertions under default 5,000 ms timeout (`5/5 PASS`). |
| **Isolated-worktree revert-check harness** | `scripts/revert-check.sh` | `16bbc2c` | Verified all 8 production fixes (`cadb08d`, `c03f0d7`, `9ca2101`, `471e737`, `277e806` via `F9a`, `a076e7e`, `0eac1d3`, `97e6b07`). |
| **Checkpoint B draft research specification** | `docs/research-spec.md` | `5aa9999` | Marked `DRAFT — REQUIRES SUPERVISOR APPROVAL`; 10 open decisions + 13 operational metrics + traceability matrix. |
| **G1 — OR-Set GC runner frontier accounting, provenance & non-zero exit** | `src/backend/research/gcExperiment.ts`, `src/backend/research/runGcExperiment.ts`, `src/backend/research/gcExperiment.test.ts` | `1bd51f9` | `gcExperiment.test.ts` `4/4 PASS`; CLI smoke run (`npm run research:gc -- --out /tmp/gc-smoke-verify --seeds 11`) emitted verified `manifest.json` with `gitCommit`, `rawSha256`, `environment`, `complete: true`. |
| **G2 — Docker runtime fixes & live verification** | `Dockerfile`, `scripts/validate-docker.sh`, `scripts/run-distributed-experiment.mjs` | `21d2806` | App stack (`backend` + `frontend` + `/api` proxy + `restart backend` volume persistence) **`rc=0` PASS**; `validate-docker.sh` fixed `/results` `EACCES`, `--profile experiment` build/cleanup, and seed-scoped product IDs (Steps 1–3 PASS; Step 4 exposed server-push topology design limit). |

---

## E. Experimental Readiness (Engineering Tests vs. Scientific Experiments)

- **Engineering Tests (`VERIFIED`):**
  - 43 files / 294 tests passing (`npm test`, exit `0`), including 1,000-seed OR-Set GC resurrection property test and 1,000-seed real-client convergence property test. **These verify implementation correctness, NOT final thesis empirical claims.**
- **OR-Set GC Experiment Runner (`src/backend/research/gcExperiment.ts`, `VERIFIED — READY TO RUN ONCE APPROVED`):**
  - Compares 4 scenarios (`online-no-gc`, `online-gc`, `delayed-replica-no-gc`, `delayed-replica-gc`) with identical seeds/workloads, measuring tombstones, `collectedRemoveFrontier` bytes, total metadata bytes, encoded payload bytes, convergence, and zero-resurrection; writes non-overwriting `config.json`, `raw.jsonl`, `summary.json`, `manifest.json` with `gitCommit` & `rawSha256`, and exits non-zero on any failure.
- **Retail HTTP / Docker Experiment Runner (`PARTIAL — TOPOLOGY DECISION NEEDED`):**
  - Existing `results/raw/v2-matrix-latest.jsonl` (40 trials, `1100.77 ms` etc.) is **`REPORTED — SUPERSEDED, NOT INDEPENDENTLY REPRODUCED`**.
  - Live execution of `scripts/validate-docker.sh` proved that `scripts/run-distributed-experiment.mjs` pushes operations directly to 3 independent server containers without server-to-server pull/anti-entropy. For final retail HTTP experiments, aligning the runner to **Decision 3A** (real `SyncEngine` + `MockRepository` clients ↔ 1 hub server) matches the actual SyncDesk architecture.
- **LWW Baseline (`PARTIAL — DECISION 8`):**
  - `src/backend/baseline/clientServerLww.ts` is an in-memory single-register baseline. Full HTTP retail comparison requires Decision 8A approval.

---

## F. Remaining Tasks (Strictly Separated)

### 1. Mandatory Engineering Work (Before Final Experiments)
- **None for core CRDT/sync correctness.** *(Only after supervisor approves Decisions 3A & 8A: wire the approved hub-and-spoke real-client experiment driver + fair HTTP LWW comparator + 95% CI/p95 stats script.)*

### 2. Supervisor-Dependent Decisions (`BLOCKED`)
- Written approval of **Decisions 1–10** in `docs/research-spec.md` (RQ1–RQ4 wording, hypotheses & trial count $N$, topology `3A` vs `3B`, replica counts, escrowed stock role, OR-Set GC framing, LWW/Yjs baseline scope, LAN fallback out-of-scope).

### 3. Experimental Work (After Supervisor Approval)
- Execute the approved OR-Set GC matrix ($N \ge 30$ seeds, multiple delete ratios / offline durations / replica counts) via `npm run research:gc`, preserving raw JSONL + `MANIFEST.sha256`.
- Execute the approved retail HTTP fault-injection & baseline comparison matrix (if Decisions 3A/8A approved) and run statistical analysis (median, IQR, mean, SD, p95, 95% CI, effect sizes).

### 4. Thesis-Writing Work
- Reconcile legacy docs (`docs/ARCHITECTURE.md`, `docs/EXPERIMENTAL_RESULTS.md`, `docs/CRDT_CORRECTNESS_REVIEW.md`) with verified post-experiment artifacts.
- Write thesis chapters (methodology, setup, results/plots from raw data, threats to validity, limitations, reproduction guide, Arabic summary) with full provenance table.

### 5. Optional Improvements That Will NOT Be Implemented
- Production authentication / authorization / RBAC / TLS termination.
- Commercial retail features (payments, orders, customers, receipts, analytics UI).
- LAN / mDNS / WebRTC peer-to-peer fallback (unless explicitly mandated by Decision 10B).
- Full escrowed-stock ledger compaction (documented as a known limitation / future work).
- Symmetric server-to-server anti-entropy (not part of the hub-and-spoke SyncDesk architecture).
- Windows PowerShell script `scripts/validate-docker.ps1` (Linux `scripts/validate-docker.sh` + `docker compose` already verified).

---

## G. Known Limitations

| Limitation | Classification | Impact |
|---|---|---|
| No backend authentication/authorization; server trusts client-supplied `replicaId` | **Production readiness only** (accepted within PFE scope) | Does not invalidate CRDT convergence or GC metadata experiments; must be stated in threat model / limitations chapter. |
| Escrowed stock token ledger grows linearly with stock operations (no causal-stability compaction yet) | **Accepted within PFE scope** (documented limitation) | Honest finding to report alongside OR-Set GC; does not invalidate stock safety (`stock >= 0`). |
| `OrSet` GC assumes static membership $M$ and monotonic durable replica state | **Research validity boundary** (explicit formal assumption) | Documented in `src/backend/crdt/orSet.ts` and `docs/research-spec.md`; dynamic membership churn is future work. |
| `scripts/run-distributed-experiment.mjs` uses server-push rather than peer anti-entropy or real `SyncEngine` clients | **Affects experimental validity if misused** | Resolved by running final retail experiments with real `SyncEngine` + `MockRepository` clients against 1 hub server (Decision 3A). |
| `acceptance-84794f1.test.ts` and external thesis brief files (`INSTRUCTIONS.txt`, `graduation_project_brief.md`) absent from workspace | **Governance / provenance gap** | Explicitly recorded as `NOT VERIFIED` / `MISSING`; never fabricated. |

---

## H. Final Recommendation

**STOP FEATURE DEVELOPMENT.** The CRDT implementation, synchronization layer, correctness suite, OR-Set GC experiment runner, and Docker application stack have reached a verified, research-ready engineering baseline on `fix/phase1-correctness`.

**Exact next steps:**
1. **Supervisor / Author Action:** Review and approve **Decisions 1–10** in `docs/research-spec.md` (recommended minimal scope: `1A, 2A (N=30), 3A, 4A, 5A, 6B or 6A, 7A, 8A, 9A, 10A`).
2. **Post-Approval Phase (only after written approval):** Run the approved OR-Set GC matrix (+ fair HTTP LWW comparator if 8A approved), generate `MANIFEST.sha256` and statistical tables/plots, reconcile docs, and proceed to **thesis writing and defense preparation**.
