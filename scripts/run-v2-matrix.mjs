import { execFileSync } from "node:child_process"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runV2Trial } from "./run-v2-experiment.mjs"
import { analyzeResults } from "./analyze-v2-results.mjs"

const IMAGE_NAME = "syncdesk-v2-experiment-backend:local"
const NETWORK_NAME = "syncdesk-v2-exp-net"
const CONTAINER_NAMES = ["syncdesk-v2-a", "syncdesk-v2-b", "syncdesk-v2-c"]
const REPLICA_PORTS = [18781, 18782, 18783]
const REPLICA_URLS = REPLICA_PORTS.map((p) => `http://127.0.0.1:${p}`)

const DEFAULT_CONDITIONS = [
  {
    name: "c1-baseline-online",
    baseSeed: 300100,
    latencyMs: 0,
    packetLossRate: 0,
    partitionMs: 0,
    duplicateRate: 0,
    outOfOrder: false,
    pageLimit: 4,
    restart: false,
    partition: false,
  },
  {
    name: "c2-out-of-order-duplicate",
    baseSeed: 300200,
    latencyMs: 0,
    packetLossRate: 0,
    partitionMs: 0,
    duplicateRate: 0.5,
    outOfOrder: true,
    pageLimit: 4,
    restart: false,
    partition: false,
  },
  {
    name: "c3-intermittent-latency-loss",
    baseSeed: 300300,
    latencyMs: 15,
    packetLossRate: 0.15,
    partitionMs: 0,
    duplicateRate: 0.25,
    outOfOrder: true,
    pageLimit: 4,
    restart: false,
    partition: false,
  },
  {
    name: "c4-partition-restart-recovery",
    baseSeed: 300400,
    latencyMs: 5,
    packetLossRate: 0.05,
    partitionMs: 120,
    duplicateRate: 0.25,
    outOfOrder: true,
    pageLimit: 4,
    restart: true,
    partition: true,
  },
]

