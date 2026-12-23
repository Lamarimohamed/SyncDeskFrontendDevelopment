import { describe, expect, it } from 'vitest'
import { HybridLogicalClock } from './clock'
import { LwwRegister } from './lwwRegister'
import { OrSet } from './orSet'
import { PnCounter } from './pnCounter'
import { EscrowedStock, type StockOperation } from '../../domain/stock'
import {
  validateVersionedRetailOperation,
  type VersionedRetailOperation,
} from '../../domain/retailSync'
import { VersionedRetailRuntime } from '../sync/versionedRetailRuntime'
import type { Product } from '../../domain/types'

/** Deterministic seeded PRNG (Mulberry32) for reproducible property-based tests. */
const createPrng = (seed: number): (() => number) => {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const shuffle = <T>(items: readonly T[], next: () => number): T[] => {
  const copy = [...items]
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(next() * (i + 1))
    ;[copy[i], copy[j]] = [copy[j], copy[i]]
  }
  return copy
}

describe('CRDT algebraic & permutation-invariance properties (seeded)', () => {
  it('verifies LwwRegister idempotence, commutativity, associativity, and UTF-8 tie-breaking', () => {
    const next = createPrng(20261222)
    for (let trial = 0; trial < 50; trial += 1) {
      const a = new LwwRegister<string>('replica-a')
      const b = new LwwRegister<string>('replica-b')
      const c = new LwwRegister<string>('replica-c')

      a.write(`val-a-${trial}`, Math.floor(next() * 1000))
      b.write(`val-b-${trial}`, Math.floor(next() * 1000))
      c.write(`val-c-${trial}`, Math.floor(next() * 1000))

      // Idempotence: merge(a, a) == a
      const idem = LwwRegister.fromJSON('replica-a', a.toJSON())
      idem.merge(a)
      expect(idem.toJSON()).toEqual(a.toJSON())

      // Commutativity: merge(a, b) == merge(b, a)
      const ab = LwwRegister.fromJSON('x', a.toJSON())
      ab.merge(b)
      const ba = LwwRegister.fromJSON('y', b.toJSON())
      ba.merge(a)
      expect(ab.toJSON()).toEqual(ba.toJSON())

      // Associativity: merge(merge(a, b), c) == merge(a, merge(b, c))
      const left = LwwRegister.fromJSON('x', a.toJSON())
      left.merge(b)
      left.merge(c)

      const bc = LwwRegister.fromJSON('y', b.toJSON())
      bc.merge(c)
      const right = LwwRegister.fromJSON('z', a.toJSON())
      right.merge(bc)
      expect(left.toJSON()).toEqual(right.toJSON())
    }

    // UTF-8 bytewise tie-break (uppercase 'B' = 0x42 < lowercase 'a' = 0x61)
    expect(
      HybridLogicalClock.compare(
        { wallClock: 100, logicalCounter: 0, nodeId: 'B' },
        { wallClock: 100, logicalCounter: 0, nodeId: 'a' },
      ),
    ).toBeLessThan(0)

    // Malformed timestamp rejected on deserialization
    expect(() =>
      LwwRegister.fromJSON('replica-a', {
        value: 'bad',
        timestamp: { wallClock: -1, logicalCounter: 0, nodeId: 'replica-a' },
      }),
    ).toThrow()
  })

  it('verifies PnCounter idempotence, commutativity, associativity, and delta validation', () => {
    const next = createPrng(20261223)
    for (let trial = 0; trial < 50; trial += 1) {
      const a = new PnCounter('replica-a')
      const b = new PnCounter('replica-b')
      const c = new PnCounter('replica-c')

      a.increment(Math.floor(next() * 10))
      a.decrement(Math.floor(next() * 5))
      b.increment(Math.floor(next() * 10))
      b.decrement(Math.floor(next() * 5))
      c.increment(Math.floor(next() * 10))
      c.decrement(Math.floor(next() * 5))

      const idem = PnCounter.fromJSON('replica-a', a.toJSON())
      idem.merge(a)
      expect(idem.value()).toBe(a.value())

      const ab = PnCounter.fromJSON('x', a.toJSON())
      ab.merge(b)
      const ba = PnCounter.fromJSON('y', b.toJSON())
      ba.merge(a)
      expect(ab.value()).toBe(ba.value())

      const left = PnCounter.fromJSON('x', a.toJSON())
      left.merge(b)
      left.merge(c)
      const bc = PnCounter.fromJSON('y', b.toJSON())
      bc.merge(c)
      const right = PnCounter.fromJSON('z', a.toJSON())
      right.merge(bc)
      expect(left.value()).toBe(right.value())
    }

    const counter = new PnCounter('replica-a')
    expect(() => counter.increment(-1)).toThrow(/non-negative safe integer/i)
    expect(() => counter.decrement(-2)).toThrow(/non-negative safe integer/i)
    expect(() => counter.increment(1.5)).toThrow(/non-negative safe integer/i)
  })

  it('verifies OrSet idempotence, commutativity, and associativity across seeded operations', () => {
    const next = createPrng(20261224)
    const keys = ['k1', 'k2', 'k3', 'k4']
    for (let trial = 0; trial < 40; trial += 1) {
      const a = new OrSet<string>('replica-a')
      const b = new OrSet<string>('replica-b')
      const c = new OrSet<string>('replica-c')

      for (const replica of [a, b, c]) {
        for (let step = 0; step < 4; step += 1) {
          const key = keys[Math.floor(next() * keys.length)]
          if (next() < 0.65) replica.add(key)
          else replica.remove(key)
        }
      }

      const idem = OrSet.fromJSON('replica-a', a.toJSON())
      idem.merge(a)
      expect(idem.values().sort()).toEqual(a.values().sort())

      const ab = OrSet.fromJSON('x', a.toJSON())
      ab.merge(b)
      const ba = OrSet.fromJSON('y', b.toJSON())
      ba.merge(a)
      expect(ab.values().sort()).toEqual(ba.values().sort())

      const left = OrSet.fromJSON('x', a.toJSON())
      left.merge(b)
      left.merge(c)
      const bc = OrSet.fromJSON('y', b.toJSON())
      bc.merge(c)
      const right = OrSet.fromJSON('z', a.toJSON())
      right.merge(bc)
      expect(left.values().sort()).toEqual(right.values().sort())
    }
  })

  it('verifies EscrowedStock permutation invariance, non-negative invariant, and conflict rejection', () => {
    const next = createPrng(20261225)
    const initial = EscrowedStock.create('replica-a', 3, 'p1:init')
    const [t0, t1, t2] = Object.keys(initial.snapshot().tokens)

    const ops: StockOperation[] = [
      {
        schemaVersion: 2,
        operationId: 'op-1',
        productId: 'p1',
        replicaId: 'replica-a',
        version: { logicalTime: 1, replicaId: 'replica-a', operationId: 'op-1' },
        kind: 'inventory.transfer',
        transferId: 'tr-1',
        fromReplicaId: 'replica-a',
        toReplicaId: 'replica-b',
        tokenIds: [t0, t1],
      },
      {
        schemaVersion: 2,
        operationId: 'op-2',
        productId: 'p1',
        replicaId: 'replica-a',
        version: { logicalTime: 2, replicaId: 'replica-a', operationId: 'op-2' },
        kind: 'inventory.decrement',
        tokenIds: [t2],
      },
      {
        schemaVersion: 2,
        operationId: 'op-3',
        productId: 'p1',
        replicaId: 'replica-b',
        version: { logicalTime: 3, replicaId: 'replica-b', operationId: 'op-3' },
        kind: 'inventory.decrement',
        tokenIds: [t0],
      },
      {
        schemaVersion: 2,
        operationId: 'op-4',
        productId: 'p1',
        replicaId: 'replica-c',
        version: { logicalTime: 4, replicaId: 'replica-c', operationId: 'op-4' },
        kind: 'inventory.restock',
        tokenIds: ['c-tok-1', 'c-tok-2'],
      },
    ]

    const baseline = new EscrowedStock('replica-a', initial.stateSnapshot())
    for (const op of ops) baseline.apply(op)
    expect(baseline.value()).toBe(3) // 3 - 1 - 1 + 2 = 3

    for (let trial = 0; trial < 25; trial += 1) {
      const order = shuffle([...ops, ops[0], ops[2]], next)
      const replica = new EscrowedStock('replica-b', initial.stateSnapshot())
      for (const op of order) replica.apply(op)
      expect(replica.snapshot()).toEqual(baseline.snapshot())
      expect(replica.value()).toBeGreaterThanOrEqual(0)
    }

    // Conflicting transferId payload must return conflict outcome (non-throwing)
    expect(
      baseline.apply({
        schemaVersion: 2,
        operationId: 'op-conflict-transfer',
        productId: 'p1',
        replicaId: 'replica-a',
        version: { logicalTime: 5, replicaId: 'replica-a', operationId: 'op-conflict-transfer' },
        kind: 'inventory.transfer',
        transferId: 'tr-1',
        fromReplicaId: 'replica-a',
        toReplicaId: 'replica-c',
        tokenIds: [t0],
      }),
    ).toMatchObject({ status: 'conflict' })

    // Forged transfer (replicaId !== fromReplicaId) must return rejected outcome (non-throwing)
    expect(
      baseline.apply({
        schemaVersion: 2,
        operationId: 'op-forged-transfer',
        productId: 'p1',
        replicaId: 'replica-c',
        version: { logicalTime: 6, replicaId: 'replica-c', operationId: 'op-forged-transfer' },
        kind: 'inventory.transfer',
        transferId: 'tr-forged',
        fromReplicaId: 'replica-a',
        toReplicaId: 'replica-c',
        tokenIds: [t1],
      }),
    ).toMatchObject({ status: 'rejected' })
  })

  it('verifies VersionedRetailRuntime convergence under arbitrary out-of-order delivery and validates category.delete & stock ops', () => {
    const next = createPrng(20261226)
    const createdProduct: Product = {
      id: 'p-1',
      name: 'Espresso',
      nameAr: 'إسبريسو',
      description: 'Hot coffee',
      descriptionAr: '',
      price: 150,
      categoryId: 'c-1',
      availability: 'available',
      stock: 4,
      lowStockThreshold: 1,
      updatedAt: 1,
    }

    const operations: VersionedRetailOperation[] = [
      {
        schemaVersion: 2,
        operationId: 'op-cat-create',
        replicaId: 'replica-a',
        version: { logicalTime: 1, replicaId: 'replica-a', operationId: 'op-cat-create' },
        kind: 'category.patch',
        categoryId: 'c-1',
        changes: { name: 'Coffee', nameAr: 'قهوة', description: 'Hot drinks' },
      },
      {
        schemaVersion: 2,
        operationId: 'op-cat-temp',
        replicaId: 'replica-b',
        version: { logicalTime: 1, replicaId: 'replica-b', operationId: 'op-cat-temp' },
        kind: 'category.patch',
        categoryId: 'c-temp',
        changes: { name: 'Seasonal', nameAr: 'موسمي', description: 'Unreferenced' },
      },
      {
        schemaVersion: 2,
        operationId: 'op-prod-create',
        replicaId: 'replica-a',
        version: { logicalTime: 2, replicaId: 'replica-a', operationId: 'op-prod-create' },
        kind: 'product.restore',
        productId: 'p-1',
        product: createdProduct,
      },
      {
        schemaVersion: 2,
        operationId: 'op-prod-patch-name',
        replicaId: 'replica-b',
        version: { logicalTime: 3, replicaId: 'replica-b', operationId: 'op-prod-patch-name' },
        kind: 'product.patch',
        productId: 'p-1',
        changes: { name: 'Double Espresso' },
      },
      {
        schemaVersion: 2,
        operationId: 'op-prod-patch-price',
        replicaId: 'replica-c',
        version: { logicalTime: 3, replicaId: 'replica-c', operationId: 'op-prod-patch-price' },
        kind: 'product.patch',
        productId: 'p-1',
        changes: { price: 180 },
      },
      {
        schemaVersion: 2,
        operationId: 'op-stock-restock',
        replicaId: 'replica-a',
        version: { logicalTime: 4, replicaId: 'replica-a', operationId: 'op-stock-restock' },
        kind: 'inventory.restock',
        productId: 'p-1',
        tokenIds: ['p-1:a:0', 'p-1:a:1'],
      },
      {
        schemaVersion: 2,
        operationId: 'op-stock-dec',
        replicaId: 'replica-a',
        version: { logicalTime: 5, replicaId: 'replica-a', operationId: 'op-stock-dec' },
        kind: 'inventory.decrement',
        productId: 'p-1',
        tokenIds: ['p-1:a:0'],
      },
    ]

    const catDeleteOp: VersionedRetailOperation = {
      schemaVersion: 2,
      operationId: 'op-cat-delete',
      replicaId: 'replica-b',
      version: { logicalTime: 6, replicaId: 'replica-b', operationId: 'op-cat-delete' },
      kind: 'category.delete',
      categoryId: 'c-temp',
    }

    // Regression: every operation including category.delete must pass schema validation
    for (const op of [...operations, catDeleteOp]) {
      expect(() => validateVersionedRetailOperation(op)).not.toThrow()
    }

    // Regression: duplicate tokenIds and forged transfer must fail validation
    expect(() =>
      validateVersionedRetailOperation({
        schemaVersion: 2,
        operationId: 'bad-dup-tok',
        replicaId: 'replica-a',
        version: { logicalTime: 9, replicaId: 'replica-a', operationId: 'bad-dup-tok' },
        kind: 'inventory.restock',
        productId: 'p-1',
        tokenIds: ['dup', 'dup'],
      }),
    ).toThrow()

    expect(() =>
      validateVersionedRetailOperation({
        schemaVersion: 2,
        operationId: 'bad-forge',
        replicaId: 'replica-b',
        version: { logicalTime: 9, replicaId: 'replica-b', operationId: 'bad-forge' },
        kind: 'inventory.transfer',
        productId: 'p-1',
        transferId: 't-x',
        fromReplicaId: 'replica-a',
        toReplicaId: 'replica-b',
        tokenIds: ['tok-1'],
      }),
    ).toThrow()

    const canonical = new VersionedRetailRuntime({ products: [], categories: [] }, 'server')
    for (const op of operations) canonical.apply(op)
    canonical.apply(catDeleteOp)

    expect(canonical.catalog().categories.map((c) => c.id)).toEqual(['c-1'])
    expect(canonical.catalog().products).toHaveLength(1)
    expect(canonical.catalog().products[0]).toMatchObject({
      id: 'p-1',
      name: 'Double Espresso',
      price: 180,
      stock: 5,
    })

    // Reverse order + 20 random shuffled orders with duplicates must converge identically
    const reverse = new VersionedRetailRuntime({ products: [], categories: [] }, 'replica-rev')
    for (const op of [...operations].reverse()) reverse.apply(op)
    reverse.apply(catDeleteOp)
    expect(reverse.catalog()).toEqual(canonical.catalog())

    for (let trial = 0; trial < 20; trial += 1) {
      const order = shuffle([...operations, operations[2], operations[5]], next)
      const runtime = new VersionedRetailRuntime({ products: [], categories: [] }, `replica-${trial}`)
      for (const op of order) runtime.apply(op)
      runtime.apply(catDeleteOp)
      expect(runtime.catalog()).toEqual(canonical.catalog())
    }
  })

  it('preserves ReplicaRuntime clock-to-register causality under clock skew and deterministic concurrent delete/restore tie-breaking', async () => {
    const { ReplicaRuntime } = await import('./replica')
    const { FileReplicaStore, FileReplicaStoreLockError } = await import('../persistence/ReplicaStore')
    const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')

    // Clock skew: replicaB's clock is 60s ahead of replicaA's local clock
    const replicaA = new ReplicaRuntime<string>('replica-a')
    const replicaB = new ReplicaRuntime<string>('replica-b')
    replicaB.clock.tick(1_000_000)

    replicaA.merge(replicaB)
    replicaA.writeRegister('after-merge', 500)
    expect(replicaA.register.timestamp.wallClock).toBeGreaterThanOrEqual(1_000_000)
    expect(HybridLogicalClock.compare(replicaA.register.timestamp, replicaB.clock.toJSON())).toBeGreaterThan(0)

    // Concurrent product delete vs restore at equal logicalTime: tie-break by replicaId ('replica-b' > 'replica-a')
    const baseProduct: Product = {
      id: 'p-tie',
      name: 'Latte',
      nameAr: 'لاتيه',
      description: 'Milk coffee',
      descriptionAr: '',
      price: 200,
      categoryId: 'c-1',
      availability: 'available',
      stock: 2,
      lowStockThreshold: 1,
      updatedAt: 1,
    }
    const delOp: VersionedRetailOperation = {
      schemaVersion: 2,
      operationId: 'op-del',
      replicaId: 'replica-a',
      version: { logicalTime: 10, replicaId: 'replica-a', operationId: 'op-del' },
      kind: 'product.delete',
      productId: 'p-tie',
    }
    const resOp: VersionedRetailOperation = {
      schemaVersion: 2,
      operationId: 'op-res',
      replicaId: 'replica-b',
      version: { logicalTime: 10, replicaId: 'replica-b', operationId: 'op-res' },
      kind: 'product.restore',
      productId: 'p-tie',
      product: { ...baseProduct, name: 'Iced Latte' },
    }
    const r1 = new VersionedRetailRuntime({ products: [baseProduct], categories: [] }, 'r1')
    r1.apply(delOp)
    r1.apply(resOp)
    const r2 = new VersionedRetailRuntime({ products: [baseProduct], categories: [] }, 'r2')
    r2.apply(resOp)
    r2.apply(delOp)
    expect(r1.catalog()).toEqual(r2.catalog())
    expect(r1.catalog().products[0]?.name).toBe('Iced Latte')

    // FileReplicaStore corrupted JSON and lock contention handling
    const dir = mkdtempSync(join(tmpdir(), 'syncdesk-store-audit-'))
    try {
      const storePath = join(dir, 'replicas.json')
      writeFileSync(storePath, '{corrupted-json', 'utf8')
      const store = new FileReplicaStore(storePath)
      expect(() => store.load('replica-a')).toThrow(/Unable to read replica store/i)

      const validPath = join(dir, 'valid.json')
      writeFileSync(`${validPath}.lock`, '', 'utf8')
      const lockedStore = new FileReplicaStore(validPath)
      expect(() => lockedStore.save('replica-a', { ok: true })).toThrow(FileReplicaStoreLockError)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
