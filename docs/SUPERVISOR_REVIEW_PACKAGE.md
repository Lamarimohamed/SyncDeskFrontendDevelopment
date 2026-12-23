# Supervisor Review Package — Master's Graduation Project (PFE)

> **STATUS: FOR SUPERVISOR REVIEW & WRITTEN APPROVAL**  
> **Engineering Feature Freeze:** Active. No source code has been modified, no final confirmatory scientific experiments have been executed, and no research decisions have been unilaterally approved.

**Project Title:** *Design and Evaluation of a Lightweight CRDT-Based Synchronization Layer for Intermittent-Connectivity Retail Systems in Low-Infrastructure Markets*  
**Repository:** `Lamarimohamed/SyncDeskFrontendDevelopment`  
**Prepared:** 2026-12-23  
**Source Documents Audited:** `docs/research-spec.md`, `docs/PFE_FINAL_READINESS_AUDIT.md`, `docs/ARCHITECTURE.md`, `docs/EXPERIMENTAL_METHODOLOGY.md`, `docs/EXPERIMENTAL_METRICS.md`, `docs/EXPERIMENTAL_RESULTS.md`, `docs/EXPERIMENTAL_VALIDITY_REVIEW.md`, `docs/RESEARCH_SPECIFICATION_GAPS.md`.

---

## 1. Quick-Reference Decision Table (For the Supervisor Meeting)

| ID | Decision Topic | Options | Recommended | Supervisor Approval Needed? |
|---|---|---|---|---|
| **D1** | Exact wording of RQ1–RQ4 | `1A` (Convergence/Escrow + OR-Set GC + LWW trade-off + Resilience), `1B` (GC-narrow), `1C` (Include LAN fallback), Custom | **`1A`** *(or `1B` if thesis is strictly GC-focused)* | **YES — Mandatory** |
| **D2** | Hypotheses & trial count ($N$) | `2A` (Directional H1–H4 + 95% CIs & effect sizes, $N \ge 30$), `2B` (Directional descriptive only) | **`2A` ($N = 30$)** | **YES — Mandatory** |
| **D3** | Experimental replica topology | `3A` (Real `SyncEngine` + `MockRepository` clients ↔ 1 hub server), `3B` (Symmetric peer servers) | **`3A`** *(matches implemented architecture)* | **YES — Mandatory** |
| **D4** | Number of replicas ($N_{\text{rep}}$) | `4A` (3 HTTP clients + $\{3,5,10\}$ GC sweep), `4B` (Fixed 3), `4C` ($\{3,5,10,20\}$ sweep) | **`4A`** | **YES — Mandatory** |
| **D5** | Server / relay architectural role | `5A` (Authoritative durable log + bootstrap escrow pool), `5B` (Dumb store-and-forward relay) | **`5A`** *(already implemented)* | **YES — Scope confirmation** |
| **D6** | Escrowed stock role in thesis | `6A` (Core contribution alongside OR-Set GC), `6B` (Secondary retail case study) | **`6B`** *(cleaner focus on OR-Set GC; `6A` also viable)* | **YES — Mandatory** |
| **D7** | OR-Set GC role in thesis | `7A` (Primary scientific contribution), `7B` (Supporting mechanism in multi-primitive layer) | **`7A`** *(aligns with central research direction)* | **YES — Mandatory** |
| **D8** | LWW baseline evaluation boundary | `8A` (Fair HTTP retail LWW comparator), `8B` (In-process simulation only) | **`8A`** *(if D1=`1A`)* or **`8B`** *(if D1=`1B`)* | **YES — Mandatory** |
| **D9** | External CRDT baseline (Yjs) | `9A` (LWW only — no Yjs), `9B` (Include Yjs comparator) | **`9A`** *(avoids scope creep & apples-to-oranges stock model)* | **YES — Mandatory** |
| **D10** | LAN / P2P fallback scope | `10A` (Out of scope / Future Work), `10B` (Implement & benchmark LAN fallback) | **`10A`** *(not implemented; high cost)* | **YES — Mandatory** |

---

