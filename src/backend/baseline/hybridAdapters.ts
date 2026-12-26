import type { IncomingMessage, ServerResponse } from "node:http"

import { HybridLogicalClock, type HlcTimestamp } from "../crdt/clock"
import {
  createDeltaOrSetState,
  deltaOrSet,
  joinDeltas,
} from "../crdt/orSet"
import type { DeltaOrSetState, ReplicaId } from "../crdt/types"

export type BaselineEngineKind =
  | "client-server-lww"
  | "delta-orset"
  | "yjs"
  | "automerge"

export interface BaselineWireEnvelope {
  readonly messageId: string
  readonly engine: BaselineEngineKind
  readonly senderReplicaId: string
  readonly encoding: "json" | "binary-base64"
  readonly payload: string
  readonly wireBytes: number
}

export interface BaselineAdapterMetrics {
  readonly engine: BaselineEngineKind
  readonly replicaId: string
  readonly connected: boolean
  readonly visibleCount: number
  readonly tombstoneOrHistoryCount: number
  readonly serializedStateBytes: number
  readonly wireBytesSent: number
  readonly wireBytesReceived: number
  readonly envelopesSent: number
  readonly envelopesReceived: number
  readonly envelopesRejected: number
  readonly bufferedOfflineOperations: number
  readonly conflictsResolved: number
}

export interface BaselineInboundOutcome {
  readonly accepted: boolean
  readonly reason?: string
}

export interface HybridSetBaselineAdapter {
  readonly engine: BaselineEngineKind
  readonly replicaId: string
  add(element: string, nowMs?: number): void
  remove(element: string, nowMs?: number): void
  lookup(): readonly string[]
  setConnected(connected: boolean): void
  isConnected(): boolean
  flushOutbound(): BaselineWireEnvelope | null
  applyInbound(envelope: BaselineWireEnvelope): BaselineInboundOutcome
  collectGarbage?(): number
  metrics(): BaselineAdapterMetrics
}

export class BaselineDependencyUnavailableError extends Error {
  readonly packageName: string

  constructor(packageName: string) {
    super(
      `Optional baseline package '${packageName}' is not installed in node_modules. ` +
        `External CRDT baseline dependencies are gated on Supervisor Decision D9.`,
    )
    this.name = "BaselineDependencyUnavailableError"
    this.packageName = packageName
  }
}

const utf8Bytes = (text: string): number => Buffer.byteLength(text, "utf8")

const toBase64Envelope = (
  engine: BaselineEngineKind,
  senderReplicaId: string,
  sequence: number,
  bytes: Uint8Array,
): BaselineWireEnvelope => ({
  messageId: `${engine}:${senderReplicaId}:${sequence}`,
  engine,
  senderReplicaId,
  encoding: "binary-base64",
  payload: Buffer.from(bytes).toString("base64"),
  wireBytes: bytes.byteLength,
})

const toJsonEnvelope = (
  engine: BaselineEngineKind,
  senderReplicaId: string,
  sequence: number,
  body: unknown,
): BaselineWireEnvelope => {
  const payload = JSON.stringify(body)
  return {
    messageId: `${engine}:${senderReplicaId}:${sequence}`,
    engine,
    senderReplicaId,
    encoding: "json",
    payload,
    wireBytes: utf8Bytes(payload),
  }
}

/* -------------------------------------------------------------------------- */
/* 1. Client-Server LWW-Element-Set Hybrid Adapter                            */
/* -------------------------------------------------------------------------- */

export interface LwwSetMutation {
  readonly operationId: string
  readonly replicaId: string
  readonly kind: "add" | "remove"
  readonly element: string
  readonly timestamp: HlcTimestamp
}

export interface LwwElementRecord {
  readonly addTimestamp: HlcTimestamp | null
  readonly removeTimestamp: HlcTimestamp | null
}

interface LwwWirePayload {
  readonly kind: "client-mutations" | "server-snapshot"
  readonly mutations?: readonly LwwSetMutation[]
  readonly records?: Readonly<Record<string, LwwElementRecord>>
}

