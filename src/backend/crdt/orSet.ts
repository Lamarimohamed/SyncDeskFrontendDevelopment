export interface Tag {
  replicaId: string

  counter: number
}

export interface RemoveEvent {
  replicaId: string

  counter: number
}

export interface RemovedTag extends Tag {
  // Remove event that tombstoned this tag. Absent on legacy tombstones, which
  // are therefore never garbage-collectable.
  removedBy?: RemoveEvent
}

export interface OrSetState<T extends string> {
  adds: Record<string, Tag[]>

  removes: Record<string, RemovedTag[]>

  // Knowledge vector of remove events: event origin -> highest observed event
  // counter. Max-merged on every merge.
  removeVector?: Record<string, number>

  // Per-source observation matrix: for every replica whose state was directly
  // merged, the knowledge vector observed from it. This is the evidence used
  // for causal-stability decisions; an absent source blocks collection.
  observedRemoveVectors?: Record<string, Record<string, number>>

  // Highest add-tag counter ever issued locally. GC removes tags from the
  // serialized state, so this watermark prevents a restored replica from
  // reissuing a tag identity that other replicas still remember.
  addCounterWatermark?: number

  // Highest remove-event counter per origin for which tombstones have been
  // garbage-collected. Any incoming snapshot whose removeVector is strictly
  // behind this frontier is a stale pre-GC snapshot and is rejected in merge()
  // to prevent resurrecting collected elements.
  collectedRemoveFrontier?: Record<string, number>
}

export interface OrSetStats {
  addTagCount: number

  tombstoneCount: number

  removeVectorSize: number

  observedSourceCount: number
}

export interface GarbageCollectionResult {
  tombstonesCollected: number

  tagsCollected: number
}

const tagKey = (tag: Tag): string => `${tag.replicaId}:${tag.counter}`

const isValidRemoveEvent = (event: RemoveEvent): boolean =>
  Boolean(event) &&
  typeof event.replicaId === "string" &&
  event.replicaId.length > 0 &&
  Number.isSafeInteger(event.counter) &&
  event.counter > 0

const compareRemoveEvents = (left: RemoveEvent, right: RemoveEvent): number =>
  left.counter !== right.counter
    ? left.counter - right.counter
    : left.replicaId < right.replicaId
      ? -1
      : left.replicaId > right.replicaId
        ? 1
        : 0

// A tombstone is kept under the greatest covering remove event. Every covering
// event is a genuine remove of the tag, and stability of any one of them implies
// every replica holds a tombstone for the tag, so keeping the greatest is a safe
// deterministic choice that only ever delays collection.
const preferredTombstone = (
  left: RemovedTag,
  right: RemovedTag,
): RemovedTag => {
  if (left.removedBy && right.removedBy)
    return compareRemoveEvents(left.removedBy, right.removedBy) >= 0
      ? left
      : right

  return left.removedBy ? left : right
}

const maxMergeVectors = (
  target: Record<string, number>,
  source: Record<string, number>,
): void => {
  for (const [replicaId, counter] of Object.entries(source))
    target[replicaId] = Math.max(target[replicaId] ?? 0, counter)
}

export class OrSet<T extends string> {
  private readonly replicaId: string

  private nextCounter = 0

  private nextRemoveCounter = 0

  private removeVector: Record<string, number> = {}

  private collectedRemoveFrontier: Record<string, number> = {}

  private observedRemoveVectors: Map<string, Record<string, number>> = new Map()

  private adds: Map<T, Map<string, Tag>> = new Map()

  private removes: Map<T, Map<string, RemovedTag>> = new Map()

  constructor(replicaId: string) {
    if (!replicaId) throw new Error("Replica identity is required")

    this.replicaId = replicaId
  }

  add(value: T): Tag {
    const tag: Tag = { replicaId: this.replicaId, counter: ++this.nextCounter }

    const current = this.adds.get(value) ?? new Map<string, Tag>()

    current.set(tagKey(tag), tag)

    this.adds.set(value, current)

    return tag
  }

  remove(value: T): RemoveEvent | null {
    const current = this.adds.get(value)

    if (!current || current.size === 0) return null

    const event: RemoveEvent = {
      replicaId: this.replicaId,
      counter: ++this.nextRemoveCounter,
    }

    this.removeVector[this.replicaId] = event.counter

    const tombstones = this.removes.get(value) ?? new Map<string, RemovedTag>()

    for (const tag of current.values())
      tombstones.set(tagKey(tag), { ...tag, removedBy: { ...event } })

    this.removes.set(value, tombstones)

    return event
  }

  has(value: T): boolean {
    const current = this.adds.get(value)

    if (!current) return false

    const tombstones = this.removes.get(value) ?? new Map()

    return Array.from(current.values()).some(
      (tag) => !tombstones.has(tagKey(tag)),
    )
  }

  values(): T[] {
    return Array.from(this.adds.keys()).filter((value) => this.has(value))
  }

  /**
   * Merges another replica's state into this OR-Set.
   *
   * Returns `false` (and leaves local state unchanged) when `other` is a stale
   * pre-GC snapshot whose `removeVector` is strictly behind this replica's
   * `collectedRemoveFrontier`. Under static membership and monotonic durable
   * replica state, every live member has already observed every collected
   * remove event, so rejecting stale pre-GC snapshots prevents element
   * resurrection under arbitrary message delay/reordering without losing any
   * post-GC updates.
   */
  merge(other: OrSet<T>): boolean {
    for (const [origin, counter] of Object.entries(this.collectedRemoveFrontier)) {
      if ((other.removeVector[origin] ?? 0) < counter) {
        return false
      }
    }

    for (const [value, tags] of other.adds) {
      const merged = this.adds.get(value) ?? new Map<string, Tag>()

      for (const tag of tags.values()) merged.set(tagKey(tag), tag)

      this.adds.set(value, merged)
    }

    for (const [value, tombstones] of other.removes) {
      const merged = this.removes.get(value) ?? new Map<string, RemovedTag>()

      for (const [key, entry] of tombstones) {
        const existing = merged.get(key)

        merged.set(key, existing ? preferredTombstone(existing, entry) : entry)
      }

      this.removes.set(value, merged)
    }

    maxMergeVectors(this.removeVector, other.removeVector)
    maxMergeVectors(this.collectedRemoveFrontier, other.collectedRemoveFrontier)

    const observed = this.observedRemoveVectors.get(other.replicaId) ?? {}

    maxMergeVectors(observed, other.removeVector)

    this.observedRemoveVectors.set(other.replicaId, observed)

    return true
  }

