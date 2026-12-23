# Synchronization Protocol, Persistence & Security Review

## 1. Complete V2 Protocol Lifecycle

1. **Local operation creation**: `MockRepository` validates domain rules (including local escrow rights for decrements) and calls `SyncEngine.enqueue(draft)`.
2. **Operation identity & version generation**: `MockRepository` generates a unique `operationId` (`nextId('retail')`); `SyncEngine.toVersionedOperation` increments its persisted `logicalTime` and builds `version: { logicalTime, replicaId, operationId }` (`schemaVersion: 2`).
3. **Local persistence & application**: `SyncEngine` persists the pending operation, `logicalTime`, and `appliedOperationIds` to `localStorage` (`syncdesk.sync.v1`) and invokes `MockRepository.applyVersionedOperation(op, 'local')`, which persists updated catalog/escrow state to `syncdesk.data.v1`.
4. **Upload (`POST /v1/sync/operations`)**: When online, `SyncEngine.finishSync` sends pending V2 operations (1..100 per batch) to the backend HTTP server.
5. **Server validation**: `validateVersionedRetailOperation` strictly checks envelope, keys, field constraints, unique `tokenIds`, and `fromReplicaId === replicaId`.
6. **Durable append & deduplication**: `DurableOperationLog.append` checks `operationId`:
   - New ID: durably saves log via `FileReplicaStore`, returns `accepted` + monotonic `position`.
   - Same ID + identical payload: returns `duplicate` + existing `position`.
   - Same ID + different payload: returns HTTP `409 conflicting_operation`.
7. **Server projection update & recovery checkpoint**: Server writes recovery state `recovering`, applies to `VersionedRetailRuntime`, then writes `complete`.
8. **Pull (`GET /v1/sync/operations?after=<cursor>&limit=<n>`)**: Client fetches paginated log entries strictly after its persisted `cursor`, advances `logicalTime = max(logicalTime, entry.version.logicalTime)`, applies unseen `operationId`s idempotently via `onVersionedOperation(op, 'remote')`, and persists `cursor = nextCursor` only after local application.
9. **Convergence**: Once all online replicas have pushed pending operations and pulled to the latest server cursor, all replicas and the server converge to identical canonical catalog and escrowed stock state.

## 2. Delivery & Processing Semantics

| Guarantee | Status | Justification |
| --- | --- | --- |
| **At-least-once delivery** | **SUPPORTED** | Pending operations remain in `localStorage` until push acknowledgement; interrupted pulls retain the prior cursor and replay pages on retry. |
| **Idempotent processing** | **SUPPORTED** | Server (`DurableOperationLog`, `VersionedRetailRuntime`) and client (`SyncEngine.appliedOperationIds`, `MockRepository`, `EscrowedStock`) deduplicate by `operationId`. |
| **At-most-once processing effect** | **SUPPORTED** (for identical `operationId`) | Re-delivered operations produce zero additional state mutations. |
| **Exactly-once network delivery** | **NOT CLAIMED** | HTTP transport can drop responses after server persistence, causing legitimate retries. |

## 3. Failure Matrix

| Failure Scenario | Observed / Verified Behavior | Gap / Caveat |
| --- | --- | --- |
| Client disconnects after submitting | Operations stay in `pending` with `status: 'failed'` and retry on reconnect; mid-sync offline guard added in `SyncEngine.finishSync` (`Milestone 2 fix`). | Push-then-pull partial failure keeps already-accepted ops in `pending` until next successful pull (safe due to idempotency, extra duplicate traffic). |
| Server persists op, HTTP response lost | Client retries same `operationId`; server returns `duplicate` (HTTP `200`) with zero double-effect. | Verified by unit & integration tests. |
| Server restarts (including mid-checkpoint) | Startup writes `recovering`, replays full `DurableOperationLog`, writes `complete` before serving HTTP. | Verified in `server.test.ts` and `distributedConvergence.test.ts`. |
| Replica restarts during partition | Browser restores `pending`, `cursor`, `logicalTime`, `appliedOperationIds`, and `stocks` from `localStorage`. | Browser storage quota errors are silently caught in `writeJson` (`src/lib/storage.ts:38`). |
| Replica misses multiple sync cycles | Client paginates `GET /v1/sync/operations` until `hasMore === false`. | No snapshot-catchup endpoint if log grows very large. |
| Duplicate `operationId` with conflicting payload | Server rejects with HTTP `409 conflicting_operation`; `EscrowedStock` & `VersionedRetailRuntime` throw. | `SyncEngine` currently treats HTTP `409` like a transient failure rather than quarantining the conflicting local item. |

## 4. Persistence & Durability Audit (`FileReplicaStore`)

- **Atomic write**: `writeRecords` writes complete JSON to `<filePath>.tmp` via `writeFileSync` and atomically replaces `<filePath>` via `renameSync`.
- **Cross-process locking**: `withWriteLock` acquires `<filePath>.lock` with `openSync(lockPath, 'wx')`, throwing `FileReplicaStoreLockError` on contention, and unlinks in `finally`.
- **Corrupted file handling**: `readRecords` throws `Unable to read replica store` on invalid JSON and `Invalid replica record` on schema violations (verified by regression test).
- **Power-loss / `fsync` limitation**: `FileReplicaStore` does **not** call `fsync` on the temp file descriptor or parent directory. A sudden OS crash or power loss between `renameSync` and OS page-cache flush could lose the latest write or leave a stale `.lock` file requiring manual cleanup. For a Master's research prototype evaluating application-level CRDT synchronization, this is an **acceptable documented limitation**, provided crash-durability claims are strictly scoped to process restarts rather than power-loss durability.

## 5. Security Boundary Audit (Rule 8)

- **Exposed endpoints**: `GET /health`, `GET /v1/replica`, `POST /v1/sync/messages`, `GET /v1/retail/catalog`, `GET /v1/retail/state`, `POST /v1/retail/operations`, `GET /v1/sync/operations`, `POST /v1/sync/operations`, `GET /v1/sync/catalog`.
- **Authentication & authorization**: **None** on backend HTTP endpoints (`AuthService` is local frontend demo state only). Any network-reachable client can submit operations claiming any `replicaId`.
- **Input validation & error hygiene**: Strict schema validation (`validateVersionedRetailOperation`, `validateStateMessage`), 1 MiB body limit (`413`), and sanitized `503`/`400` responses (no stack traces or filesystem paths leaked).
- **Rate limiting / DoS**: No rate limiting; bounded batch size (100 ops/request) and 1 MiB body cap mitigate single-request amplification, but repeated valid requests can grow the append-only log unboundedly.
- **Secrets**: No hardcoded credentials or `.env` secrets committed.
- **Classification**: Strictly a **local / controlled-network research prototype**; not suitable for untrusted public networks without authentication, per-replica cryptographic signing or bearer tokens, and rate limiting.