const isElementVisibleInLww = (record: LwwElementRecord | undefined): boolean => {
  if (!record || !record.addTimestamp) return false
  if (!record.removeTimestamp) return true
  // Add-biased on exact HLC tie (which cannot occur across distinct nodeIds)
  return (
    HybridLogicalClock.compare(record.addTimestamp, record.removeTimestamp) >= 0
  )
}

export class ClientServerLwwSetAdapter implements HybridSetBaselineAdapter {
  readonly engine: BaselineEngineKind = "client-server-lww"
  readonly replicaId: string

  private readonly role: "client" | "server"
  private readonly clock: HybridLogicalClock
  private readonly records = new Map<string, LwwElementRecord>()
  private readonly seenOperationIds = new Set<string>()
  private pendingMutations: LwwSetMutation[] = []
  private dirtyServerSnapshot = false
  private connected = true
  private sequence = 0
  private opCounter = 0

  private wireBytesSent = 0
  private wireBytesReceived = 0
  private envelopesSent = 0
  private envelopesReceived = 0
  private envelopesRejected = 0
  private conflictsResolved = 0

  constructor(replicaId: string, role: "client" | "server" = "client") {
    if (!replicaId) throw new Error("Replica identity is required")
    this.replicaId = replicaId
    this.role = role
    this.clock = new HybridLogicalClock(replicaId)
  }

  add(element: string, nowMs = Date.now()): void {
    this.applyLocalMutation("add", element, nowMs)
  }

  remove(element: string, nowMs = Date.now()): void {
    this.applyLocalMutation("remove", element, nowMs)
  }

  private applyLocalMutation(
    kind: "add" | "remove",
    element: string,
    nowMs: number,
  ): void {
    const timestamp = this.clock.tick(nowMs)
    const mutation: LwwSetMutation = {
      operationId: `${this.replicaId}:${++this.opCounter}`,
      replicaId: this.replicaId,
      kind,
      element,
      timestamp,
    }
    this.seenOperationIds.add(mutation.operationId)
    this.mergeMutationIntoRecords(mutation)
    if (this.role === "client") {
      this.pendingMutations.push(mutation)
    } else {
      this.dirtyServerSnapshot = true
    }
  }

  private mergeMutationIntoRecords(mutation: LwwSetMutation): void {
    if (mutation.replicaId !== this.replicaId) {
      this.clock.merge(mutation.timestamp)
    }
    const current = this.records.get(mutation.element) ?? {
      addTimestamp: null,
      removeTimestamp: null,
    }

    if (mutation.kind === "add") {
      const wins =
        !current.addTimestamp ||
        HybridLogicalClock.compare(mutation.timestamp, current.addTimestamp) > 0
      if (!wins) this.conflictsResolved += 1
      const nextAdd = wins ? { ...mutation.timestamp } : current.addTimestamp
      if (
        current.removeTimestamp &&
        HybridLogicalClock.compare(mutation.timestamp, current.removeTimestamp) < 0
      ) {
        this.conflictsResolved += 1
      }
      this.records.set(mutation.element, {
        addTimestamp: nextAdd,
        removeTimestamp: current.removeTimestamp,
      })
    } else {
      const wins =
        !current.removeTimestamp ||
        HybridLogicalClock.compare(
          mutation.timestamp,
          current.removeTimestamp,
        ) > 0
      if (!wins) this.conflictsResolved += 1
      const nextRemove = wins
        ? { ...mutation.timestamp }
        : current.removeTimestamp
      if (
        current.addTimestamp &&
        HybridLogicalClock.compare(mutation.timestamp, current.addTimestamp) < 0
      ) {
        this.conflictsResolved += 1
      }
      this.records.set(mutation.element, {
        addTimestamp: current.addTimestamp,
        removeTimestamp: nextRemove,
      })
    }
  }

  lookup(): readonly string[] {
    const visible: string[] = []
    for (const [element, record] of this.records.entries()) {
      if (isElementVisibleInLww(record)) visible.push(element)
    }
    return visible.sort()
  }

  setConnected(connected: boolean): void {
    this.connected = connected
  }

  isConnected(): boolean {
    return this.connected
  }

