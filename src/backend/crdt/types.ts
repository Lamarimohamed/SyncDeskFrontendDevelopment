/**
 * Formal TypeScript contract definitions for the Delta-State Observed-Remove Set
 * with Causal-Stability Garbage Collection and Membership Epoch Eviction.
 *
 * Direct 1:1 mapping to Chapter 3 (Sections 3.3–3.4) of:
 * "Optimizing Offline-First State Synchronization via Delta CRDTs and Causal Stability"
 * (`thesis-overleaf/chapters/03_architecture.tex`).
 */

/** Unique replica identifier $r \in \mathcal{I}$. */
export type ReplicaId = string

/** Monotonically increasing per-replica dot counter $c \in \mathbb{N}^{+}$. */
export type DotCounter = number

/** Monotonically non-decreasing membership epoch $\varepsilon_i \in \mathbb{N}$. */
export type EpochNumber = number

/** Canonical serialized key `${replicaId}:${counter}` for a causal dot $d \in \mathcal{D}$. */
export type DotKey = `${ReplicaId}:${number}`

/**
 * Unique causal dot $d = (r, c) \in \mathcal{D} = \mathcal{I} \times \mathbb{N}^{+}$.
 *
 * Total tie-breaking order $\preceq$ (Eq. 3.4):
 * $(r_1, c_1) \preceq (r_2, c_2) \iff (c_1 < c_2) \lor (c_1 = c_2 \land r_1 \le_{\mathrm{lex}} r_2)$.
 */
export interface CausalDot {
  readonly replicaId: ReplicaId
  readonly counter: DotCounter
}

/**
 * Local causal version vector $v_i : \mathcal{I} \to \mathbb{N}$.
 * Unseen origins default to $0$.
 */
export type VersionVector = Readonly<Record<ReplicaId, number>>

/**
 * Peer acknowledgement matrix $O_i : M_i \times \mathcal{I} \to \mathbb{N}$.
 * Entry `O_i[j][r]` records the highest counter for origin $r$ directly acknowledged
 * by active member $j \in M_i$.
 */
export type PeerObservationMatrix = Readonly<Record<ReplicaId, VersionVector>>

/**
 * Collected causal frontier $F_i : \mathcal{I} \to \mathbb{N}$ ($O(|M_i| + |E_i|)$ space).
 * Entry `F_i[r]` records the highest dot counter for origin $r$ purged by
 * `collect_garbage`. Any incoming delta with $v_\delta(r) < F_i(r)$ is rejected
 * by `merge_delta` to prevent pre-GC element resurrection.
 */
export type CollectedFrontier = Readonly<Record<ReplicaId, number>>

/**
 * Stable causal frontier $\mathit{SF}_i(r) = \min_{m \in M_i} O_i(m, r)$ (Eq. 3.6).
 * A remove-dot $d_r = (r_d, c_d)$ is causally stable iff $c_d \le \mathit{SF}_i(r_d)$.
 */
export type StableCausalFrontier = Readonly<Record<ReplicaId, number>>

/**
 * Causal and membership context $V_i = (v_i, O_i, F_i, \varepsilon_i, M_i, E_i)$ (Eq. 3.2).
 *
 * Invariants:
 * 1. $M_i \neq \emptyset$ and local replica $i \in M_i$ (for full replica state).
 * 2. Disjointness: $M_i \cap E_i = \emptyset$.
 * 3. Self-observation: $\forall r \in \mathcal{I},\; O_i(i, r) \ge v_i(r)$.
 * 4. Frontier bound: $\forall r \in \mathcal{I},\; F_i(r) \le v_i(r)$.
 */
export interface CausalContext {
  /** Local version vector $v_i : \mathcal{I} \to \mathbb{N}$. */
  readonly versionVector: VersionVector
  /** Peer observation matrix $O_i : M_i \times \mathcal{I} \to \mathbb{N}$ (empty on raw outbound $\delta$). */
  readonly observedVectors: PeerObservationMatrix
  /** Collected causal frontier $F_i : \mathcal{I} \to \mathbb{N}$. */
  readonly collectedFrontier: CollectedFrontier
  /** Monotonic membership epoch $\varepsilon_i \in \mathbb{N}$. */
  readonly epoch: EpochNumber
  /** Active membership set $M_i \subset \mathcal{I}$ at epoch $\varepsilon_i$. */
  readonly activeMembers: readonly ReplicaId[]
  /** Durable evicted replica set $E_i \subset \mathcal{I}$ ($M_i \cap E_i = \emptyset$). */
  readonly evictedMembers: readonly ReplicaId[]
}

