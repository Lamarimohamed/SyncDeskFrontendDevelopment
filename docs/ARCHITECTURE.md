# SyncDesk System Architecture

This document describes the **actual implemented architecture** in the repository.

## High-Level Topology

```mermaid
flowchart LR
  subgraph ClientA["Client Replica A (Browser / PWA)"]
    UIA[React UI] --> RA[MockRepository]
    RA --> SEA[SyncEngine<br/>logical clock + pending queue + cursor]
    SEA --> LSA[(localStorage)]
  end

  subgraph ClientB["Client Replica B (Browser / PWA)"]
    UIB[React UI] --> RB[MockRepository]
    RB --> SEB[SyncEngine<br/>logical clock + pending queue + cursor]
    SEB --> LSB[(localStorage)]
  end

  SEA -- "POST/GET /v1/sync/operations" --> S[Backend HTTP Server<br/>src/backend/api/server.ts]
  SEB -- "POST/GET /v1/sync/operations" --> S

  subgraph Backend["Backend Server Process"]
    S --> RC[Serialized requestChain]
    RC --> LOG[DurableOperationLog]
    RC --> VRT[VersionedRetailRuntime<br/>field LWW + tombstones + EscrowedStock]
    RC --> GEN[ReliableSyncEndpoint<br/>ReplicaRuntime: HLC/LWW/OR-Set/PN-Counter]
    LOG --> FS[(FileReplicaStore<br/>atomic .tmp rename + .lock)]
    GEN --> FS
  end
```

## Module Boundaries

| Layer | Location | Responsibility |
| --- | --- | --- |
| Domain & CRDT rules | `src/domain/types.ts`, `src/domain/retailSync.ts`, `src/domain/stock.ts`, `src/domain/rules.ts` | Entity types, V2 operation schema validation, UTF-8 version ordering, escrowed stock token ledger |
| Generic CRDT primitives | `src/backend/crdt/` | `HybridLogicalClock`, `LwwRegister`, `OrSet` (with causal-stability GC), `PnCounter`, `ReplicaRuntime`, `membership` |
| Synchronization protocol | `src/backend/sync/` | `DurableOperationLog`, `VersionedRetailRuntime`, `protocol.ts`, `reliability.ts`, `simulator.ts` |
| Persistence | `src/backend/persistence/ReplicaStore.ts`, `src/lib/storage.ts` | `ReplicaStore` (in-memory), `FileReplicaStore` (atomic rename + sidecar lock), browser `localStorage` |
| HTTP transport & API | `src/backend/api/server.ts`, `src/services/backendApi.ts` | Node `http.createServer` endpoints, CORS, body limits, error sanitization, browser `fetch` client |
| Browser offline coordinator | `src/services/sync/SyncEngine.ts`, `src/repositories/MockRepository.ts` | Optimistic local writes, logical clock, pending queue, push/pull cursor, local CRDT/escrow application |
| Experiment & baseline harnesses | `src/backend/baseline/`, `src/backend/research/`, `scripts/` | Client-server LWW baseline, deterministic matrix runners, 3-container Docker Compose validation |

## Synchronization Flow

1. **Local write**: `MockRepository` validates input and calls `SyncEngine.enqueue`.
2. **Version assignment**: `SyncEngine.toVersionedOperation` increments its persisted `logicalTime` and builds a `schemaVersion: 2` operation (`{ logicalTime, replicaId, operationId }`).
3. **Local application**: `SyncEngine` invokes `onVersionedOperation(op, 'local')`, which updates `MockRepository` field-version metadata and `EscrowedStock` using the exact assigned logical-clock version.
4. **Push**: When online, `SyncEngine` pushes pending V2 operations to `POST /v1/sync/operations`.
5. **Durable server append & recovery checkpoint**:
   - Server validates each operation (`validateVersionedRetailOperation`).
   - Appends durably to `DurableOperationLog` (rejecting conflicting payloads for existing `operationId` with HTTP `409`).
   - Writes recovery checkpoint `status: "recovering"`, applies to `VersionedRetailRuntime`, then writes `status: "complete"`.
   - On server restart, startup replays the entire `DurableOperationLog` before accepting requests.
6. **Pull**: `SyncEngine` pulls paginated ranges from `GET /v1/sync/operations?after=<cursor>&limit=<n>`, raises its local `logicalTime` to `max(local, received)`, applies unseen operations idempotently, and persists the updated cursor only after local application succeeds.

## Failure Handling & Limitations

- **Delivery model**: At-least-once delivery with idempotent operation application; exactly-once network delivery is not claimed.
- **Persistence failures**: Store write failures return HTTP `503 persistence_failed` without exposing internal paths or stack traces.
- **No direct P2P / LAN fallback**: Synchronization is server-mediated over HTTP.
- **No backend authentication**: `server.ts` has no auth middleware; `AuthService` is a local frontend demo guard only.
- **No `fsync` power-loss guarantee**: `FileReplicaStore` uses atomic temporary-file rename (`writeFileSync` + `renameSync`) and a sidecar `.lock` file; it does not call `fsync` on the file or parent directory.
