# Research Specification — SyncDesk CRDT Synchronization Layer

> **STATUS: DRAFT — REQUIRES SUPERVISOR APPROVAL**
>
> This document is a **draft research specification** prepared at Checkpoint B. None of the candidate research questions, hypotheses, topologies, baselines, or scope options below are finalized or approved. **No final scientific experiments may be executed or reported as thesis findings until the author and supervisor provide explicit written approval of the open decisions in Section 3.**

**Project Title:** *Design and Evaluation of a Lightweight CRDT-Based Synchronization Layer for Intermittent-Connectivity Retail Systems in Low-Infrastructure Markets*  
**Repository:** `Lamarimohamed/SyncDeskFrontendDevelopment`  
**Verified Engineering Baseline:** branch `fix/phase1-correctness` @ `59e17fe` (Checkpoint A approved; 43 test files / 293 tests passing under pinned `pnpm 10.34.3`).

---

## 1. Candidate Primary Research Direction (PROPOSAL — NOT APPROVED)

### 1.1 Research Focus

How does synchronization metadata—specifically **OR-Set tombstones** and **version vectors** (including the anti-resurrection `collectedRemoveFrontier` vector)—grow in a lightweight CRDT-based retail catalog replica under intermittent connectivity, and how much removable metadata does **causal-stability-based garbage collection** reclaim when one or more replicas remain offline for extended periods?

### 1.2 Candidate Hypotheses (PROPOSALS — NOT APPROVED)

- **H1 (Proposed):** Without garbage collection, OR-Set tombstone metadata (tombstone count and serialized tombstone bytes) grows monotonically with the number of deletions, increasing both persistent state size and state-transfer payload size.
- **H2 (Proposed):** Causal-stability-based garbage collection with a bounded $O(|M|)$ `collectedRemoveFrontier` guard (`src/backend/crdt/orSet.ts`) significantly reduces removable tombstone metadata once all replicas in membership $M$ advance past a deletion's causal frontier, while preserving Strong Eventual Consistency (SEC) and preventing resurrection under arbitrarily delayed pre-GC snapshots.
- **H3 (Proposed, contingent on offline-replica scope):** When a replica in membership $M$ remains offline for extended rounds, causal-stability GC safely stalls collection of tombstones not yet observed by that offline replica (bounding safety over space) and immediately reclaims the accumulated backlog upon reconnection and frontier convergence.
- **H4 (Proposed, contingent on LWW baseline & escrowed-stock scope):** Under concurrent offline catalog edits and stock decrements, the CRDT + escrowed-stock synchronization layer eliminates lost concurrent field updates and prevents negative-inventory overselling compared with a naive client-server Last-Writer-Wins (LWW) baseline under identical workloads and fault schedules, at a quantifiable metadata and bandwidth overhead.

---

## 2. Candidate Secondary Research Direction (OPTIONAL — REQUIRES SCOPE APPROVAL)

### 2.1 LAN Fallback Comparison

Does adding a **local-area-network (LAN) peer fallback** reduce client-to-client convergence time and WAN/server-link bandwidth compared with server-only synchronization under identical intermittent-connectivity fault schedules?

### 2.2 Current Codebase Reality

- **NOT IMPLEMENTED:** The current repository implements a hub-and-spoke HTTP V2 synchronization architecture (`SyncEngine` + `MockRepository` ↔ `src/backend/api/server.ts`). No LAN discovery, mDNS, WebRTC, or direct peer-to-peer sync transport exists.
- Including LAN fallback in the thesis requires either (a) implementing a real LAN peer transport + fault-injected comparison, or (b) deferring LAN fallback explicitly to **Future Work** (recommended unless required by the thesis committee).

---

## 3. Open Scientific Decisions (ALL OPEN — REQUIRES WRITTEN APPROVAL)

None of the 10 decisions below are approved. For each item, options, trade-offs, and current codebase alignment are documented so the author/supervisor can make explicit selections.

### Decision 1 — Exact Wording of RQ1–RQ4 (`STATUS: OPEN`)