## 2. Detailed Breakdown of All Ten Supervisor Decisions

### D1 — Exact Wording of Research Questions (RQ1–RQ4)
- **Exact question:** What are the approved, final research questions the thesis will answer?
- **Options:**
  - `1A`: **RQ1** (Correctness & Convergence + zero overselling), **RQ2** (OR-Set tombstone/version-vector growth & causal-stability GC safety), **RQ3** (CRDT vs. fair Client-Server LWW trade-off), **RQ4** (Operational resilience under latency, loss, partitions, restarts).
  - `1B`: Narrow GC-centric framing — RQ1–RQ3 strictly on OR-Set metadata growth, causal-stability GC efficiency under long offline partitions, and resurrection safety; RQ4 on retail catalog + escrowed stock demonstrator.
  - `1C`: Replace RQ4 with LAN-fallback vs. server-only comparison.
- **Technical recommendation:** **`1A`** (or **`1B`** if the committee prefers a narrower theoretical focus). Both strictly match implemented and verified code.
- **Scientific implications:** Defines every thesis chapter, metric, plot, and defense claim. Choosing `1B` concentrates statistical power on OR-Set GC; choosing `1A` evaluates the full synchronization layer.
- **Implementation & experimental workload:** `1A` requires finalizing the hub-and-spoke HTTP runner + fair HTTP LWW comparator (~medium effort); `1B` requires primarily running the already-verified `gcExperiment.ts` matrix across approved sweeps (~low effort); `1C` requires building a brand-new LAN transport (~high effort, not recommended).
- **If postponed:** Final experiments cannot be frozen; thesis chapters 4–6 cannot be finalized.

### D2 — Hypotheses & Sample Size ($N$)
- **Exact question:** Which hypotheses (H1–H4) are formally tested, and what statistical sample size ($N$) and inference method are required?
- **Options:**
  - `2A`: Test directional H1–H4 with $N \ge 30$ independent seeded trials per condition, reporting median, IQR, mean, SD, p95, 95% bootstrap/Welch CIs, and effect sizes (Cliff's $\delta$ / Cohen's $d$).
  - `2B`: Directional descriptive comparison only (no formal inferential intervals).
- **Technical recommendation:** **`2A` with $N = 30$ independent seeds per condition**.
- **Scientific implications:** $N = 30$ avoids smoke-test bias, supports non-parametric/parametric CIs, and satisfies Master's empirical rigor without fabricated thresholds.
- **Implementation & experimental workload:** Low — `gcExperiment.ts` executes 30 seeds in seconds; adding bootstrap CI & p95 to the analysis script is a small, clean addition.
- **If postponed:** Cannot finalize experiment matrix size or statistical analysis scripts.

### D3 — Experimental Replica Topology
- **Exact question:** Should distributed retail experiments evaluate the implemented hub-and-spoke client-server topology or a symmetric peer-to-peer server topology?
- **Options:**
  - `3A`: **Hub-and-spoke real clients (`SyncEngine` + `MockRepository`) ↔ 1 hub HTTP server (`src/backend/api/server.ts`)**.
  - `3B`: Symmetric peer backend servers synchronizing directly with one another.
- **Technical recommendation:** **`3A`**.
- **Scientific implications:** `3A` evaluates the *actual* production client/server sync path documented in `docs/ARCHITECTURE.md` (with real client offline queues, chunking, cursors, and bootstrap). `3B` is **not implemented** — `scripts/run-distributed-experiment.mjs` currently pushes to 3 servers without peer-to-peer anti-entropy (proven by Step 4 of `scripts/validate-docker.sh` failing on reconnect).
- **Implementation & experimental workload:** `3A` reuses the real client harness already proven in `clientPropertyConvergence.test.ts` (`F9b`); `3B` would require inventing and testing a new server-to-server anti-entropy protocol.
- **If postponed:** Retail HTTP experiment runner cannot be finalized.

