# Milestone 2 — Independent Verification Baseline

**Verification date:** 2026-12-22  
**Branch:** `main`  
**HEAD commit:** `e822203470e5e7d58792d060b0ea32d179c4d691` (`Merge pull request #1 from Lamarimohamed/wip/milestone-2`)  
**Workspace preservation:** All 12 modified files and 9 untracked files from Milestone 1 were preserved intact without `git reset`, `git clean`, or Docker volume deletion.

## Environment
- **OS:** Ubuntu 24.04 Linux
- **Node.js:** `v22.23.5` (host), `v22.24.0` (Docker container)
- **npm / pnpm:** `npm 12.2.2`, `pnpm 12.21.0`
- **Docker:** Engine `29.10.0`, Docker Compose `v5.8.0`

## Independently Reproduced Commands & Results

| Command | Exit Code | Observed Result | Status |
| --- | --- | --- | --- |
| `npm test` | `0` | 34 test files, 221 tests passed (`vitest 5.0.3`, 26.24 s) | **PASS** |
| `npm run typecheck` | `0` | `tsc --noEmit` completed with 0 errors | **PASS** |
| `npm run build` | `0` | `vite build` transformed 2086 modules in 1.06 s | **PASS** |
| `git diff --check` | `0` | No whitespace or conflict-marker defects | **PASS** |
| `bash scripts/validate-docker.sh` | `0` | 3 independent containers (`replica-a`, `replica-b`, `replica-c`), 3 separate persistent volumes; all 4 stages returned `converged: true`, `finalCorrectness: true` | **PASS** (see caveat below) |

## Critical Verification Observations
1. **Unit/Integration/Property Suite**: Independently confirmed deterministic pass of all 34 files (221 tests) before Milestone 2 edits.
2. **Docker Fault-Injection Caveat**: Re-running `bash scripts/validate-docker.sh` with default seeds (`20261103` / `20261104`) against preserved volumes from Milestone 1 resulted in `operationsApplied: 0, operationsDeduplicated: 24` across all 4 stages because those operation IDs were already durably persisted. Furthermore, `scripts/run-distributed-experiment.mjs` posts V1 legacy operations (`POST /v1/retail/operations`), **not** V2 CRDT operations (`POST /v1/sync/operations`). See `docs/EXPERIMENTAL_VALIDITY_REVIEW.md`.
3. **Genuine Isolation Verified**: During Fault 2, `replica-c` was genuinely disconnected from bridge network `syncdesk` and verified unreachable (`fetch('http://replica-c:8787/health')` failed) before partition writes ran on `replica-a` and `replica-b`.