| Option | Candidate RQ Set | Trade-offs |
|---|---|---|
| **1A (Recommended — matches verified codebase)** | **RQ1 (Correctness & Convergence):** Does the CRDT + escrowed-stock synchronization layer achieve deterministic state convergence and zero overselling under intermittent connectivity, reordering, duplication, and restarts?<br>**RQ2 (Metadata Growth & Safe GC):** How do OR-Set tombstones and version-vector metadata grow under deletion-heavy intermittent workloads, and how much metadata does causal-stability GC reclaim while preventing delayed-snapshot resurrection?<br>**RQ3 (Baseline Trade-off):** How does the CRDT layer compare against a fair client-server LWW baseline in lost updates, convergence time, and network/storage overhead under identical workloads and fault schedules?<br>**RQ4 (Operational Resilience):** How do latency, packet loss, network partitions, and server/client restarts affect reconnect-to-convergence time and recovery time? | Directly aligned with implemented components (`OrSet` GC, `projectRetailState`, `EscrowedStock`, HTTP V2 sync, LWW baseline). Avoids unbuilt claims. |
| **1B (GC-centric narrow thesis)** | Focus RQ1–RQ3 strictly on OR-Set metadata growth, causal-stability GC efficiency under long offline partitions, and resurrection safety; treat retail catalog + escrowed stock as RQ4 demonstrator. | Tighter theoretical focus; less emphasis on multi-primitive retail conflict model. |
| **1C (Include LAN fallback)** | Replace RQ4 with LAN-fallback vs. server-only comparison. | Requires designing, implementing, and testing a new peer-to-peer LAN transport before Phase 3. |

### Decision 2 — Hypotheses & Statistical Acceptance Criteria (`STATUS: OPEN`)