  flushOutbound(): BaselineWireEnvelope | null {
    if (!this.connected) return null

    if (this.role === "client") {
      if (this.pendingMutations.length === 0) return null
      const batch = this.pendingMutations
      this.pendingMutations = []
      const body: LwwWirePayload = {
        kind: "client-mutations",
        mutations: batch,
      }
      const envelope = toJsonEnvelope(
        this.engine,
        this.replicaId,
        ++this.sequence,
        body,
      )
      this.wireBytesSent += envelope.wireBytes
      this.envelopesSent += 1
      return envelope
    }

    if (!this.dirtyServerSnapshot && this.records.size === 0) return null
    this.dirtyServerSnapshot = false
    const snapshot: Record<string, LwwElementRecord> = {}
    for (const [element, record] of this.records.entries()) {
      snapshot[element] = record
    }
    const body: LwwWirePayload = {
      kind: "server-snapshot",
      records: snapshot,
    }
    const envelope = toJsonEnvelope(
      this.engine,
      this.replicaId,
      ++this.sequence,
      body,
    )
    this.wireBytesSent += envelope.wireBytes
    this.envelopesSent += 1
    return envelope
  }

  /** Exports authoritative server snapshot unconditionally for pull/bootstrap sync. */
  exportServerSnapshot(): BaselineWireEnvelope {
    this.dirtyServerSnapshot = true
    return this.flushOutbound()!
  }

  applyInbound(envelope: BaselineWireEnvelope): BaselineInboundOutcome {
    if (!this.connected) {
      this.envelopesRejected += 1
      return { accepted: false, reason: "replica_disconnected" }
    }
    if (envelope.engine !== this.engine || envelope.encoding !== "json") {
      this.envelopesRejected += 1
      return { accepted: false, reason: "incompatible_envelope" }
    }

    this.wireBytesReceived += envelope.wireBytes
    this.envelopesReceived += 1

    const parsed = JSON.parse(envelope.payload) as LwwWirePayload
    if (parsed.kind === "client-mutations" && Array.isArray(parsed.mutations)) {
      for (const mutation of parsed.mutations) {
        if (this.seenOperationIds.has(mutation.operationId)) continue
        this.seenOperationIds.add(mutation.operationId)
        this.mergeMutationIntoRecords(mutation)
        if (this.role === "server") this.dirtyServerSnapshot = true
      }
      return { accepted: true }
    }

    if (parsed.kind === "server-snapshot" && parsed.records) {
      for (const [element, incoming] of Object.entries(parsed.records)) {
        const local = this.records.get(element) ?? {
          addTimestamp: null,
          removeTimestamp: null,
        }
        const mergedAdd =
          !incoming.addTimestamp
            ? local.addTimestamp
            : !local.addTimestamp ||
                HybridLogicalClock.compare(
                  incoming.addTimestamp,
                  local.addTimestamp,
                ) >= 0
              ? incoming.addTimestamp
              : local.addTimestamp
        const mergedRemove =
          !incoming.removeTimestamp
            ? local.removeTimestamp
            : !local.removeTimestamp ||
                HybridLogicalClock.compare(
                  incoming.removeTimestamp,
                  local.removeTimestamp,
                ) >= 0
              ? incoming.removeTimestamp
              : local.removeTimestamp
        this.records.set(element, {
          addTimestamp: mergedAdd,
          removeTimestamp: mergedRemove,
        })
      }
      return { accepted: true }
    }

    this.envelopesRejected += 1
    return { accepted: false, reason: "malformed_lww_payload" }
  }

  metrics(): BaselineAdapterMetrics {
    let tombstoneCount = 0
    const snapshotObj: Record<string, LwwElementRecord> = {}
    for (const [element, record] of this.records.entries()) {
      snapshotObj[element] = record
      if (!isElementVisibleInLww(record) && record.removeTimestamp !== null) {
        tombstoneCount += 1
      }
    }

    return {
      engine: this.engine,
      replicaId: this.replicaId,
      connected: this.connected,
      visibleCount: this.lookup().length,
      tombstoneOrHistoryCount: tombstoneCount,
      serializedStateBytes: utf8Bytes(JSON.stringify(snapshotObj)),
      wireBytesSent: this.wireBytesSent,
      wireBytesReceived: this.wireBytesReceived,
      envelopesSent: this.envelopesSent,
      envelopesReceived: this.envelopesReceived,
      envelopesRejected: this.envelopesRejected,
      bufferedOfflineOperations: this.pendingMutations.length,
      conflictsResolved: this.conflictsResolved,
    }
  }
}

