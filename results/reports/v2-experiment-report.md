# V2 CRDT Experiment Statistical Report

**Source raw dataset:** `results/raw/v2-matrix-2026-12-22T19-36-55-170Z.jsonl`  
**Total trials analyzed:** 40  
**Generated at:** 2026-12-22T19:38:29.502Z

| Condition | Trials | Conv % | Mean (ms) | Median (ms) | StdDev (ms) | IQR (ms) | Min–Max (ms) | Mean Sent (B) | Mean Recv (B) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `c1-baseline-online` | 10 (0 failed) | 100% | 1100.77 | 1071.69 | 127.76 | 203.26 | 948.76–1298.39 | 14034 | 103960.8 |
| `c2-out-of-order-duplicate` | 10 (0 failed) | 100% | 1036.31 | 1027.57 | 160.51 | 232.91 | 807.28–1322.58 | 20957.7 | 105542.2 |
| `c3-intermittent-latency-loss` | 10 (0 failed) | 100% | 2172.3 | 2239.03 | 696.71 | 1056.46 | 1132.44–3198.54 | 21065.6 | 104867.4 |
| `c4-partition-restart-recovery` | 10 (0 failed) | 100% | 3391.79 | 3481.92 | 344.24 | 500.49 | 2813.67–3869.63 | 19018.6 | 104780.9 |
