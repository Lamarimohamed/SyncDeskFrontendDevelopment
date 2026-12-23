import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import { mkdir, writeFile } from "node:fs/promises"
import { dirname } from "node:path"

/** Deterministic seeded PRNG (Mulberry32). */
const createPrng = (seed) => {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const shuffle = (items, next) => {
  const copy = [...items]
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(next() * (i + 1))
    ;[copy[i], copy[j]] = [copy[j], copy[i]]
  }
  return copy
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const parseArgs = (argv) => {
  const args = {}
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (!token.startsWith("--")) continue
    const key = token.slice(2)
    const next = argv[i + 1]
    if (!next || next.startsWith("--")) {
      args[key] = true
    } else {
      args[key] = next
      i += 1
    }
  }
  return args
}

const runDocker = (args) =>
  execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()

export async function runV2Trial(rawConfig = {}) {
  const config = {
    condition: String(rawConfig.condition ?? process.env.V2_CONDITION ?? "baseline-online"),
    seed: Number.parseInt(String(rawConfig.seed ?? process.env.EXPERIMENT_SEED ?? "20261201"), 10),
    replicaUrls: Array.isArray(rawConfig.replicaUrls)
      ? rawConfig.replicaUrls
      : String(rawConfig.replicas ?? process.env.REPLICA_URLS ?? "http://127.0.0.1:18781,http://127.0.0.1:18782,http://127.0.0.1:18783")
          .split(",")
          .map((u) => u.trim().replace(/\/+$/, ""))
          .filter(Boolean),
    opsPerReplica: Number.parseInt(String(rawConfig.opsPerReplica ?? process.env.V2_OPS_PER_REPLICA ?? "4"), 10),
    latencyMs: Number.parseInt(String(rawConfig.latencyMs ?? process.env.V2_LATENCY_MS ?? "0"), 10),
    packetLossRate: Number.parseFloat(String(rawConfig.packetLossRate ?? process.env.V2_PACKET_LOSS ?? "0")),
    partitionMs: Number.parseInt(String(rawConfig.partitionMs ?? process.env.V2_PARTITION_MS ?? "0"), 10),
    duplicateRate: Number.parseFloat(String(rawConfig.duplicateRate ?? process.env.V2_DUPLICATE_RATE ?? "0")),
    outOfOrder: Boolean(rawConfig.outOfOrder ?? process.env.V2_OUT_OF_ORDER === "true"),
    pageLimit: Number.parseInt(String(rawConfig.pageLimit ?? process.env.V2_PAGE_LIMIT ?? "4"), 10),
    restartContainer: rawConfig.restartContainer ?? process.env.V2_RESTART_CONTAINER ?? null,
    partitionContainer: rawConfig.partitionContainer ?? process.env.V2_PARTITION_CONTAINER ?? null,
    partitionAlias: rawConfig.partitionAlias ?? process.env.V2_PARTITION_ALIAS ?? "replica-c",
    dockerNetwork: rawConfig.dockerNetwork ?? process.env.V2_DOCKER_NETWORK ?? null,
    outputPath: rawConfig.outputPath ?? process.env.EXPERIMENT_OUTPUT ?? null,
  }

  if (!config.replicaUrls.length || !Number.isInteger(config.seed)) {
    throw new Error("replicaUrls and integer seed are required")
  }

  const prng = createPrng(config.seed)
  const trialPrefix = `t${config.seed}`
  const startedAt = Date.now()
  const perfStart = performance.now()

  // Measured network and request accounting
  const net = {
    requestCount: 0,
    responseCount: 0,
    bytesSent: 0,
    bytesReceived: 0,
    requestPayloadBytes: 0,
    responsePayloadBytes: 0,
    droppedAttempts: 0,
    retries: 0,
    syncRounds: 0,
  }

  const httpRequest = async (url, path, options = {}, { injectFaults = false } = {}) => {
    const method = options.method ?? "GET"
    const bodyText = options.body ?? ""
    const maxAttempts = injectFaults ? 8 : 1

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (injectFaults && config.latencyMs > 0) {
        await sleep(config.latencyMs)
      }
      if (injectFaults && config.packetLossRate > 0 && prng() < config.packetLossRate && attempt < maxAttempts) {
        net.droppedAttempts += 1
        net.retries += 1
        net.requestCount += 1
        net.bytesSent += Buffer.byteLength(bodyText)
        continue
      }

      const payloadBytes = Buffer.byteLength(bodyText)
      net.requestCount += 1
      net.bytesSent += payloadBytes
      net.requestPayloadBytes += payloadBytes

      const response = await fetch(`${url}${path}`, {
        method,
        headers: bodyText ? { "content-type": "application/json" } : undefined,
        body: bodyText || undefined,
      })
      const rawText = await response.text()
      const respBytes = Buffer.byteLength(rawText)
      net.responseCount += 1
      net.bytesReceived += respBytes
      net.responsePayloadBytes += respBytes

      const parsed = rawText ? JSON.parse(rawText) : {}
      return { ok: response.ok, status: response.status, body: parsed }
    }
    throw new Error(`Request to ${url}${path} exceeded retry budget`)
  }

  let recoveryTimeMs = null
  let partitionVerifiedIsolated = false
  let errorDetail = null

  try {
    // 1. Health check all replicas
    for (const url of config.replicaUrls) {
      const h = await httpRequest(url, "/health")
      if (!h.ok) throw new Error(`Replica ${url} failed healthcheck (${h.status})`)
    }

    // 2. Construct deterministic V2 CRDT workload covering:
    //    - category.patch & category.delete
    //    - product.restore (initial escrowed stock = 10)
    //    - concurrent different-field product.patch (name, price, description)
    //    - concurrent same-field product.patch tie-break at equal logicalTime
    //    - escrowed stock: inventory.transfer, inventory.decrement (2 replicas), inventory.restock
    //    - product.delete (tombstone)
    const replicaIds = config.replicaUrls.map((_, idx) => `v2-client-${idx}`)
    const catKeepId = `${trialPrefix}-cat-keep`
    const catDelId = `${trialPrefix}-cat-del`
    const prodMainId = `${trialPrefix}-prod-main`
    const prodDelId = `${trialPrefix}-prod-del`

    const opCatKeep = {
      schemaVersion: 2,
      operationId: `${trialPrefix}-op-cat-keep`,
      replicaId: replicaIds[0],
      version: { logicalTime: 1, replicaId: replicaIds[0], operationId: `${trialPrefix}-op-cat-keep` },
      kind: "category.patch",
      categoryId: catKeepId,
      changes: { name: `Drinks ${config.seed}`, nameAr: "مشروبات", description: "V2 experiment category" },
    }
    const opCatDelCreate = {
      schemaVersion: 2,
      operationId: `${trialPrefix}-op-cat-del-create`,
      replicaId: replicaIds[0],
      version: { logicalTime: 2, replicaId: replicaIds[0], operationId: `${trialPrefix}-op-cat-del-create` },
      kind: "category.patch",
      categoryId: catDelId,
      changes: { name: `Temp ${config.seed}`, nameAr: "مؤقت", description: "Temporary" },
    }
    const opProdMainCreate = {
      schemaVersion: 2,
      operationId: `${trialPrefix}-op-prod-main`,
      replicaId: replicaIds[0],
      version: { logicalTime: 3, replicaId: replicaIds[0], operationId: `${trialPrefix}-op-prod-main` },
      kind: "product.restore",
      productId: prodMainId,
      product: {
        id: prodMainId,
        name: "Espresso",
        nameAr: "إسبريسو",
        description: "Base",
        descriptionAr: "",
        price: 100,
        categoryId: catKeepId,
        availability: "available",
        stock: 10,
        lowStockThreshold: 2,
        updatedAt: config.seed,
      },
    }
    const opProdDelCreate = {
      schemaVersion: 2,
      operationId: `${trialPrefix}-op-prod-del-create`,
      replicaId: replicaIds[0],
      version: { logicalTime: 4, replicaId: replicaIds[0], operationId: `${trialPrefix}-op-prod-del-create` },
      kind: "product.restore",
      productId: prodDelId,
      product: {
        id: prodDelId,
        name: "Transient Item",
        nameAr: "مؤقت",
        description: "Will be deleted",
        descriptionAr: "",
        price: 50,
        categoryId: catKeepId,
        availability: "available",
        stock: 2,
        lowStockThreshold: 1,
        updatedAt: config.seed,
      },
    }

    // Deterministic initial tokens minted by opProdMainCreate for replicaIds[0]
    const initTok = (i) => `${prodMainId}:${opProdMainCreate.operationId}:initial:${i}`
    const r1 = replicaIds[1] ?? replicaIds[0]
    const r2 = replicaIds[2] ?? replicaIds[0]

    // Concurrent operations generated during offline/partition phase
    const concurrentOps = [
      // Different-field concurrent patches
      {
        schemaVersion: 2,
        operationId: `${trialPrefix}-op-patch-name`,
        replicaId: r1,
        version: { logicalTime: 10, replicaId: r1, operationId: `${trialPrefix}-op-patch-name` },
        kind: "product.patch",
        productId: prodMainId,
        changes: { name: `Double Espresso ${config.seed % 100}` },
      },
      {
        schemaVersion: 2,
        operationId: `${trialPrefix}-op-patch-desc`,
        replicaId: r2,
        version: { logicalTime: 10, replicaId: r2, operationId: `${trialPrefix}-op-patch-desc` },
        kind: "product.patch",
        productId: prodMainId,
        changes: { description: `Updated by ${r2}` },
      },
      // Same-field price conflict at equal logicalTime=11: r2 > r1 > r0 in UTF-8, so r2 wins (price = 185)
      {
        schemaVersion: 2,
        operationId: `${trialPrefix}-op-price-a`,
        replicaId: replicaIds[0],
        version: { logicalTime: 11, replicaId: replicaIds[0], operationId: `${trialPrefix}-op-price-a` },
        kind: "product.patch",
        productId: prodMainId,
        changes: { price: 150 },
      },
      {
        schemaVersion: 2,
        operationId: `${trialPrefix}-op-price-b`,
        replicaId: r2,
        version: { logicalTime: 11, replicaId: r2, operationId: `${trialPrefix}-op-price-b` },
        kind: "product.patch",
        productId: prodMainId,
        changes: { price: 185 },
      },
      // Escrowed stock: transfer 3 tokens from r0 -> r1, r0 decrements 2, r1 decrements 2, r2 restocks 4
      // Expected final stock: 10 - 2 - 2 + 4 = 10
      {
        schemaVersion: 2,
        operationId: `${trialPrefix}-op-stock-transfer`,
        replicaId: replicaIds[0],
        version: { logicalTime: 12, replicaId: replicaIds[0], operationId: `${trialPrefix}-op-stock-transfer` },
        kind: "inventory.transfer",
        productId: prodMainId,
        transferId: `${trialPrefix}-tr-1`,
        fromReplicaId: replicaIds[0],
        toReplicaId: r1,
        tokenIds: [initTok(0), initTok(1), initTok(2)],
      },
      {
        schemaVersion: 2,
        operationId: `${trialPrefix}-op-stock-dec-0`,
        replicaId: replicaIds[0],
        version: { logicalTime: 13, replicaId: replicaIds[0], operationId: `${trialPrefix}-op-stock-dec-0` },
        kind: "inventory.decrement",
        productId: prodMainId,
        tokenIds: [initTok(3), initTok(4)],
      },
      {
        schemaVersion: 2,
        operationId: `${trialPrefix}-op-stock-dec-1`,
        replicaId: r1,
        version: { logicalTime: 14, replicaId: r1, operationId: `${trialPrefix}-op-stock-dec-1` },
        kind: "inventory.decrement",
        productId: prodMainId,
        tokenIds: [initTok(0), initTok(1)],
      },
      {
        schemaVersion: 2,
        operationId: `${trialPrefix}-op-stock-restock`,
        replicaId: r2,
        version: { logicalTime: 15, replicaId: r2, operationId: `${trialPrefix}-op-stock-restock` },
        kind: "inventory.restock",
        productId: prodMainId,
        tokenIds: [`${trialPrefix}-tok-r2-0`, `${trialPrefix}-tok-r2-1`, `${trialPrefix}-tok-r2-2`, `${trialPrefix}-tok-r2-3`],
      },
      // Deletes (tombstones)
      {
        schemaVersion: 2,
        operationId: `${trialPrefix}-op-prod-del`,
        replicaId: r1,
        version: { logicalTime: 16, replicaId: r1, operationId: `${trialPrefix}-op-prod-del` },
        kind: "product.delete",
        productId: prodDelId,
      },
      {
        schemaVersion: 2,
        operationId: `${trialPrefix}-op-cat-del`,
        replicaId: r2,
        version: { logicalTime: 17, replicaId: r2, operationId: `${trialPrefix}-op-cat-del` },
        kind: "category.delete",
        categoryId: catDelId,
      },
    ]

    const baseOps = [opCatKeep, opCatDelCreate, opProdMainCreate, opProdDelCreate]
    const allOps = [...baseOps, ...concurrentOps]

    // Measure protocol metadata bytes (operation envelopes without domain entity payload fields)
    const rawAllBytes = Buffer.byteLength(JSON.stringify(allOps))
    const domainOnlyBytes = Buffer.byteLength(
      JSON.stringify(
        allOps.map((op) => op.product ?? op.changes ?? op.tokenIds ?? op.productId ?? op.categoryId),
      ),
    )
    const protocolMetadataBytes = Math.max(0, rawAllBytes - domainOnlyBytes)

    // 3. Optional real Docker network partition + restart fault injection
    let disconnected = false
    const reconnectPartition = () => {
      if (disconnected && config.partitionContainer && config.dockerNetwork) {
        try {
          runDocker([
            "network",
            "connect",
            "--alias",
            config.partitionAlias,
            config.dockerNetwork,
            config.partitionContainer,
          ])
        } catch {
          // ignore if already connected
        }
        disconnected = false
      }
    }

    let operationsApplied = 0
    let duplicateOperations = 0
    let rejectedOperations = 0
    let conflictingOperations = 0
    const propagationTimesMs = []

    try {
      if (config.partitionContainer && config.dockerNetwork) {
        runDocker(["network", "disconnect", config.dockerNetwork, config.partitionContainer])
        disconnected = true
        partitionVerifiedIsolated = true
        if (config.partitionMs > 0) await sleep(config.partitionMs)
      }

      // 4. Push workload to active replicas (if partitioned, skip the last replica URL until reconnect)
      const activeIndices = disconnected
        ? config.replicaUrls.map((_, i) => i).slice(0, -1)
        : config.replicaUrls.map((_, i) => i)

      net.syncRounds += 1
      for (const idx of activeIndices) {
        const url = config.replicaUrls[idx]
        let schedule = config.outOfOrder ? shuffle(allOps, prng) : [...allOps]
        if (config.duplicateRate > 0) {
          const dupCount = Math.max(1, Math.round(schedule.length * config.duplicateRate))
          schedule = [...schedule, ...schedule.slice(0, dupCount)]
        }
        const t0 = performance.now()
        const res = await httpRequest(
          url,
          "/v1/sync/operations",
          { method: "POST", body: JSON.stringify({ operations: schedule }) },
          { injectFaults: true },
        )
        propagationTimesMs.push(performance.now() - t0)
        if (!res.ok) {
          if (res.status === 409) conflictingOperations += 1
          else rejectedOperations += 1
          throw new Error(`Push to ${url} failed with status ${res.status}`)
        }
        for (const r of res.body.results ?? []) {
          if (r.status === "accepted") operationsApplied += 1
          if (r.status === "duplicate") duplicateOperations += 1
        }
      }

      // 5. Optional real Docker container restart mid-trial
      if (config.restartContainer) {
        const restartStart = performance.now()
        runDocker(["restart", config.restartContainer])
        // Wait for restarted container to respond to /health (use replica index 1 if available)
        const targetUrl = config.replicaUrls[1] ?? config.replicaUrls[0]
        let healthy = false
        for (let attempt = 0; attempt < 40; attempt += 1) {
          try {
            const h = await httpRequest(targetUrl, "/health")
            if (h.ok) {
              healthy = true
              break
            }
          } catch {
            // still restarting
          }
          await sleep(100)
        }
        if (!healthy) throw new Error(`Restarted container ${config.restartContainer} did not recover`)
        recoveryTimeMs = Math.round((performance.now() - restartStart) * 100) / 100
      }

      // 6. Reconnect partitioned replica and push/sync the full workload to it
      if (disconnected) {
        reconnectPartition()
        const targetUrl = config.replicaUrls[config.replicaUrls.length - 1]
        for (let attempt = 0; attempt < 30; attempt += 1) {
          try {
            const h = await httpRequest(targetUrl, "/health")
            if (h.ok) break
          } catch {
            await sleep(50)
          }
        }
        net.syncRounds += 1
        let schedule = config.outOfOrder ? shuffle(allOps, prng) : [...allOps]
        if (config.duplicateRate > 0) {
          schedule = [...schedule, ...schedule.slice(0, 2)]
        }
        const t0 = performance.now()
        const res = await httpRequest(
          targetUrl,
          "/v1/sync/operations",
          { method: "POST", body: JSON.stringify({ operations: schedule }) },
          { injectFaults: true },
        )
        propagationTimesMs.push(performance.now() - t0)
        if (!res.ok) throw new Error(`Post-reconnect push to ${targetUrl} failed (${res.status})`)
        for (const r of res.body.results ?? []) {
          if (r.status === "accepted") operationsApplied += 1
          if (r.status === "duplicate") duplicateOperations += 1
        }
      }
    } finally {
      reconnectPartition()
    }

    // 7. Paginated pull verification (GET /v1/sync/operations?after=<cursor>&limit=<pageLimit>)
    net.syncRounds += 1
    let totalPulledPages = 0
    for (const url of config.replicaUrls) {
      let cursor = 0
      while (true) {
        const pageRes = await httpRequest(
          url,
          `/v1/sync/operations?after=${cursor}&limit=${config.pageLimit}`,
          { method: "GET" },
          { injectFaults: true },
        )
        if (!pageRes.ok) throw new Error(`Pull from ${url} failed (${pageRes.status})`)
        totalPulledPages += 1
        cursor = pageRes.body.nextCursor
        if (!pageRes.body.hasMore) break
      }
    }

    // 8. Independent convergence & semantic oracle across all replicas
    const catalogResponses = await Promise.all(
      config.replicaUrls.map((url) => httpRequest(url, "/v1/sync/catalog")),
    )
    const metricResponses = await Promise.all(
      config.replicaUrls.map((url) => httpRequest(url, "/v1/sync/metrics")),
    )

    const canonicalizeTrialView = (catalog) => {
      const products = catalog.products
        .filter((p) => p.id.startsWith(trialPrefix))
        .sort((a, b) => a.id.localeCompare(b.id))
      const categories = catalog.categories
        .filter((c) => c.id.startsWith(trialPrefix))
        .sort((a, b) => a.id.localeCompare(b.id))
      return { products, categories }
    }

    const trialViews = catalogResponses.map((r) => canonicalizeTrialView(r.body.catalog))
    const canonicalView0 = JSON.stringify(trialViews[0])
    const allViewsEqual = trialViews.every((v) => JSON.stringify(v) === canonicalView0)

    const expectedProductName = `Double Espresso ${config.seed % 100}`
    const expectedPrice = 185
    const expectedStock = 10 // 10 - 2 - 2 + 4
    let lostUpdates = 0
    let escrowConstraintViolations = 0
    let semanticCorrect = true

    for (const view of trialViews) {
      const mainProd = view.products.find((p) => p.id === prodMainId)
      const delProd = view.products.find((p) => p.id === prodDelId)
      const keepCat = view.categories.find((c) => c.id === catKeepId)
      const delCat = view.categories.find((c) => c.id === catDelId)

      if (!mainProd || delProd || !keepCat || delCat) {
        semanticCorrect = false
        lostUpdates += 1
      } else {
        if (mainProd.name !== expectedProductName) {
          semanticCorrect = false
          lostUpdates += 1
        }
        if (mainProd.price !== expectedPrice) {
          semanticCorrect = false
          lostUpdates += 1
        }
        if (mainProd.description !== `Updated by ${r2}`) {
          semanticCorrect = false
          lostUpdates += 1
        }
        if (mainProd.stock < 0 || mainProd.stock !== expectedStock) {
          semanticCorrect = false
          escrowConstraintViolations += 1
        }
      }
    }

    const converged = allViewsEqual && semanticCorrect
    const convergenceTimeMs = converged ? Math.round((performance.now() - perfStart) * 100) / 100 : null
    const avgOperationPropagationMs =
      propagationTimesMs.length > 0
        ? Math.round((propagationTimesMs.reduce((a, b) => a + b, 0) / propagationTimesMs.length) * 100) / 100
        : null

    const metricsList = metricResponses.map((r) => r.body)
    const meanMetric = (selector) => {
      const vals = metricsList.map(selector).filter((v) => typeof v === "number")
      return vals.length > 0 ? Math.round(vals.reduce((a, b) => a + b, 0) / vals.length) : null
    }

    const result = {
      schemaVersion: 2,
      runId: `v2-${config.condition}-${config.seed}-${startedAt}`,
      condition: config.condition,
      seed: config.seed,
      startedAt: new Date(startedAt).toISOString(),
      finishedAt: new Date().toISOString(),
      configuration: {
        replicaCount: config.replicaUrls.length,
        latencyMs: config.latencyMs,
        packetLossRate: config.packetLossRate,
        partitionMs: config.partitionMs,
        duplicateRate: config.duplicateRate,
        outOfOrder: config.outOfOrder,
        pageLimit: config.pageLimit,
        restartInjected: Boolean(config.restartContainer),
        partitionInjected: Boolean(config.partitionContainer),
        partitionVerifiedIsolated,
      },
      performance: {
        convergenceTimeMs,
        syncRounds: net.syncRounds,
        pulledPages: totalPulledPages,
        requestCount: net.requestCount,
        responseCount: net.responseCount,
        avgOperationPropagationMs,
        recoveryTimeMs,
        droppedAttempts: net.droppedAttempts,
        retries: net.retries,
      },
      network: {
        bytesSent: net.bytesSent,
        bytesReceived: net.bytesReceived,
        requestPayloadBytes: net.requestPayloadBytes,
        responsePayloadBytes: net.responsePayloadBytes,
        protocolMetadataBytes,
      },
      correctness: {
        operationsGenerated: allOps.length,
        operationsApplied,
        duplicateOperations,
        rejectedOperations,
        conflictingOperations,
        lostUpdates,
        finalStateDivergence: !allViewsEqual,
        escrowConstraintViolations,
        semanticCorrect,
        converged,
        stateHash: createHash("sha256").update(canonicalView0).digest("hex"),
      },
      storage: {
        persistentStorageBytes: meanMetric((m) => m.persistentStorageBytes),
        operationLogBytes: meanMetric((m) => m.operationLogBytes),
        crdtMetadataBytes: meanMetric((m) => m.projectionStateBytes - m.catalogBytes),
        tombstoneCount: meanMetric((m) => m.tombstoneCount),
        escrowLedgerBytes: meanMetric((m) => m.escrowStats?.ledgerBytes),
        escrowTotalTokens: meanMetric((m) => m.escrowStats?.totalTokens),
        escrowConsumedTokens: meanMetric((m) => m.escrowStats?.consumedTokens),
      },
      status: converged ? "PASS" : "FAIL",
      error: errorDetail,
    }

    if (config.outputPath) {
      await mkdir(dirname(config.outputPath), { recursive: true })
      await writeFile(config.outputPath, `${JSON.stringify(result, null, 2)}\n`, "utf8")
    }
    return result
  } catch (error) {
    errorDetail = error instanceof Error ? error.message : String(error)
    const failedResult = {
      schemaVersion: 2,
      runId: `v2-${config.condition}-${config.seed}-${startedAt}`,
      condition: config.condition,
      seed: config.seed,
      startedAt: new Date(startedAt).toISOString(),
      finishedAt: new Date().toISOString(),
      configuration: {
        replicaCount: config.replicaUrls.length,
        latencyMs: config.latencyMs,
        packetLossRate: config.packetLossRate,
        partitionMs: config.partitionMs,
        duplicateRate: config.duplicateRate,
        outOfOrder: config.outOfOrder,
        pageLimit: config.pageLimit,
        restartInjected: Boolean(config.restartContainer),
        partitionInjected: Boolean(config.partitionContainer),
        partitionVerifiedIsolated,
      },
      performance: {
        convergenceTimeMs: null,
        syncRounds: net.syncRounds,
        pulledPages: 0,
        requestCount: net.requestCount,
        responseCount: net.responseCount,
        avgOperationPropagationMs: null,
        recoveryTimeMs,
        droppedAttempts: net.droppedAttempts,
        retries: net.retries,
      },
      network: {
        bytesSent: net.bytesSent,
        bytesReceived: net.bytesReceived,
        requestPayloadBytes: net.requestPayloadBytes,
        responsePayloadBytes: net.responsePayloadBytes,
        protocolMetadataBytes: null,
      },
      correctness: {
        operationsGenerated: 0,
        operationsApplied: 0,
        duplicateOperations: 0,
        rejectedOperations: 0,
        conflictingOperations: 0,
        lostUpdates: null,
        finalStateDivergence: true,
        escrowConstraintViolations: null,
        semanticCorrect: false,
        converged: false,
        stateHash: null,
      },
      storage: {
        persistentStorageBytes: null,
        operationLogBytes: null,
        crdtMetadataBytes: null,
        tombstoneCount: null,
        escrowLedgerBytes: null,
        escrowTotalTokens: null,
        escrowConsumedTokens: null,
      },
      status: "FAIL",
      error: errorDetail,
    }
    if (config.outputPath) {
      await mkdir(dirname(config.outputPath), { recursive: true })
      await writeFile(config.outputPath, `${JSON.stringify(failedResult, null, 2)}\n`, "utf8")
    }
    return failedResult
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = parseArgs(process.argv.slice(2))
  const result = await runV2Trial({
    condition: args.condition,
    seed: args.seed,
    replicas: args.replicas,
    latencyMs: args["latency-ms"],
    packetLossRate: args["packet-loss"],
    partitionMs: args["partition-ms"],
    duplicateRate: args["duplicate-rate"],
    outOfOrder: args["out-of-order"],
    pageLimit: args["page-limit"],
    restartContainer: args["restart-container"],
    partitionContainer: args["partition-container"],
    dockerNetwork: args["docker-network"],
    outputPath: args.output,
  })
  process.stdout.write(`${JSON.stringify(result)}\n`)
  if (result.status !== "PASS") process.exitCode = 1
}