/* -------------------------------------------------------------------------- */
/* 2. Delta-State OR-Set Hybrid Adapter (Chapter 3 Reference Engine)          */
/* -------------------------------------------------------------------------- */

export class DeltaOrSetHybridAdapter implements HybridSetBaselineAdapter {
  readonly engine: BaselineEngineKind = "delta-orset"
  readonly replicaId: string

  private state: DeltaOrSetState
  private pendingDelta: DeltaOrSetState | null = null
  private bufferedMutationCount = 0
  private connected = true
  private sequence = 0

  private wireBytesSent = 0
  private wireBytesReceived = 0
  private envelopesSent = 0
  private envelopesReceived = 0
  private envelopesRejected = 0

  constructor(replicaId: ReplicaId, initialMembers: readonly ReplicaId[]) {
    this.replicaId = replicaId
    this.state = createDeltaOrSetState(replicaId, initialMembers)
  }

  add(element: string): void {
    const out = deltaOrSet.add(this.replicaId, this.state, element)
    this.state = out.nextState
    this.accumulateDelta(out.delta)
  }

  remove(element: string): void {
    const out = deltaOrSet.remove(this.replicaId, this.state, element)
    this.state = out.nextState
    if (!out.isBottomDelta) {
      this.accumulateDelta(out.delta)
    }
  }

  epochEvict(targetReplicaId: ReplicaId): boolean {
    const out = deltaOrSet.epochEvict(
      this.replicaId,
      this.state,
      targetReplicaId,
    )
    this.state = out.nextState
    if (out.evicted && !out.isBottomDelta) {
      this.accumulateDelta(out.epochDelta)
    }
    return out.evicted
  }

  private accumulateDelta(delta: DeltaOrSetState): void {
    this.pendingDelta = this.pendingDelta
      ? joinDeltas(this.pendingDelta, delta)
      : delta
    this.bufferedMutationCount += 1
  }

  lookup(): readonly string[] {
    return deltaOrSet.lookup(this.state)
  }

  getState(): DeltaOrSetState {
    return this.state
  }

  setConnected(connected: boolean): void {
    this.connected = connected
  }

  isConnected(): boolean {
    return this.connected
  }

  flushOutbound(): BaselineWireEnvelope | null {
    if (!this.connected || !this.pendingDelta) return null
    const outbound: DeltaOrSetState = {
      V: {
        ...this.pendingDelta.V,
        versionVector: { ...this.state.V.versionVector },
        collectedFrontier: { ...this.state.V.collectedFrontier },
        epoch: this.state.V.epoch,
        activeMembers: [...this.state.V.activeMembers],
        evictedMembers: [...this.state.V.evictedMembers],
        observedVectors: {},
      },
      A: this.pendingDelta.A,
      R: this.pendingDelta.R,
    }
    this.pendingDelta = null
    this.bufferedMutationCount = 0
    const envelope = toJsonEnvelope(
      this.engine,
      this.replicaId,
      ++this.sequence,
      outbound,
    )
    this.wireBytesSent += envelope.wireBytes
    this.envelopesSent += 1
    return envelope
  }

  /** Emits a causal acknowledgement / anti-entropy delta carrying current V_i, A_i, R_i. */
  exportAntiEntropyEnvelope(): BaselineWireEnvelope {
    const snapshotDelta: DeltaOrSetState = {
      V: { ...this.state.V, observedVectors: {} },
      A: this.state.A,
      R: this.state.R,
    }
    const envelope = toJsonEnvelope(
      this.engine,
      this.replicaId,
      ++this.sequence,
      snapshotDelta,
    )
    this.wireBytesSent += envelope.wireBytes
    this.envelopesSent += 1
    return envelope
  }