  // Causal-stability garbage collection. A tombstone entry may be discarded,
  // together with the add tag it covers, once its covering remove event is
  // known to have reached every replica in the membership. Knowledge is
  // evidence-based: the collecting replica must have directly merged a state
  // from every other member in which that member's knowledge vector covered
  // the event. Upon collection, `collectedRemoveFrontier` advances to record
  // the collected remove event so any delayed pre-GC snapshot from the network
  // whose `removeVector` lags behind the frontier is rejected in `merge()`.
  //
  // Membership and delivery assumptions:
  // 1. Static membership: every replica that may produce or deliver state must
  //    appear in `membership`, including offline replicas (whose missing
  //    observation keeps collection blocked). A new replica joining later must
  //    bootstrap from a current member before merging.
  // 2. Monotonic durable replica state: replicas persist their `removeVector`
  //    and `collectedRemoveFrontier` across restarts and never roll back.
  // 3. Delivery model: arbitrary asynchronous network (messages may be
  //    delayed, reordered, duplicated, or dropped); FIFO/causal transport is
  //    NOT required because `collectedRemoveFrontier` guards against delayed
  //    pre-GC snapshots.
  garbageCollect(membership: readonly string[]): GarbageCollectionResult {
    if (!membership.length || !membership.includes(this.replicaId))
      throw new Error(
        "Garbage collection membership must be non-empty and include the local replica",
      )

    const stable = (event: RemoveEvent): boolean =>
      membership.every((member) => {
        if (member === this.replicaId)
          return (this.removeVector[event.replicaId] ?? 0) >= event.counter

        const observed = this.observedRemoveVectors.get(member)

        return (observed?.[event.replicaId] ?? 0) >= event.counter
      })

    let tombstonesCollected = 0

    let tagsCollected = 0

    for (const [value, tombstones] of this.removes) {
      const kept = new Map<string, RemovedTag>()

      for (const [key, entry] of tombstones) {
        const removedBy = entry.removedBy

        if (removedBy && stable(removedBy)) {
          tombstonesCollected += 1
          this.collectedRemoveFrontier[removedBy.replicaId] = Math.max(
            this.collectedRemoveFrontier[removedBy.replicaId] ?? 0,
            removedBy.counter,
          )

          if (this.adds.get(value)?.delete(key)) tagsCollected += 1
        } else {
          kept.set(key, entry)
        }
      }

      if (kept.size) this.removes.set(value, kept)
      else this.removes.delete(value)

      if (this.adds.get(value)?.size === 0) this.adds.delete(value)
    }

    return { tombstonesCollected, tagsCollected }
  }

  stats(): OrSetStats {
    const addTagCount = [...this.adds.values()].reduce(
      (total, tags) => total + tags.size,
      0,
    )

    const tombstoneCount = [...this.removes.values()].reduce(
      (total, tombstones) => total + tombstones.size,
      0,
    )

    return {
      addTagCount,
      tombstoneCount,
      removeVectorSize: Object.keys(this.removeVector).length,
      observedSourceCount: this.observedRemoveVectors.size,
    }
  }

  restore(state: OrSetState<T>): void {
    const restored = OrSet.fromJSON<T>(this.replicaId, state)

    this.adds = restored.adds

    this.removes = restored.removes

    this.removeVector = restored.removeVector

    this.collectedRemoveFrontier = restored.collectedRemoveFrontier

    this.observedRemoveVectors = restored.observedRemoveVectors

    this.nextCounter = restored.nextCounter

    this.nextRemoveCounter = restored.nextRemoveCounter
  }

  toJSON(): OrSetState<T> {
    const mapToArray = <E>(value: Map<string, E>): E[] =>
      Array.from(value.values())

    const adds = Object.fromEntries(
      Array.from(this.adds.entries()).map(([key, tags]) => [
        key,
        mapToArray(tags),
      ]),
    ) as Record<string, Tag[]>

    const removes = Object.fromEntries(
      Array.from(this.removes.entries()).map(([key, tombstones]) => [
        key,
        mapToArray(tombstones),
      ]),
    ) as Record<string, RemovedTag[]>

    return {
      adds,
      removes,
      removeVector: { ...this.removeVector },
      observedRemoveVectors: Object.fromEntries(
        Array.from(this.observedRemoveVectors.entries()).map(
          ([source, vector]) => [source, { ...vector }],
        ),
      ),
      addCounterWatermark: this.nextCounter,
      collectedRemoveFrontier: { ...this.collectedRemoveFrontier },
    }
  }