### D4 — Number of Replicas ($N_{\text{rep}}$)
- **Exact question:** How many replicas should be evaluated in the HTTP retail experiments and the OR-Set GC metadata scaling experiments?
- **Options:**
  - `4A`: $N_{\text{rep}} = 3$ retail POS clients (Counter, Backroom, Manager) for HTTP fault scenarios + scaling sweep $N_{\text{rep}} \in \{3, 5, 10\}$ for OR-Set GC metadata growth.
  - `4B`: Fixed $N_{\text{rep}} = 3$ everywhere.
  - `4C`: Sweep $N_{\text{rep}} \in \{3, 5, 10, 20\}$ across both OR-Set GC and HTTP hub experiments.
- **Technical recommendation:** **`4A`**.
- **Scientific implications:** 3 POS devices match realistic small-retail deployments in low-infrastructure markets, while sweeping $\{3, 5, 10\}$ on OR-Set GC empirically demonstrates the $O(|M|)$ version-vector and `collectedRemoveFrontier` scaling behavior.
- **Implementation & experimental workload:** Low for `4A`; `4C` adds runtime/compute overhead on HTTP tests without proportional insight.
- **If postponed:** Matrix parameter table remains open.

### D5 — Server / Relay Architectural Role
- **Exact question:** Is the backend server's role as an authoritative durable operation log + bootstrap escrow pool accepted, or must it be refactored into a passive store-and-forward relay?
- **Options:**
  - `5A`: Keep current role (authoritative durable log, V2 validation, bootstrap rights pool, `/v1/sync/metrics`).
  - `5B`: Refactor server into a dumb store-and-forward relay.
- **Technical recommendation:** **`5A`**.
- **Scientific implications:** `5A` matches the verified codebase and all 294 passing tests; `5B` would invalidate bootstrap escrow allocation (`POST /v1/bootstrap`) and require redesigning stock-right distribution.
- **Implementation & experimental workload:** Zero extra work for `5A`; major architectural rewrite for `5B`.
- **If postponed:** Freezes architectural chapter framing.

### D6 — Escrowed Stock (`src/domain/stock.ts`): Core Contribution vs. Secondary Case Study
- **Exact question:** Should escrowed non-negative stock rights be presented as a co-primary scientific contribution or as a secondary domain case study?
- **Options:**
  - `6A`: Co-primary contribution alongside OR-Set GC (report stock-right metadata growth and zero-overselling empirically; document linear token growth without compaction as a limitation).
  - `6B`: Secondary demonstrator case study (keep unit/property verification of zero overselling, while keeping empirical thesis plots focused on OR-Set GC + catalog convergence).
- **Technical recommendation:** **`6B`** (keeps thesis contribution razor-sharp around OR-Set GC; **`6A`** is also technically supported if preferred).
- **Scientific implications:** Under `6A`, examiners will scrutinize the lack of escrowed-stock token ledger compaction (currently linear growth). Under `6B`, linear stock-ledger growth is naturally framed as demonstrator scope / future work.
- **Implementation & experimental workload:** `6B` requires zero additional implementation; `6A` adds stock-metadata growth plots to the evaluation chapter.
- **If postponed:** Affects thesis contribution statement and threat-to-validity framing.

### D7 — OR-Set GC (`src/backend/crdt/orSet.ts`): Primary Contribution vs. Supporting Mechanism
- **Exact question:** Is causal-stability-based OR-Set garbage collection with `collectedRemoveFrontier` anti-resurrection the primary scientific contribution?
- **Options:**
  - `7A`: Primary scientific contribution (center empirical evaluation on tombstone growth, GC reclamation ratio, offline-replica stall/reclaim, and zero-resurrection proof).
  - `7B`: Supporting mechanism within a broader multi-primitive retail CRDT layer.
- **Technical recommendation:** **`7A`**.
- **Scientific implications:** Aligns directly with the stated central research direction and is backed by the strongest formal + empirical evidence (`collectedRemoveFrontier`, 1,000-seed property test `F8b`, deterministic `gcExperiment.ts`).
- **Implementation & experimental workload:** Minimal — `gcExperiment.ts` is already built and verified.
- **If postponed:** Leaves the thesis title/abstract/contribution alignment unresolved.

