# Testing and Validation Guide

## Commands

| Command | Purpose |
| --- | --- |
| `npm test` | Run complete Vitest suite (unit, property-based, integration, and 3-replica distributed tests) |
| `npm run typecheck` | Run TypeScript strict type checking (`tsc --noEmit`) |
| `npm run build` | Verify Vite production bundle builds cleanly |
| `bash scripts/validate-docker.sh` | Run 3-container Docker Compose fault-injection validation (Linux/macOS) |
| `npm run distributed:validate` | Run 3-container Docker Compose fault-injection validation (Windows PowerShell) |
| `npm run distributed:experiment` | Run process-level HTTP experiment against configured `REPLICA_URLS` |

## Test Categories

1. **CRDT Unit & Algebraic Property Tests**
   - `src/backend/crdt/properties.test.ts`: Seeded deterministic property-based tests verifying idempotence, commutativity, and associativity for `LwwRegister`, `PnCounter`, and `OrSet`, plus permutation invariance and conflict rejection for `EscrowedStock` and `VersionedRetailRuntime`.
   - `src/backend/crdt/{clock,lwwRegister,pnCounter,orSet,orSet.gc,replica,membership}.test.ts`
   - `src/domain/{stock,retailSync.v2,rules}.test.ts`
2. **Protocol, Persistence, & Server Integration Tests**
   - `src/backend/sync/{protocol,reliability,operationLog,versionedRetailRuntime,simulator,experiment}.test.ts`
   - `src/backend/persistence/{ReplicaStore,retailMigration}.test.ts`
   - `src/backend/api/server.test.ts`
   - `src/services/backendApi.test.ts`
3. **3-Replica End-to-End Distributed Convergence Tests**
   - `src/backend/sync/distributedConvergence.test.ts`: Spawns a real HTTP server backed by `FileReplicaStore` and 3 independent client replicas (`MockRepository` + `SyncEngine` + isolated storage), tests offline partitions, escrowed stock rights enforcement (no overselling), concurrent different-field edits, `category.delete`, mid-partition server restart, reconnection, and canonical state convergence via a convergence oracle.
4. **Research Matrix & Baseline Tests**
   - `src/backend/baseline/{clientServerLww,comparison}.test.ts`
   - `src/backend/research/{experimentRunner,retailSimulator,retailConflictModel,retailExperimentRunner,gcExperiment}.test.ts`
5. **Frontend Application & Offline Flow Tests**
   - `src/repositories/MockRepository.test.ts`
   - `src/services/sync/offlineFlow.test.ts`
   - `src/services/auth/AuthService.test.ts`
   - `src/components/ui/ui.test.tsx`
   - `src/app/routes.test.tsx`
