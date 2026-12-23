# CRDT Design and Correctness Specification

This document specifies every CRDT and conflict-resolution mechanism implemented in SyncDesk, along with its metadata, invariants, and known limitations.

## 1. Hybrid Logical Clock (`src/backend/crdt/clock.ts`)

- **State**: `{ wallClock: number, logicalCounter: number, nodeId: string }`.
- **Total order**: `(wallClock, logicalCounter, UTF-8 bytewise nodeId)`. Locale-dependent string comparison is explicitly avoided.
- **Limitation**: Wall-clock skew can order concurrent events contrary to real-world time; HLC provides a deterministic total order, not physical-time accuracy.

## 2. LWW-Register (`src/backend/crdt/lwwRegister.ts`)

- **Model**: State-based CRDT storing `{ value: T | null, timestamp: HlcTimestamp }`.
- **Merge**: Selects the state with the greater HLC timestamp (`HybridLogicalClock.compare`).
- **Properties**: Verified idempotent, commutative, and associative (`src/backend/crdt/properties.test.ts`).
- **Limitation**: Concurrent writes to the same register overwrite one value deterministically; lost-update semantics apply to single-field conflicts.

## 3. PN-Counter (`src/backend/crdt/pnCounter.ts`)

- **Model**: State-based CRDT mapping `replicaId -> { increment: number, decrement: number }`.
- **Operations**: `increment(delta)` and `decrement(delta)` require non-negative safe integers (`delta >= 0`), preserving monotonicity.
- **Merge**: Component-wise `max` per replica bucket.
- **Properties**: Verified idempotent, commutative, and associative.
- **Limitation**: A PN-Counter **does not** enforce non-negative inventory under concurrent offline decrements. Non-negative stock is enforced separately by `EscrowedStock`.

## 4. Observed-Remove Set with Causal-Stability GC (`src/backend/crdt/orSet.ts`)

- **Model**: State-based add-wins OR-Set storing unique `(replicaId, counter)` add tags, tombstones annotated with `removedBy: RemoveEvent`, a `removeVector`, an `observedRemoveVectors` matrix, and an `addCounterWatermark`.
- **Conflict semantics**: Concurrent `add(x)` and `remove(x)` resolve in favor of `add(x)` because the remove only covers previously observed tags.
- **Garbage collection**: `garbageCollect(membership)` collects tombstones and covered add tags **only** when every replica in the static `membership` has directly contributed a snapshot whose `removeVector` covers `removedBy`. An offline member blocks collection safely.
- **Limitation**: Requires static, known membership. Dynamic membership changes are not supported.

## 5. Versioned Retail Runtime (`src/backend/sync/versionedRetailRuntime.ts`)

- **Model**: Operation-based deterministic projection over `schemaVersion: 2` operations ordered by `compareRetailVersions`:
  1. `logicalTime` (ascending integer)
  2. `replicaId` (UTF-8 bytewise)
  3. `operationId` (UTF-8 bytewise)
- **Conflict semantics**:
  - `product.patch`: Per-field LWW registers; concurrent edits to different fields both survive.
  - `product.delete`: Creates a tombstone that blocks patches until a higher-version `product.restore`.
  - `product.restore`: Re-establishes the product and sets `restoredVersion` as the baseline for subsequent patches.
  - `category.patch` / `category.delete`: Per-field LWW with versioned tombstones.
- **Out-of-order convergence**: Operations arriving with `version < maxVersion` trigger deterministic projection replay in `compareRetailVersions` order, guaranteeing permutation invariance across arbitrary delivery orders.
- **Conflict safety**: Duplicate `operationId` with identical payload is a no-op (`"duplicate"`); duplicate `operationId` with a different payload is rejected.

## 6. Escrowed Stock Token Ledger (`src/domain/stock.ts`)

- **Model**: Token-based escrow ledger per product. Each unconsumed token grants one local decrement right; displayed stock equals the count of unconsumed tokens.
- **Operations**:
  - `inventory.restock`: Mints unique `tokenIds` owned by `operation.replicaId`.
  - `inventory.decrement`: Consumes `tokenIds` only if every token is unconsumed and owned by `operation.replicaId`.
  - `inventory.transfer`: Moves ownership of `tokenIds` from `fromReplicaId` (`=== operation.replicaId`) to `toReplicaId` without changing total stock.
- **Initial allocation**: On `product.restore`, initial tokens are deterministically derived as `${productId}:${operationId}:initial:${index}` owned by `operation.replicaId`, ensuring all replicas agree on token identity and ownership.
- **Invariants**:
  - Stock value is always `>= 0` and equals the sum of `availableRights` across all replicas.
  - A disconnected replica cannot spend tokens it does not own (no overselling).
  - Operations replay in deterministic `compareRetailVersions` order, so delayed transfers and out-of-order deliveries converge.
- **Limitations**:
  - An offline replica with zero local tokens cannot decrement stock even if global stock is non-zero (availability vs. invariant trade-off).
  - Token metadata grows linearly with restock history; token compaction/GC is not yet implemented.