### D8 — Client-Server LWW Baseline Scope
- **Exact question:** Should the CRDT layer be compared against a fair Client-Server LWW baseline over the same HTTP transport, or only in-process?
- **Options:**
  - `8A`: Implement a fair **HTTP retail Client-Server LWW baseline** under identical workloads, fault schedules, seeds, and UTF-8 HTTP byte accounting.
  - `8B`: In-process simulation comparison only (or omit LWW if thesis is strictly GC-off vs. GC-on under `1B`).
- **Technical recommendation:** **`8A`** if `D1 = 1A`; **`8B` (GC-off vs. GC-on primary baseline)** if `D1 = 1B`.
- **Scientific implications:** `src/backend/baseline/clientServerLww.ts` is currently a single-register in-memory prototype whose transport bytes are `null`. Comparing CRDT HTTP bytes against `null` is methodologically invalid; `8A` makes RQ3 defensible.
- **Implementation & experimental workload:** `8A` requires a focused ~200–300 line HTTP LWW endpoint + shared trial harness; `8B` requires zero new HTTP code.
- **If postponed:** RQ3 cannot be answered empirically.

### D9 — Inclusion of External CRDT Baseline (Yjs)
- **Exact question:** Should Yjs be added as an external CRDT comparator?
- **Options:**
  - `9A`: **No Yjs** (compare SyncDesk CRDT vs. GC-off and/or Client-Server LWW only).
  - `9B`: Add Yjs (`Y.Doc`/`Y.Map`) for state-size and update-bytes comparison.
- **Technical recommendation:** **`9A`**.
- **Scientific implications:** Yjs is a rich text/document CRDT library with no built-in escrowed stock rights or causal-stability OR-Set tombstone GC API matching SyncDesk's model; comparing them risks an apples-to-oranges evaluation.
- **Implementation & experimental workload:** Zero for `9A`; significant new dependency + adapter + parity testing for `9B`.
- **If postponed:** Keeps dependency list and baseline matrix open.

### D10 — LAN / Peer-to-Peer Fallback Scope
- **Exact question:** Is LAN fallback part of the thesis scope or explicitly deferred to Future Work?
- **Options:**
  - `10A`: **Out of scope / Future Work**.
  - `10B`: Design, implement, and benchmark a LAN peer-to-peer fallback transport.
- **Technical recommendation:** **`10A`**.
- **Scientific implications:** No LAN discovery or P2P sync transport exists in the repository. Deferring it keeps the thesis honest and focused on intermittent client-server + OR-Set GC behavior.
- **Implementation & experimental workload:** Zero for `10A`; major new subsystem + fault harness for `10B`.
- **If postponed:** Risk of late-stage scope expansion.

---

## 3. Proposed Final Research Questions & Hypotheses (From `docs/research-spec.md`, DRAFT)

### Candidate Research Questions (Option `1A` — NOT YET APPROVED)
- **RQ1 (Correctness & Convergence):** Does the CRDT + escrowed-stock synchronization layer achieve deterministic state convergence and zero overselling under intermittent connectivity, reordering, duplication, and restarts?
- **RQ2 (Metadata Growth & Safe GC):** How do OR-Set tombstones and version-vector metadata grow under deletion-heavy intermittent workloads, and how much metadata does causal-stability GC reclaim while preventing delayed-snapshot resurrection?
- **RQ3 (Baseline Trade-off):** How does the CRDT layer compare against a fair client-server LWW baseline in lost updates, convergence time, and network/storage overhead under identical workloads and fault schedules?
- **RQ4 (Operational Resilience):** How do latency, packet loss, network partitions, and server/client restarts affect reconnect-to-convergence time and recovery time?