  static fromJSON<T extends string,>(
    replicaId: string,
    state: OrSetState<T>,
  ): OrSet<T> {
    if (!state || typeof state !== "object" || !state.adds || !state.removes)
      throw new Error("Invalid OR-Set state")

    const set = new OrSet<T>(replicaId)

    const restoreTags = (tags: unknown): Tag => {
      if (
        !tags ||
        typeof tags !== "object" ||
        typeof (tags as Tag).replicaId !== "string" ||
        !(tags as Tag).replicaId ||
        !Number.isSafeInteger((tags as Tag).counter) ||
        (tags as Tag).counter <= 0
      )
        throw new Error("Invalid OR-Set tag")

      return {
        replicaId: (tags as Tag).replicaId,
        counter: (tags as Tag).counter,
      }
    }

    const restoreAdds = (
      source: Record<string, Tag[]>,
    ): Map<T, Map<string, Tag>> =>
      new Map(
        Object.entries(source).map(([key, tags]) => {
          if (!Array.isArray(tags)) throw new Error("Invalid OR-Set tags")

          const restored = tags.map((tag) => {
            const restoredTag = restoreTags(tag)

            return [tagKey(restoredTag), restoredTag] as const
          })

          return [key as T, new Map(restored)]
        }),
      )

    const restoreRemoves = (
      source: Record<string, RemovedTag[]>,
    ): Map<T, Map<string, RemovedTag>> =>
      new Map(
        Object.entries(source).map(([key, entries]) => {
          if (!Array.isArray(entries)) throw new Error("Invalid OR-Set tags")

          const restored = entries.map((entry) => {
            const tag = restoreTags(entry)

            if (entry.removedBy !== undefined) {
              if (!isValidRemoveEvent(entry.removedBy))
                throw new Error("Invalid OR-Set remove event")

              return [
                tagKey(tag),
                {
                  ...tag,
                  removedBy: {
                    replicaId: entry.removedBy.replicaId,
                    counter: entry.removedBy.counter,
                  },
                } satisfies RemovedTag,
              ] as const
            }

            return [tagKey(tag), tag] as const
          })

          return [key as T, new Map(restored)]
        }),
      )

    set.adds = restoreAdds(state.adds)

    set.removes = restoreRemoves(state.removes as Record<string, RemovedTag[]>)

    if (state.removeVector !== undefined) {
      if (
        typeof state.removeVector !== "object" ||
        state.removeVector === null
      )
        throw new Error("Invalid OR-Set remove vector")

      for (const [origin, counter] of Object.entries(state.removeVector)) {
        if (!origin || !Number.isSafeInteger(counter) || counter < 0)
          throw new Error("Invalid OR-Set remove vector entry")

        set.removeVector[origin] = counter
      }
    }

    if (state.collectedRemoveFrontier !== undefined) {
      if (
        typeof state.collectedRemoveFrontier !== "object" ||
        state.collectedRemoveFrontier === null
      )
        throw new Error("Invalid OR-Set collected remove frontier")

      for (const [origin, counter] of Object.entries(
        state.collectedRemoveFrontier,
      )) {
        if (!origin || !Number.isSafeInteger(counter) || counter < 0)
          throw new Error("Invalid OR-Set collected remove frontier entry")

        set.collectedRemoveFrontier[origin] = counter
      }
    }

    if (state.observedRemoveVectors !== undefined) {
      if (
        typeof state.observedRemoveVectors !== "object" ||
        state.observedRemoveVectors === null
      )
        throw new Error("Invalid OR-Set observation matrix")

      for (const [source, vector] of Object.entries(
        state.observedRemoveVectors,
      )) {
        if (!source || !vector || typeof vector !== "object")
          throw new Error("Invalid OR-Set observation matrix entry")

        const observed: Record<string, number> = {}

        for (const [origin, counter] of Object.entries(vector)) {
          if (!origin || !Number.isSafeInteger(counter) || counter < 0)
            throw new Error("Invalid OR-Set observation matrix entry")

          observed[origin] = counter
        }

        set.observedRemoveVectors.set(source, observed)
      }
    }

    const ownCounters = [...set.adds.values(), ...set.removes.values()]
      .flatMap((entries) => [...entries.values()])
      .filter((tag) => tag.replicaId === replicaId)
      .map((tag) => tag.counter)

    const derivedCounter = ownCounters.length ? Math.max(...ownCounters) : 0

    set.nextCounter =
      state.addCounterWatermark !== undefined
        ? Math.max(
            Number.isSafeInteger(state.addCounterWatermark)
              ? state.addCounterWatermark
              : 0,
            derivedCounter,
          )
        : derivedCounter

    set.nextRemoveCounter = set.removeVector[replicaId] ?? 0

    return set
  }
}

/* -------------------------------------------------------------------------- */
/* Formal Delta-State OR-Set Engine (Chapter 3, Sections 3.3–3.4)             */
/* State tuple: S_i = (V_i, A_i, R_i)                                         */
/* V_i = (v_i, O_i, F_i, epsilon_i, M_i, E_i)                                 */
/* -------------------------------------------------------------------------- */

import type {
  ActiveElementMap,
  CausalContext,
  CausalDot,
  CollectedFrontier,
  DeltaMergeResult,
  DeltaMutationOutput,
  DeltaOrSetContract,
  DeltaOrSetState,
  DotKey,
  EpochEvictionOutcome,
  EpochNumber,
  GarbageCollectionOutcome,
  PeerObservationMatrix,
  ReplicaId,
  StableCausalFrontier,
  TombstoneMap,
  TombstonePair,
  VersionVector,
} from "./types"

/** Canonical serialized key `${replicaId}:${counter}` for a causal dot $d \in \mathcal{D}$. */
export const dotKey = (dot: CausalDot): DotKey =>
  `${dot.replicaId}:${dot.counter}`

const isValidReplicaId = (replicaId: ReplicaId): boolean =>
  typeof replicaId === "string" && replicaId.length > 0

const isValidCausalDot = (dot: CausalDot): boolean =>
  Boolean(dot) &&
  isValidReplicaId(dot.replicaId) &&
  Number.isSafeInteger(dot.counter) &&
  dot.counter > 0

/**
 * Total tie-breaking order $\preceq$ on $\mathcal{D}$ (Eq. 3.4):
 * $(r_1, c_1) \preceq (r_2, c_2) \iff (c_1 < c_2) \lor (c_1 = c_2 \land r_1 \le_{\mathrm{lex}} r_2)$.
 */
export const compareCausalDots = (left: CausalDot, right: CausalDot): number =>
  left.counter !== right.counter
    ? left.counter - right.counter
    : left.replicaId < right.replicaId
      ? -1
      : left.replicaId > right.replicaId
        ? 1
        : 0

/** Deterministic maximum $\max_{\preceq}(d_1, d_2)$ for concurrent covering remove-dots. */
export const maxCausalDot = (
  left: CausalDot,
  right: CausalDot,
): CausalDot => (compareCausalDots(left, right) >= 0 ? left : right)

const maxMergeVersionVectors = (
  left: VersionVector,
  right: VersionVector,
): Record<ReplicaId, number> => {
  const merged: Record<ReplicaId, number> = {}
  for (const [origin, counter] of Object.entries(left)) {
    if (counter > 0) merged[origin] = counter
  }
  for (const [origin, counter] of Object.entries(right)) {
    const next = Math.max(merged[origin] ?? 0, counter)
    if (next > 0) merged[origin] = next
  }
  return merged
}

