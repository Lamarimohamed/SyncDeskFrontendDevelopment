import { describe, expect, it } from "vitest"

import {
  OrSet,
  assertDeltaOrSetInvariants,
  createDeltaOrSetEngine,
  createDeltaOrSetState,
  deltaOrSet,
  joinDeltas,
} from "./orSet"
import type { DeltaOrSetState } from "./types"

describe("observed-remove set", () => {
  it("removes only the tags it has observed", () => {
    const left = new OrSet<"red">("a")

    const right = new OrSet<"red">("b")

    left.add("red")

    right.add("red")

    left.remove("red")

    right.merge(left)

    left.merge(right)

    expect(left.values()).toEqual(["red"])

    expect(right.values()).toEqual(["red"])
  })

  it("keeps concurrently unseen adds alive when they have not been observed removed", () => {
    const left = new OrSet<"red">("a")

    const right = new OrSet<"red">("b")

    left.add("red")

    right.add("red")

    left.merge(right)

    expect(left.values()).toEqual(["red"])
  })

  it("restores the operation counter without sharing serialized tags", () => {
    const original = new OrSet<"red">("a")

    original.add("red")

    const restored = OrSet.fromJSON("a", original.toJSON())

    const tag = restored.add("red")

    expect(tag.counter).toBe(2)

    expect(restored.toJSON()).not.toBe(original.toJSON())
  })
})