/**
 * Tombstone pair $(d_a, d_r) \in \mathcal{D} \times \mathcal{D}$ in $R_i(x)$ (Eq. 3.3).
 *
 * Invariant (Eq. 3.4): For a given element $x$ and `addDot` $d_a$, at most one
 * `TombstonePair` exists in $R_i(x)$, retaining $\max_{\preceq}(d_r, d_r')$ under
 * concurrent removals.
 */
export interface TombstonePair {
  /** Covered insertion dot $d_a = (r_a, c_a)$. */
  readonly addDot: CausalDot
  /** Covering removal dot $d_r = (r_d, c_d)$. */
  readonly removeDot: CausalDot
}

/**
 * Active element dot-map $A_i : \mathcal{X} \to \mathcal{P}_{\mathrm{fin}}(\mathcal{D})$ (Eq. 3.3).
 * Maps serialized payload element $x \in \mathcal{X}$ to its active add-dots.
 */
export type ActiveElementMap<T extends string = string> = Readonly<
  Record<T, readonly CausalDot[]>
>

/**
 * Tombstone map $R_i : \mathcal{X} \to \mathcal{P}_{\mathrm{fin}}(\mathcal{D} \times \mathcal{D})$ (Eq. 3.3).
 * Maps serialized payload element $x \in \mathcal{X}$ to its `(addDot, removeDot)` pairs.
 */
export type TombstoneMap<T extends string = string> = Readonly<
  Record<T, readonly TombstonePair[]>
>

/**
 * Complete internal replica state or delta-state $\mathcal{S}_i = (V_i, A_i, R_i)$ (Eq. 3.1).
 *
 * Both full replica states $\mathcal{S}_i$ and delta fragments $\delta = (V_\delta, A_\delta, R_\delta)$
 * inhabit the same join-semilattice $(\mathbb{S}, \sqcup, \bot_\delta)$.
 */
export interface DeltaOrSetState<T extends string = string> {
  /** Causal and membership context $V_i$. */
  readonly V: CausalContext
  /** Active add-dot map $A_i$. */
  readonly A: ActiveElementMap<T>
  /** Covering tombstone map $R_i$. */
  readonly R: TombstoneMap<T>
}

/* -------------------------------------------------------------------------- */
/* Operation Payloads                                                         */
/* -------------------------------------------------------------------------- */

export interface AddOperationPayload<T extends string = string> {
  readonly kind: "orset.add"
  readonly replicaId: ReplicaId
  readonly element: T
}

export interface RemoveOperationPayload<T extends string = string> {
  readonly kind: "orset.remove"
  readonly replicaId: ReplicaId
  readonly element: T
}

export interface EpochEvictOperationPayload {
  readonly kind: "orset.epoch_evict"
  readonly initiatorReplicaId: ReplicaId
  readonly targetReplicaId: ReplicaId
  readonly nextEpoch: EpochNumber
  readonly reason?: string
}

export type DeltaOrSetOperationPayload<T extends string = string> =
  | AddOperationPayload<T>
  | RemoveOperationPayload<T>
  | EpochEvictOperationPayload

/* -------------------------------------------------------------------------- */
/* Delta Generation, Anti-Entropy Transport & Merge Admission                 */
/* -------------------------------------------------------------------------- */

/**
 * Output tuple $(\mathcal{S}_i', \delta)$ emitted by local mutators `add`, `remove`,
 * and `epoch_evict` (Algorithms 3.1 and 3.4).
 *
 * When `isBottomDelta` is `true`, $\delta = \bot_\delta$ (e.g., removing an absent
 * element or evicting a non-member) and requires no network transmission.
 */
export interface DeltaMutationOutput<T extends string = string> {
  readonly nextState: DeltaOrSetState<T>
  readonly delta: DeltaOrSetState<T>
  readonly isBottomDelta: boolean
}

/**
 * Wire envelope for shipping a delta or joined delta-group $\Delta = \bigsqcup_k \delta_k$
 * from sender replica $j$ to receiver replica $i$.
 */
export interface DeltaEnvelope<T extends string = string> {
  readonly messageId: string
  readonly senderReplicaId: ReplicaId
  /** Monotonic delta-interval sequence number at sender $j$. */
  readonly sequenceFrom: number
  readonly sequenceTo: number
  /** Delta-group payload $\delta = (V_\delta, A_\delta, R_\delta)$ with $v_\delta = v_j$. */
  readonly delta: DeltaOrSetState<T>
}

