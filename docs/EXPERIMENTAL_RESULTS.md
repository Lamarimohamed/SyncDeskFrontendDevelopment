# V2 CRDT Experimental Results

**Execution date:** 2026-12-22  
**Command:** `npm run experiment:v2`  
**Raw dataset:** `results/raw/v2-matrix-2026-12-22T19-36-55-170Z.jsonl` (40 trials, preserved intact)  
**Processed CSV:** `results/processed/trials.csv`  
**Statistics:** `results/statistics/summary.json`, `results/statistics/summary.csv`  
**Figure:** `results/figures/convergence_by_condition.svg`

## Experimental Setup

- **Topology**: 3 isolated Docker containers (`syncdesk-v2-a`, `syncdesk-v2-b`, `syncdesk-v2-c`) on bridge network `syncdesk-v2-exp-net`, each backed by its own `FileReplicaStore` (`fsyncSync` + atomic rename).
- **Conditions**: 4 conditions × 10 independent deterministic trials each = **40 total trials**.
- **Workload**: 14 V2 CRDT operations per trial (`category.patch`, `category.delete`, `product.restore`, concurrent different-field & same-field `product.patch`, `product.delete`, `inventory.transfer`, `inventory.decrement`, `inventory.restock`), paginated pull (`limit=4`).

## Summary Statistics by Condition

| Condition | Trials (Failed) | Conv Rate | Conv Mean (ms) | Conv Median (ms) | Conv StdDev (ms) | Conv IQR (ms) | Conv Min–Max (ms) | Prop Mean (ms) | Recovery Mean (ms) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `c1-baseline-online` | 10 (0) | 100% | 1100.77 | 1071.69 | 127.76 | 203.26 | 948.76–1298.39 | 325.14 | `null` |
| `c2-out-of-order-duplicate` | 10 (0) | 100% | 1036.31 | 1027.57 | 160.51 | 232.91 | 807.28–1322.58 | 308.60 | `null` |
| `c3-intermittent-latency-loss` | 10 (0) | 100% | 2172.30 | 2239.03 | 696.71 | 1056.46 | 1132.44–3198.54 | 325.09 | `null` |
| `c4-partition-restart-recovery` | 10 (0) | 100% | 3391.79 | 3481.92 | 344.24 | 500.49 | 2813.67–3869.63 | 334.51 | 1379.51 |

## Network, Correctness, & Storage Measurements

| Condition | Mean Sent (B) | Mean Recv (B) | Protocol Meta (B) | Lost Updates | Escrow Violations | Op Log (Min→Max B) | Disk File (Min→Max B) | CRDT Meta (Min→Max B) | Escrow Ledger (Min→Max B) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `c1-baseline-online` | 14034.0 | 103960.8 | 3451 | 0 | 0 | 5061 → 50588 | 5406 → 50936 | 6478 → 64330 | 2489 → 24881 |
| `c2-out-of-order-duplicate` | 20957.7 | 105542.2 | 3451 | 0 | 0 | 5061 → 50588 | 5406 → 50936 | 6478 → 64330 | 2489 → 24881 |
| `c3-intermittent-latency-loss` | 21065.6 | 104867.4 | 3451 | 0 | 0 | 5061 → 50588 | 5406 → 50936 | 6478 → 64330 | 2489 → 24881 |
| `c4-partition-restart-recovery` | 19018.6 | 104780.9 | 3451 | 0 | 0 | 5061 → 50588 | 5406 → 50936 | 6478 → 64330 | 2489 → 24881 |

## Key Empirical Findings

1. **Correctness & Convergence**: 40/40 trials converged (`100%`) across all four conditions with **0 lost updates** and **0 escrow constraint violations**, including under 50% duplicate replay, shuffled out-of-order delivery, 15% packet-loss retries, real Docker network partition (`docker network disconnect`), and real container restart (`docker restart`).
2. **Container Restart Overhead**: In `c4-partition-restart-recovery`, real Docker restart + log-authoritative replay recovery averaged `1379.51 ms` (`median 1360.74 ms`, `stdDev 48.99 ms`), accounting for ~41% of total convergence time.
3. **Full-Log Pull Growth**: Because each trial pulled from `cursor = 0` with `limit = 4`, `bytesReceived` grew linearly from `~22.6 KB` (trial 1, 14 ops) to `~185.4 KB` (trial 10, 140 ops), and `c3` convergence time scaled from `1132 ms` to `3199 ms` under 15 ms per-page RTT + 15% packet loss.
4. **Linear Storage & Escrow Growth**: Across 10 cumulative trials (140 V2 ops per replica), `operationLogBytes` grew linearly at `~361 B/op` (`5,061 → 50,588 B`), persistent disk size grew `5,406 → 50,936 B`, and `escrowLedgerBytes` grew `2,489 → 24,881 B` (`~2.49 KB` per escrowed product).
5. **Statistical Caveat**: No hypothesis test claiming superiority over an LWW baseline is performed because the LWW HTTP transport is not yet implemented (`docs/BASELINE_COMPARISON.md`).