const cloneObservedMatrix = (
  matrix: PeerObservationMatrix,
): Record<ReplicaId, Record<ReplicaId, number>> => {
  const copy: Record<ReplicaId, Record<ReplicaId, number>> = {}
  for (const [member, vector] of Object.entries(matrix)) {
    copy[member] = { ...vector }
  }
  return copy
}

const cloneActiveElementMap = <T extends string>(
  active: ActiveElementMap<T>,
): Record<T, CausalDot[]> => {
  const copy = {} as Record<T, CausalDot[]>
  for (const [element, dots] of Object.entries(active) as Array<
    [T, readonly CausalDot[]]
  >) {
    if (dots.length > 0) {
      copy[element] = dots.map((dot) => ({
        replicaId: dot.replicaId,
        counter: dot.counter,
      }))
    }
  }
  return copy
}

const cloneTombstoneMap = <T extends string>(
  tombstones: TombstoneMap<T>,
): Record<T, TombstonePair[]> => {
  const copy = {} as Record<T, TombstonePair[]>
  for (const [element, pairs] of Object.entries(tombstones) as Array<
    [T, readonly TombstonePair[]]
  >) {
    if (pairs.length > 0) {
      copy[element] = pairs.map((pair) => ({
        addDot: {
          replicaId: pair.addDot.replicaId,
          counter: pair.addDot.counter,
        },
        removeDot: {
          replicaId: pair.removeDot.replicaId,
          counter: pair.removeDot.counter,
        },
      }))
    }
  }
  return copy
}

const mergeDotLists = (
  existing: readonly CausalDot[],
  incoming: readonly CausalDot[],
): CausalDot[] => {
  const byKey = new Map<DotKey, CausalDot>()
  for (const dot of existing) {
    if (!isValidCausalDot(dot)) throw new Error("Invalid causal add-dot")
    byKey.set(dotKey(dot), { replicaId: dot.replicaId, counter: dot.counter })
  }
  for (const dot of incoming) {
    if (!isValidCausalDot(dot)) throw new Error("Invalid causal add-dot")
    byKey.set(dotKey(dot), { replicaId: dot.replicaId, counter: dot.counter })
  }
  return Array.from(byKey.values()).sort(compareCausalDots)
}

const mergeTombstoneLists = (
  existing: readonly TombstonePair[],
  incoming: readonly TombstonePair[],
): TombstonePair[] => {
  const byAddKey = new Map<DotKey, TombstonePair>()
  const upsert = (pair: TombstonePair): void => {
    if (!pair || !isValidCausalDot(pair.addDot) || !isValidCausalDot(pair.removeDot)) {
      throw new Error("Invalid tombstone pair")
    }
    const key = dotKey(pair.addDot)
    const current = byAddKey.get(key)
    const winningRemove = current
      ? maxCausalDot(current.removeDot, pair.removeDot)
      : pair.removeDot
    byAddKey.set(key, {
      addDot: {
        replicaId: pair.addDot.replicaId,
        counter: pair.addDot.counter,
      },
      removeDot: {
        replicaId: winningRemove.replicaId,
        counter: winningRemove.counter,
      },
    })
  }
  for (const pair of existing) upsert(pair)
  for (const pair of incoming) upsert(pair)
  return Array.from(byAddKey.values()).sort((left, right) =>
    compareCausalDots(left.addDot, right.addDot),
  )
}

const assertActiveLocalMember = <T extends string>(
  localReplicaId: ReplicaId,
  state: DeltaOrSetState<T>,
): void => {
  if (!isValidReplicaId(localReplicaId)) {
    throw new Error("Local replica identity is required")
  }
  if (state.V.evictedMembers.includes(localReplicaId)) {
    throw new Error(`Replica '${localReplicaId}' has been evicted in epoch ${state.V.epoch}`)
  }
  if (!state.V.activeMembers.includes(localReplicaId)) {
    throw new Error(
      `Local replica '${localReplicaId}' must belong to active membership M_i`,
    )
  }
}

/**
 * Verifies the structural mathematical invariants of $\mathcal{S}_i = (V_i, A_i, R_i)$:
 * 1. Non-empty active membership ($i \in M_i$ when `localReplicaId` is provided and not evicted).
 * 2. Disjointness $M_i \cap E_i = \emptyset$ and absence of evicted rows in $O_i$.
 * 3. Self-observation $\forall r,\; O_i(i, r) \ge v_i(r)$ for full replica states.
 * 4. Frontier bound $\forall r,\; F_i(r) \le v_i(r)$ when $v_i$ is populated.
 * 5. Unique covering remove-dot per $(x, d_a)$ in $R_i(x)$ (Eq. 3.4).
 */
export const assertDeltaOrSetInvariants = <T extends string = string>(
  localReplicaId: ReplicaId | null,
  state: DeltaOrSetState<T>,
): void => {
  if (!Number.isSafeInteger(state.V.epoch) || state.V.epoch < 0) {
    throw new Error("Epoch must be a non-negative safe integer")
  }
  const activeSet = new Set(state.V.activeMembers)
  const evictedSet = new Set(state.V.evictedMembers)
  for (const member of activeSet) {
    if (evictedSet.has(member)) {
      throw new Error(`Membership invariant violated: '${member}' in both M_i and E_i`)
    }
  }
  for (const evicted of evictedSet) {
    if (evicted in state.V.observedVectors) {
      throw new Error(`Observation matrix retains evicted row '${evicted}'`)
    }
  }
  if (localReplicaId !== null) {
    if (!isValidReplicaId(localReplicaId)) {
      throw new Error("Invalid localReplicaId")
    }
    if (!evictedSet.has(localReplicaId)) {
      if (activeSet.size === 0 || !activeSet.has(localReplicaId)) {
        throw new Error(`Active membership M_i must contain '${localReplicaId}'`)
      }
      const selfObserved = state.V.observedVectors[localReplicaId] ?? {}
      for (const [origin, counter] of Object.entries(state.V.versionVector)) {
        if ((selfObserved[origin] ?? 0) < counter) {
          throw new Error(
            `Self-observation invariant violated for origin '${origin}': O_i(i, r) < v_i(r)`,
          )
        }
      }
    }
  }
  for (const [origin, frontier] of Object.entries(state.V.collectedFrontier)) {
    if (!Number.isSafeInteger(frontier) || frontier < 0) {
      throw new Error(`Invalid collectedFrontier value for '${origin}'`)
    }
    if (
      Object.keys(state.V.versionVector).length > 0 &&
      (state.V.versionVector[origin] ?? 0) < frontier
    ) {
      throw new Error(
        `Frontier bound invariant violated for origin '${origin}': F_i(r) > v_i(r)`,
      )
    }
  }
  for (const dots of Object.values(state.A) as Array<readonly CausalDot[]>) {
    const seen = new Set<DotKey>()
    for (const dot of dots) {
      if (!isValidCausalDot(dot)) throw new Error("Invalid add-dot in A_i")
      const key = dotKey(dot)
      if (seen.has(key)) throw new Error(`Duplicate add-dot '${key}' in A_i`)
      seen.add(key)
    }
  }
  for (const pairs of Object.values(state.R) as Array<readonly TombstonePair[]>) {
    const seenAdds = new Set<DotKey>()
    for (const pair of pairs) {
      if (!isValidCausalDot(pair.addDot) || !isValidCausalDot(pair.removeDot)) {
        throw new Error("Invalid dot in R_i")
      }
      const key = dotKey(pair.addDot)
      if (seenAdds.has(key)) {
        throw new Error(`Eq. 3.4 violated: duplicate covering tombstone for '${key}'`)
      }
      seenAdds.add(key)
    }
  }
}

