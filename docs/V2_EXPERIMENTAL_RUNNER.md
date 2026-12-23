# V2 CRDT Experimental Runner Guide

## Overview

The V2 experimental pipeline exercises the **actual V2 CRDT synchronization protocol** (`POST /v1/sync/operations`, `GET /v1/sync/operations`, `GET /v1/sync/catalog`, and `GET /v1/sync/metrics`) across **three isolated Docker containers** (`syncdesk-v2-a`, `syncdesk-v2-b`, `syncdesk-v2-c`) on a dedicated Docker bridge network (`syncdesk-v2-exp-net`), without modifying or deleting existing user Docker volumes.

## Scripts & Commands

| Command | Script | Purpose |
| --- | --- | --- |
| `npm run experiment:v2` | `scripts/run-v2-matrix.mjs` | Build image, run all 4 conditions × 10 trials (40 trials), preserve raw JSONL, and run statistical analysis |
| `npm run experiment:v2 -- --condition c4-partition-restart-recovery --trials 10` | `scripts/run-v2-matrix.mjs` | Run a single experimental condition with a custom trial count |
| `npm run experiment:v2:trial -- --seed 300100 --replicas http://127.0.0.1:18781,...` | `scripts/run-v2-experiment.mjs` | Run a single V2 trial against running replicas |
| `npm run experiment:v2:analyze` | `scripts/analyze-v2-results.mjs` | Recompute CSV/JSON statistics, SVG figure, and Markdown report from `results/raw/v2-matrix-latest.jsonl` |

## Workload Exercised per Trial (14 V2 Operations)

Each deterministic trial (`seed`) generates 14 `schemaVersion: 2` operations scoped to `t<seed>`:
- 2 `category.patch` creations + 1 `category.delete` (tombstone)
- 2 `product.restore` creations (main product with 10 deterministic escrowed tokens + transient product) + 1 `product.delete` (tombstone)
- 2 concurrent different-field `product.patch` operations (`name` by `v2-client-1`, `description` by `v2-client-2`)
- 2 concurrent same-field `product.patch` operations (`price` at equal `logicalTime: 11`, UTF-8 `replicaId` tie-break)
- 4 escrowed stock operations: `inventory.transfer` (3 tokens `r0 -> r1`), `inventory.decrement` (2 tokens by `r0`), `inventory.decrement` (2 tokens by `r1`), `inventory.restock` (4 new tokens by `r2`; expected stock `10 - 2 - 2 + 4 = 10`)

## Prerequisites

- Node.js `>= 22`
- Docker Engine & Docker CLI (`docker build`, `docker run`, `docker restart`, `docker network disconnect/connect`)
- Ports `18781`, `18782`, `18783` available on `127.0.0.1`
