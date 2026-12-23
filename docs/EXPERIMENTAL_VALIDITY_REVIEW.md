# Experimental Validity & Baseline Comparison Review

## 1. Audit of `scripts/run-distributed-experiment.mjs` & Docker Validation

### What the Docker Experiment **Actually** Measures
1. **Independent processes & persistent volumes**: Three separate Docker containers (`replica-a`, `replica-b`, `replica-c`), each with its own Node process and persistent volume (`/var/lib/syncdesk/replica.json`).
2. **Real container restart**: `docker compose restart replica-b` restarts the container process and verifies persisted state survives.
3. **Real Docker bridge network partition**: `docker network disconnect syncdesk <replica-c>` genuinely isolates `replica-c` (verified unreachable via `/health` timeout), and `docker network connect --alias replica-c` restores connectivity.
4. **Application-level catalog equality & duplicate suppression**: Verifies canonical catalog `stateHash` equality across active replicas and operation-ID deduplication.

### Critical Experimental Validity Limitations
1. **Exercises V1 legacy endpoint, NOT V2 CRDT protocol**: `scripts/run-distributed-experiment.mjs` posts `product.upsert` and `product.delete` (V1 authoritative operations) to `POST /v1/retail/operations`. It does **not** exercise `POST/GET /v1/sync/operations`, `VersionedRetailRuntime` field-level LWW merges, `DurableOperationLog` cursor pagination, or `EscrowedStock` over Docker.
2. **Runner-driven fanout (not autonomous replica sync)**: Replicas do not communicate directly; the runner script explicitly submits batches to each container URL.
3. **Stale persistent volume reuse across default runs**: Re-running `bash scripts/validate-docker.sh` with default seeds (`20261103` / `20261104`) on already-populated volumes yields `operationsApplied: 0, operationsDeduplicated: 24` (re-testing deduplication only, not fresh concurrent writes). Fresh comparative trials require distinct seeds or isolated volumes.
4. **Single-trial, small workload (not statistically significant)**: `operationsPerReplica: 1` (4 total ops) in a single run is a **functional smoke validation**, not a statistically meaningful performance benchmark.
5. **Unavailable transport metrics**: `bandwidthOverheadBytes` and `persistentStorageBytes` are honestly reported as `null` (application boundary cannot measure TCP/IP framing or filesystem blocks).

## 2. Statistical Rigor Recommendations for Thesis Evaluation

Before reporting quantitative performance metrics in the thesis:
- Execute at least **N = 10–30 independent seeded trials** per scenario on fresh, isolated volumes (or distinct per-trial namespaces).
- Include a warm-up phase or separate cold-start vs. steady-state measurements.
- Report **N, mean, median, IQR, standard deviation, min, and max** for every continuous metric (`convergenceTimeMs`, `applicationPayloadBytes`, `stateBytes`, `metadataBytes`), and retain failed/non-converged runs explicitly.
- Clearly distinguish **in-process simulator virtual time** (`src/backend/research/experimentRunner.ts`) from **multi-process Docker wall-clock time** (`scripts/run-distributed-experiment.mjs`).

## 3. Client-Server LWW Baseline Readiness (Rule 7)

- **Current state**: `src/backend/baseline/clientServerLww.ts` implements an in-process authoritative single-register LWW baseline (`ClientServerLwwBaseline`) with buffered offline writes and conflict counting, but **no HTTP/socket application transport**. Its transport byte metrics are `null` (`src/backend/RESEARCH_PROTOCOL.md:70-72`).
- **Critical rule**: Never compare `null` baseline byte values against measured CRDT payload bytes.
- **Decision status**: Because the formal `RQ1–RQ4` specification is absent from the repository (see `docs/RESEARCH_SPECIFICATION_GAPS.md`), an arbitrary baseline transport was **not** silently invented in Milestone 2.
- **Implementation proposal (ready once confirmed)**:
  - **Architecture**: Expose the LWW baseline behind an identical HTTP JSON endpoint (or framed message encoder) accepting the exact same retail workload (product/category/stock writes) and fault schedule as the V2 CRDT server.
  - **Fairness criteria**:
    1. Identical workload generator, seed set, replica count, and partition schedule.
    2. Consistent UTF-8 JSON payload + response byte accounting at the identical HTTP boundary (excluding TCP/IP headers for both systems, or capturing PCAP for both systems).
    3. Measure both **bandwidth/payload bytes** and **data-loss / conflict-overwrite rate** (highlighting where whole-record LWW loses concurrent different-field edits or allows stock overselling compared to field-level CRDT + `EscrowedStock`).