### Candidate Hypotheses (PROPOSALS — NOT YET APPROVED)
- **H1:** Without garbage collection, OR-Set tombstone metadata (tombstone count and serialized tombstone bytes) grows monotonically with the number of deletions, increasing both persistent state size and state-transfer payload size.
- **H2:** Causal-stability-based garbage collection with a bounded $O(|M|)$ `collectedRemoveFrontier` guard (`src/backend/crdt/orSet.ts`) significantly reduces removable tombstone metadata once all replicas in membership $M$ advance past a deletion's causal frontier, while preserving Strong Eventual Consistency (SEC) and preventing resurrection under arbitrarily delayed pre-GC snapshots.
- **H3:** When a replica in membership $M$ remains offline for extended rounds, causal-stability GC safely stalls collection of tombstones not yet observed by that offline replica and immediately reclaims the accumulated backlog upon reconnection and frontier convergence.
- **H4:** Under concurrent offline catalog edits and stock decrements, the CRDT + escrowed-stock synchronization layer eliminates lost concurrent field updates and prevents negative-inventory overselling compared with a naive client-server LWW baseline under identical workloads and fault schedules, at a quantifiable metadata and bandwidth overhead.

---

## 4. Primary Scientific Contribution (Plain Academic Language)

In low-infrastructure retail settings (such as small cafés or shops with intermittent internet), point-of-sale devices must continue accepting menu updates and sales while disconnected and automatically converge when connectivity returns. Observed-Remove Sets (OR-Sets) guarantee conflict-free convergence for additions and deletions, but they accumulate **tombstones** (records of deleted items) forever unless garbage-collected. Collecting tombstones too early—or merging a delayed pre-collection state snapshot from a temporarily offline device—can silently **resurrect** deleted items.

This project designs, implements, and empirically evaluates a **lightweight causal-stability-based garbage collection mechanism for OR-Sets hardened with a bounded $O(|M|)$ `collectedRemoveFrontier` guard**, integrated alongside a field-level LWW and escrowed-stock retail synchronization layer:
- **Safety guarantee:** A tombstone is collected only when every replica in static membership $M$ has causally observed its removal (`observedRemoveVectors`), and any delayed pre-GC snapshot arriving behind `collectedRemoveFrontier` is rejected rather than resurrecting deleted items (verified across 1,000 randomized property-test seeds with zero resurrections).
- **Empirical trade-off:** The evaluation quantifies the exact trade-off between **metadata reduction** (tombstone bytes reclaimed vs. $O(|M|)$ frontier overhead) and **causal safety** under extended offline partitions, using a retail catalog PWA strictly as the experimental demonstrator.

---

## 5. Experimental Design Overview (Pending Supervisor Approval)

