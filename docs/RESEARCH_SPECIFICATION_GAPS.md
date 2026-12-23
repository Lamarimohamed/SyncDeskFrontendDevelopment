# Research Specification Gaps & Decision Register

A comprehensive search of the repository and accessible workspace (`/home/antigravity`) confirmed that the formal external thesis specification documents are **not present** in this environment.

## 1. Missing Documents & Unconfirmed Research Definitions

| Missing Item | Status | Dependent Implementation / Experiments | Can Proceed Without It? |
| --- | --- | --- | --- |
| `INSTRUCTIONS.md` / `INSTRUCTIONS.txt` | **MISSING** | Governance constraints, required thesis deliverables | Safe engineering & bug fixes can proceed; final scope freeze requires it |
| `graduation_project_brief.md` | **MISSING** | Exact problem statement, target retail deployment profile, evaluation rubric | No — cannot claim thesis completeness without it |
| `progress_log.md` | **MISSING** | Historical milestone sign-offs | Yes — superseded by `docs/IMPLEMENTATION_LOG.md` |
| Formal **Research Gap** & **Scientific Contribution** wording | **UNCONFIRMED** | Thesis framing and claims boundary | No — must not be fabricated |
| Exact wording of **RQ1, RQ2, RQ3, RQ4** | **UNCONFIRMED** | Mapping each RQ to specific CRDT properties, metrics, and experimental scenarios | **WAIT** — cannot claim the system answers RQ1–RQ4 until exact wording is supplied |
| Formal **Hypotheses (H1–Hn)** | **UNCONFIRMED** | Statistical hypothesis testing & acceptance thresholds | **WAIT** — only descriptive statistics can be reported |
| Confirmed **Baseline Comparison Scope** (whether LWW baseline needs an HTTP transport and/or Yjs comparison) | **UNCONFIRMED** | Implementing HTTP transport for `ClientServerLwwBaseline` and/or Yjs benchmark | **WAIT** — proposal documented in `docs/EXPERIMENTAL_VALIDITY_REVIEW.md` |
| Confirmed **Network Fault Parameters** (packet loss %, latency ms, jitter, partition durations, replica counts N) | **UNCONFIRMED** | Toxiproxy / `tc netem` / Docker multi-trial experimental matrix | **WAIT** for exact thesis parameters; functional partition/restart validation already works |
| Confirmed **Security & Auth Scope** (local research prototype vs. authenticated deployment) | **UNCONFIRMED** | Adding bearer-token / replica-signing auth to `server.ts` | Safe to keep documented as local research boundary until confirmed |

## 2. What Can Safely Proceed Now vs. What Must Wait

### Safe to Proceed Independently
- CRDT mathematical correctness, property-based testing, and edge-case regression fixes.
- Upgrading `scripts/run-distributed-experiment.mjs` (or adding a dedicated V2 runner) to exercise `/v1/sync/operations` (field-level LWW + `EscrowedStock` + cursor pagination) over Docker across multiple fresh seeds.
- Adding multi-trial summary aggregation (mean, median, IQR, std dev, min, max) to the Docker experiment runner.

### Must Wait for Explicit User / Thesis Confirmation
1. Exact text of **RQ1–RQ4**, hypotheses, and independent/dependent variables.
2. Whether quantitative HTTP/packet-level comparison against a **client-server LWW baseline** (and/or Yjs) is required.
3. Whether **direct LAN / P2P fallback** or **escrowed stock token GC** is required for the thesis defense.
4. Whether **backend authentication** is in scope.