const docker = (args, { ignoreError = false } = {}) => {
  try {
    return execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()
  } catch (error) {
    if (ignoreError) return ""
    throw error
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const parseArgs = (argv) => {
  const args = {}
  for (let i = 0; i < argv.length; i += 1) {
    if (!argv[i].startsWith("--")) continue
    const key = argv[i].slice(2)
    const next = argv[i + 1]
    if (!next || next.startsWith("--")) args[key] = true
    else {
      args[key] = next
      i += 1
    }
  }
  return args
}

const stopContainers = () => {
  for (const name of CONTAINER_NAMES) docker(["rm", "-f", name], { ignoreError: true })
  docker(["network", "rm", NETWORK_NAME], { ignoreError: true })
}

const startIsolatedCluster = async (storeDir) => {
  stopContainers()
  docker(["network", "create", NETWORK_NAME])
  for (let i = 0; i < CONTAINER_NAMES.length; i += 1) {
    const name = CONTAINER_NAMES[i]
    const replicaId = `v2-replica-${["a", "b", "c"][i]}`
    const hostDir = join(storeDir, replicaId)
    await mkdir(hostDir, { recursive: true })
    docker([
      "run",
      "-d",
      "--name",
      name,
      "--network",
      NETWORK_NAME,
      "--network-alias",
      replicaId,
      "-p",
      `127.0.0.1:${REPLICA_PORTS[i]}:8787`,
      "-v",
      `${hostDir}:/var/lib/syncdesk`,
      "-e",
      "BACKEND_HOST=0.0.0.0",
      "-e",
      "BACKEND_PORT=8787",
      "-e",
      `BACKEND_REPLICA_ID=${replicaId}`,
      "-e",
      "BACKEND_STORE_PATH=/var/lib/syncdesk/replica.json",
      "-e",
      "BACKEND_CORS_ORIGIN=*",
      IMAGE_NAME,
    ])
  }

  for (const url of REPLICA_URLS) {
    let ok = false
    for (let attempt = 0; attempt < 40; attempt += 1) {
      try {
        const res = await fetch(`${url}/health`)
        if (res.ok) {
          ok = true
          break
        }
      } catch {
        // booting
      }
      await sleep(150)
    }
    if (!ok) throw new Error(`Isolated container at ${url} did not become healthy`)
  }
}

const args = parseArgs(process.argv.slice(2))
const trialsPerCondition = Number.parseInt(String(args.trials ?? process.env.V2_TRIALS ?? "10"), 10)
const selectedCondition = args.condition ?? process.env.V2_CONDITION ?? null
const conditions = selectedCondition
  ? DEFAULT_CONDITIONS.filter((c) => c.name === selectedCondition)
  : DEFAULT_CONDITIONS

if (conditions.length === 0) {
  throw new Error(`Unknown condition "${selectedCondition}". Valid: ${DEFAULT_CONDITIONS.map((c) => c.name).join(", ")}`)
}

process.stdout.write(`Building isolated V2 experiment Docker image (${IMAGE_NAME})...\n`)
docker(["build", "-t", IMAGE_NAME, "."])

const runTimestamp = new Date().toISOString().replace(/[:.]/g, "-")
const rawDir = "results/raw"
await mkdir(rawDir, { recursive: true })
const rawJsonlPath = join(rawDir, `v2-matrix-${runTimestamp}.jsonl`)
const latestJsonlPath = join(rawDir, "v2-matrix-latest.jsonl")
const allRecords = []

const scratchRoot = join(tmpdir(), `syncdesk-v2-exp-${Date.now()}`)
await mkdir(scratchRoot, { recursive: true })

try {
  for (const cond of conditions) {
    process.stdout.write(`\n=== Condition: ${cond.name} (${trialsPerCondition} trials) ===\n`)
    const condStoreDir = join(scratchRoot, cond.name)
    await startIsolatedCluster(condStoreDir)

    for (let t = 0; t < trialsPerCondition; t += 1) {
      const seed = cond.baseSeed + t
      const record = await runV2Trial({
        condition: cond.name,
        seed,
        replicaUrls: REPLICA_URLS,
        latencyMs: cond.latencyMs,
        packetLossRate: cond.packetLossRate,
        partitionMs: cond.partitionMs,
        duplicateRate: cond.duplicateRate,
        outOfOrder: cond.outOfOrder,
        pageLimit: cond.pageLimit,
        restartContainer: cond.restart ? CONTAINER_NAMES[1] : null,
        partitionContainer: cond.partition ? CONTAINER_NAMES[2] : null,
        partitionAlias: "v2-replica-c",
        dockerNetwork: cond.partition ? NETWORK_NAME : null,
      })
      allRecords.push(record)
      process.stdout.write(
        `  trial ${t + 1}/${trialsPerCondition} seed=${seed} status=${record.status} conv=${record.performance.convergenceTimeMs}ms sent=${record.network.bytesSent}B recv=${record.network.bytesReceived}B\n`,
      )
    }
  }
} finally {
  stopContainers()
  await rm(scratchRoot, { recursive: true, force: true })
}

const jsonlContent = `${allRecords.map((r) => JSON.stringify(r)).join("\n")}\n`
await writeFile(rawJsonlPath, jsonlContent, "utf8")
await writeFile(latestJsonlPath, jsonlContent, "utf8")

const analysis = await analyzeResults(rawJsonlPath, "results")
process.stdout.write(`\nSaved ${allRecords.length} raw trial records to ${rawJsonlPath}\n`)
process.stdout.write(`Statistical summary written to ${analysis.outStatsJson}\n`)
process.stdout.write(`Figure written to ${analysis.outSvg}\n`)

const failedCount = allRecords.filter((r) => r.status !== "PASS").length
if (failedCount > 0) {
  process.stderr.write(`WARNING: ${failedCount} trial(s) failed.\n`)
  process.exitCode = 1
}