  applyInbound(envelope: BaselineWireEnvelope): BaselineInboundOutcome {
    if (!this.connected) {
      this.envelopesRejected += 1
      return { accepted: false, reason: "replica_disconnected" }
    }
    if (envelope.engine !== this.engine || envelope.encoding !== "json") {
      this.envelopesRejected += 1
      return { accepted: false, reason: "incompatible_envelope" }
    }
    this.wireBytesReceived += envelope.wireBytes
    this.envelopesReceived += 1

    const delta = JSON.parse(envelope.payload) as DeltaOrSetState
    const outcome = deltaOrSet.mergeDelta(
      this.replicaId,
      this.state,
      envelope.senderReplicaId,
      delta,
    )
    this.state = outcome.nextState
    if (!outcome.accepted) {
      this.envelopesRejected += 1
      return { accepted: false, reason: outcome.reason }
    }
    return { accepted: true }
  }

  collectGarbage(): number {
    const outcome = deltaOrSet.collectGarbage(this.replicaId, this.state)
    this.state = outcome.nextState
    return outcome.tombstonesPurged
  }

  metrics(): BaselineAdapterMetrics {
    const tombstoneCount = Object.values(this.state.R).reduce(
      (sum, pairs) => sum + pairs.length,
      0,
    )
    return {
      engine: this.engine,
      replicaId: this.replicaId,
      connected: this.connected,
      visibleCount: this.lookup().length,
      tombstoneOrHistoryCount: tombstoneCount,
      serializedStateBytes: utf8Bytes(JSON.stringify(this.state)),
      wireBytesSent: this.wireBytesSent,
      wireBytesReceived: this.wireBytesReceived,
      envelopesSent: this.envelopesSent,
      envelopesReceived: this.envelopesReceived,
      envelopesRejected: this.envelopesRejected,
      bufferedOfflineOperations: this.bufferedMutationCount,
      conflictsResolved: 0,
    }
  }
}

/* -------------------------------------------------------------------------- */
/* 3. Yjs Dynamic Binary-Update Baseline Adapter (Gated on Decision D9)       */
/* -------------------------------------------------------------------------- */

export interface YjsMapLike {
  set(key: string, value: boolean): void
  delete(key: string): void
  keys(): IterableIterator<string>
}

export interface YjsDocLike {
  readonly gc: boolean
  getMap(name: string): YjsMapLike
}

export interface YjsRuntimeDriver {
  createDoc(): YjsDocLike
  encodeStateAsUpdate(doc: YjsDocLike): Uint8Array
  applyUpdate(doc: YjsDocLike, update: Uint8Array): void
  estimateDeleteSetEntries?(doc: YjsDocLike): number
}

const dynamicImportModule = async (specifier: string): Promise<unknown> => {
  try {
    return await (Function("s", "return import(s)") as (
      s: string,
    ) => Promise<unknown>)(specifier)
  } catch {
    throw new BaselineDependencyUnavailableError(specifier)
  }
}

export class YjsSetBaselineAdapter implements HybridSetBaselineAdapter {
  readonly engine: BaselineEngineKind = "yjs"
  readonly replicaId: string

  private readonly driver: YjsRuntimeDriver
  private readonly doc: YjsDocLike
  private readonly map: YjsMapLike
  private dirty = false
  private bufferedMutationCount = 0
  private connected = true
  private sequence = 0

  private wireBytesSent = 0
  private wireBytesReceived = 0
  private envelopesSent = 0
  private envelopesReceived = 0
  private envelopesRejected = 0

  constructor(replicaId: string, driver: YjsRuntimeDriver) {
    if (!replicaId) throw new Error("Replica identity is required")
    this.replicaId = replicaId
    this.driver = driver
    this.doc = driver.createDoc()
    this.map = this.doc.getMap("catalog")
  }