| Dimension | Proposed Design (`docs/research-spec.md`) |
|---|---|
| **Replica topology** | **OR-Set GC experiments (E2):** Multi-replica protocol simulator (`ReplicaSimulator` + `OrSet` + `encodeSyncMessage`) with static membership $M$.<br>**Retail HTTP experiments (E1, E3, E4):** Hub-and-spoke real clients (`SyncEngine` + `MockRepository`) ↔ 1 HTTP V2 hub server (`src/backend/api/server.ts`) *(recommended Option `3A`)*. |
| **OR-Set GC comparison** | Paired identical-seed runs: **Configuration A (GC disabled)** vs. **Configuration B (causal-stability GC enabled)** across online and delayed/offline-replica scenarios (`online-no-gc`, `online-gc`, `delayed-replica-no-gc`, `delayed-replica-gc`), varying delete ratio, offline duration, and $|M| \in \{3, 5, 10\}$. |
| **Baselines** | 1. **OR-Set without GC** (direct baseline for H1–H3).<br>2. **Fair Client-Server LWW baseline** (for H4 / RQ3, pending Decision `8A`).<br>3. Yjs excluded unless Decision `9B` is explicitly requested. |
| **Workloads** | **GC workload:** Deterministic seeded streams of additions and deletions (configurable `operationsPerReplica`, `rounds`, `deleteRatio`).<br>**Retail workload:** Concurrent product creates/field patches/deletes/restores, category edits/deletes, and escrowed stock restocks/decrements, including offline queue bursts (>100 ops, >1 MiB). |
| **Fault scenarios** | Normal online; out-of-order + duplicate delivery; latency + packet loss; extended offline replica partition (stalling GC); server/client restart with durable persistence recovery. |
| **Metrics (13 defined)** | Reconnect-to-convergence time (`ms`), canonical state convergence (`%`), metadata size (`bytes`, explicitly including `collectedRemoveFrontier`), tombstone count & bytes, version-vector size, HTTP bytes transferred, server-link bandwidth, conflicts by subtype, rejected ops, lost updates, duplicate ops, recovery time (`ms`), and stock-right metadata (if Decision `6A`). |
| **Trial count** | Planned **$N = 30$ independent deterministic seeds** per condition (`Decision 2A`). Failed/timed-out trials are retained in `raw.jsonl`, never replaced, and produce non-zero exit codes. |
| **Statistical analysis** | Median, IQR, mean, SD, p95, 95% confidence intervals (bootstrap / Welch's $t$ with stated assumptions), Wilson 95% binomial CI for convergence rates, and effect sizes (Cliff's $\delta$ / Cohen's $d$). All raw outputs hashed in `MANIFEST.sha256` with `gitCommit` and environment provenance. |

---

## 6. Separation of Supervisor-Dependent vs. Routine Engineering Decisions

| Requires Supervisor Approval (Scientific Scope) | Routine Engineering (Already Resolved — No Approval Needed) |
|---|---|
| Exact RQ1–RQ4 wording & hypotheses (D1, D2) | Authoritative restore-token ownership & bootstrap rights accounting (`97e6b07`, `59e17fe`) |
| Primary vs. secondary framing of OR-Set GC & escrowed stock (D6, D7) | Restoring weakened assertions in `distributedConvergence.test.ts` (`97e6b07`) |
| Topology `3A` vs. `3B` & replica counts (D3, D4) | Fixing flaky `localAcceptance.test.tsx` without raising timeout (`cc3fc08`) |
| Baseline scope: HTTP LWW and/or Yjs (D8, D9) | Accounting for `collectedRemoveFrontier` in `gcExperiment.ts`, manifest provenance & non-zero exit code (`1bd51f9`) |
| Sample size $N$ & statistical method (D2) | Fixing Dockerfile `/results` permissions & `validate-docker.sh` profile build/cleanup (`21d2806`) |
| Whether LAN fallback is out of scope (D10) | Using pinned `pnpm 10.34.3` and isolated-worktree revert-checks (`16bbc2c`) |

---

## 7. Contradictions, Missing Literature, Unsupported Claims & Methodological Weaknesses

1. **Architectural Disconnect Between `OrSet` GC and Retail HTTP Runtime (Critical for Honest Framing):**
   - Causal-stability `OrSet` GC with `collectedRemoveFrontier` (`src/backend/crdt/orSet.ts`) is implemented and evaluated in the **in-process CRDT protocol layer** (`ReplicaSimulator` / `gcExperiment.ts`).
   - The **retail HTTP V2 runtime** (`src/domain/retailProjection.ts` + `VersionedRetailRuntime`) uses LWW field registers + explicit versioned tombstones + `EscrowedStock`; it does **not** currently invoke `OrSet.garbageCollect` over HTTP.
   - *Implication:* The thesis must clearly distinguish the **OR-Set GC evaluation** (protocol layer) from the **retail HTTP synchronization demonstrator** (application layer), rather than claiming the HTTP server runs OR-Set GC.
2. **Contradiction Between `docs/EXPERIMENTAL_RESULTS.md` and Current Verified State:**
   - `docs/EXPERIMENTAL_RESULTS.md` reports earlier `40/40` trials (`1100.77 ms`, `1036.31 ms`, `2172.30 ms`, `3391.79 ms`) as empirical findings. Those runs predate all Phase 1/2 correctness fixes, reused cumulative non-isolated storage (14 → 140 ops across trials 1–10), and used a server-push harness. They are **`REPORTED — SUPERSEDED, NOT INDEPENDENTLY REPRODUCED`** and must be archived/replaced once approved runs execute.
3. **Contradiction in `docs/EXPERIMENTAL_VALIDITY_REVIEW.md`:**
   - Section 1 states `scripts/run-distributed-experiment.mjs` still exercises legacy V1 `POST /v1/retail/operations`. In reality, commit `43ab766` migrated it to V2 (`POST/GET /v1/sync/operations`). That doc is stale and will be reconciled after final experiments.
4. **Topology Mismatch Between `docs/ARCHITECTURE.md` and `docker-compose.yml` (`experiment` profile):**
   - `docs/ARCHITECTURE.md` depicts hub-and-spoke real clients ↔ 1 server, whereas `docker-compose.yml` (`experiment` profile) runs 3 independent server containers (`replica-a`, `replica-b`, `replica-c`) with no server-to-server anti-entropy (causing Step 4 of `scripts/validate-docker.sh` to fail; see §8).
5. **Missing External Specifications & Literature Grounding:**
   - External governance files (`INSTRUCTIONS.txt`, `graduation_project_brief.md`, `progress_log.md`, `متابعة المشروع بالعربية.txt`) are missing from this workspace.
   - No formal bibliography/literature review (e.g., Shapiro et al. 2011, Bieniusa et al. 2012, Balegas et al. 2015, Almeida et al. δ-CRDTs) is yet in the repository; it must be added during thesis writing to support the research gap (Criterion A2).
6. **Guard Against Unsupported Novelty Claims:**
   - OR-Sets, causal-stability GC, and escrowed/bounded counters are established primitives. Novelty must be framed honestly as an **applied lightweight integration, explicit `collectedRemoveFrontier` anti-resurrection hardening, and reproducible empirical evaluation under low-infrastructure retail intermittency**.
7. **Known Methodological Weaknesses to State in Threats to Validity:**
   - Static membership $M$ assumption in `OrSet` GC (dynamic churn is future work).
   - Linear escrowed-stock token ledger growth (no compaction yet).
   - No production authentication/authorization (local research prototype).
   - Application-layer UTF-8 payload byte accounting (excludes TCP/IP and HTTP header framing).

---

## 8. Exact Docker Validation Verification (Do Not Conflate App Stack vs. 3-Replica Script)

### 8.1 Application Stack Validation (`backend` + `frontend` + proxy + restart persistence) — **PASSED (`rc=0`)**
- Executed `docker compose up -d --build backend frontend` on `1bd51f9`:
  - Both `backend` and `frontend` reached `healthy`.
  - `GET http://127.0.0.1:8443/healthz` → `{"status":"ok","service":"syncdesk-frontend"}`.
  - `GET http://127.0.0.1:8443/api/health` → `{"status":"ok","apiVersion":"1"}`.
  - `POST /api/v1/sync/operations` → `accepted: 2, persisted: true`.
  - `docker compose restart backend` → `healthy` → `GET /api/v1/sync/catalog` preserved `{"products":["p-dock"],"categories":["c-dock"]}`.
  - Clean teardown via `docker compose down -v`.

### 8.2 Three-Replica Experiment Script (`bash scripts/validate-docker.sh`) — **FAILED (`exit code 1`)**
The final execution of `bash scripts/validate-docker.sh` **did NOT pass** (`validate_docker_rc=1`). Exact step-by-step log evidence:

| Step in `scripts/validate-docker.sh` | Observed Result | Exact Log Evidence |
|---|---|---|
| Startup (`replica-a`, `replica-b`, `replica-c`) | **PASS** | `replica-a: healthy`, `replica-b: healthy`, `replica-c: healthy` |
| Step 1 — Initial 3-replica run (`seed 20261103`) | **PASS** | `"converged":true`, `"finalCorrectness":true`, `"metadataConverged":true`, `"semanticCorrect":true`, `"operationsCorrect":true`, `"logSizeBytesPerReplica":[4976,4976,4976]`, `"stateHash":"0678df50..."` |
| Step 2 — Fault 1: `docker compose restart replica-b` | **PASS** | `"converged":true`, `"finalCorrectness":true`, identical `"stateHash":"0678df50..."`, `"operationsApplied":0,"operationsDeduplicated":83` |
| Step 3 — Fault 2: `docker network disconnect replica-c` + 2-replica partition writes (`seed 20261104`) | **PASS** | `Confirmed: replica-c is isolated from syncdesk network.` → 2-replica run: `"converged":true`, `"finalCorrectness":true`, `"logSizeBytesPerReplica":[9010,9010]` |
| Step 4 — Reconnect `replica-c` & 3-replica convergence (`seed 20261104`) | **FAIL (`rc=1`)** | `"logSizeBytesPerReplica":[10284,10284,9945]`, `"metadataConverged":false`, `"semanticCorrect":false`, `"operationsCorrect":true`, `"finalCorrectness":false`, `"converged":false` |

**Exact root cause of Step 4 failure:** `scripts/run-distributed-experiment.mjs` does **not** perform peer-to-peer log synchronization between server containers — it only pushes its generated workload to each URL. Because Step 3 ran with `urls.length = 2` (`deleteTargetId = ...-1-0`) and Step 4 re-ran the same seed with `urls.length = 3` (`deleteTargetId = ...-2-0`), `replica-a`/`b` (`10284 B`) and `replica-c` (`9945 B`) held different delete targets and never pulled from each other. This is a direct empirical proof of why **Decision 3A** (hub-and-spoke real clients ↔ 1 hub server) should be approved instead of `3B`.

---

## 9. Repository & Checkpoint Integrity Confirmation

Verified directly via `git branch --show-current`, `git rev-parse HEAD`, `git status --short`, and `git show --stat`:

- **Branch:** `fix/phase1-correctness` (`main` untouched at `a2297b8`; zero merges, rebases, or pushes).
- **Engineering checkpoint HEAD (prior to adding this document):** `8fa54b7f901706cb1491b9d5813b5dbdfdaf2e78`.
- **Working tree before creating this document:** Clean (`git status --short` empty).
- **Experiment runner changes committed?** **YES:**
  - `1bd51f9` — `fix(research): account for collectedRemoveFrontier in GC metadata, add manifest provenance, and exit non-zero on failure` (`gcExperiment.ts`, `runGcExperiment.ts`, `gcExperiment.test.ts`).
  - `21d2806` — `fix(docker): grant node ownership of /results, build/clean experiment profile, and scope experiment product IDs by seed` (`Dockerfile`, `scripts/validate-docker.sh`, `scripts/run-distributed-experiment.mjs`).
- **Automated suite at engineering checkpoint:** `43/43` test files, `294/294` tests PASS, `typecheck` PASS, `build` PASS, `git diff --check` exit `0`.

---

## 10. Supervisor Sign-Off Sheet

> **Supervisor Name:** ___________________________  
> **Date:** ___________________________  
> **Approved Selections:**  
> - D1 (RQ1–RQ4): `[ ] 1A  [ ] 1B  [ ] 1C  [ ] Custom:` ___________________________  
> - D2 (Hypotheses & $N$): `[ ] 2A (N=30)  [ ] 2B  [ ] Other N=` ______  
> - D3 (Topology): `[ ] 3A (Real clients + 1 hub)  [ ] 3B (Peer servers)`  
> - D4 (Replica count): `[ ] 4A (3 HTTP + {3,5,10} GC)  [ ] 4B  [ ] 4C`  
> - D5 (Server role): `[ ] 5A (Log + bootstrap pool)  [ ] 5B (Dumb relay)`  
> - D6 (Escrowed stock): `[ ] 6A (Core)  [ ] 6B (Secondary case study)`  
> - D7 (OR-Set GC): `[ ] 7A (Primary contribution)  [ ] 7B (Supporting)`  
> - D8 (LWW baseline): `[ ] 8A (Fair HTTP retail LWW)  [ ] 8B (In-process / GC-only)`  
> - D9 (Yjs baseline): `[ ] 9A (No Yjs)  [ ] 9B (Include Yjs)`  
> - D10 (LAN fallback): `[ ] 10A (Future Work)  [ ] 10B (Implement)`  
> **Signature / Notes:** ___________________________
