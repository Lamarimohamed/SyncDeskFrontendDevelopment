# Experimental Metrics Definitions

Every metric recorded in `results/raw/*.jsonl` and `results/statistics/summary.json` has an exact measurement boundary. Missing or non-applicable values are recorded as `null`, never fabricated as `0`.

## 1. Synchronization Performance

| Metric | Unit | Exact Measurement Boundary |
| --- | --- | --- |
| `convergenceTimeMs` | ms | Wall-clock time (`performance.now()`) from trial start (health checks) through push, injected faults/restarts, paginated pulls, and final convergence oracle verification. `null` if the trial fails or does not converge. |
| `avgOperationPropagationMs` | ms | Mean wall-clock duration of `POST /v1/sync/operations` batch submissions (including configured latency and packet-loss retries) across replicas in the trial. Distinct from `convergenceTimeMs`. |
| `recoveryTimeMs` | ms | Wall-clock duration from `docker restart <container>` invocation until the restarted container returns HTTP `200` on `GET /health`. `null` in conditions without container restart. |
| `syncRounds` | count | Number of push/reconnect/pull synchronization phases executed in the trial. |
| `pulledPages` | count | Total `GET /v1/sync/operations?after=<cursor>&limit=<pageLimit>` pages fetched across all replicas. |
| `requestCount` / `responseCount` | count | Total HTTP request attempts (including dropped attempts) and received HTTP responses. |

## 2. Network Overhead (Application-Layer HTTP Payload Boundary)

| Metric | Unit | Exact Measurement Boundary |
| --- | --- | --- |
| `bytesSent` | bytes | Sum of UTF-8 byte lengths (`Buffer.byteLength`) of all HTTP request bodies sent (including retries and duplicates). Excludes TCP/IP and HTTP header framing. |
| `bytesReceived` | bytes | Sum of UTF-8 byte lengths of all HTTP response bodies received across push, paginated pull, catalog, and metrics calls. Excludes TCP/IP and HTTP headers. |
| `requestPayloadBytes` / `responsePayloadBytes` | bytes | UTF-8 payload bytes of delivered HTTP requests and responses. |
| `protocolMetadataBytes` | bytes | UTF-8 byte difference between serialized V2 operation envelopes (`schemaVersion`, `operationId`, `replicaId`, `version`, `kind`, `transferId`) and their raw domain payloads (`product`, `changes`, `tokenIds`, IDs). |

## 3. Correctness

| Metric | Definition |
| --- | --- |
| `operationsGenerated` | Number of unique V2 operations created for the trial (`14`). |
| `operationsApplied` | Total `status: "accepted"` responses across all replicas. |
| `duplicateOperations` | Total `status: "duplicate"` responses across all replicas. |
| `rejectedOperations` / `conflictingOperations` | HTTP `400`/`5xx` rejections and HTTP `409` identity-conflict rejections. |
| `lostUpdates` | Count of semantic oracle mismatches (missing expected fields, lost concurrent edits, or missing/resurrected entities) across replicas. |
| `finalStateDivergence` | `true` if any replica's canonicalized trial catalog differs from replica 0. |
| `escrowConstraintViolations` | Count of replica views where product stock is `< 0` or differs from the exact expected escrowed stock (`10`). |
| `converged` | `true` iff `!finalStateDivergence && semanticCorrect`. |

## 4. Storage (Measured Directly from `GET /v1/sync/metrics`)

| Metric | Unit | Exact Measurement Boundary |
| --- | --- | --- |
| `persistentStorageBytes` | bytes | Mean across replicas of actual `statSync(filePath).size` of `FileReplicaStore` on disk. |
| `operationLogBytes` | bytes | Mean across replicas of `Buffer.byteLength(JSON.stringify({ operations }))` from `DurableOperationLog.size()`. |
| `crdtMetadataBytes` | bytes | Mean across replicas of `projectionStateBytes - catalogBytes` (field versions, tombstones, applied IDs, and stock ledgers). |
| `tombstoneCount` | count | Mean count of active product + category tombstones in `VersionedRetailRuntime`. |
| `escrowLedgerBytes` | bytes | Mean UTF-8 byte length of serialized `EscrowedStockState` entries in `VersionedRetailRuntime`. |
| `escrowTotalTokens` / `escrowConsumedTokens` | count | Mean total minted tokens and consumed tokens across all products in `EscrowedStock`. |