  static async create(replicaId: string): Promise<YjsSetBaselineAdapter> {
    const mod = (await dynamicImportModule("yjs")) as {
      Doc: new () => YjsDocLike
      encodeStateAsUpdate: (doc: YjsDocLike) => Uint8Array
      applyUpdate: (doc: YjsDocLike, update: Uint8Array) => void
    }
    const driver: YjsRuntimeDriver = {
      createDoc: () => new mod.Doc(),
      encodeStateAsUpdate: (doc) => mod.encodeStateAsUpdate(doc),
      applyUpdate: (doc, update) => mod.applyUpdate(doc, update),
    }
    return new YjsSetBaselineAdapter(replicaId, driver)
  }

  add(element: string): void {
    this.map.set(element, true)
    this.dirty = true
    this.bufferedMutationCount += 1
  }

  remove(element: string): void {
    this.map.delete(element)
    this.dirty = true
    this.bufferedMutationCount += 1
  }

  lookup(): readonly string[] {
    return Array.from(this.map.keys()).sort()
  }

  setConnected(connected: boolean): void {
    this.connected = connected
  }

  isConnected(): boolean {
    return this.connected
  }

  flushOutbound(): BaselineWireEnvelope | null {
    if (!this.connected || !this.dirty) return null
    this.dirty = false
    this.bufferedMutationCount = 0
    const bytes = this.driver.encodeStateAsUpdate(this.doc)
    const envelope = toBase64Envelope(
      this.engine,
      this.replicaId,
      ++this.sequence,
      bytes,
    )
    this.wireBytesSent += envelope.wireBytes
    this.envelopesSent += 1
    return envelope
  }

  applyInbound(envelope: BaselineWireEnvelope): BaselineInboundOutcome {
    if (!this.connected) {
      this.envelopesRejected += 1
      return { accepted: false, reason: "replica_disconnected" }
    }
    if (
      envelope.engine !== this.engine ||
      envelope.encoding !== "binary-base64"
    ) {
      this.envelopesRejected += 1
      return { accepted: false, reason: "incompatible_envelope" }
    }
    this.wireBytesReceived += envelope.wireBytes
    this.envelopesReceived += 1
    const update = new Uint8Array(Buffer.from(envelope.payload, "base64"))
    this.driver.applyUpdate(this.doc, update)
    return { accepted: true }
  }

  metrics(): BaselineAdapterMetrics {
    const encoded = this.driver.encodeStateAsUpdate(this.doc)
    return {
      engine: this.engine,
      replicaId: this.replicaId,
      connected: this.connected,
      visibleCount: this.lookup().length,
      tombstoneOrHistoryCount:
        this.driver.estimateDeleteSetEntries?.(this.doc) ?? 0,
      serializedStateBytes: encoded.byteLength,
      wireBytesSent: this.wireBytesSent,
      wireBytesReceived: this.wireBytesReceived,
      envelopesSent: this.envelopesSent,
      envelopesReceived: this.envelopesReceived,
      envelopesRejected: this.envelopesRejected,
      bufferedOfflineOperations: this.bufferedMutationCount,
      conflictsResolved: 0,
    }
  }
}

/* -------------------------------------------------------------------------- */
/* 4. Automerge Dynamic Columnar Baseline Adapter (Gated on Decision D9)      */
/* -------------------------------------------------------------------------- */

export interface AutomergeSetDocShape {
  elements: Record<string, boolean>
}

export interface AutomergeRuntimeDriver<TDoc = AutomergeSetDocShape> {
  init(): TDoc
  change(doc: TDoc, mutator: (draft: AutomergeSetDocShape) => void): TDoc
  save(doc: TDoc): Uint8Array
  load(bytes: Uint8Array): TDoc
  merge(local: TDoc, remote: TDoc): TDoc
  getElements(doc: TDoc): Readonly<Record<string, boolean>>
  getHistoryLength?(doc: TDoc): number
}

export class AutomergeSetBaselineAdapter implements HybridSetBaselineAdapter {
  readonly engine: BaselineEngineKind = "automerge"
  readonly replicaId: string

  private readonly driver: AutomergeRuntimeDriver
  private doc: AutomergeSetDocShape
  private dirty = false
  private bufferedMutationCount = 0
  private connected = true
  private sequence = 0

  private wireBytesSent = 0
  private wireBytesReceived = 0
  private envelopesSent = 0
  private envelopesReceived = 0
  private envelopesRejected = 0

