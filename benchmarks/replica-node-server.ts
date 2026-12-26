import { createHash } from "node:crypto"
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"

import {
  ClientServerLwwSetAdapter,
  type BaselineWireEnvelope,
} from "../src/backend/baseline/hybridAdapters"
import {
  createDeltaOrSetState,
  deltaOrSet,
  joinDeltas,
} from "../src/backend/crdt/orSet"
import type { DeltaOrSetState, ReplicaId } from "../src/backend/crdt/types"

export type BenchmarkEngineMode =
  | "delta-orset-gc"
  | "delta-orset-no-gc"
  | "cvrdt-orset-full"
  | "client-server-lww"

export interface TransportImpairmentConfig {
  readonly delayMs: number
  readonly jitterMs: number
  readonly dropRate: number
  readonly isolatedPeers: readonly string[]
}

export interface NodeTelemetrySnapshot {
  readonly replicaId: string
  readonly role: "cloud-manager" | "staff-replica"
  readonly engine: BenchmarkEngineMode
  readonly visibleElements: readonly string[]
  readonly visibleCount: number
  readonly stateHash: string
  readonly epoch: number
  readonly activeMembers: readonly string[]
  readonly evictedMembers: readonly string[]
  readonly baselineHeapUsedBytes: number
  readonly heapUsedBytes: number
  readonly peakHeapUsedBytes: number
  readonly heapGrowthBytes: number
  readonly rssBytes: number
  readonly serializedStateBytes: number
  readonly activeDotsBytes: number
  readonly tombstoneBytes: number
  readonly causalContextBytes: number
  readonly collectedFrontierBytes: number
  readonly activeDotCount: number
  readonly tombstoneCount: number
  readonly tombstonesPurgedTotal: number
  readonly addDotsPurgedTotal: number
  readonly pendingOutboundCount: number
  readonly deltasSent: number
  readonly deltasReceived: number
  readonly deltasRejected: number
  readonly fencedStalePackets: number
  readonly wireBytesSent: number
  readonly wireBytesReceived: number
  readonly kbPerDelta: number
}

export interface PeerPushResult {
  readonly targetUrl: string
  readonly targetReplicaId: string
  readonly transmitted: boolean
  readonly accepted: boolean
  readonly rejectionReason?: string
  readonly outboundBytes: number
  readonly replyBytes: number
  readonly simulatedDrop?: boolean
}

const utf8Bytes = (value: unknown): number =>
  Buffer.byteLength(
    typeof value === "string" ? value : JSON.stringify(value),
    "utf8",
  )

const sha256 = (value: unknown): string =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex")

const sleep = (ms: number): Promise<void> =>
  ms > 0 ? new Promise((resolveDelay) => setTimeout(resolveDelay, ms)) : Promise.resolve()

export interface BenchmarkReplicaNode {
  readonly server: Server
  readonly replicaId: string
  readonly role: "cloud-manager" | "staff-replica"
  port: number
  close(): Promise<void>
}

