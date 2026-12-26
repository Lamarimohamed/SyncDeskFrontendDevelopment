import { createServer, type Server } from "node:http"
import { afterEach, describe, expect, it } from "vitest"

import {
  AutomergeSetBaselineAdapter,
  BaselineDependencyUnavailableError,
  ClientServerLwwSetAdapter,
  DeltaOrSetHybridAdapter,
  HttpHybridBaselineTransport,
  YjsSetBaselineAdapter,
  createBaselineHttpRequestHandler,
  probeBaselineDependencies,
  type AutomergeRuntimeDriver,
  type AutomergeSetDocShape,
  type YjsDocLike,
  type YjsRuntimeDriver,
} from "./hybridAdapters"

const activeServers: Server[] = []

const listenEphemeral = async (
  handler: ReturnType<typeof createBaselineHttpRequestHandler>,
): Promise<string> => {
  const server = createServer((req, res) => {
    void handler(req, res).then((handled) => {
      if (!handled) {
        res.writeHead(404)
        res.end()
      }
    })
  })
  activeServers.push(server)
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  if (!address || typeof address === "string") {
    throw new Error("Expected TCP server address")
  }
  return `http://127.0.0.1:${address.port}`
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const server = activeServers.pop()!
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

describe("hybrid transport baseline adapters", () => {
  it("synchronizes ClientServerLwwSetAdapter over HTTP transport with offline buffering and HLC tie-breaking", async () => {
    const hub = new ClientServerLwwSetAdapter("hub-server", "server")
    const clientA = new ClientServerLwwSetAdapter("replica-a", "client")
    const clientB = new ClientServerLwwSetAdapter("replica-b", "client")

    const hubUrl = await listenEphemeral(
      createBaselineHttpRequestHandler(hub, () => hub.exportServerSnapshot()),
    )
    const transport = new HttpHybridBaselineTransport()

    // Client A buffers mutations while offline
    clientA.setConnected(false)
    clientA.add("milk", 100)
    clientA.add("bread", 110)
    expect(clientA.flushOutbound()).toBeNull()
    expect(clientA.metrics().bufferedOfflineOperations).toBe(2)

    // Client B removes 'bread' at later wallClock 200 while online
    clientB.add("bread", 150)
    clientB.remove("bread", 200)
    const envB = clientB.flushOutbound()!
    const resB = await transport.pushEnvelope(hubUrl, envB)
    expect(resB.outcome.accepted).toBe(true)
    if (resB.replyEnvelope) clientB.applyInbound(resB.replyEnvelope)

    // Client A reconnects and pushes older 'bread' add (wallClock 110 < 200); LWW keeps 'bread' removed
    clientA.setConnected(true)
    const envA = clientA.flushOutbound()!
    const resA = await transport.pushEnvelope(hubUrl, envA)
    expect(resA.outcome.accepted).toBe(true)
    expect(resA.replyEnvelope).not.toBeNull()
    clientA.applyInbound(resA.replyEnvelope!)

    // Client B pulls latest authoritative snapshot
    clientB.applyInbound(hub.exportServerSnapshot())

    expect(hub.lookup()).toEqual(["milk"])
    expect(clientA.lookup()).toEqual(["milk"])
    expect(clientB.lookup()).toEqual(["milk"])

    const hubMetrics = await transport.fetchMetrics(hubUrl)
    expect(hubMetrics.visibleCount).toBe(1)
    expect(hubMetrics.tombstoneOrHistoryCount).toBe(1)
    expect(hubMetrics.wireBytesReceived).toBeGreaterThan(0)
    expect(hubMetrics.conflictsResolved).toBeGreaterThanOrEqual(1)
  })

  it("synchronizes DeltaOrSetHybridAdapter across 3 HTTP peers, compacts stable tombstones, and fences evicted peers", async () => {
    const members = ["replica-a", "replica-b", "replica-c"] as const
    const peerA = new DeltaOrSetHybridAdapter("replica-a", members)
    const peerB = new DeltaOrSetHybridAdapter("replica-b", members)
    const peerC = new DeltaOrSetHybridAdapter("replica-c", members)

    const urlA = await listenEphemeral(
      createBaselineHttpRequestHandler(peerA, () =>
        peerA.exportAntiEntropyEnvelope(),
      ),
    )
    const urlB = await listenEphemeral(
      createBaselineHttpRequestHandler(peerB, () =>
        peerB.exportAntiEntropyEnvelope(),
      ),
    )
    const transport = new HttpHybridBaselineTransport()

    peerA.add("dates")
    peerA.add("seasonal-promo")

    const deltaA1 = peerA.flushOutbound()!
    const rB1 = await transport.pushEnvelope(urlB, deltaA1)
    peerA.applyInbound(rB1.replyEnvelope!)
    peerC.applyInbound(deltaA1)

    // Partition C; A removes 'seasonal-promo' and syncs with B
    peerC.setConnected(false)
    peerA.remove("seasonal-promo")
    const remEnv = peerA.flushOutbound()!
    const rB2 = await transport.pushEnvelope(urlB, remEnv)
    peerA.applyInbound(rB2.replyEnvelope!)

    // GC blocked while C has not acknowledged remove
    expect(peerA.collectGarbage()).toBe(0)
    expect(peerA.metrics().tombstoneOrHistoryCount).toBe(1)

    // Evict crashed C on A, propagate epoch delta to B, and reclaim tombstone
    expect(peerA.epochEvict("replica-c")).toBe(true)
    const evictEnv = peerA.flushOutbound()!
    const rB3 = await transport.pushEnvelope(urlB, evictEnv)
    peerA.applyInbound(rB3.replyEnvelope!)

    expect(peerA.collectGarbage()).toBe(1)
    expect(peerB.collectGarbage()).toBe(1)
    expect(peerA.metrics().tombstoneOrHistoryCount).toBe(0)
    expect(peerA.lookup()).toEqual(["dates"])
    expect(peerB.lookup()).toEqual(["dates"])

    // Late packet from evicted C is rejected over HTTP
    peerC.setConnected(true)
    peerC.add("stale-item")
    const lateEnvC = peerC.flushOutbound()!
    const rAFromC = await transport.pushEnvelope(urlA, lateEnvC)
    expect(rAFromC.outcome).toEqual({
      accepted: false,
      reason: "evicted_sender",
    })
    expect(peerA.lookup()).toEqual(["dates"])
  })

  it("verifies binary envelope accounting on Yjs/Automerge drivers and fails fast when optional npm packages are absent", async () => {
    const availability = await probeBaselineDependencies()
    expect(availability.clientServerLww).toBe(true)
    expect(availability.deltaOrSet).toBe(true)

    if (!availability.yjs) {
      await expect(YjsSetBaselineAdapter.create("r1")).rejects.toBeInstanceOf(
        BaselineDependencyUnavailableError,
      )
    }
    if (!availability.automerge) {
      await expect(
        AutomergeSetBaselineAdapter.create("r1"),
      ).rejects.toBeInstanceOf(BaselineDependencyUnavailableError)
    }

    // Verify YjsSetBaselineAdapter binary wire contract via deterministic test driver
    const createMockYjsDriver = (): YjsRuntimeDriver => {
      interface InternalDoc extends YjsDocLike {
        entries: Map<string, boolean>
        deletes: number
      }
      return {
        createDoc: (): InternalDoc => {
          const entries = new Map<string, boolean>()
          let deletes = 0
          return {
            gc: true,
            entries,
            get deletes() {
              return deletes
            },
            set deletes(v: number) {
              deletes = v
            },
            getMap: () => ({
              set: (k, v) => {
                entries.set(k, v)
              },
              delete: (k) => {
                if (entries.delete(k)) deletes += 1
              },
              keys: () => entries.keys(),
            }),
          }
        },
        encodeStateAsUpdate: (doc) => {
          const internal = doc as InternalDoc
          return new Uint8Array(
            Buffer.from(
              JSON.stringify({
                keys: Array.from(internal.entries.keys()),
                deletes: internal.deletes,
              }),
              "utf8",
            ),
          )
        },
        applyUpdate: (doc, update) => {
          const internal = doc as InternalDoc
          const decoded = JSON.parse(
            Buffer.from(update).toString("utf8"),
          ) as { keys: string[]; deletes: number }
          internal.entries.clear()
          for (const key of decoded.keys) internal.entries.set(key, true)
          internal.deletes = Math.max(internal.deletes, decoded.deletes)
        },
        estimateDeleteSetEntries: (doc) => (doc as InternalDoc).deletes,
      }
    }

    const yA = new YjsSetBaselineAdapter("a", createMockYjsDriver())
    const yB = new YjsSetBaselineAdapter("b", createMockYjsDriver())
    yA.add("item-1")
    yA.add("item-2")
    yA.remove("item-2")
    const yEnv = yA.flushOutbound()!
    expect(yEnv.encoding).toBe("binary-base64")
    expect(yEnv.wireBytes).toBeGreaterThan(0)
    expect(yB.applyInbound(yEnv)).toEqual({ accepted: true })
    expect(yB.lookup()).toEqual(["item-1"])
    expect(yB.metrics().tombstoneOrHistoryCount).toBe(1)

    // Verify AutomergeSetBaselineAdapter binary wire contract via deterministic test driver
    interface MockAutomergeDoc extends AutomergeSetDocShape {
      history: number
    }
    const mockAutomergeDriver: AutomergeRuntimeDriver<MockAutomergeDoc> = {
      init: () => ({ elements: {}, history: 0 }),
      change: (doc, fn) => {
        const clone: MockAutomergeDoc = {
          elements: { ...doc.elements },
          history: doc.history + 1,
        }
        fn(clone)
        return clone
      },
      save: (doc) =>
        new Uint8Array(Buffer.from(JSON.stringify(doc), "utf8")),
      load: (bytes) =>
        JSON.parse(Buffer.from(bytes).toString("utf8")) as MockAutomergeDoc,
      merge: (local, remote) => ({
        elements: { ...local.elements, ...remote.elements },
        history: Math.max(local.history, remote.history),
      }),
      getElements: (doc) => doc.elements,
      getHistoryLength: (doc) => doc.history,
    }

    const amA = new AutomergeSetBaselineAdapter(
      "a",
      mockAutomergeDriver as unknown as AutomergeRuntimeDriver,
    )
    const amB = new AutomergeSetBaselineAdapter(
      "b",
      mockAutomergeDriver as unknown as AutomergeRuntimeDriver,
    )
    amA.add("sku-10")
    const amEnv = amA.flushOutbound()!
    expect(amEnv.encoding).toBe("binary-base64")
    expect(amB.applyInbound(amEnv)).toEqual({ accepted: true })
    expect(amB.lookup()).toEqual(["sku-10"])
    expect(amB.metrics().wireBytesReceived).toBe(amEnv.wireBytes)
  })
})