describe("DeltaOrSetContract formal state S_i = (V_i, A_i, R_i)", () => {
  it("enforces add-wins concurrency, minimal delta emission, and bottom delta on absent remove", () => {
    const engine = createDeltaOrSetEngine<"espresso" | "tea">()
    let sA = createDeltaOrSetState<"espresso" | "tea">("a", ["a", "b"])
    let sB = createDeltaOrSetState<"espresso" | "tea">("b", ["a", "b"])

    // Removing an absent element yields bottom delta without advancing v_i
    const noopRemove = engine.remove("a", sA, "espresso")
    expect(noopRemove.isBottomDelta).toBe(true)
    expect(noopRemove.nextState).toBe(sA)
    expect(noopRemove.delta.A).toEqual({})
    expect(noopRemove.delta.R).toEqual({})

    // Initial add observed by both replicas
    const add1 = engine.add("a", sA, "espresso")
    sA = add1.nextState
    expect(add1.isBottomDelta).toBe(false)
    expect(add1.delta.A).toEqual({
      espresso: [{ replicaId: "a", counter: 1 }],
    })
    expect(add1.delta.V.observedVectors).toEqual({})

    const mB1 = engine.merge_delta("b", sB, "a", add1.delta)
    expect(mB1.accepted).toBe(true)
    sB = mB1.nextState

    // Concurrent remove on A and re-add on B -> add-wins
    const remA = engine.remove("a", sA, "espresso")
    sA = remA.nextState
    expect(engine.lookup(sA)).toEqual([])

    const reAddB = engine.add("b", sB, "espresso")
    sB = reAddB.nextState

    const mA2 = engine.merge_delta("a", sA, "b", reAddB.delta)
    const mB2 = engine.merge_delta("b", sB, "a", remA.delta)
    expect(mA2.accepted).toBe(true)
    expect(mB2.accepted).toBe(true)
    sA = mA2.nextState
    sB = mB2.nextState

    expect(engine.lookup(sA)).toEqual(["espresso"])
    expect(engine.lookup(sB)).toEqual(["espresso"])
    assertDeltaOrSetInvariants("a", sA)
    assertDeltaOrSetInvariants("b", sB)
  })

  it("is idempotent and resolves concurrent removals of the same add-dot via max_<= tie-break (Eq. 3.4)", () => {
    let sA = createDeltaOrSetState("a", ["a", "b"])
    let sB = createDeltaOrSetState("b", ["a", "b"])

    const addA = deltaOrSet.add("a", sA, "sugar")
    sA = addA.nextState
    sB = deltaOrSet.mergeDelta("b", sB, "a", addA.delta).nextState

    // Both replicas concurrently remove the exact same add-dot (a, 1):
    // A allocates remove-dot (a, 2); B allocates remove-dot (b, 1).
    // Under Eq. 3.4, (b, 1) <= (a, 2) because counter 1 < counter 2, so (a, 2) wins.
    const remA = deltaOrSet.remove("a", sA, "sugar")
    const remB = deltaOrSet.remove("b", sB, "sugar")
    sA = remA.nextState
    sB = remB.nextState

    sA = deltaOrSet.mergeDelta("a", sA, "b", remB.delta).nextState
    // Idempotent duplicate delivery
    sA = deltaOrSet.mergeDelta("a", sA, "b", remB.delta).nextState
    sB = deltaOrSet.mergeDelta("b", sB, "a", remA.delta).nextState

    expect(sA.R.sugar).toEqual([
      {
        addDot: { replicaId: "a", counter: 1 },
        removeDot: { replicaId: "a", counter: 2 },
      },
    ])
    expect(sB.R.sugar).toEqual(sA.R.sugar)

    // Same-counter lexicographic tie-break: (a, 1) vs (b, 1) -> (b, 1) wins
    let sX = createDeltaOrSetState("a", ["a", "b", "c"])
    let sY = createDeltaOrSetState("b", ["a", "b", "c"])
    let sZ = createDeltaOrSetState("c", ["a", "b", "c"])
    const addZ = deltaOrSet.add("c", sZ, "milk")
    sZ = addZ.nextState
    sX = deltaOrSet.mergeDelta("a", sX, "c", addZ.delta).nextState
    sY = deltaOrSet.mergeDelta("b", sY, "c", addZ.delta).nextState

    const remX = deltaOrSet.remove("a", sX, "milk") // (a, 1)
    const remY = deltaOrSet.remove("b", sY, "milk") // (b, 1)
    sX = deltaOrSet.mergeDelta("a", remX.nextState, "b", remY.delta).nextState
    sY = deltaOrSet.mergeDelta("b", remY.nextState, "a", remX.delta).nextState

    expect(sX.R.milk).toEqual([
      {
        addDot: { replicaId: "c", counter: 1 },
        removeDot: { replicaId: "b", counter: 1 },
      },
    ])
    expect(sY.R.milk).toEqual(sX.R.milk)
  })

  it("collects tombstones only after causal stability across M_i, rejects pre-GC deltas, and preserves older live elements", () => {
    const members = ["a", "b", "c"] as const
    let sA = createDeltaOrSetState("a", members)
    let sB = createDeltaOrSetState("b", members)
    let sC = createDeltaOrSetState("c", members)

    // 1. Add 'older-live' at (a, 1) and 'ephemeral' at (a, 2)
    const addLive = deltaOrSet.add("a", sA, "older-live")
    sA = addLive.nextState
    const addEph = deltaOrSet.add("a", sA, "ephemeral")
    sA = addEph.nextState

    const initialGroup = joinDeltas(addLive.delta, addEph.delta)
    sB = deltaOrSet.mergeDelta("b", sB, "a", initialGroup).nextState
    sC = deltaOrSet.mergeDelta("c", sC, "a", initialGroup).nextState

    // Capture a delayed pre-GC delta from B adding 'ephemeral' witness (state before remove)
    const stalePreGcPayloadFromB: DeltaOrSetState = {
      V: { ...sB.V, observedVectors: {} },
      A: sB.A,
      R: sB.R,
    }

    // 2. Replica C removes 'ephemeral' at (c, 1) (distinct remove origin r_d != r_a)
    const remC = deltaOrSet.remove("c", sC, "ephemeral")
    sC = remC.nextState

    // Propagate remove to A only (B has not acknowledged (c, 1) yet)
    sA = deltaOrSet.mergeDelta("a", sA, "c", remC.delta).nextState

    const prematureGc = deltaOrSet.collect_garbage("a", sA)
    expect(prematureGc.tombstonesPurged).toBe(0)
    sA = prematureGc.nextState

    // Now B receives (c, 1) and all members exchange causal knowledge
    sB = deltaOrSet.mergeDelta("b", sB, "c", remC.delta).nextState
    const ackA = { V: { ...sA.V, observedVectors: {} }, A: {}, R: {} }
    const ackB = { V: { ...sB.V, observedVectors: {} }, A: {}, R: {} }
    sA = deltaOrSet.mergeDelta("a", sA, "b", ackB).nextState
    sC = deltaOrSet.mergeDelta("c", sC, "a", ackA).nextState
    sC = deltaOrSet.mergeDelta("c", sC, "b", ackB).nextState

    // 3. Causal stability reached: collect_garbage purges 'ephemeral' while keeping 'older-live'
    const gcA = deltaOrSet.collect_garbage("a", sA)
    expect(gcA.tombstonesPurged).toBe(1)
    expect(gcA.addDotsPurged).toBe(1)
    expect(gcA.updatedCollectedFrontier).toEqual({ c: 1 })
    sA = gcA.nextState

    expect(sA.R.ephemeral).toBeUndefined()
    expect(sA.A.ephemeral).toBeUndefined()
    expect(deltaOrSet.lookup(sA)).toEqual(["older-live"])
    assertDeltaOrSetInvariants("a", sA)

    // 4. Delayed pre-GC payload from B lacks v_delta(c) >= 1 and is rejected
    const staleAttempt = deltaOrSet.merge_delta(
      "a",
      sA,
      "b",
      stalePreGcPayloadFromB,
    )
    expect(staleAttempt.accepted).toBe(false)
    if (!staleAttempt.accepted) {
      expect(staleAttempt.reason).toBe("behind_collected_frontier")
    }
    expect(deltaOrSet.lookup(staleAttempt.nextState)).toEqual(["older-live"])

    // 5. Even when A removes a second item at (a, 4) advancing F(a) = 4, 'older-live' (a, 1) survives state sync
    const addTmp = deltaOrSet.add("a", sA, "tmp") // (a, 3)
    sA = addTmp.nextState
    const remTmp = deltaOrSet.remove("a", sA, "tmp") // (a, 4)
    sA = remTmp.nextState
    const tmpGroup = joinDeltas(addTmp.delta, remTmp.delta)
    sB = deltaOrSet.mergeDelta("b", sB, "a", tmpGroup).nextState
    sC = deltaOrSet.mergeDelta("c", sC, "a", tmpGroup).nextState
    sA = deltaOrSet.mergeDelta(
      "a",
      sA,
      "b",
      { V: { ...sB.V, observedVectors: {} }, A: {}, R: {} },
    ).nextState
    sA = deltaOrSet.mergeDelta(
      "a",
      sA,
      "c",
      { V: { ...sC.V, observedVectors: {} }, A: {}, R: {} },
    ).nextState

    const gcA2 = deltaOrSet.collectGarbage("a", sA)
    expect(gcA2.tombstonesPurged).toBe(1)
    expect(gcA2.updatedCollectedFrontier).toEqual({ a: 4, c: 1 })
    sA = gcA2.nextState
    expect(deltaOrSet.lookup(sA)).toEqual(["older-live"])

    // Syncing A's post-GC state to a peer preserves 'older-live' with dot (a, 1) despite F(a) = 4
    let peerJoin = createDeltaOrSetState("b", members)
    const fullSync = deltaOrSet.mergeDelta("b", peerJoin, "a", {
      V: { ...sA.V, observedVectors: {} },
      A: sA.A,
      R: sA.R,
    })
    expect(fullSync.accepted).toBe(true)
    peerJoin = fullSync.nextState
    expect(deltaOrSet.lookup(peerJoin)).toEqual(["older-live"])
  })

  it("unblocks stalled garbage collection via epoch_evict and fences evicted or stale-epoch senders", () => {
    const members = ["a", "b", "c"] as const
    let sA = createDeltaOrSetState("a", members)
    let sB = createDeltaOrSetState("b", members)
    let sC = createDeltaOrSetState("c", members)

    // Self-eviction and unknown-member eviction are rejected as bottom deltas
    expect(deltaOrSet.epoch_evict("a", sA, "a").evicted).toBe(false)
    expect(deltaOrSet.epoch_evict("a", sA, "ghost").isBottomDelta).toBe(true)

    const addA = deltaOrSet.add("a", sA, "promo-item")
    sA = addA.nextState
    sB = deltaOrSet.mergeDelta("b", sB, "a", addA.delta).nextState
    sC = deltaOrSet.mergeDelta("c", sC, "a", addA.delta).nextState

    // Replica C permanently disconnects after generating an offline delta at epoch 0
    const offlineCAdd = deltaOrSet.add("c", sC, "zombie-item")
    sC = offlineCAdd.nextState

    // Surviving replicas A and B remove 'promo-item', but GC is blocked by offline C
    const remA = deltaOrSet.remove("a", sA, "promo-item")
    sA = remA.nextState
    sB = deltaOrSet.mergeDelta("b", sB, "a", remA.delta).nextState
    sA = deltaOrSet.mergeDelta(
      "a",
      sA,
      "b",
      { V: { ...sB.V, observedVectors: {} }, A: {}, R: {} },
    ).nextState

    expect(deltaOrSet.collectGarbage("a", sA).tombstonesPurged).toBe(0)

    // A evicts crashed C -> epoch advances to 1, row O_A[c] is dropped, GC immediately reclaims tombstone
    const evictOut = deltaOrSet.epoch_evict("a", sA, "c")
    expect(evictOut.evicted).toBe(true)
    expect(evictOut.isBottomDelta).toBe(false)
    sA = evictOut.nextState
    expect(sA.V.epoch).toBe(1)
    expect(sA.V.activeMembers).toEqual(["a", "b"])
    expect(sA.V.evictedMembers).toEqual(["c"])
    expect(sA.V.observedVectors.c).toBeUndefined()
    assertDeltaOrSetInvariants("a", sA)

    // B adopts epoch 1 via epochDelta
    const adoptB = deltaOrSet.mergeDelta("b", sB, "a", evictOut.epochDelta)
    expect(adoptB.accepted).toBe(true)
    sB = adoptB.nextState
    expect(sB.V.epoch).toBe(1)
    expect(sB.V.evictedMembers).toEqual(["c"])

    const unblockedGcA = deltaOrSet.collectGarbage("a", sA)
    expect(unblockedGcA.tombstonesPurged).toBe(1)
    expect(unblockedGcA.addDotsPurged).toBe(1)
    sA = unblockedGcA.nextState
    expect(deltaOrSet.lookup(sA)).toEqual([])

    // Late packet from evicted C is fenced with 'evicted_sender'
    const lateFromC = deltaOrSet.mergeDelta("a", sA, "c", offlineCAdd.delta)
    expect(lateFromC.accepted).toBe(false)
    if (!lateFromC.accepted) {
      expect(lateFromC.reason).toBe("evicted_sender")
    }

    // Packet from active B tagged with outdated epoch 0 is fenced with 'stale_epoch'
    const staleEpochDeltaFromB: DeltaOrSetState = {
      ...evictOut.epochDelta,
      V: { ...evictOut.epochDelta.V, epoch: 0 },
    }
    const staleEpochAttempt = deltaOrSet.mergeDelta(
      "a",
      sA,
      "b",
      staleEpochDeltaFromB,
    )
    expect(staleEpochAttempt.accepted).toBe(false)
    if (!staleEpochAttempt.accepted) {
      expect(staleEpochAttempt.reason).toBe("stale_epoch")
    }
  })

  it("converges identically to an uncollected ground-truth reference across 200 randomized partition/GC seeds", () => {
    const members = ["a", "b", "c"] as const
    const catalog = ["bread", "coffee", "dates"] as const

    for (let seed = 1; seed <= 200; seed += 1) {
      let rng = seed >>> 0
      const nextRand = (): number => {
        rng = (1664525 * rng + 1013904223) >>> 0
        return rng / 0x100000000
      }

      const gcStates: Record<string, DeltaOrSetState> = {
        a: createDeltaOrSetState("a", members),
        b: createDeltaOrSetState("b", members),
        c: createDeltaOrSetState("c", members),
      }
      const refStates: Record<string, DeltaOrSetState> = {
        a: createDeltaOrSetState("a", members),
        b: createDeltaOrSetState("b", members),
        c: createDeltaOrSetState("c", members),
      }
      const delayedPackets: Array<{
        sender: string
        gcDelta: DeltaOrSetState
        refDelta: DeltaOrSetState
      }> = []
      let partitioned: string | null = null

      const exportSnapshotDelta = (s: DeltaOrSetState): DeltaOrSetState => ({
        V: { ...s.V, observedVectors: {} },
        A: s.A,
        R: s.R,
      })

      for (let step = 0; step < 28; step += 1) {
        const actor = members[Math.floor(nextRand() * members.length)]
        const item = catalog[Math.floor(nextRand() * catalog.length)]
        const roll = nextRand()

        if (roll < 0.28) {
          gcStates[actor] = deltaOrSet.add(actor, gcStates[actor], item).nextState
          refStates[actor] = deltaOrSet.add(actor, refStates[actor], item).nextState
        } else if (roll < 0.5) {
          gcStates[actor] = deltaOrSet.remove(actor, gcStates[actor], item).nextState
          refStates[actor] = deltaOrSet.remove(actor, refStates[actor], item).nextState
        } else if (roll < 0.6) {
          delayedPackets.push({
            sender: actor,
            gcDelta: exportSnapshotDelta(gcStates[actor]),
            refDelta: exportSnapshotDelta(refStates[actor]),
          })
        } else if (roll < 0.7) {
          partitioned = partitioned === null ? actor : null
        } else if (roll < 0.88) {
          const target =
            members[
              (members.indexOf(actor) +
                1 +
                Math.floor(nextRand() * (members.length - 1))) %
                members.length
            ]
          if (actor !== partitioned && target !== partitioned) {
            gcStates[target] = deltaOrSet.mergeDelta(
              target,
              gcStates[target],
              actor,
              exportSnapshotDelta(gcStates[actor]),
            ).nextState
            refStates[target] = deltaOrSet.mergeDelta(
              target,
              refStates[target],
              actor,
              exportSnapshotDelta(refStates[actor]),
            ).nextState
          }
        } else if (roll < 0.95) {
          gcStates[actor] = deltaOrSet.collectGarbage(
            actor,
            gcStates[actor],
          ).nextState
        } else if (delayedPackets.length > 0) {
          const pkt =
            delayedPackets[Math.floor(nextRand() * delayedPackets.length)]
          if (pkt.sender !== actor) {
            gcStates[actor] = deltaOrSet.mergeDelta(
              actor,
              gcStates[actor],
              pkt.sender,
              pkt.gcDelta,
            ).nextState
            refStates[actor] = deltaOrSet.mergeDelta(
              actor,
              refStates[actor],
              pkt.sender,
              pkt.refDelta,
            ).nextState
          }
        }

        assertDeltaOrSetInvariants(actor, gcStates[actor])
      }

      // Heal partition: 2 full anti-entropy rounds, run GC, replay stale packets, final round
      for (let round = 0; round < 2; round += 1) {
        for (const sender of members) {
          for (const receiver of members) {
            if (sender !== receiver) {
              gcStates[receiver] = deltaOrSet.mergeDelta(
                receiver,
                gcStates[receiver],
                sender,
                exportSnapshotDelta(gcStates[sender]),
              ).nextState
              refStates[receiver] = deltaOrSet.mergeDelta(
                receiver,
                refStates[receiver],
                sender,
                exportSnapshotDelta(refStates[sender]),
              ).nextState
            }
          }
        }
      }

      for (const id of members) {
        gcStates[id] = deltaOrSet.collectGarbage(id, gcStates[id]).nextState
        assertDeltaOrSetInvariants(id, gcStates[id])
      }

      for (const pkt of delayedPackets) {
        for (const receiver of members) {
          if (pkt.sender !== receiver) {
            gcStates[receiver] = deltaOrSet.mergeDelta(
              receiver,
              gcStates[receiver],
              pkt.sender,
              pkt.gcDelta,
            ).nextState
            refStates[receiver] = deltaOrSet.mergeDelta(
              receiver,
              refStates[receiver],
              pkt.sender,
              pkt.refDelta,
            ).nextState
          }
        }
      }

      for (const sender of members) {
        for (const receiver of members) {
          if (sender !== receiver) {
            gcStates[receiver] = deltaOrSet.mergeDelta(
              receiver,
              gcStates[receiver],
              sender,
              exportSnapshotDelta(gcStates[sender]),
            ).nextState
          }
        }
      }

      const expected = deltaOrSet.lookup(refStates.a)
      for (const id of members) {
        expect(deltaOrSet.lookup(gcStates[id])).toEqual(expected)
        assertDeltaOrSetInvariants(id, gcStates[id])
      }
    }
  })
})