/**
 * Creates the join-semilattice bottom delta $\bot_\delta$ at a given membership context.
 */
export const createBottomDeltaState = <T extends string = string>(
  context?: Partial<Pick<CausalContext, "versionVector" | "collectedFrontier" | "epoch" | "activeMembers" | "evictedMembers">>,
): DeltaOrSetState<T> => ({
  V: {
    versionVector: context?.versionVector ? { ...context.versionVector } : {},
    observedVectors: {},
    collectedFrontier: context?.collectedFrontier
      ? { ...context.collectedFrontier }
      : {},
    epoch: context?.epoch ?? 0,
    activeMembers: context?.activeMembers ? [...context.activeMembers] : [],
    evictedMembers: context?.evictedMembers ? [...context.evictedMembers] : [],
  },
  A: {} as ActiveElementMap<T>,
  R: {} as TombstoneMap<T>,
})

/**
 * Initializes a fresh replica state $\mathcal{S}_i = (V_i, \emptyset, \emptyset)$
 * satisfying all invariants of Equations (3.1)–(3.4).
 */
export const createDeltaOrSetState = <T extends string = string>(
  localReplicaId: ReplicaId,
  initialMembers?: readonly ReplicaId[],
  epoch: EpochNumber = 0,
): DeltaOrSetState<T> => {
  if (!isValidReplicaId(localReplicaId)) {
    throw new Error("Replica identity is required")
  }
  if (!Number.isSafeInteger(epoch) || epoch < 0) {
    throw new Error("Initial epoch must be a non-negative safe integer")
  }
  const members = Array.from(
    new Set([localReplicaId, ...(initialMembers ?? [])]),
  )
  for (const member of members) {
    if (!isValidReplicaId(member)) {
      throw new Error("All initial member replica IDs must be non-empty strings")
    }
  }
  members.sort()

  return {
    V: {
      versionVector: {},
      observedVectors: { [localReplicaId]: {} },
      collectedFrontier: {},
      epoch,
      activeMembers: members,
      evictedMembers: [],
    },
    A: {} as ActiveElementMap<T>,
    R: {} as TombstoneMap<T>,
  }
}

/**
 * Evaluates the stable causal frontier $\mathit{SF}_i(r) = \min_{m \in M_i} O_i(m, r)$ (Eq. 3.6).
 */
export const computeStableCausalFrontier = (
  localReplicaId: ReplicaId,
  context: CausalContext,
): StableCausalFrontier => {
  if (context.activeMembers.length === 0) return {}

  const selfObserved = context.activeMembers.includes(localReplicaId)
    ? maxMergeVersionVectors(
        context.observedVectors[localReplicaId] ?? {},
        context.versionVector,
      )
    : undefined

  const origins = new Set<ReplicaId>([
    ...Object.keys(context.versionVector),
    ...Object.keys(context.collectedFrontier),
  ])
  for (const vector of Object.values(context.observedVectors)) {
    for (const origin of Object.keys(vector)) origins.add(origin)
  }

  const frontier: Record<ReplicaId, number> = {}
  for (const origin of Array.from(origins).sort()) {
    let minCounter = Number.POSITIVE_INFINITY
    for (const member of context.activeMembers) {
      const row =
        member === localReplicaId && selfObserved
          ? selfObserved
          : context.observedVectors[member]
      const observedCounter = row?.[origin] ?? 0
      if (observedCounter < minCounter) minCounter = observedCounter
    }
    frontier[origin] = Number.isFinite(minCounter) ? minCounter : 0
  }
  return frontier
}

/**
 * Associative, commutative, idempotent delta-group join $\Delta = \delta_1 \sqcup \delta_2$.
 */
export const joinDeltas = <T extends string = string>(
  left: DeltaOrSetState<T>,
  right: DeltaOrSetState<T>,
): DeltaOrSetState<T> => {
  const nextEpoch = Math.max(left.V.epoch, right.V.epoch)
  const evicted = Array.from(
    new Set([...left.V.evictedMembers, ...right.V.evictedMembers]),
  ).sort()
  const evictedSet = new Set(evicted)
  const active = Array.from(
    new Set([...left.V.activeMembers, ...right.V.activeMembers]),
  )
    .filter((member) => !evictedSet.has(member))
    .sort()

  const nextA = cloneActiveElementMap(left.A)
  for (const [element, dots] of Object.entries(right.A) as Array<
    [T, readonly CausalDot[]]
  >) {
    if (dots.length > 0) {
      nextA[element] = mergeDotLists(nextA[element] ?? [], dots)
    }
  }

  const nextR = cloneTombstoneMap(left.R)
  for (const [element, pairs] of Object.entries(right.R) as Array<
    [T, readonly TombstonePair[]]
  >) {
    if (pairs.length > 0) {
      nextR[element] = mergeTombstoneLists(nextR[element] ?? [], pairs)
    }
  }

  return {
    V: {
      versionVector: maxMergeVersionVectors(
        left.V.versionVector,
        right.V.versionVector,
      ),
      observedVectors: {},
      collectedFrontier: maxMergeVersionVectors(
        left.V.collectedFrontier,
        right.V.collectedFrontier,
      ),
      epoch: nextEpoch,
      activeMembers: active,
      evictedMembers: evicted,
    },
    A: nextA,
    R: nextR,
  }
}

