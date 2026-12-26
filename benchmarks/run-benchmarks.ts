import { execFileSync, execSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdir, writeFile } from "node:fs/promises"
import { platform, release } from "node:os"
import { join, resolve } from "node:path"
import { performance } from "node:perf_hooks"
import { fileURLToPath } from "node:url"

import {
  createDeltaOrSetState,
  deltaOrSet,
} from "../src/backend/crdt/orSet"
import type { DeltaOrSetState } from "../src/backend/crdt/types"
import {
  startBenchmarkReplicaNode,
  type BenchmarkEngineMode,
  type BenchmarkReplicaNode,
  type NodeTelemetrySnapshot,
} from "./replica-node-server"

export type FaultScheduleId = "schedule-a" | "schedule-b" | "schedule-c"

export type WorkloadProfileId =
  | "W1-balanced-churn"
  | "W2-deletion-heavy"
  | "W3-offline-burst"

export interface WorkloadProfile {
  readonly id: WorkloadProfileId
  readonly operationsPerPhasePerNode: number
  readonly deleteRatio: number
  readonly catalogPoolSize: number
}

export const WORKLOAD_PROFILES: Readonly<
  Record<WorkloadProfileId, WorkloadProfile>
> = {
  "W1-balanced-churn": {
    id: "W1-balanced-churn",
    operationsPerPhasePerNode: 12,
    deleteRatio: 0.45,
    catalogPoolSize: 18,
  },
  "W2-deletion-heavy": {
    id: "W2-deletion-heavy",
    operationsPerPhasePerNode: 16,
    deleteRatio: 0.7,
    catalogPoolSize: 14,
  },
  "W3-offline-burst": {
    id: "W3-offline-burst",
    operationsPerPhasePerNode: 20,
    deleteRatio: 0.5,
    catalogPoolSize: 24,
  },
}

export interface NodeEndpointDescriptor {
  readonly replicaId: string
  readonly role: "cloud-manager" | "staff-replica"
  /** Control plane URL reachable from the benchmark runner process. */
  readonly controlUrl: string
  /** In-cluster WAN URL reachable by all replicas when WAN is up. */
  readonly wanUrl: string
  /** In-cluster Store LAN URL reachable only by staff-replica-{1,2,3}. */
  readonly lanUrl: string | null
}

export interface NetemProbeStatus {
  readonly kernelRelease: string
  readonly containerRunning: boolean
  readonly netemSupported: boolean
  readonly wanIface?: string
  readonly reason?: string
}

export interface BenchmarkTrialRecord {
  readonly runId: string
  readonly gitCommit: string
  readonly topology: "docker" | "local-http"
  readonly faultMechanism: string
  readonly schedule: FaultScheduleId
  readonly workload: WorkloadProfileId
  readonly engine: BenchmarkEngineMode
  readonly seed: number
  readonly trialIndex: number
  readonly operationsTotal: number
  readonly deletionsTotal: number
  readonly converged: boolean
  readonly matchesCrdtGroundTruth: boolean
  readonly resurrectionDetected: boolean
  readonly stalledTombstonesBeforeEviction: number
  readonly fencedStalePackets: number
  readonly epochFinal: number
  readonly convergenceLatencyMs: number
  readonly meanHeapUsedBytes: number
  readonly maxHeapGrowthBytes: number
  readonly meanSerializedStateBytes: number
  readonly meanActiveDotsBytes: number
  readonly meanTombstoneBytes: number
  readonly meanCausalContextBytes: number
  readonly meanCollectedFrontierBytes: number
  readonly totalActiveDotCount: number
  readonly totalTombstoneCount: number
  readonly totalTombstonesPurged: number
  readonly totalDeltasSent: number
  readonly totalWireBytesSent: number
  readonly totalWireBytesReceived: number
  readonly kbPerDelta: number
  readonly totalWireKb: number
  readonly perNodeTelemetry: readonly NodeTelemetrySnapshot[]
}

export interface BenchmarkGroupSummary {
  readonly schedule: FaultScheduleId
  readonly workload: WorkloadProfileId
  readonly engine: BenchmarkEngineMode
  readonly trials: number
  readonly convergedTrials: number
  readonly resurrectionCount: number
  readonly meanConvergenceLatencyMs: number
  readonly medianConvergenceLatencyMs: number
  readonly p95ConvergenceLatencyMs: number
  readonly meanTombstoneBytes: number
  readonly meanSerializedStateBytes: number
  readonly meanCollectedFrontierBytes: number
  readonly meanKbPerDelta: number
  readonly meanTotalWireKb: number
  readonly totalFencedPackets: number
}

export interface BenchmarkSuiteReport {
  readonly schemaVersion: 1
  readonly runId: string
  readonly generatedAt: string
  readonly gitCommit: string
  readonly environment: {
    readonly nodeVersion: string
    readonly platform: string
    readonly kernelRelease: string
    readonly topology: "docker" | "local-http"
    readonly faultMechanism: string
    readonly netemProbe: NetemProbeStatus | null
  }
  readonly csvPath: string
  readonly csvSha256: string
  readonly trialRecords: readonly BenchmarkTrialRecord[]
  readonly summaries: readonly BenchmarkGroupSummary[]
}