  constructor(replicaId: string, driver: AutomergeRuntimeDriver) {
    if (!replicaId) throw new Error("Replica identity is required")
    this.replicaId = replicaId
    this.driver = driver
    this.doc = driver.change(driver.init(), (draft) => {
      if (!draft.elements) draft.elements = {}
    })
  }

  static async create(replicaId: string): Promise<AutomergeSetBaselineAdapter> {
    const mod = (await dynamicImportModule("@automerge/automerge")) as {
      from: (initial: AutomergeSetDocShape) => AutomergeSetDocShape
      change: (
        doc: AutomergeSetDocShape,
        fn: (draft: AutomergeSetDocShape) => void,
      ) => AutomergeSetDocShape
      save: (doc: AutomergeSetDocShape) => Uint8Array
      load: (bytes: Uint8Array) => AutomergeSetDocShape
      merge: (
        local: AutomergeSetDocShape,
        remote: AutomergeSetDocShape,
      ) => AutomergeSetDocShape
      getHistory?: (doc: AutomergeSetDocShape) => readonly unknown[]
    }
    const driver: AutomergeRuntimeDriver = {
      init: () => mod.from({ elements: {} }),
      change: (doc, fn) => mod.change(doc, fn),
      save: (doc) => mod.save(doc),
      load: (bytes) => mod.load(bytes),
      merge: (local, remote) => mod.merge(local, remote),
      getElements: (doc) => doc.elements ?? {},
      getHistoryLength: (doc) => mod.getHistory?.(doc).length ?? 0,
    }
    return new AutomergeSetBaselineAdapter(replicaId, driver)
  }

  add(element: string): void {
    this.doc = this.driver.change(this.doc, (draft) => {
      draft.elements[element] = true
    })
    this.dirty = true
    this.bufferedMutationCount += 1
  }

  remove(element: string): void {
    this.doc = this.driver.change(this.doc, (draft) => {
      delete draft.elements[element]
    })
    this.dirty = true
    this.bufferedMutationCount += 1
  }

  lookup(): readonly string[] {
    const elements = this.driver.getElements(this.doc)
    return Object.keys(elements)
      .filter((key) => Boolean(elements[key]))
      .sort()
  }

  setConnected(connected: boolean): void {
    this.connected = connected
  }

  isConnected(): boolean {
    return this.connected
  }

  flushOutbound(): BaselineWireEnvelope | null {
    if (!this.connected || !this.dirty) return null
    this.dirty = false
    this.bufferedMutationCount = 0
    const bytes = this.driver.save(this.doc)
    const envelope = toBase64Envelope(
      this.engine,
      this.replicaId,
      ++this.sequence,
      bytes,
    )
    this.wireBytesSent += envelope.wireBytes
    this.envelopesSent += 1
    return envelope
  }

  applyInbound(envelope: BaselineWireEnvelope): BaselineInboundOutcome {
    if (!this.connected) {
      this.envelopesRejected += 1
      return { accepted: false, reason: "replica_disconnected" }
    }
    if (
      envelope.engine !== this.engine ||
      envelope.encoding !== "binary-base64"
    ) {
      this.envelopesRejected += 1
      return { accepted: false, reason: "incompatible_envelope" }
    }
    this.wireBytesReceived += envelope.wireBytes
    this.envelopesReceived += 1
    const remoteBytes = new Uint8Array(Buffer.from(envelope.payload, "base64"))
    const remoteDoc = this.driver.load(remoteBytes)
    this.doc = this.driver.merge(this.doc, remoteDoc)
    return { accepted: true }
  }

  metrics(): BaselineAdapterMetrics {
    const saved = this.driver.save(this.doc)
    return {
      engine: this.engine,
      replicaId: this.replicaId,
      connected: this.connected,
      visibleCount: this.lookup().length,
      tombstoneOrHistoryCount: this.driver.getHistoryLength?.(this.doc) ?? 0,
      serializedStateBytes: saved.byteLength,
      wireBytesSent: this.wireBytesSent,
      wireBytesReceived: this.wireBytesReceived,
      envelopesSent: this.envelopesSent,
      envelopesReceived: this.envelopesReceived,
      envelopesRejected: this.envelopesRejected,
      bufferedOfflineOperations: this.bufferedMutationCount,
      conflictsResolved: 0,
    }
  }
}