const isPureIdentityBottomDelta = <T extends string>(
  delta: DeltaOrSetState<T>,
): boolean =>
  Object.keys(delta.A).length === 0 &&
  Object.keys(delta.R).length === 0 &&
  Object.keys(delta.V.versionVector).length === 0 &&
  Object.keys(delta.V.collectedFrontier).length === 0 &&
  delta.V.activeMembers.length === 0 &&
  delta.V.evictedMembers.length === 0

/**
 * Pure functional engine implementing `DeltaOrSetContract` (Algorithms 3.1–3.4),
 * exposing both TypeScript camelCase methods and snake_case paper aliases.
 */
export class DeltaOrSetEngine<T extends string = string>
  implements DeltaOrSetContract<T>
{
  lookup(state: DeltaOrSetState<T>): readonly T[] {
    const visible: T[] = []
    const elements = (Object.keys(state.A) as T[]).sort()
    for (const element of elements) {
      const addDots = state.A[element] ?? []
      if (addDots.length === 0) continue
      const tombstones = state.R[element] ?? []
      const coveredKeys = new Set<DotKey>(
        tombstones.map((pair) => dotKey(pair.addDot)),
      )
      if (addDots.some((dot) => !coveredKeys.has(dotKey(dot)))) {
        visible.push(element)
      }
    }
    return visible
  }

  add(
    localReplicaId: ReplicaId,
    state: DeltaOrSetState<T>,
    element: T,
  ): DeltaMutationOutput<T> {
    assertActiveLocalMember(localReplicaId, state)
    if (typeof element !== "string") {
      throw new Error("Element must be a string")
    }

    const nextCounter =
      Math.max(
        state.V.versionVector[localReplicaId] ?? 0,
        state.V.collectedFrontier[localReplicaId] ?? 0,
      ) + 1
    const addDot: CausalDot = {
      replicaId: localReplicaId,
      counter: nextCounter,
    }

    const nextVersionVector: Record<ReplicaId, number> = {
      ...state.V.versionVector,
      [localReplicaId]: nextCounter,
    }
    const nextObserved = cloneObservedMatrix(state.V.observedVectors)
    nextObserved[localReplicaId] = maxMergeVersionVectors(
      nextObserved[localReplicaId] ?? {},
      nextVersionVector,
    )

    const nextA = cloneActiveElementMap(state.A)
    nextA[element] = mergeDotLists(nextA[element] ?? [], [addDot])
    const nextR = cloneTombstoneMap(state.R)

    const nextState: DeltaOrSetState<T> = {
      V: {
        versionVector: nextVersionVector,
        observedVectors: nextObserved,
        collectedFrontier: { ...state.V.collectedFrontier },
        epoch: state.V.epoch,
        activeMembers: [...state.V.activeMembers],
        evictedMembers: [...state.V.evictedMembers],
      },
      A: nextA,
      R: nextR,
    }

    const delta: DeltaOrSetState<T> = {
      V: {
        versionVector: { ...nextVersionVector },
        observedVectors: {},
        collectedFrontier: { ...state.V.collectedFrontier },
        epoch: state.V.epoch,
        activeMembers: [...state.V.activeMembers],
        evictedMembers: [...state.V.evictedMembers],
      },
      A: { [element]: [addDot] } as unknown as ActiveElementMap<T>,
      R: {} as TombstoneMap<T>,
    }

    return {
      nextState,
      delta,
      isBottomDelta: false,
    }
  }

  remove(
    localReplicaId: ReplicaId,
    state: DeltaOrSetState<T>,
    element: T,
  ): DeltaMutationOutput<T> {
    assertActiveLocalMember(localReplicaId, state)
    if (typeof element !== "string") {
      throw new Error("Element must be a string")
    }

    const currentAdds = state.A[element] ?? []
    const currentTombstones = state.R[element] ?? []
    const coveredKeys = new Set<DotKey>(
      currentTombstones.map((pair) => dotKey(pair.addDot)),
    )
    const uncoveredAdds = currentAdds.filter(
      (dot) => !coveredKeys.has(dotKey(dot)),
    )

    if (uncoveredAdds.length === 0) {
      return {
        nextState: state,
        delta: createBottomDeltaState<T>({
          versionVector: state.V.versionVector,
          collectedFrontier: state.V.collectedFrontier,
          epoch: state.V.epoch,
          activeMembers: state.V.activeMembers,
          evictedMembers: state.V.evictedMembers,
        }),
        isBottomDelta: true,
      }
    }

    const nextCounter =
      Math.max(
        state.V.versionVector[localReplicaId] ?? 0,
        state.V.collectedFrontier[localReplicaId] ?? 0,
      ) + 1
    const removeDot: CausalDot = {
      replicaId: localReplicaId,
      counter: nextCounter,
    }

    const generatedPairs: TombstonePair[] = uncoveredAdds.map((addDot) => ({
      addDot: { replicaId: addDot.replicaId, counter: addDot.counter },
      removeDot: { replicaId: removeDot.replicaId, counter: removeDot.counter },
    }))

    const nextVersionVector: Record<ReplicaId, number> = {
      ...state.V.versionVector,
      [localReplicaId]: nextCounter,
    }
    const nextObserved = cloneObservedMatrix(state.V.observedVectors)
    nextObserved[localReplicaId] = maxMergeVersionVectors(
      nextObserved[localReplicaId] ?? {},
      nextVersionVector,
    )

    const nextA = cloneActiveElementMap(state.A)
    const nextR = cloneTombstoneMap(state.R)
    nextR[element] = mergeTombstoneLists(nextR[element] ?? [], generatedPairs)

    const nextState: DeltaOrSetState<T> = {
      V: {
        versionVector: nextVersionVector,
        observedVectors: nextObserved,
        collectedFrontier: { ...state.V.collectedFrontier },
        epoch: state.V.epoch,
        activeMembers: [...state.V.activeMembers],
        evictedMembers: [...state.V.evictedMembers],
      },
      A: nextA,
      R: nextR,
    }

    const delta: DeltaOrSetState<T> = {
      V: {
        versionVector: { ...nextVersionVector },
        observedVectors: {},
        collectedFrontier: { ...state.V.collectedFrontier },
        epoch: state.V.epoch,
        activeMembers: [...state.V.activeMembers],
        evictedMembers: [...state.V.evictedMembers],
      },
      A: {} as ActiveElementMap<T>,
      R: { [element]: generatedPairs } as unknown as TombstoneMap<T>,
    }

    return {
      nextState,
      delta,
      isBottomDelta: false,
    }
  }

  mergeDelta(
    localReplicaId: ReplicaId,
    state: DeltaOrSetState<T>,
    senderReplicaId: ReplicaId,
    delta: DeltaOrSetState<T>,
  ): DeltaMergeResult<T> {
    if (!isValidReplicaId(localReplicaId) || !isValidReplicaId(senderReplicaId)) {
      throw new Error("Local and sender replica identities are required")
    }

    // 1. Fence evicted sender (Algorithm 3.2, Line 3)
    if (state.V.evictedMembers.includes(senderReplicaId)) {
      return {
        accepted: false,
        reason: "evicted_sender",
        nextState: state,
      }
    }

    // 2. Fence outdated epoch (Algorithm 3.2, Line 3)
    if (delta.V.epoch < state.V.epoch) {
      return {
        accepted: false,
        reason: "stale_epoch",
        nextState: state,
      }
    }

    // Algebraic bottom delta identity check
    if (delta.V.epoch === state.V.epoch && isPureIdentityBottomDelta(delta)) {
      return {
        accepted: true,
        nextState: state,
      }
    }

    // 3. Fence pre-GC payload lagging behind collected frontier F_i (Algorithm 3.2, Lines 5–9)
    for (const [origin, frontierCounter] of Object.entries(
      state.V.collectedFrontier,
    )) {
      if (
        frontierCounter > 0 &&
        (delta.V.versionVector[origin] ?? 0) < frontierCounter
      ) {
        return {
          accepted: false,
          reason: "behind_collected_frontier",
          nextState: state,
        }
      }
    }

    // 4. Advance epoch & reconcile membership sets M_i, E_i (Algorithm 3.2, Lines 10–15)
    const nextEpoch = Math.max(state.V.epoch, delta.V.epoch)
    const evictedSet = new Set<ReplicaId>(state.V.evictedMembers)
    const activeSet = new Set<ReplicaId>(state.V.activeMembers)
    const nextObserved = cloneObservedMatrix(state.V.observedVectors)

    if (delta.V.epoch >= state.V.epoch) {
      for (const evicted of delta.V.evictedMembers) {
        if (isValidReplicaId(evicted)) evictedSet.add(evicted)
      }
      for (const member of delta.V.activeMembers) {
        if (isValidReplicaId(member)) activeSet.add(member)
      }
      for (const evicted of evictedSet) {
        activeSet.delete(evicted)
        delete nextObserved[evicted]
      }
    }

    // 5. Join active add-dot map A_i (Algorithm 3.2, Lines 16–18)
    const nextA = cloneActiveElementMap(state.A)
    for (const [element, incomingDots] of Object.entries(delta.A) as Array<
      [T, readonly CausalDot[]]
    >) {
      if (incomingDots.length > 0) {
        nextA[element] = mergeDotLists(nextA[element] ?? [], incomingDots)
      }
    }

    // 6. Join covering tombstone map R_i with deterministic max_<= tie-break (Algorithm 3.2, Lines 19–27)
    const nextR = cloneTombstoneMap(state.R)
    for (const [element, incomingPairs] of Object.entries(delta.R) as Array<
      [T, readonly TombstonePair[]]
    >) {
      if (incomingPairs.length > 0) {
        nextR[element] = mergeTombstoneLists(nextR[element] ?? [], incomingPairs)
      }
    }

    // 7. Advance causal vectors, collected frontier, and peer observation matrix (Lines 28–34)
    const nextCollectedFrontier = maxMergeVersionVectors(
      state.V.collectedFrontier,
      delta.V.collectedFrontier,
    )
    const nextVersionVector = maxMergeVersionVectors(
      maxMergeVersionVectors(state.V.versionVector, delta.V.versionVector),
      nextCollectedFrontier,
    )

    if (activeSet.has(senderReplicaId)) {
      nextObserved[senderReplicaId] = maxMergeVersionVectors(
        nextObserved[senderReplicaId] ?? {},
        delta.V.versionVector,
      )
    }

    if (activeSet.has(localReplicaId)) {
      nextObserved[localReplicaId] = maxMergeVersionVectors(
        nextObserved[localReplicaId] ?? {},
        nextVersionVector,
      )
    }

    const nextState: DeltaOrSetState<T> = {
      V: {
        versionVector: nextVersionVector,
        observedVectors: nextObserved,
        collectedFrontier: nextCollectedFrontier,
        epoch: nextEpoch,
        activeMembers: Array.from(activeSet).sort(),
        evictedMembers: Array.from(evictedSet).sort(),
      },
      A: nextA,
      R: nextR,
    }

    return {
      accepted: true,
      nextState,
    }
  }

  collectGarbage(
    localReplicaId: ReplicaId,
    state: DeltaOrSetState<T>,
  ): GarbageCollectionOutcome<T> {
    assertActiveLocalMember(localReplicaId, state)

    const nextObserved = cloneObservedMatrix(state.V.observedVectors)
    nextObserved[localReplicaId] = maxMergeVersionVectors(
      nextObserved[localReplicaId] ?? {},
      state.V.versionVector,
    )

    const contextWithFreshSelf: CausalContext = {
      ...state.V,
      observedVectors: nextObserved,
    }
    const evaluatedStableFrontier = computeStableCausalFrontier(
      localReplicaId,
      contextWithFreshSelf,
    )

    const isStableRemove = (removeDot: CausalDot): boolean =>
      state.V.activeMembers.every(
        (member) =>
          (nextObserved[member]?.[removeDot.replicaId] ?? 0) >=
          removeDot.counter,
      )

    let tombstonesPurged = 0
    let addDotsPurged = 0
    const nextCollectedFrontier: Record<ReplicaId, number> = {
      ...state.V.collectedFrontier,
    }
    const nextA = cloneActiveElementMap(state.A)
    const nextR = {} as Record<T, TombstonePair[]>

    for (const [element, pairs] of Object.entries(state.R) as Array<
      [T, readonly TombstonePair[]]
    >) {
      const keptPairs: TombstonePair[] = []
      const purgedAddKeys = new Set<DotKey>()

      for (const pair of pairs) {
        if (isStableRemove(pair.removeDot)) {
          tombstonesPurged += 1
          purgedAddKeys.add(dotKey(pair.addDot))
          nextCollectedFrontier[pair.removeDot.replicaId] = Math.max(
            nextCollectedFrontier[pair.removeDot.replicaId] ?? 0,
            pair.removeDot.counter,
          )
        } else {
          keptPairs.push({
            addDot: { ...pair.addDot },
            removeDot: { ...pair.removeDot },
          })
        }
      }

      if (purgedAddKeys.size > 0 && nextA[element]) {
        const beforeCount = nextA[element].length
        const survivingAdds = nextA[element].filter(
          (dot) => !purgedAddKeys.has(dotKey(dot)),
        )
        addDotsPurged += beforeCount - survivingAdds.length
        if (survivingAdds.length > 0) {
          nextA[element] = survivingAdds
        } else {
          delete nextA[element]
        }
      } else if (nextA[element] && nextA[element].length === 0) {
        delete nextA[element]
      }

      if (keptPairs.length > 0) {
        nextR[element] = keptPairs
      }
    }

    const nextVersionVector = maxMergeVersionVectors(
      state.V.versionVector,
      nextCollectedFrontier,
    )
    nextObserved[localReplicaId] = maxMergeVersionVectors(
      nextObserved[localReplicaId] ?? {},
      nextVersionVector,
    )

    const nextState: DeltaOrSetState<T> = {
      V: {
        versionVector: nextVersionVector,
        observedVectors: nextObserved,
        collectedFrontier: nextCollectedFrontier,
        epoch: state.V.epoch,
        activeMembers: [...state.V.activeMembers],
        evictedMembers: [...state.V.evictedMembers],
      },
      A: nextA,
      R: nextR,
    }

    return {
      nextState,
      tombstonesPurged,
      addDotsPurged,
      evaluatedStableFrontier,
      updatedCollectedFrontier: { ...nextCollectedFrontier },
    }
  }

  epochEvict(
    localReplicaId: ReplicaId,
    state: DeltaOrSetState<T>,
    targetReplicaId: ReplicaId,
  ): EpochEvictionOutcome<T> {
    assertActiveLocalMember(localReplicaId, state)

    if (
      !isValidReplicaId(targetReplicaId) ||
      targetReplicaId === localReplicaId ||
      !state.V.activeMembers.includes(targetReplicaId) ||
      state.V.activeMembers.length <= 1
    ) {
      return {
        evicted: false,
        nextState: state,
        epochDelta: createBottomDeltaState<T>({
          versionVector: state.V.versionVector,
          collectedFrontier: state.V.collectedFrontier,
          epoch: state.V.epoch,
          activeMembers: state.V.activeMembers,
          evictedMembers: state.V.evictedMembers,
        }),
        isBottomDelta: true,
      }
    }

    const nextEpoch = state.V.epoch + 1
    const nextActiveMembers = state.V.activeMembers
      .filter((member) => member !== targetReplicaId)
      .sort()
    const nextEvictedMembers = Array.from(
      new Set([...state.V.evictedMembers, targetReplicaId]),
    ).sort()

    const nextObserved = cloneObservedMatrix(state.V.observedVectors)
    delete nextObserved[targetReplicaId]
    nextObserved[localReplicaId] = maxMergeVersionVectors(
      nextObserved[localReplicaId] ?? {},
      state.V.versionVector,
    )

    const nextState: DeltaOrSetState<T> = {
      V: {
        versionVector: { ...state.V.versionVector },
        observedVectors: nextObserved,
        collectedFrontier: { ...state.V.collectedFrontier },
        epoch: nextEpoch,
        activeMembers: nextActiveMembers,
        evictedMembers: nextEvictedMembers,
      },
      A: cloneActiveElementMap(state.A),
      R: cloneTombstoneMap(state.R),
    }

    const epochDelta: DeltaOrSetState<T> = {
      V: {
        versionVector: { ...state.V.versionVector },
        observedVectors: {},
        collectedFrontier: { ...state.V.collectedFrontier },
        epoch: nextEpoch,
        activeMembers: [...nextActiveMembers],
        evictedMembers: [...nextEvictedMembers],
      },
      A: {} as ActiveElementMap<T>,
      R: {} as TombstoneMap<T>,
    }

    return {
      evicted: true,
      nextState,
      epochDelta,
      isBottomDelta: false,
    }
  }

  /* Paper algorithm snake_case aliases (Algorithms 3.2–3.4) */

  merge_delta(
    localReplicaId: ReplicaId,
    state: DeltaOrSetState<T>,
    senderReplicaId: ReplicaId,
    delta: DeltaOrSetState<T>,
  ): DeltaMergeResult<T> {
    return this.mergeDelta(localReplicaId, state, senderReplicaId, delta)
  }

  collect_garbage(
    localReplicaId: ReplicaId,
    state: DeltaOrSetState<T>,
  ): GarbageCollectionOutcome<T> {
    return this.collectGarbage(localReplicaId, state)
  }

  epoch_evict(
    localReplicaId: ReplicaId,
    state: DeltaOrSetState<T>,
    targetReplicaId: ReplicaId,
  ): EpochEvictionOutcome<T> {
    return this.epochEvict(localReplicaId, state, targetReplicaId)
  }
}

export const createDeltaOrSetEngine = <
  T extends string = string,
>(): DeltaOrSetEngine<T> => new DeltaOrSetEngine<T>()

export const deltaOrSet: DeltaOrSetEngine<string> = new DeltaOrSetEngine<string>()