/**
 * Explicit fencing reasons returned when `merge_delta` rejects an incoming delta
 * (Algorithm 3.2, Lines 3–10).
 */
export type DeltaRejectionReason =
  | "evicted_sender"
  | "stale_epoch"
  | "behind_collected_frontier"

/**
 * Result $(\mathcal{S}_i', \mathit{accepted})$ of `merge_delta` (Algorithm 3.2).
 */
export type DeltaMergeResult<T extends string = string> =
  | {
      readonly accepted: true
      readonly nextState: DeltaOrSetState<T>
    }
  | {
      readonly accepted: false
      readonly reason: DeltaRejectionReason
      readonly nextState: DeltaOrSetState<T>
    }

/* -------------------------------------------------------------------------- */
/* Causal-Stability Garbage Collection & Epoch Eviction Contracts             */
/* -------------------------------------------------------------------------- */

/**
 * Result $(\mathcal{S}_i', \mathit{purged})$ of `collect_garbage` (Algorithm 3.3).
 */
export interface GarbageCollectionOutcome<T extends string = string> {
  readonly nextState: DeltaOrSetState<T>
  /** Count of tombstones $(d_a, d_r)$ satisfying $\mathsf{stable}_i(d_r)$ removed from $R_i$. */
  readonly tombstonesPurged: number
  /** Count of covered add-dots $d_a$ simultaneously removed from $A_i$. */
  readonly addDotsPurged: number
  /** Stable causal frontier $\mathit{SF}_i$ evaluated during this compaction cycle. */
  readonly evaluatedStableFrontier: StableCausalFrontier
  /** Updated $O(|M_i| + |E_i|)$ anti-resurrection frontier $F_i$ post-compaction. */
  readonly updatedCollectedFrontier: CollectedFrontier
}

/**
 * Result $(\mathcal{S}_i', \delta_{\mathrm{epoch}})$ of `epoch_evict` (Algorithm 3.4).
 */
export interface EpochEvictionOutcome<T extends string = string> {
  readonly evicted: boolean
  readonly nextState: DeltaOrSetState<T>
  /** Epoch-control delta $\delta_{\mathrm{epoch}} = (V_\delta, \emptyset, \emptyset)$ broadcast to surviving peers. */
  readonly epochDelta: DeltaOrSetState<T>
  readonly isBottomDelta: boolean
}

/**
 * Pure functional contract for the Delta-State OR-Set engine mapping directly to
 * Equations (3.1)–(3.8) and Algorithms 3.1–3.4.
 */
export interface DeltaOrSetContract<T extends string = string> {
  /** Equation (3.5): $\mathsf{lookup}(\mathcal{S}_i)$ — visible elements with uncovered add-dots. */
  lookup(state: DeltaOrSetState<T>): readonly T[]

  /** Algorithm 3.1: $\textsc{add}(\mathcal{S}_i, x) \to (\mathcal{S}_i', \delta)$. */
  add(
    localReplicaId: ReplicaId,
    state: DeltaOrSetState<T>,
    element: T,
  ): DeltaMutationOutput<T>

  /** Algorithm 3.1: $\textsc{remove}(\mathcal{S}_i, x) \to (\mathcal{S}_i', \delta)$. */
  remove(
    localReplicaId: ReplicaId,
    state: DeltaOrSetState<T>,
    element: T,
  ): DeltaMutationOutput<T>

  /** Algorithm 3.2: $\textsc{merge\_delta}(\mathcal{S}_i, j, \delta) \to (\mathcal{S}_i', \mathit{accepted})$. */
  mergeDelta(
    localReplicaId: ReplicaId,
    state: DeltaOrSetState<T>,
    senderReplicaId: ReplicaId,
    delta: DeltaOrSetState<T>,
  ): DeltaMergeResult<T>

  /** Algorithm 3.3: $\textsc{collect\_garbage}(\mathcal{S}_i) \to (\mathcal{S}_i', \mathit{purged})$. */
  collectGarbage(
    localReplicaId: ReplicaId,
    state: DeltaOrSetState<T>,
  ): GarbageCollectionOutcome<T>

  /** Algorithm 3.4: $\textsc{epoch\_evict}(\mathcal{S}_i, k) \to (\mathcal{S}_i', \delta_{\mathrm{epoch}})$. */
  epochEvict(
    localReplicaId: ReplicaId,
    state: DeltaOrSetState<T>,
    targetReplicaId: ReplicaId,
  ): EpochEvictionOutcome<T>
}