/* -------------------------------------------------------------------------- */
/* 5. Hybrid HTTP & In-Memory Multi-Replica Transport (Docker Testbed Ready)  */
/* -------------------------------------------------------------------------- */

export interface BaselineDependencyAvailability {
  readonly clientServerLww: true
  readonly deltaOrSet: true
  readonly yjs: boolean
  readonly automerge: boolean
}

export const probeBaselineDependencies =
  async (): Promise<BaselineDependencyAvailability> => {
    let yjs = false
    let automerge = false
    try {
      await dynamicImportModule("yjs")
      yjs = true
    } catch {
      yjs = false
    }
    try {
      await dynamicImportModule("@automerge/automerge")
      automerge = true
    } catch {
      automerge = false
    }
    return {
      clientServerLww: true,
      deltaOrSet: true,
      yjs,
      automerge,
    }
  }

export interface HttpBaselineSyncResponse {
  readonly outcome: BaselineInboundOutcome
  readonly replyEnvelope: BaselineWireEnvelope | null
}

/**
 * HTTP client transport for shipping `BaselineWireEnvelope` payloads between
 * Docker multi-replica containers (`http://replica-{a,b,c}:8787/v1/baseline/sync`).
 */
export class HttpHybridBaselineTransport {
  private readonly timeoutMs: number

  constructor(timeoutMs = 5_000) {
    this.timeoutMs = timeoutMs
  }

  async pushEnvelope(
    targetBaseUrl: string,
    envelope: BaselineWireEnvelope,
  ): Promise<HttpBaselineSyncResponse> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    try {
      const url = `${targetBaseUrl.replace(/\/+$/, "")}/v1/baseline/sync`
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(envelope),
        signal: controller.signal,
      })
      if (!response.ok) {
        throw new Error(
          `Baseline HTTP sync failed (${response.status} ${response.statusText})`,
        )
      }
      return (await response.json()) as HttpBaselineSyncResponse
    } finally {
      clearTimeout(timer)
    }
  }

  async fetchMetrics(targetBaseUrl: string): Promise<BaselineAdapterMetrics> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    try {
      const url = `${targetBaseUrl.replace(/\/+$/, "")}/v1/baseline/metrics`
      const response = await fetch(url, {
        method: "GET",
        signal: controller.signal,
      })
      if (!response.ok) {
        throw new Error(
          `Baseline HTTP metrics failed (${response.status} ${response.statusText})`,
        )
      }
      return (await response.json()) as BaselineAdapterMetrics
    } finally {
      clearTimeout(timer)
    }
  }
}

/**
 * Embeddable Node `http` request handler exposing `/v1/baseline/sync` and
 * `/v1/baseline/metrics` for any `HybridSetBaselineAdapter` inside Docker testbed nodes.
 */
export const createBaselineHttpRequestHandler = (
  adapter: HybridSetBaselineAdapter,
  replyExporter?: () => BaselineWireEnvelope | null,
) => {
  return async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const url = req.url ?? "/"
    if (req.method === "GET" && url === "/v1/baseline/metrics") {
      const body = JSON.stringify(adapter.metrics())
      res.writeHead(200, { "content-type": "application/json" })
      res.end(body)
      return true
    }

    if (req.method === "POST" && url === "/v1/baseline/sync") {
      const chunks: Buffer[] = []
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      }
      const raw = Buffer.concat(chunks).toString("utf8")
      const envelope = JSON.parse(raw) as BaselineWireEnvelope
      const outcome = adapter.applyInbound(envelope)
      const replyEnvelope = outcome.accepted
        ? (replyExporter ? replyExporter() : adapter.flushOutbound())
        : null
      const responsePayload: HttpBaselineSyncResponse = {
        outcome,
        replyEnvelope,
      }
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify(responsePayload))
      return true
    }

    return false
  }
}
