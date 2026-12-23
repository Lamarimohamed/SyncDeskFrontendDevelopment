# Experimental Protocol and Recorded Docker Validation

This document consolidates the reproducible experimental protocol and records verified multi-container Docker fault-injection results. See also `src/backend/RESEARCH_PROTOCOL.md` and `docs/EXPERIMENTAL_METHODOLOGY.md`.

## Measurement Boundaries

- **Convergence time (`convergenceTimeMs`)**:
  - In-process simulator (`experimentRunner.ts`): virtual simulator time at the end of a converged observation window (`null` if non-converged or failed).
  - Multi-process / Docker runner (`scripts/run-distributed-experiment.mjs`): wall-clock duration from runner start through final state reads across all active replicas (`null` if not converged).
- **Application payload bytes (`applicationPayloadBytes` / `encodedPayloadBytes`)**: UTF-8 byte length of JSON payloads at the application encode boundary. Excludes TCP/IP headers, HTTP framing, and link-layer overhead.
- **Unavailable transport/filesystem metrics**: `bandwidthOverheadBytes` and `persistentStorageBytes` are explicitly reported as `null`, never fabricated as `0`.
- **Convergence oracle**: Byte-identical canonicalized catalog state across all active replicas (`stateHash`), plus run-scoped semantic checks (expected products present, deleted product absent) and applied-operation ID preservation. Raw CRDT metadata hashes (`metadataStateHashes`) are reported separately because each replica retains its own identity.

## Verified Docker Compose Fault-Injection Run (2026-12-22)

- **Environment**: Ubuntu 24.04 Linux, Docker Engine `29.10.0`, Docker Compose `v5.8.0`, Node.js `v22.24.0` (container)
- **Topology**: 3 independent containers (`replica-a`, `replica-b`, `replica-c`) on bridge network `syncdesk`, each with its own persistent volume (`/var/lib/syncdesk/replica.json`).
- **Command**: `BASE_SEED=20261104 PARTITION_SEED=20261105 bash scripts/validate-docker.sh`

| Stage | Fault / Action | Active Replicas | Ops Applied / Dedup | Convergence Time | Semantic / Ops / Converged | Canonical `stateHash` (prefix) |
| --- | --- | --- | --- | --- | --- | --- |
| 1. Baseline | Initial 3-replica run (seed `20261104`) | `a, b, c` | `5 / 19` | `135 ms` | `true / true / true` | `89bec31d...` |
| 2. Fault 1 | `docker compose restart replica-b` + replay | `a, b, c` | `0 / 24` | `194 ms` | `true / true / true` | `89bec31d...` |
| 3. Fault 2 | `docker network disconnect syncdesk <replica-c>` (verified unreachable) + partition writes (seed `20261105`) | `a, b` | `4 / 8` | `130 ms` | `true / true / true` | `10ba70a2...` |
| 4. Reconnect | `docker network connect --alias replica-c syncdesk <replica-c>` + reconnect run (seed `20261105`) | `a, b, c` | `5 / 19` | `125 ms` | `true / true / true` | `729416eb...` |

## Reproduction

### V2 CRDT Multi-Condition Protocol (Recommended — 40 Real Docker Trials)

```bash
npm run experiment:v2
```

Runs 4 isolated conditions (`c1-baseline-online`, `c2-out-of-order-duplicate`, `c3-intermittent-latency-loss`, `c4-partition-restart-recovery`) × 10 independent deterministic trials each over `POST/GET /v1/sync/operations`, `GET /v1/sync/catalog`, and `GET /v1/sync/metrics` without modifying existing Docker volumes. See `docs/V2_EXPERIMENTAL_RUNNER.md`, `docs/EXPERIMENTAL_METRICS.md`, and `docs/EXPERIMENTAL_RESULTS.md`.

### V1 Legacy Docker Smoke Validation

```bash
bash scripts/validate-docker.sh
```

To test V1 on fresh volumes (note: destroys prior Docker volume data):

```bash
docker compose down --volumes
bash scripts/validate-docker.sh
```