- **Option 2A:** Adopt descriptive + inferential comparison (95% confidence intervals via bootstrap or Welch's $t$, plus Cliff's $\delta$ / Cohen's $d$ effect sizes) on proposed H1–H4, with explicit minimum planned sample size $N \ge 30$ independent seeded trials per condition.
- **Option 2B:** Keep hypotheses strictly directional (H1–H2 for GC; H4 for LWW lost updates and escrow invariants) without pre-committing to arbitrary millisecond latency thresholds.

### Decision 3 — Replica Topology (`STATUS: OPEN`)

| Option | Topology | Trade-offs |
|---|---|---|
| **3A (Recommended — authentic to codebase)** | **Hub-and-spoke real clients (`SyncEngine` + `MockRepository`) + 1 relay/hub HTTP server (`src/backend/api/server.ts`)**. | Uses the actual production client and server code paths end-to-end without inventing an unbuilt server-to-server anti-entropy protocol. |
| **3B (Symmetric peer servers)** | Multiple backend servers synchronizing peer-to-peer. | **Not implemented** in the current codebase (earlier V2 Docker runner had each container acting as an isolated replica pushed by a script, not true peer-to-peer anti-entropy). Requires building server-to-server sync. |

### Decision 4 — Number of Replicas $N$ (`STATUS: OPEN`)

- **Option 4A:** $N = 3$ retail POS clients (Counter, Kitchen/Backroom, Manager tablet) for core HTTP/Docker fault scenarios, plus a scaling sweep $N \in \{3, 5, 10\}$ for OR-Set metadata / GC growth experiments.
- **Option 4B:** Fixed $N = 3$ across all experiments (lower runtime, narrower scalability evidence).
- **Option 4C:** Sweep $N \in \{3, 5, 10, 20\}$ across both OR-Set GC and HTTP hub experiments (stronger scalability curve, higher Docker/compute cost).

### Decision 5 — Server / Relay Role (`STATUS: OPEN`)

- **Option 5A (Current codebase):** Server acts as an **authoritative durable operation log + bootstrap escrow pool** (`DurableOperationLog`, `VersionedRetailRuntime`, `POST /v1/bootstrap` rights allocation, `GET/POST /v1/sync/operations`).
- **Option 5B:** Treat server strictly as a **dumb store-and-forward operation relay** (clients never rely on server-side domain projection or bootstrap rights allocation). Requires refactoring `server.ts`.

### Decision 6 — Escrowed Stock (`src/domain/stock.ts`): Core or Secondary (`STATUS: OPEN`)

- **Option 6A (Core contribution alongside OR-Set GC):** Evaluate non-negative inventory safety (zero overselling under offline partitions, rights transfer, bootstrap allocation) and measure escrowed-stock token ledger growth as a first-class metric (noting linear token growth without compaction as a documented limitation).
- **Option 6B (Secondary demonstrator):** Keep escrowed stock verified by unit/property tests as a retail case study, while centering empirical evaluation plots on OR-Set metadata/GC and catalog convergence.

### Decision 7 — OR-Set GC (`src/backend/crdt/orSet.ts`): Primary Contribution or Supporting Mechanism (`STATUS: OPEN`)

- **Option 7A (Primary scientific contribution):** Center the evaluation on OR-Set tombstone growth, causal-stability GC reclamation ratio, `collectedRemoveFrontier` $O(|M|)$ anti-resurrection safety (1,000-seed property proof + empirical offline-replica stall/recovery curves).
- **Option 7B (Supporting mechanism):** Present OR-Set GC as one component of a multi-primitive retail CRDT layer (LWW-Register + OR-Set + Escrowed Stock).

### Decision 8 — LWW Baseline Scope (`STATUS: OPEN`)

- **Current state:** `src/backend/baseline/clientServerLww.ts` is an in-memory single-register LWW prototype — it does **not** yet model the full retail catalog over HTTP.
- **Option 8A (Recommended):** Implement a fair **client-server whole-entity/field LWW retail baseline over the same HTTP transport, identical workload generator, identical fault schedule, identical seeds, and identical byte accounting** (P2.1).
- **Option 8B:** Compare only in-process simulation (weaker external validity; cannot compare real HTTP bandwidth or restart recovery).

### Decision 9 — External CRDT Baseline (Yjs) (`STATUS: OPEN`)

- **Option 9A (LWW only — recommended for tight scope):** Compare SyncDesk CRDT vs. fair Client-Server LWW baseline only; avoids introducing an external dependency (`yjs`) and apples-to-oranges document-model translation.
- **Option 9B (Include Yjs):** Add a Yjs `Y.Map`/`Y.Doc` comparator for catalog state size and update-bytes overhead under identical operation streams (note: Yjs has no built-in escrowed non-negative inventory rights, so stock safety must still be evaluated separately).

### Decision 10 — LAN Fallback Scope (`STATUS: OPEN`)

- **Option 10A (Out of scope / Future Work — recommended):** Document LAN fallback as a clearly scoped future extension; do not fabricate LAN results.
- **Option 10B (In scope):** Design, implement, and benchmark a local peer-to-peer sync fallback before Phase 3.

---

## 4. Operational Metric Definitions

Every metric below specifies its exact measurement point, unit, sampling procedure, aggregation method, exclusions, and reproduction procedure. Missing or non-applicable measurements must be recorded as `null`, never coerced to `0`.

| Metric | Exact Measurement Point | Units | Sampling Procedure | Aggregation Method | Exclusions | Reproduction Procedure |
|---|---|---|---|---|---|---|
| **1. Convergence time** | Wall-clock interval (`performance.now()`) from **reconnection / fault-clearance event** $t_{\text{reconnect}}$ until the first poll where **all** active replicas and the server satisfy canonical state equality (`State convergence = true`). *(Separately record end-to-end trial wall time from $t_{\text{start}}$ if needed; do not conflate the two.)* | `ms` | Measured once per trial after partition/fault ends across $N$ independent seeded trials. | Mean, median, SD, IQR, p95, and 95% CI across converged trials; report non-converged/timeout count separately. | Excludes container image build, initial healthcheck warm-up, and failed trials (recorded as `null`, counted in denominator $N$). | Run V2 experiment runner with fixed seed list & fault schedule; inspect `reconnectToConvergenceMs` in raw JSONL. |
| **2. State convergence** | Boolean predicate comparing canonicalized application state (sorted active products with all fields including `stock`, sorted active categories, tombstoned ID sets) across every replica and the server after sync quiescence. | boolean (`0`/`1`, % of trials) | Evaluated once at end of every trial (and at checkpoint rounds in multi-round schedules). | Convergence rate $k / N$ (exact Wilson 95% binomial CI); failed trials never dropped or replaced. | Never judged by operation counts or HTTP 200 status alone. | Run canonical state comparator (`projectRetailState` oracle) in fault-invariant checker on raw trial outputs. |
| **3. Metadata size** | Total serialized UTF-8 byte length (`Buffer.byteLength`) of CRDT/sync control structures minus domain payload: `projectionStateBytes - catalogBytes` (OR-Set add-tags, tombstones, `removeVector`, `collectedRemoveFrontier`, LWW field versions, `appliedOperationIds`, and stock ledger metadata if in scope). | `bytes` | Sampled at end of every sync round (for growth curves) and at trial end via `GET /v1/sync/metrics` or direct `OrSet.snapshot()` serialization. | Mean, median, SD, p95 across replicas and across trials at each round $r$. | Excludes domain business fields (product names, descriptions, prices, category names) and HTTP framing. | Query `GET /v1/sync/metrics` or `OrSet` snapshot serializer at each round; aggregate via analysis script. |
| **4. Tombstone count & bytes** | Count of active tombstone entries (OR-Set removed tags / deleted product & category tombstones) and their exact serialized UTF-8 byte length (`Buffer.byteLength(JSON.stringify(tombstones))`). | `count`, `bytes` | Sampled at every round $r$ before and after GC execution in both GC-disabled and GC-enabled conditions. | Per-round mean, median, SD, p95 across trials; GC reclamation ratio $(T_{\text{no-GC}} - T_{\text{GC}}) / T_{\text{no-GC}}$. | Excludes live add-tags and active catalog entries. | Execute OR-Set GC experiment (`npm run research:gc` / V2 runner) with matched seeds for `gc=false` vs. `gc=true`. |
| **5. Version-vector size** | Count of replica entries and serialized UTF-8 byte length of `removeVector` + `collectedRemoveFrontier` (and per-field LWW version vectors where applicable). | `entries`, `bytes` | Sampled at every round $r$ and at trial end for each replica. | Mean, median, max across replicas and trials per membership size $|M|$. | Excludes operation-log history bytes. | Serialize `OrSet.snapshot().removeVector` and `collectedRemoveFrontier`; measure `Buffer.byteLength`. |
| **6. Bytes transferred** | Sum of UTF-8 byte lengths (`Buffer.byteLength`) of all HTTP request bodies sent (`bytesSent`) and HTTP response bodies received (`bytesReceived`) across all sync endpoints (`/v1/bootstrap`, `/v1/sync/operations`, `/v1/sync/catalog`) including retries and duplicate deliveries. | `bytes` | Instrumented at the HTTP client transport boundary on every request/response in a trial. | Sum per trial, then mean, median, SD, p95, and 95% CI across trials. | Excludes TCP/IP, TLS, and HTTP header framing (application-layer payload boundary, explicitly stated). | Read `bytesSent`, `bytesReceived`, and `totalBytesTransferred` from raw trial JSONL. |
| **7. Server-link bandwidth** | `bytesTransferred` over the client↔server link divided by active sync window duration (`bytes / s`), plus total server-link bytes per trial. *(Used to compare server-only vs. LAN fallback if Decision 10B is approved.)* | `bytes/s` (and `bytes`) | Computed per trial over the active synchronization interval (and per sync phase). | Mean, median, SD, p95 across trials. | Excludes idle partition intervals where link is intentionally severed; excludes non-sync healthcheck traffic. | Derived deterministically by analysis script from raw per-request timestamps and `bytesSent`/`bytesReceived`. |
| **8. Conflict count** | Count of concurrent conflicting updates detected: (a) concurrent LWW writes to the same entity field from distinct replicas, (b) HTTP `409` `operationId` payload conflicts, and (c) escrowed stock `conflict` / `no-effect` outcomes. Reported broken down by subtype. | `count` | Incremented at merge/projection time and recorded from `SyncEngine` conflict events + server `stockOutcome` responses. | Total per trial; mean, median, max across trials per scenario. | Excludes benign idempotent exact-duplicate retries (`status: "duplicate"`). | Parse `conflictsByType` from raw trial JSONL and server metrics. |
| **9. Rejected operations** | Count of operations rejected with HTTP `400`/`409`/`5xx`, domain validation error (e.g., deleting a referenced category), or local escrow-rights exhaustion (`RepositoryError: no escrow rights`). | `count` | Counted at client repository boundary and server HTTP response boundary per trial. | Sum per trial; mean, median, max, and failure-reason breakdown across trials. | Excludes transient network drops that are later retried and accepted. | Parse `rejectedOperations` and `rejectionReasons` from raw trial JSONL. |
| **10. Lost updates** | Count of **acknowledged** client operations whose semantic effect is missing from the final converged catalog state without being legitimately superseded by a causally newer/higher-version LWW write or authorized delete (measured against the deterministic accepted-ops oracle `projectRetailState`). | `count` | Computed at trial end by diffing every replica's final state against the ground-truth oracle over all acknowledged operations. | Exact sum across all trials (expected `0` for CRDT; non-zero measured for LWW whole-entity overwrites). | Excludes operations that were legitimately rejected (e.g., unauthorized stock decrement) or unacknowledged due to intentional crash before append. | Run fault-invariant checker against raw trial operation log and final replica snapshots. |
| **11. Duplicate operations** | Count of already-seen `operationId` submissions received by the server (`status: "duplicate"`) or client `MockRepository` during retries / fault injection. | `count` | Counted from server `POST /v1/sync/operations` response statuses and client dedup counters. | Sum per trial; mean, median, p95 across trials. | Excludes conflicting payload reuse on an existing `operationId` (counted under Conflicts / Rejected). | Parse `duplicateOperations` from raw trial JSONL. |
| **12. Recovery time** | Wall-clock duration (`performance.now()`) from process/container restart command invocation until (a) `GET /health` returns HTTP `200` (`startupRecoveryMs`) and (b) persisted state + operation log replay completes and serves `GET /v1/sync/catalog` (`fullRecoveryMs`). | `ms` | Measured once per injected server or client restart event in restart scenarios. | Mean, median, SD, p95 across trials (`null` in non-restart scenarios). | Excludes forced sleep intervals injected before restart. | Run restart scenario in V2 runner / Docker runtime; inspect `recoveryTimeMs` in raw JSONL. |
| **13. Stock-right metadata** *(if Decision 6A in scope)* | Total escrowed stock tokens (`totalTokens`), consumed tokens (`consumedTokens`), allocation entries, and serialized `stockStates` UTF-8 bytes (`Buffer.byteLength(JSON.stringify(stockStates))`). | `count`, `bytes` | Sampled at every round and trial end via `GET /v1/sync/metrics` (`escrowStats`) and `GET /v1/bootstrap`. | Mean, median, SD, p95 across trials; growth slope per stock operation. | Excludes non-stock catalog metadata. | Query `GET /v1/sync/metrics` (`escrowStats`) across stock-operation rounds. |

---

## 5. Experiment-to-Question Traceability Matrix (DRAFT — SUBJECT TO DECISIONS 1–10)

| Research Question (Candidate) | Hypothesis (Proposed) | Experiment ID & Scenario | Independent Variable(s) | Dependent Variable(s) | Controls | Expected Evidence |
|---|---|---|---|---|---|---|
| **RQ1** (Correctness & Convergence) | H4 (partial) | **E1 — Fault-Injected Multi-Replica Convergence** (Normal, Reorder+Duplicate, Latency+Loss, Partition+Restart) | Fault profile (latency, loss %, duplication, partition duration, restart) | State convergence, Lost updates, Escrow violations, Convergence time, Recovery time | Fixed seeds ($N \ge 30$), identical workload, fresh storage per trial, real `SyncEngine` + `MockRepository` + HTTP server | 100% canonical state convergence, 0 lost updates, 0 negative stock / unauthorized decrements, reproducible convergence & recovery distributions |
| **RQ2** (Metadata Growth & Safe GC) | H1, H2, H3 | **E2 — OR-Set Tombstone Growth & Causal-Stability GC** (GC off vs. GC on × delete ratio × offline-replica duration × replica count $|M|$) | GC enabled (`false`/`true`), delete ratio, offline duration (rounds), $|M|$ | Tombstone count & bytes, Version-vector size (`removeVector` + `collectedRemoveFrontier`), Metadata size, Resurrection count | Matched seeds, identical operation sequence, uncollected ground-truth OR-Set oracle | Quantified tombstone reduction under GC, $O(|M|)$ frontier overhead, 0 resurrections across all trials + 1,000-seed property proof, stall-and-reclaim curve for offline replicas |
| **RQ3** (Baseline Comparison) | H4 | **E3 — CRDT vs. Fair Client-Server LWW Baseline** *(+ Yjs if Decision 9B approved)* | Synchronization algorithm (SyncDesk CRDT vs. Client-Server LWW) × concurrency/partition rate | Lost updates, Conflict count, Bytes transferred, Metadata size, Convergence time | Identical HTTP transport, identical retail workload, identical fault schedule, identical seeds, identical byte accounting | Quantified reduction in lost concurrent updates & overselling vs. measured bandwidth/metadata overhead trade-off |
| **RQ4** (Operational Resilience & Stock Rights) | H4 | **E4 — Intermittent Retail POS Workload & Escrowed Stock Stress** *(or LAN fallback if Decision 10B approved)* | Partition duration, offline queue depth (>100 ops / >1 MiB), stock contention rate | Reconnect-to-convergence time, Rejected unauthorized decrements, Stock-right metadata bytes, Chunked-sync completion rate | Fixed seeds, fresh isolated storage, real HTTP + Docker Compose topology (if verified) | Bounded reconnect-to-convergence latency, 0 overselling, linear stock-ledger growth characterization (documenting compaction as future work) |

---

## 6. Historical Results — Superseded Register

Earlier project reports cited `40/40` experiments, `223` tests, `100%` convergence, and mean convergence times of `1100.77 ms` (Normal), `1036.31 ms` (Out-of-order + duplicates), `2172.30 ms` (Latency + loss), and `3391.79 ms` (Partition + restart).

- **Classification:** **`REPORTED — SUPERSEDED, NOT INDEPENDENTLY REPRODUCED`**.
- **Rule:** These numbers will **not** be reused as final thesis findings. All final thesis tables and plots will be generated strictly from fresh, provenance-tracked experiments executed after Checkpoint B approval.

---

## 7. Supervisor / Author Approval Checklist (HARD STOP B)

Before Phase 2 scientific experiments begin, please confirm your choices on:

1. **Decision 1 (RQ1–RQ4):** Option `1A`, `1B`, `1C`, or custom wording?
2. **Decision 2 (Hypotheses):** Approve proposed H1–H4 (or provide exact wording) and planned trial count $N$ (e.g., $N = 30$)?
3. **Decision 3 (Topology):** `3A` (real clients + 1 hub server) or `3B` (peer servers)?
4. **Decision 4 (Replica count):** `4A` ($N=3$ HTTP + $N \in \{3,5,10\}$ GC sweep), `4B`, or `4C`?
5. **Decision 5 (Server role):** `5A` (authoritative log + bootstrap escrow pool) or `5B`?
6. **Decision 6 (Escrowed stock):** `6A` (core contribution) or `6B` (secondary case study)?
7. **Decision 7 (OR-Set GC):** `7A` (primary contribution) or `7B` (supporting mechanism)?
8. **Decision 8 (LWW baseline):** `8A` (fair HTTP retail LWW baseline) or `8B`?
9. **Decision 9 (Yjs baseline):** `9A` (LWW only) or `9B` (include Yjs)?
10. **Decision 10 (LAN fallback):** `10A` (out of scope / future work) or `10B` (implement LAN fallback)?