export const createBenchmarkReplicaNode = (options: {
  replicaId?: string
  role?: "cloud-manager" | "staff-replica"
  host?: string
  port?: number
} = {}): BenchmarkReplicaNode => {
  const replicaId =
    options.replicaId ?? process.env.BACKEND_REPLICA_ID ?? "staff-replica-1"
  const role: "cloud-manager" | "staff-replica" =
    options.role ??
    (process.env.REPLICA_ROLE === "cloud-manager"
      ? "cloud-manager"
      : "staff-replica")
  const host = options.host ?? process.env.BACKEND_HOST ?? "0.0.0.0"
  const configuredPort =
    options.port ??
    (process.env.BACKEND_PORT ? Number(process.env.BACKEND_PORT) : 8787)

  const startedAt = Date.now()
  let engine: BenchmarkEngineMode = "delta-orset-gc"
  let crdtState: DeltaOrSetState = createDeltaOrSetState(replicaId, [replicaId])
  const pendingDeltasByPeer = new Map<ReplicaId, DeltaOrSetState>()
  let lwwAdapter = new ClientServerLwwSetAdapter(
    replicaId,
    role === "cloud-manager" ? "server" : "client",
  )

  const enqueueDeltaForPeers = (
    delta: DeltaOrSetState,
    excludeReplicaId?: ReplicaId,
  ): void => {
    for (const member of crdtState.V.activeMembers) {
      if (member === replicaId || member === excludeReplicaId) continue
      const existing = pendingDeltasByPeer.get(member)
      pendingDeltasByPeer.set(
        member,
        existing ? joinDeltas(existing, delta) : delta,
      )
    }
  }

  let impairment: TransportImpairmentConfig = {
    delayMs: 0,
    jitterMs: 0,
    dropRate: 0,
    isolatedPeers: [],
  }
  let rngState = 20261225

  let baselineHeapUsedBytes = process.memoryUsage().heapUsed
  let peakHeapUsedBytes = baselineHeapUsedBytes
  let tombstonesPurgedTotal = 0
  let addDotsPurgedTotal = 0
  let deltasSent = 0
  let deltasReceived = 0
  let deltasRejected = 0
  let fencedStalePackets = 0
  let wireBytesSent = 0
  let wireBytesReceived = 0

  const nextRand = (): number => {
    rngState = (1664525 * rngState + 1013904223) >>> 0
    return rngState / 0x100000000
  }

  const sampleHeap = (): { heapUsed: number; rss: number } => {
    const mem = process.memoryUsage()
    if (mem.heapUsed > peakHeapUsedBytes) peakHeapUsedBytes = mem.heapUsed
    return { heapUsed: mem.heapUsed, rss: mem.rss }
  }

  const buildSnapshotDelta = (): DeltaOrSetState => ({
    V: { ...crdtState.V, observedVectors: {} },
    A: crdtState.A,
    R: crdtState.R,
  })

  const buildTelemetry = (): NodeTelemetrySnapshot => {
    const mem = sampleHeap()
    if (engine === "client-server-lww") {
      const m = lwwAdapter.metrics()
      const visible = lwwAdapter.lookup()
      const sent = wireBytesSent + m.wireBytesSent
      const countSent = deltasSent + m.envelopesSent
      return {
        replicaId,
        role,
        engine,
        visibleElements: visible,
        visibleCount: visible.length,
        stateHash: sha256(visible),
        epoch: 0,
        activeMembers: [replicaId],
        evictedMembers: [],
        baselineHeapUsedBytes,
        heapUsedBytes: mem.heapUsed,
        peakHeapUsedBytes,
        heapGrowthBytes: Math.max(0, mem.heapUsed - baselineHeapUsedBytes),
        rssBytes: mem.rss,
        serializedStateBytes: m.serializedStateBytes,
        activeDotsBytes: m.serializedStateBytes,
        tombstoneBytes: m.tombstoneOrHistoryCount * 64,
        causalContextBytes: 0,
        collectedFrontierBytes: 0,
        activeDotCount: visible.length,
        tombstoneCount: m.tombstoneOrHistoryCount,
        tombstonesPurgedTotal: 0,
        addDotsPurgedTotal: 0,
        pendingOutboundCount: m.bufferedOfflineOperations,
        deltasSent: countSent,
        deltasReceived: deltasReceived + m.envelopesReceived,
        deltasRejected: deltasRejected + m.envelopesRejected,
        fencedStalePackets,
        wireBytesSent: sent,
        wireBytesReceived: wireBytesReceived + m.wireBytesReceived,
        kbPerDelta: countSent > 0 ? sent / 1024 / countSent : 0,
      }
    }

    const visible = deltaOrSet.lookup(crdtState)
    const activeDotCount = Object.values(crdtState.A).reduce(
      (sum, dots) => sum + dots.length,
      0,
    )
    const tombstoneCount = Object.values(crdtState.R).reduce(
      (sum, pairs) => sum + pairs.length,
      0,
    )

    return {
      replicaId,
      role,
      engine,
      visibleElements: visible,
      visibleCount: visible.length,
      stateHash: sha256(visible),
      epoch: crdtState.V.epoch,
      activeMembers: crdtState.V.activeMembers,
      evictedMembers: crdtState.V.evictedMembers,
      baselineHeapUsedBytes,
      heapUsedBytes: mem.heapUsed,
      peakHeapUsedBytes,
      heapGrowthBytes: Math.max(0, mem.heapUsed - baselineHeapUsedBytes),
      rssBytes: mem.rss,
      serializedStateBytes: utf8Bytes(crdtState),
      activeDotsBytes: utf8Bytes(crdtState.A),
      tombstoneBytes: utf8Bytes(crdtState.R),
      causalContextBytes: utf8Bytes(crdtState.V),
      collectedFrontierBytes: utf8Bytes(crdtState.V.collectedFrontier),
      activeDotCount,
      tombstoneCount,
      tombstonesPurgedTotal,
      addDotsPurgedTotal,
      pendingOutboundCount: pendingDeltasByPeer.size,
      deltasSent,
      deltasReceived,
      deltasRejected,
      fencedStalePackets,
      wireBytesSent,
      wireBytesReceived,
      kbPerDelta: deltasSent > 0 ? wireBytesSent / 1024 / deltasSent : 0,
    }
  }

  const sendJson = (res: ServerResponse, status: number, body: unknown): void => {
    const raw = JSON.stringify(body)
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "content-length": Buffer.byteLength(raw, "utf8"),
    })
    res.end(raw)
  }

  const readJsonBody = async (req: IncomingMessage): Promise<Record<string, unknown>> => {
    const chunks: Buffer[] = []
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    }
    const text = Buffer.concat(chunks).toString("utf8")
    return text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : {}
  }

  const handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      const url = (req.url ?? "/").split("?")[0]
      const method = req.method ?? "GET"

      if (method === "GET" && url === "/health") {
        sendJson(res, 200, {
          status: "ok",
          replicaId,
          role,
          engine,
          epoch: crdtState.V.epoch,
          uptimeMs: Date.now() - startedAt,
        })
        return
      }

      if (method === "GET" && url === "/v1/crdt/state") {
        sendJson(res, 200, buildTelemetry())
        return
      }

      if (method === "POST" && url === "/v1/crdt/reset") {
        const body = await readJsonBody(req)
        engine = (body.engine as BenchmarkEngineMode) ?? "delta-orset-gc"
        const members = Array.isArray(body.initialMembers)
          ? (body.initialMembers as string[])
          : [replicaId]
        rngState =
          typeof body.seed === "number" && Number.isInteger(body.seed)
            ? body.seed >>> 0
            : 20261225
        crdtState = createDeltaOrSetState(replicaId, members)
        pendingDeltasByPeer.clear()
        lwwAdapter = new ClientServerLwwSetAdapter(
          replicaId,
          role === "cloud-manager" ? "server" : "client",
        )
        impairment = {
          delayMs: 0,
          jitterMs: 0,
          dropRate: 0,
          isolatedPeers: [],
        }
        tombstonesPurgedTotal = 0
        addDotsPurgedTotal = 0
        deltasSent = 0
        deltasReceived = 0
        deltasRejected = 0
        fencedStalePackets = 0
        wireBytesSent = 0
        wireBytesReceived = 0
        baselineHeapUsedBytes = process.memoryUsage().heapUsed
        peakHeapUsedBytes = baselineHeapUsedBytes
        sendJson(res, 200, { ok: true, telemetry: buildTelemetry() })
        return
      }

      if (method === "POST" && url === "/v1/crdt/impairment") {
        const body = await readJsonBody(req)
        impairment = {
          delayMs: Number(body.delayMs ?? 0),
          jitterMs: Number(body.jitterMs ?? 0),
          dropRate: Number(body.dropRate ?? 0),
          isolatedPeers: Array.isArray(body.isolatedPeers)
            ? (body.isolatedPeers as string[])
            : [],
        }
        sendJson(res, 200, { ok: true, impairment })
        return
      }

      if (method === "POST" && url === "/v1/crdt/mutate") {
        const body = await readJsonBody(req)
        const operations = Array.isArray(body.operations)
          ? (body.operations as Array<{
              kind: "add" | "remove"
              element: string
              nowMs?: number
            }>)
          : [
              {
                kind: body.kind as "add" | "remove",
                element: String(body.element ?? ""),
                nowMs: typeof body.nowMs === "number" ? body.nowMs : undefined,
              },
            ]

        for (const op of operations) {
          if (engine === "client-server-lww") {
            if (op.kind === "add") lwwAdapter.add(op.element, op.nowMs)
            else lwwAdapter.remove(op.element, op.nowMs)
          } else if (op.kind === "add") {
            const out = deltaOrSet.add(replicaId, crdtState, op.element)
            crdtState = out.nextState
            enqueueDeltaForPeers(out.delta)
          } else {
            const out = deltaOrSet.remove(replicaId, crdtState, op.element)
            crdtState = out.nextState
            if (!out.isBottomDelta) {
              enqueueDeltaForPeers(out.delta)
            }
          }
          sampleHeap()
        }

        sendJson(res, 200, { ok: true, telemetry: buildTelemetry() })
        return
      }

      if (method === "POST" && url === "/v1/crdt/gc") {
        if (engine === "delta-orset-gc") {
          const gcOut = deltaOrSet.collectGarbage(replicaId, crdtState)
          crdtState = gcOut.nextState
          tombstonesPurgedTotal += gcOut.tombstonesPurged
          addDotsPurgedTotal += gcOut.addDotsPurged
          sendJson(res, 200, {
            ok: true,
            tombstonesPurged: gcOut.tombstonesPurged,
            addDotsPurged: gcOut.addDotsPurged,
            evaluatedStableFrontier: gcOut.evaluatedStableFrontier,
            updatedCollectedFrontier: gcOut.updatedCollectedFrontier,
            telemetry: buildTelemetry(),
          })
          return
        }
        sendJson(res, 200, {
          ok: true,
          tombstonesPurged: 0,
          addDotsPurged: 0,
          telemetry: buildTelemetry(),
        })
        return
      }

      if (method === "POST" && url === "/v1/crdt/evict") {
        const body = await readJsonBody(req)
        const targetReplicaId = String(body.targetReplicaId ?? "")
        if (engine === "client-server-lww") {
          sendJson(res, 200, { evicted: false, telemetry: buildTelemetry() })
          return
        }
        const evictOut = deltaOrSet.epochEvict(
          replicaId,
          crdtState,
          targetReplicaId,
        )
        crdtState = evictOut.nextState
        pendingDeltasByPeer.delete(targetReplicaId)
        if (evictOut.evicted && !evictOut.isBottomDelta) {
          enqueueDeltaForPeers(evictOut.epochDelta)
        }
        sendJson(res, 200, {
          evicted: evictOut.evicted,
          epoch: crdtState.V.epoch,
          telemetry: buildTelemetry(),
        })
        return
      }

      if (method === "POST" && url === "/v1/crdt/sync-delta") {
        const body = await readJsonBody(req)
        const senderReplicaId = String(body.senderReplicaId ?? "")
        const rawBytes = utf8Bytes(body)
        wireBytesReceived += rawBytes
        deltasReceived += 1

        if (impairment.isolatedPeers.includes(senderReplicaId)) {
          deltasRejected += 1
          sendJson(res, 503, {
            accepted: false,
            reason: "link_isolated",
          })
          return
        }

        if (engine === "client-server-lww") {
          const envelope = body.lwwEnvelope as BaselineWireEnvelope
          const outcome = lwwAdapter.applyInbound(envelope)
          const replyEnvelope =
            role === "cloud-manager" ? lwwAdapter.exportServerSnapshot() : null
          sendJson(res, 200, {
            accepted: outcome.accepted,
            reason: outcome.reason,
            lwwReplyEnvelope: replyEnvelope,
          })
          return
        }

        const incomingDelta = body.delta as DeltaOrSetState
        const mergeResult = deltaOrSet.mergeDelta(
          replicaId,
          crdtState,
          senderReplicaId,
          incomingDelta,
        )
        crdtState = mergeResult.nextState
        sampleHeap()

        if (!mergeResult.accepted) {
          deltasRejected += 1
          if (
            mergeResult.reason === "evicted_sender" ||
            mergeResult.reason === "stale_epoch" ||
            mergeResult.reason === "behind_collected_frontier"
          ) {
            fencedStalePackets += 1
          }
          sendJson(res, 200, {
            accepted: false,
            reason: mergeResult.reason,
          })
          return
        }

        for (const evicted of crdtState.V.evictedMembers) {
          pendingDeltasByPeer.delete(evicted)
        }

        // Transitive delta forwarding: share newly learned mutations with remaining active peers
        if (
          Object.keys(incomingDelta.A).length > 0 ||
          Object.keys(incomingDelta.R).length > 0 ||
          incomingDelta.V.evictedMembers.length > 0
        ) {
          enqueueDeltaForPeers(incomingDelta, senderReplicaId)
        }

        const pendingForSender = pendingDeltasByPeer.get(senderReplicaId)
        const replyDelta: DeltaOrSetState =
          engine === "cvrdt-orset-full"
            ? buildSnapshotDelta()
            : {
                V: { ...crdtState.V, observedVectors: {} },
                A: pendingForSender?.A ?? {},
                R: pendingForSender?.R ?? {},
              }
        pendingDeltasByPeer.delete(senderReplicaId)

        sendJson(res, 200, {
          accepted: true,
          replyReplicaId: replicaId,
          replyDelta,
        })
        return
      }

      if (method === "POST" && url === "/v1/crdt/peer-push") {
        const body = await readJsonBody(req)
        const targets = Array.isArray(body.targets)
          ? (body.targets as Array<{ replicaId: string; url: string }>)
          : []
        const includeFullState = Boolean(body.antiEntropyFull)
        const results: PeerPushResult[] = []

        if (engine === "client-server-lww") {
          const outbound =
            role === "cloud-manager"
              ? lwwAdapter.exportServerSnapshot()
              : lwwAdapter.flushOutbound()
          if (!outbound && !includeFullState) {
            sendJson(res, 200, { results, telemetry: buildTelemetry() })
            return
          }
          const env =
            outbound ??
            (role === "cloud-manager"
              ? lwwAdapter.exportServerSnapshot()
              : null)
          if (!env) {
            sendJson(res, 200, { results, telemetry: buildTelemetry() })
            return
          }

          for (const target of targets) {
            if (impairment.isolatedPeers.includes(target.replicaId)) {
              results.push({
                targetUrl: target.url,
                targetReplicaId: target.replicaId,
                transmitted: false,
                accepted: false,
                rejectionReason: "link_isolated",
                outboundBytes: 0,
                replyBytes: 0,
              })
              continue
            }
            if (impairment.delayMs > 0 || impairment.jitterMs > 0) {
              const jitter = (nextRand() * 2 - 1) * impairment.jitterMs
              await sleep(Math.max(0, Math.round(impairment.delayMs + jitter)))
            }
            const reqPayload = JSON.stringify({
              senderReplicaId: replicaId,
              lwwEnvelope: env,
            })
            const outBytes = utf8Bytes(reqPayload)
            wireBytesSent += outBytes
            deltasSent += 1
            try {
              const resp = await fetch(`${target.url}/v1/crdt/sync-delta`, {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  connection: "close",
                },
                body: reqPayload,
                signal: AbortSignal.timeout(4_000),
              })
              const respText = await resp.text()
              const replyBytes = utf8Bytes(respText)
              wireBytesReceived += replyBytes
              const parsed = JSON.parse(respText) as {
                accepted: boolean
                reason?: string
                lwwReplyEnvelope?: BaselineWireEnvelope | null
              }
              if (parsed.lwwReplyEnvelope) {
                lwwAdapter.applyInbound(parsed.lwwReplyEnvelope)
              }
              results.push({
                targetUrl: target.url,
                targetReplicaId: target.replicaId,
                transmitted: true,
                accepted: Boolean(parsed.accepted),
                rejectionReason: parsed.reason,
                outboundBytes: outBytes,
                replyBytes,
              })
            } catch (err) {
              results.push({
                targetUrl: target.url,
                targetReplicaId: target.replicaId,
                transmitted: false,
                accepted: false,
                rejectionReason:
                  err instanceof Error ? err.message : "network_unreachable",
                outboundBytes: outBytes,
                replyBytes: 0,
              })
            }
          }
          sendJson(res, 200, { results, telemetry: buildTelemetry() })
          return
        }

        for (const target of targets) {
          if (impairment.isolatedPeers.includes(target.replicaId)) {
            results.push({
              targetUrl: target.url,
              targetReplicaId: target.replicaId,
              transmitted: false,
              accepted: false,
              rejectionReason: "link_isolated",
              outboundBytes: 0,
              replyBytes: 0,
            })
            continue
          }

          const peerDelta = pendingDeltasByPeer.get(target.replicaId)
          const payloadDelta: DeltaOrSetState =
            engine === "cvrdt-orset-full" || includeFullState
              ? buildSnapshotDelta()
              : peerDelta
                ? {
                    V: { ...crdtState.V, observedVectors: {} },
                    A: peerDelta.A,
                    R: peerDelta.R,
                  }
                : {
                    V: { ...crdtState.V, observedVectors: {} },
                    A: {},
                    R: {},
                  }

          if (impairment.delayMs > 0 || impairment.jitterMs > 0) {
            const jitter = (nextRand() * 2 - 1) * impairment.jitterMs
            await sleep(Math.max(0, Math.round(impairment.delayMs + jitter)))
          }

          const wireBody = JSON.stringify({
            senderReplicaId: replicaId,
            delta: payloadDelta,
          })
          const outBytes = utf8Bytes(wireBody)

          let simulatedDrop = false
          if (impairment.dropRate > 0 && nextRand() < impairment.dropRate) {
            simulatedDrop = true
            wireBytesSent += outBytes
            deltasSent += 1
            if (impairment.delayMs > 0) await sleep(impairment.delayMs)
          }

          wireBytesSent += outBytes
          deltasSent += 1

          try {
            const resp = await fetch(`${target.url}/v1/crdt/sync-delta`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                connection: "close",
              },
              body: wireBody,
              signal: AbortSignal.timeout(4_000),
            })
            const respText = await resp.text()
            const replyBytes = utf8Bytes(respText)
            wireBytesReceived += replyBytes
            const parsed = JSON.parse(respText) as {
              accepted: boolean
              reason?: string
              replyReplicaId?: string
              replyDelta?: DeltaOrSetState
            }
            if (parsed.accepted) {
              pendingDeltasByPeer.delete(target.replicaId)
              if (parsed.replyDelta && parsed.replyReplicaId) {
                const ackMerge = deltaOrSet.mergeDelta(
                  replicaId,
                  crdtState,
                  parsed.replyReplicaId,
                  parsed.replyDelta,
                )
                crdtState = ackMerge.nextState
                if (
                  ackMerge.accepted &&
                  (Object.keys(parsed.replyDelta.A).length > 0 ||
                    Object.keys(parsed.replyDelta.R).length > 0 ||
                    parsed.replyDelta.V.evictedMembers.length > 0)
                ) {
                  enqueueDeltaForPeers(parsed.replyDelta, parsed.replyReplicaId)
                }
              }
            } else {
              deltasRejected += 1
            }
            results.push({
              targetUrl: target.url,
              targetReplicaId: target.replicaId,
              transmitted: true,
              accepted: Boolean(parsed.accepted),
              rejectionReason: parsed.reason,
              outboundBytes: outBytes,
              replyBytes,
              simulatedDrop,
            })
          } catch (err) {
            results.push({
              targetUrl: target.url,
              targetReplicaId: target.replicaId,
              transmitted: false,
              accepted: false,
              rejectionReason:
                err instanceof Error ? err.message : "network_unreachable",
              outboundBytes: outBytes,
              replyBytes: 0,
              simulatedDrop,
            })
          }
        }

        sendJson(res, 200, { results, telemetry: buildTelemetry() })
        return
      }

      sendJson(res, 404, { error: "not_found" })
    } catch (error) {
      sendJson(res, 500, {
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  const server = createServer((req, res) => {
    void handler(req, res)
  })

  return {
    server,
    replicaId,
    role,
    port: configuredPort,
    close: () =>
      new Promise<void>((resolveClose, rejectClose) => {
        if (!server.listening) {
          resolveClose()
          return
        }
        server.close((err) => (err ? rejectClose(err) : resolveClose()))
      }),
  }
}

export const startBenchmarkReplicaNode = async (options: {
  replicaId?: string
  role?: "cloud-manager" | "staff-replica"
  host?: string
  port?: number
} = {}): Promise<BenchmarkReplicaNode> => {
  const node = createBenchmarkReplicaNode(options)
  const host = options.host ?? process.env.BACKEND_HOST ?? "0.0.0.0"
  await new Promise<void>((resolveListen, rejectListen) => {
    node.server.once("error", rejectListen)
    node.server.listen(node.port, host, () => {
      node.server.off("error", rejectListen)
      resolveListen()
    })
  })
  const addr = node.server.address()
  if (addr && typeof addr === "object") {
    node.port = addr.port
  }
  return node
}

if (fileURLToPath(import.meta.url) === resolve(process.argv[1] ?? "")) {
  const started = await startBenchmarkReplicaNode()
  process.stdout.write(
    `Benchmark replica node '${started.replicaId}' (${started.role}) listening on port ${started.port}\n`,
  )
  const shutdown = (): void => {
    void started.close().then(() => process.exit(0))
  }
  process.once("SIGINT", shutdown)
  process.once("SIGTERM", shutdown)
}