export interface RunBenchmarkSuiteOptions {
  readonly topology?: "docker" | "local-http"
  readonly schedules?: readonly FaultScheduleId[]
  readonly workloads?: readonly WorkloadProfileId[]
  readonly engines?: readonly BenchmarkEngineMode[]
  readonly trialsPerCell?: number
  readonly baseSeed?: number
  readonly outputDir?: string
  readonly writeFiles?: boolean
}

const ALL_REPLICAS = [
  "cloud-manager",
  "staff-replica-1",
  "staff-replica-2",
  "staff-replica-3",
] as const

const STAFF_REPLICAS = [
  "staff-replica-1",
  "staff-replica-2",
  "staff-replica-3",
] as const

const round3 = (n: number): number => Math.round(n * 1000) / 1000

const percentile = (sorted: readonly number[], p: number): number => {
  if (sorted.length === 0) return 0
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  )
  return sorted[idx]
}

const detectGitCommit = (): string => {
  if (process.env.GIT_COMMIT) return process.env.GIT_COMMIT
  try {
    return execSync("git rev-parse --short HEAD", {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim()
  } catch {
    return "unknown"
  }
}

const invokeNetemScript = (args: readonly string[]): string => {
  return execFileSync("bash", ["benchmarks/netem-faults.sh", ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim()
}

const fetchWithFreshSocket = async (
  url: string,
  init: RequestInit,
): Promise<Response> => {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await fetch(url, {
        ...init,
        headers: {
          connection: "close",
          ...(init.headers ?? {}),
        },
      })
    } catch (err) {
      if (attempt === 2) throw err
      await new Promise((r) => setTimeout(r, 50))
    }
  }
  throw new Error(`Unreachable fetch retry state for ${url}`)
}

const postJson = async <T = Record<string, unknown>>(
  baseUrl: string,
  path: string,
  body: unknown,
): Promise<T> => {
  const res = await fetchWithFreshSocket(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })
  if (!res.ok) {
    const text = await res.text()
    throw new Error(`POST ${baseUrl}${path} failed (${res.status}): ${text}`)
  }
  return (await res.json()) as T
}

const getJson = async <T>(baseUrl: string, path: string): Promise<T> => {
  const res = await fetchWithFreshSocket(`${baseUrl}${path}`, {
    method: "GET",
  })
  if (!res.ok) {
    throw new Error(`GET ${baseUrl}${path} failed (${res.status})`)
  }
  return (await res.json()) as T
}

interface GeneratedMutation {
  readonly actor: string
  readonly kind: "add" | "remove"
  readonly element: string
  readonly nowMs: number
}

const generatePhaseMutations = (
  seed: number,
  actors: readonly string[],
  profile: WorkloadProfile,
  knownLiveByActor: Map<string, Set<string>>,
  clockBaseMs: number,
): { mutations: GeneratedMutation[]; deletions: number } => {
  let rng = seed >>> 0
  const nextRand = (): number => {
    rng = (1664525 * rng + 1013904223) >>> 0
    return rng / 0x100000000
  }

  const mutations: GeneratedMutation[] = []
  let deletions = 0
  let stepClock = clockBaseMs

  for (let step = 0; step < profile.operationsPerPhasePerNode; step += 1) {
    for (const actor of actors) {
      stepClock += 5
      const live = knownLiveByActor.get(actor) ?? new Set<string>()
      knownLiveByActor.set(actor, live)
      const shouldDelete = live.size > 0 && nextRand() < profile.deleteRatio

      if (shouldDelete) {
        const items = Array.from(live)
        const target = items[Math.floor(nextRand() * items.length)]
        live.delete(target)
        mutations.push({
          actor,
          kind: "remove",
          element: target,
          nowMs: stepClock,
        })
        deletions += 1
      } else {
        const skuIndex = Math.floor(nextRand() * profile.catalogPoolSize)
        const sku = `sku-${String(skuIndex).padStart(3, "0")}`
        live.add(sku)
        mutations.push({
          actor,
          kind: "add",
          element: sku,
          nowMs: stepClock,
        })
      }
    }
  }

  return { mutations, deletions }
}

const CSV_HEADER = [
  "run_id",
  "git_commit",
  "topology",
  "fault_mechanism",
  "schedule",
  "workload",
  "engine",
  "seed",
  "trial_index",
  "operations_total",
  "deletions_total",
  "converged",
  "matches_crdt_ground_truth",
  "resurrection_detected",
  "stalled_tombstones_before_eviction",
  "fenced_stale_packets",
  "epoch_final",
  "convergence_latency_ms",
  "mean_heap_used_bytes",
  "max_heap_growth_bytes",
  "mean_serialized_state_bytes",
  "mean_active_dots_bytes",
  "mean_tombstone_bytes",
  "mean_causal_context_bytes",
  "mean_collected_frontier_bytes",
  "total_active_dot_count",
  "total_tombstone_count",
  "total_tombstones_purged",
  "total_deltas_sent",
  "total_wire_bytes_sent",
  "total_wire_bytes_received",
  "kb_per_delta",
  "total_wire_kb",
].join(",")

const toCsvRow = (r: BenchmarkTrialRecord): string =>
  [
    r.runId,
    r.gitCommit,
    r.topology,
    `"${r.faultMechanism}"`,
    r.schedule,
    r.workload,
    r.engine,
    r.seed,
    r.trialIndex,
    r.operationsTotal,
    r.deletionsTotal,
    r.converged,
    r.matchesCrdtGroundTruth,
    r.resurrectionDetected,
    r.stalledTombstonesBeforeEviction,
    r.fencedStalePackets,
    r.epochFinal,
    round3(r.convergenceLatencyMs),
    Math.round(r.meanHeapUsedBytes),
    Math.round(r.maxHeapGrowthBytes),
    Math.round(r.meanSerializedStateBytes),
    Math.round(r.meanActiveDotsBytes),
    Math.round(r.meanTombstoneBytes),
    Math.round(r.meanCausalContextBytes),
    Math.round(r.meanCollectedFrontierBytes),
    r.totalActiveDotCount,
    r.totalTombstoneCount,
    r.totalTombstonesPurged,
    r.totalDeltasSent,
    r.totalWireBytesSent,
    r.totalWireBytesReceived,
    round3(r.kbPerDelta),
    round3(r.totalWireKb),
  ].join(",")

export const runBenchmarkSuite = async (
  options: RunBenchmarkSuiteOptions = {},
): Promise<BenchmarkSuiteReport> => {
  const topology = options.topology ?? "local-http"
  const schedules = options.schedules ?? [
    "schedule-a",
    "schedule-b",
    "schedule-c",
  ]
  const workloads = options.workloads ?? ["W1-balanced-churn"]
  const engines = options.engines ?? [
    "delta-orset-gc",
    "delta-orset-no-gc",
    "cvrdt-orset-full",
    "client-server-lww",
  ]
  const trialsPerCell = options.trialsPerCell ?? 3
  const baseSeed = options.baseSeed ?? 20261225
  const outputDir = options.outputDir ?? "benchmarks/logs"
  const writeFiles = options.writeFiles ?? true

  const gitCommit = detectGitCommit()
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-")
  const runId = `bench-${topology}-${timestamp}-${gitCommit}`

  let localServers: BenchmarkReplicaNode[] = []
  let nodes: Record<string, NodeEndpointDescriptor> = {}
  let netemProbe: NetemProbeStatus | null = null
  let faultMechanism = "local-http-impairment"

  if (topology === "local-http") {
    const started = await Promise.all([
      startBenchmarkReplicaNode({
        replicaId: "cloud-manager",
        role: "cloud-manager",
        host: "127.0.0.1",
        port: 0,
      }),
      startBenchmarkReplicaNode({
        replicaId: "staff-replica-1",
        role: "staff-replica",
        host: "127.0.0.1",
        port: 0,
      }),
      startBenchmarkReplicaNode({
        replicaId: "staff-replica-2",
        role: "staff-replica",
        host: "127.0.0.1",
        port: 0,
      }),
      startBenchmarkReplicaNode({
        replicaId: "staff-replica-3",
        role: "staff-replica",
        host: "127.0.0.1",
        port: 0,
      }),
    ])
    localServers = started
    for (const srv of started) {
      const url = `http://127.0.0.1:${srv.port}`
      nodes[srv.replicaId] = {
        replicaId: srv.replicaId,
        role: srv.role,
        controlUrl: url,
        wanUrl: url,
        lanUrl: srv.role === "staff-replica" ? url : null,
      }
    }
  } else {
    const cloudPort = Number(process.env.CLOUD_MANAGER_PORT ?? 18880)
    const s1Port = Number(process.env.STAFF_REPLICA_1_PORT ?? 18881)
    const s2Port = Number(process.env.STAFF_REPLICA_2_PORT ?? 18882)
    const s3Port = Number(process.env.STAFF_REPLICA_3_PORT ?? 18883)
    nodes = {
      "cloud-manager": {
        replicaId: "cloud-manager",
        role: "cloud-manager",
        controlUrl: `http://127.0.0.1:${cloudPort}`,
        wanUrl: "http://172.28.10.10:8787",
        lanUrl: null,
      },
      "staff-replica-1": {
        replicaId: "staff-replica-1",
        role: "staff-replica",
        controlUrl: `http://127.0.0.1:${s1Port}`,
        wanUrl: "http://172.28.10.11:8787",
        lanUrl: "http://172.28.20.11:8787",
      },
      "staff-replica-2": {
        replicaId: "staff-replica-2",
        role: "staff-replica",
        controlUrl: `http://127.0.0.1:${s2Port}`,
        wanUrl: "http://172.28.10.12:8787",
        lanUrl: "http://172.28.20.12:8787",
      },
      "staff-replica-3": {
        replicaId: "staff-replica-3",
        role: "staff-replica",
        controlUrl: `http://127.0.0.1:${s3Port}`,
        wanUrl: "http://172.28.10.13:8787",
        lanUrl: "http://172.28.20.13:8787",
      },
    }

    const rawProbe = invokeNetemScript(["probe"])
    netemProbe = JSON.parse(rawProbe) as NetemProbeStatus
    faultMechanism = netemProbe.netemSupported
      ? "linux-tc-netem+docker-bridge"
      : `docker-bridge+http-impairment (kernel ${netemProbe.kernelRelease} lacks sch_netem)`
  }

  const applyFaultPhase = async (
    schedule: FaultScheduleId,
    phase: string,
    fallbackImpairments: Record<
      string,
      {
        delayMs?: number
        jitterMs?: number
        dropRate?: number
        isolatedPeers?: string[]
      }
    >,
  ): Promise<void> => {
    if (topology === "docker") {
      invokeNetemScript([schedule, phase, "--allow-fallback"])
      if (netemProbe && !netemProbe.netemSupported) {
        // Apply delay/jitter/loss impairment only on reachable nodes; bridge cuts are real via docker network disconnect
        for (const [id, cfg] of Object.entries(fallbackImpairments)) {
          try {
            await postJson(nodes[id].controlUrl, "/v1/crdt/impairment", {
              delayMs: cfg.delayMs ?? 0,
              jitterMs: cfg.jitterMs ?? 0,
              dropRate: cfg.dropRate ?? 0,
              isolatedPeers: [],
            })
          } catch {
            // Node temporarily disconnected from bridge; host-mapped loopback remains up, ignore transient timeout
          }
        }
      }
      return
    }

    for (const id of ALL_REPLICAS) {
      const cfg = fallbackImpairments[id] ?? {}
      await postJson(nodes[id].controlUrl, "/v1/crdt/impairment", {
        delayMs: cfg.delayMs ?? 0,
        jitterMs: cfg.jitterMs ?? 0,
        dropRate: cfg.dropRate ?? 0,
        isolatedPeers: cfg.isolatedPeers ?? [],
      })
    }
  }

  const pushLanMesh = async (
    activeStaff: readonly string[],
  ): Promise<void> => {
    for (const sender of activeStaff) {
      const targets = activeStaff
        .filter((peer) => peer !== sender)
        .map((peer) => ({
          replicaId: peer,
          url: nodes[peer].lanUrl ?? nodes[peer].wanUrl,
        }))
      if (targets.length > 0) {
        await postJson(nodes[sender].controlUrl, "/v1/crdt/peer-push", {
          targets,
        })
      }
    }
  }

  const syncWithCloudHub = async (
    activeStaff: readonly string[],
  ): Promise<void> => {
    // 1. Staff push buffered delta-groups to Cloud Manager over WAN
    for (const staffId of activeStaff) {
      await postJson(nodes[staffId].controlUrl, "/v1/crdt/peer-push", {
        targets: [
          { replicaId: "cloud-manager", url: nodes["cloud-manager"].wanUrl },
        ],
      })
    }
    // 2. Cloud Manager pushes consolidated deltas + causal ack vectors back to Staff over WAN
    await postJson(nodes["cloud-manager"].controlUrl, "/v1/crdt/peer-push", {
      targets: activeStaff.map((staffId) => ({
        replicaId: staffId,
        url: nodes[staffId].wanUrl,
      })),
    })
  }

  const trialRecords: BenchmarkTrialRecord[] = []

  try {
    let cellIndex = 0
    for (const schedule of schedules) {
      for (const workloadId of workloads) {
        const profile = WORKLOAD_PROFILES[workloadId]
        const cellSeedBase = baseSeed + cellIndex * 1_000
        cellIndex += 1
        for (const engine of engines) {
          for (let trialIndex = 0; trialIndex < trialsPerCell; trialIndex += 1) {
            const seed = cellSeedBase + trialIndex * 17

            if (topology === "docker") {
              invokeNetemScript(["clear", "heal", "--allow-fallback"])
            }

            // Reset all 4 nodes cleanly
            for (const id of ALL_REPLICAS) {
              await postJson(nodes[id].controlUrl, "/v1/crdt/reset", {
                engine,
                initialMembers: [...ALL_REPLICAS],
                seed,
              })
            }

            // Maintain uncollected CRDT ground-truth state across surviving members
            const refStates: Record<string, DeltaOrSetState> = {}
            for (const id of ALL_REPLICAS) {
              refStates[id] = createDeltaOrSetState(id, ALL_REPLICAS)
            }
            const knownLive = new Map<string, Set<string>>()
            let operationsTotal = 0
            let deletionsTotal = 0
            let stalledTombstonesBeforeEviction = 0

            const applyMutations = async (
              mutations: readonly GeneratedMutation[],
              includeInReference: (actor: string) => boolean,
            ): Promise<void> => {
              const byActor = new Map<string, GeneratedMutation[]>()
              for (const m of mutations) {
                const list = byActor.get(m.actor) ?? []
                list.push(m)
                byActor.set(m.actor, list)
                operationsTotal += 1
                if (includeInReference(m.actor)) {
                  if (m.kind === "add") {
                    refStates[m.actor] = deltaOrSet.add(
                      m.actor,
                      refStates[m.actor],
                      m.element,
                    ).nextState
                  } else {
                    refStates[m.actor] = deltaOrSet.remove(
                      m.actor,
                      refStates[m.actor],
                      m.element,
                    ).nextState
                  }
                }
              }
              for (const [actor, ops] of byActor.entries()) {
                await postJson(nodes[actor].controlUrl, "/v1/crdt/mutate", {
                  operations: ops,
                })
              }
            }

            const mergeReferenceAmong = (members: readonly string[]): void => {
              for (let round = 0; round < 2; round += 1) {
                for (const s of members) {
                  for (const r of members) {
                    if (s !== r) {
                      refStates[r] = deltaOrSet.mergeDelta(
                        r,
                        refStates[r],
                        s,
                        {
                          V: { ...refStates[s].V, observedVectors: {} },
                          A: refStates[s].A,
                          R: refStates[s].R,
                        },
                      ).nextState
                    }
                  }
                }
              }
            }

            // Phase 1: Baseline initial catalog seeding & full WAN sync
            const p1 = generatePhaseMutations(
              seed + 1,
              ALL_REPLICAS,
              profile,
              knownLive,
              1_000,
            )
            deletionsTotal += p1.deletions
            await applyMutations(p1.mutations, () => true)
            await syncWithCloudHub(STAFF_REPLICAS)
            if (engine !== "client-server-lww") {
              await pushLanMesh(STAFF_REPLICAS)
            }
            mergeReferenceAmong(ALL_REPLICAS)
            for (const id of ALL_REPLICAS) {
              knownLive.set(id, new Set(deltaOrSet.lookup(refStates[id])))
            }

            let survivingMembers: readonly string[] = ALL_REPLICAS
            let convergenceLatencyMs = 0

            if (schedule === "schedule-a") {
              // Schedule A: Short WAN Blackout — Cloud isolated while Staff gossip over LAN
              await applyFaultPhase("schedule-a", "short-blackout", {
                "cloud-manager": {
                  delayMs: 5,
                  isolatedPeers: [...STAFF_REPLICAS],
                },
                "staff-replica-1": {
                  delayMs: 1,
                  isolatedPeers: ["cloud-manager"],
                },
                "staff-replica-2": {
                  delayMs: 1,
                  isolatedPeers: ["cloud-manager"],
                },
                "staff-replica-3": {
                  delayMs: 1,
                  isolatedPeers: ["cloud-manager"],
                },
              })

              const p2 = generatePhaseMutations(
                seed + 2,
                ALL_REPLICAS,
                profile,
                knownLive,
                5_000,
              )
              deletionsTotal += p2.deletions
              await applyMutations(p2.mutations, () => true)

              // Intra-store LAN gossip continues during WAN blackout (except client-server-lww which has no P2P LAN merge)
              if (engine !== "client-server-lww") {
                await pushLanMesh(STAFF_REPLICAS)
              }

              // Heal WAN and measure convergence latency
              await applyFaultPhase("schedule-a", "heal", {
                "cloud-manager": { delayMs: 8, jitterMs: 2 },
                "staff-replica-1": { delayMs: 8, jitterMs: 2 },
                "staff-replica-2": { delayMs: 8, jitterMs: 2 },
                "staff-replica-3": { delayMs: 8, jitterMs: 2 },
              })

              const tStart = performance.now()
              await syncWithCloudHub(STAFF_REPLICAS)
              await syncWithCloudHub(STAFF_REPLICAS)
              if (engine !== "client-server-lww") {
                await pushLanMesh(STAFF_REPLICAS)
              }
              convergenceLatencyMs = performance.now() - tStart
              mergeReferenceAmong(ALL_REPLICAS)

              // Trigger causal-stability GC across all 4 nodes
              for (const id of ALL_REPLICAS) {
                await postJson(nodes[id].controlUrl, "/v1/crdt/gc", {})
              }
            } else if (schedule === "schedule-b") {
              // Schedule B: Intermittent Outages, High Jitter & Packet Loss + Asymmetric Replica Cut
              await applyFaultPhase("schedule-b", "asymmetric-outage", {
                "cloud-manager": {
                  delayMs: 18,
                  jitterMs: 6,
                  dropRate: 0.12,
                  isolatedPeers: ["staff-replica-2"],
                },
                "staff-replica-1": { delayMs: 18, jitterMs: 6, dropRate: 0.12 },
                "staff-replica-2": {
                  delayMs: 5,
                  jitterMs: 2,
                  dropRate: 0.04,
                  isolatedPeers: ["cloud-manager"],
                },
                "staff-replica-3": { delayMs: 18, jitterMs: 6, dropRate: 0.12 },
              })

              const p2 = generatePhaseMutations(
                seed + 3,
                ALL_REPLICAS,
                profile,
                knownLive,
                10_000,
              )
              deletionsTotal += p2.deletions
              await applyMutations(p2.mutations, () => true)

              // Partial sync while staff-replica-2 WAN is cut
              await syncWithCloudHub(["staff-replica-1", "staff-replica-3"])
              if (engine !== "client-server-lww") {
                await pushLanMesh(STAFF_REPLICAS)
              }

              // Heal all links and measure full cluster convergence latency
              await applyFaultPhase("schedule-b", "heal", {})
              const tStart = performance.now()
              await syncWithCloudHub(STAFF_REPLICAS)
              await syncWithCloudHub(STAFF_REPLICAS)
              if (engine !== "client-server-lww") {
                await pushLanMesh(STAFF_REPLICAS)
              }
              convergenceLatencyMs = performance.now() - tStart
              mergeReferenceAmong(ALL_REPLICAS)

              for (const id of ALL_REPLICAS) {
                await postJson(nodes[id].controlUrl, "/v1/crdt/gc", {})
              }
            } else {
              // Schedule C: Prolonged WAN/LAN Isolation of staff-replica-3 -> Epoch Eviction & Fencing
              survivingMembers = [
                "cloud-manager",
                "staff-replica-1",
                "staff-replica-2",
              ]
              await applyFaultPhase("schedule-c", "long-isolation", {
                "cloud-manager": { isolatedPeers: ["staff-replica-3"] },
                "staff-replica-1": { isolatedPeers: ["staff-replica-3"] },
                "staff-replica-2": { isolatedPeers: ["staff-replica-3"] },
                "staff-replica-3": {
                  isolatedPeers: [
                    "cloud-manager",
                    "staff-replica-1",
                    "staff-replica-2",
                  ],
                },
              })

              // Surviving cluster executes high-churn catalog updates while staff-replica-3 makes stale offline writes
              const pSurviving = generatePhaseMutations(
                seed + 4,
                survivingMembers,
                profile,
                knownLive,
                20_000,
              )
              deletionsTotal += pSurviving.deletions
              await applyMutations(pSurviving.mutations, () => true)

              // Stale offline write on isolated staff-replica-3 (must be fenced after epoch eviction in CRDT modes)
              await postJson(
                nodes["staff-replica-3"].controlUrl,
                "/v1/crdt/mutate",
                {
                  operations: [
                    {
                      kind: "add",
                      element: `zombie-fenced-${seed}`,
                      nowMs: 25_000,
                    },
                  ],
                },
              )
              operationsTotal += 1

              // Sync surviving 3 nodes and verify GC is initially stalled by offline staff-replica-3
              await syncWithCloudHub(["staff-replica-1", "staff-replica-2"])
              await syncWithCloudHub(["staff-replica-1", "staff-replica-2"])
              if (engine !== "client-server-lww") {
                await pushLanMesh(["staff-replica-1", "staff-replica-2"])
              }
              await postJson(
                nodes["cloud-manager"].controlUrl,
                "/v1/crdt/gc",
                {},
              )
              const stalledState = await getJson<NodeTelemetrySnapshot>(
                nodes["cloud-manager"].controlUrl,
                "/v1/crdt/state",
              )
              stalledTombstonesBeforeEviction = stalledState.tombstoneCount

              // Lease expires: Cloud Manager executes epoch_evict("staff-replica-3")
              const tStart = performance.now()
              await postJson(
                nodes["cloud-manager"].controlUrl,
                "/v1/crdt/evict",
                { targetReplicaId: "staff-replica-3" },
              )
              await syncWithCloudHub(["staff-replica-1", "staff-replica-2"])
              if (engine !== "client-server-lww") {
                await pushLanMesh(["staff-replica-1", "staff-replica-2"])
              }
              convergenceLatencyMs = performance.now() - tStart
              mergeReferenceAmong(survivingMembers)

              // Unblocked GC now reclaims stable tombstones across surviving epoch-1 members
              for (const id of survivingMembers) {
                await postJson(nodes[id].controlUrl, "/v1/crdt/gc", {})
              }

              // Reconnect staff-replica-3 physically; surviving nodes must fence its stale epoch-0 push
              await applyFaultPhase("schedule-c", "reconnect-fenced", {})
              if (engine !== "client-server-lww") {
                await postJson(
                  nodes["staff-replica-3"].controlUrl,
                  "/v1/crdt/peer-push",
                  {
                    targets: [
                      {
                        replicaId: "cloud-manager",
                        url: nodes["cloud-manager"].wanUrl,
                      },
                      {
                        replicaId: "staff-replica-1",
                        url:
                          nodes["staff-replica-1"].lanUrl ??
                          nodes["staff-replica-1"].wanUrl,
                      },
                    ],
                  },
                )
              }
            }

            // Collect final telemetry across all 4 nodes
            const snapshots = await Promise.all(
              ALL_REPLICAS.map((id) =>
                getJson<NodeTelemetrySnapshot>(
                  nodes[id].controlUrl,
                  "/v1/crdt/state",
                ),
              ),
            )
            const survivingSnapshots = snapshots.filter((s) =>
              survivingMembers.includes(s.replicaId),
            )

            const canonicalHash = survivingSnapshots[0].stateHash
            const converged = survivingSnapshots.every(
              (s) => s.stateHash === canonicalHash,
            )

            const expectedGroundTruth = deltaOrSet.lookup(
              refStates["cloud-manager"],
            )
            const expectedSet = new Set<string>(expectedGroundTruth)
            const matchesCrdtGroundTruth = survivingSnapshots.every(
              (s) =>
                JSON.stringify(s.visibleElements) ===
                JSON.stringify(expectedGroundTruth),
            )

            // Resurrection check: any item visible in surviving CRDT nodes that is NOT in the uncollected ground truth
            const resurrectionDetected =
              engine !== "client-server-lww" &&
              survivingSnapshots.some((s) =>
                s.visibleElements.some((el) => !expectedSet.has(el)),
              )

            const nSurviving = survivingSnapshots.length
            const meanOf = (fn: (s: NodeTelemetrySnapshot) => number): number =>
              survivingSnapshots.reduce((acc, s) => acc + fn(s), 0) / nSurviving

            const totalDeltasSent = snapshots.reduce(
              (acc, s) => acc + s.deltasSent,
              0,
            )
            const totalWireBytesSent = snapshots.reduce(
              (acc, s) => acc + s.wireBytesSent,
              0,
            )
            const totalWireBytesReceived = snapshots.reduce(
              (acc, s) => acc + s.wireBytesReceived,
              0,
            )

            trialRecords.push({
              runId,
              gitCommit,
              topology,
              faultMechanism,
              schedule,
              workload: workloadId,
              engine,
              seed,
              trialIndex,
              operationsTotal,
              deletionsTotal,
              converged,
              matchesCrdtGroundTruth,
              resurrectionDetected,
              stalledTombstonesBeforeEviction,
              fencedStalePackets: survivingSnapshots.reduce(
                (acc, s) => acc + s.fencedStalePackets,
                0,
              ),
              epochFinal: survivingSnapshots[0].epoch,
              convergenceLatencyMs,
              meanHeapUsedBytes: meanOf((s) => s.heapUsedBytes),
              maxHeapGrowthBytes: Math.max(
                ...survivingSnapshots.map((s) => s.heapGrowthBytes),
              ),
              meanSerializedStateBytes: meanOf((s) => s.serializedStateBytes),
              meanActiveDotsBytes: meanOf((s) => s.activeDotsBytes),
              meanTombstoneBytes: meanOf((s) => s.tombstoneBytes),
              meanCausalContextBytes: meanOf((s) => s.causalContextBytes),
              meanCollectedFrontierBytes: meanOf(
                (s) => s.collectedFrontierBytes,
              ),
              totalActiveDotCount: survivingSnapshots.reduce(
                (acc, s) => acc + s.activeDotCount,
                0,
              ),
              totalTombstoneCount: survivingSnapshots.reduce(
                (acc, s) => acc + s.tombstoneCount,
                0,
              ),
              totalTombstonesPurged: survivingSnapshots.reduce(
                (acc, s) => acc + s.tombstonesPurgedTotal,
                0,
              ),
              totalDeltasSent,
              totalWireBytesSent,
              totalWireBytesReceived,
              kbPerDelta:
                totalDeltasSent > 0
                  ? totalWireBytesSent / 1024 / totalDeltasSent
                  : 0,
              totalWireKb:
                (totalWireBytesSent + totalWireBytesReceived) / 1024,
              perNodeTelemetry: snapshots,
            })
          }
        }
      }
    }
  } finally {
    if (topology === "docker") {
      try {
        invokeNetemScript(["clear", "heal", "--allow-fallback"])
      } catch {
        // Ignore cleanup errors
      }
    }
    await Promise.all(localServers.map((srv) => srv.close()))
  }

  // Group summary aggregation
  const groups = new Map<string, BenchmarkTrialRecord[]>()
  for (const rec of trialRecords) {
    const key = `${rec.schedule}|${rec.workload}|${rec.engine}`
    const arr = groups.get(key) ?? []
    arr.push(rec)
    groups.set(key, arr)
  }

  const summaries: BenchmarkGroupSummary[] = []
  for (const records of groups.values()) {
    const first = records[0]
    const latencies = records
      .map((r) => r.convergenceLatencyMs)
      .sort((a, b) => a - b)
    const avg = (fn: (r: BenchmarkTrialRecord) => number): number =>
      round3(records.reduce((acc, r) => acc + fn(r), 0) / records.length)

    summaries.push({
      schedule: first.schedule,
      workload: first.workload,
      engine: first.engine,
      trials: records.length,
      convergedTrials: records.filter((r) => r.converged).length,
      resurrectionCount: records.filter((r) => r.resurrectionDetected).length,
      meanConvergenceLatencyMs: avg((r) => r.convergenceLatencyMs),
      medianConvergenceLatencyMs: round3(percentile(latencies, 50)),
      p95ConvergenceLatencyMs: round3(percentile(latencies, 95)),
      meanTombstoneBytes: avg((r) => r.meanTombstoneBytes),
      meanSerializedStateBytes: avg((r) => r.meanSerializedStateBytes),
      meanCollectedFrontierBytes: avg((r) => r.meanCollectedFrontierBytes),
      meanKbPerDelta: avg((r) => r.kbPerDelta),
      meanTotalWireKb: avg((r) => r.totalWireKb),
      totalFencedPackets: records.reduce(
        (acc, r) => acc + r.fencedStalePackets,
        0,
      ),
    })
  }

  const csvContent = `${[CSV_HEADER, ...trialRecords.map(toCsvRow)].join("\n")}\n`
  const csvSha256 = createHash("sha256").update(csvContent).digest("hex")
  const csvPath = join(outputDir, `benchmark-metrics-${runId}.csv`)
  const jsonPath = join(outputDir, `benchmark-run-${runId}.json`)

  const report: BenchmarkSuiteReport = {
    schemaVersion: 1,
    runId,
    generatedAt: new Date().toISOString(),
    gitCommit,
    environment: {
      nodeVersion: process.version,
      platform: platform(),
      kernelRelease: release(),
      topology,
      faultMechanism,
      netemProbe,
    },
    csvPath,
    csvSha256,
    trialRecords,
    summaries,
  }

  if (writeFiles) {
    await mkdir(outputDir, { recursive: true })
    await writeFile(csvPath, csvContent, "utf8")
    await writeFile(join(outputDir, "latest-metrics.csv"), csvContent, "utf8")
    const jsonString = `${JSON.stringify(report, null, 2)}\n`
    await writeFile(jsonPath, jsonString, "utf8")
    await writeFile(join(outputDir, "latest-run.json"), jsonString, "utf8")
  }

  return report
}

const parseCliArgs = (
  argv: readonly string[],
): Record<string, string | boolean> => {
  const parsed: Record<string, string | boolean> = {}
  for (const token of argv) {
    if (!token.startsWith("--")) continue
    const eqIdx = token.indexOf("=")
    if (eqIdx === -1) {
      parsed[token.slice(2)] = true
    } else {
      parsed[token.slice(2, eqIdx)] = token.slice(eqIdx + 1)
    }
  }
  return parsed
}

if (fileURLToPath(import.meta.url) === resolve(process.argv[1] ?? "")) {
  const cli = parseCliArgs(process.argv.slice(2))
  const topology =
    cli.topology === "docker" ? ("docker" as const) : ("local-http" as const)
  const trialsPerCell = cli.trials ? Number(cli.trials) : 3
  const schedulesArg =
    typeof cli.schedules === "string"
      ? (cli.schedules.split(",") as FaultScheduleId[])
      : undefined
  const workloadsArg =
    typeof cli.workloads === "string"
      ? (cli.workloads.split(",") as WorkloadProfileId[])
      : (["W1-balanced-churn", "W2-deletion-heavy"] as WorkloadProfileId[])

  const suiteReport = await runBenchmarkSuite({
    topology,
    trialsPerCell,
    schedules: schedulesArg,
    workloads: workloadsArg,
  })

  process.stdout.write(
    `Benchmark run '${suiteReport.runId}' completed (${suiteReport.trialRecords.length} trials, mechanism: ${suiteReport.environment.faultMechanism}).\n`,
  )
  process.stdout.write(`CSV written to: ${suiteReport.csvPath} (sha256=${suiteReport.csvSha256})\n`)

  for (const s of suiteReport.summaries) {
    process.stdout.write(
      `  [${s.schedule} | ${s.workload} | ${s.engine}] conv=${s.convergedTrials}/${s.trials} latency=${s.meanConvergenceLatencyMs}ms tombstoneBytes=${s.meanTombstoneBytes}B kbPerDelta=${s.meanKbPerDelta}KB fenced=${s.totalFencedPackets}\n`,
    )
  }

  const crdtFailures = suiteReport.trialRecords.filter(
    (r) =>
      r.engine !== "client-server-lww" &&
      (!r.converged || r.resurrectionDetected || !r.matchesCrdtGroundTruth),
  )
  if (crdtFailures.length > 0) {
    process.stderr.write(
      `ERROR: ${crdtFailures.length} CRDT trial(s) failed convergence or anti-resurrection invariants.\n`,
    )
    process.exitCode = 1
  }
}
