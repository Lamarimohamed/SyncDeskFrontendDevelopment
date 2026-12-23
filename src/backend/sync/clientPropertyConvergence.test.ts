import { afterEach, describe, expect, it } from 'vitest'
import { startBackendServer, type BackendServer } from '../api/server'
import { ReplicaStore } from '../persistence/ReplicaStore'
import { DurableOperationLog } from './operationLog'
import { VersionedRetailRuntime } from './versionedRetailRuntime'
import { BackendApiClient, type SyncOperationPage, type SyncOperationResult } from '@/services/backendApi'
import { SyncEngine } from '@/services/sync/SyncEngine'
import { MockRepository } from '@/repositories/MockRepository'
import { createMemoryStorage, type KeyValueStorage } from '@/lib/storage'
import { buildSeed } from '@/data/seed'
import { projectRetailState } from '@/domain/retailProjection'
import type { VersionedRetailOperation } from '@/domain/retailSync'
import type { Category, Product } from '@/domain/types'

const canonicalProducts = (products: readonly Product[]) =>
  [...products]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((p) => ({
      id: p.id,
      name: p.name,
      nameAr: p.nameAr,
      description: p.description,
      descriptionAr: p.descriptionAr,
      price: p.price,
      categoryId: p.categoryId,
      availability: p.availability,
      stock: p.stock,
      lowStockThreshold: p.lowStockThreshold,
    }))

const canonicalCategories = (categories: readonly Category[]) =>
  [...categories]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((c) => ({
      id: c.id,
      name: c.name,
      nameAr: c.nameAr,
      description: c.description,
    }))

const waitForSyncIdle = async (engine: SyncEngine, timeoutMs = 5000): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const snap = engine.getSnapshot()
    if (snap.phase === 'idle') return
    if (snap.phase === 'error') throw new Error(`Sync failed: ${snap.lastError}`)
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
  throw new Error(`Timed out waiting for sync idle (phase=${engine.getSnapshot().phase})`)
}

/**
 * In-process BackendApiClient adapter backed by the real DurableOperationLog,
 * VersionedRetailRuntime, and ReplicaStore, enabling 1000-seed randomized
 * property testing over real SyncEngine + MockRepository instances without TCP overhead.
 */
class InProcessServerHarness {
  readonly store = new ReplicaStore()
  readonly replicaId = 'prop-server'
  private log: DurableOperationLog
  private runtime: VersionedRetailRuntime
  private readonly initialCategories: Category[]
  private readonly initialProducts: Product[]

  private logStore() {
    const key = `${this.replicaId}:operation-log`
    return {
      load: () => this.store.load(key)?.state as { operations: Array<{ position: number; operation: VersionedRetailOperation }> } | undefined,
      save: (state: { operations: Array<{ position: number; operation: VersionedRetailOperation }> }) => this.store.save(key, state),
    }
  }

  constructor(initialCategories: Category[], initialProducts: Product[]) {
    this.initialCategories = structuredClone(initialCategories)
    this.initialProducts = structuredClone(initialProducts)
    this.log = DurableOperationLog.load(this.logStore())
    this.runtime = new VersionedRetailRuntime(
      { products: this.initialProducts, categories: this.initialCategories },
      this.replicaId,
    )
  }

  restart(): void {
    this.log = DurableOperationLog.load(this.logStore())
    this.runtime = new VersionedRetailRuntime(
      { products: this.initialProducts, categories: this.initialCategories },
      this.replicaId,
    )
    for (const entry of this.log.all()) {
      this.runtime.apply(entry.operation)
    }
  }

  acceptedOperations(): VersionedRetailOperation[] {
    return this.log.all().map((entry) => entry.operation)
  }

  catalog() {
    return this.runtime.catalog()
  }

  createClient(options: { injectDuplicatePush?: () => boolean; injectOutOfOrderPull?: () => boolean } = {}): BackendApiClient {
    const self = this
    return {
      async pushVersionedOperations(operations: readonly VersionedRetailOperation[]): Promise<SyncOperationResult[]> {
        const toApply = options.injectDuplicatePush?.()
          ? [...operations, ...operations]
          : [...operations]
        const results: SyncOperationResult[] = []
        for (const op of toApply) {
          const appended = self.log.append(op)
          self.runtime.apply(op)
          results.push({
            operationId: op.operationId,
            status: appended.status === 'duplicate' ? 'duplicate' : 'accepted',
            position: appended.position,
            stockOutcome: self.runtime.stockOutcome(op.operationId),
          })
        }
        return results.slice(0, operations.length)
      },
      async pullVersionedOperations(after = 0, limit = 100): Promise<SyncOperationPage> {
        const page = self.log.after(after, limit)
        const ops =
          options.injectOutOfOrderPull?.() && page.operations.length > 1
            ? [...page.operations].reverse()
            : page.operations
        return { ...page, operations: ops, logSizeBytes: self.log.size() }
      },
    } as unknown as BackendApiClient
  }
}

const createClientNode = (
  replicaId: string,
  storage: KeyValueStorage,
  seed: ReturnType<typeof buildSeed>,
  backendClient: BackendApiClient,
) => {
  const engine = new SyncEngine({
    storage,
    replicaId,
    deviceId: `dev-${replicaId}`,
    connectMs: 0,
    syncMs: 0,
    autoSyncDelayMs: 60_000,
    isAutoSyncEnabled: () => false,
    backendClient,
  })
  const repo = new MockRepository(engine, storage, seed, { latencyMs: 0, now: () => 1000 })
  return { engine, repo, storage, replicaId }
}

describe('Phase 2 convergence: F9 real-client property tests (SyncEngine + MockRepository + server)', () => {
  const servers: BackendServer[] = []

  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!.close()
  })

  it('F9a: 1000-seed randomized schedule over 3 real SyncEngine + MockRepository clients with offline periods, duplicates, reordering, and restarts converges to exact accepted-ops oracle', async () => {
    const baseSeed = buildSeed(1)
    const baseCategory: Category = {
      id: 'c-shared',
      name: 'Shared Category',
      nameAr: 'مشترك',
      description: 'Base',
      updatedAt: 1,
    }
    const baseProduct: Product = {
      ...baseSeed.products[0],
      id: 'p-shared',
      categoryId: 'c-shared',
      name: 'Shared Espresso',
      price: 100,
      stock: 0,
      updatedAt: 1,
    }
    const clientSeed = {
      ...baseSeed,
      categories: [baseCategory],
      products: [baseProduct],
      adjustments: [],
    }

    const replicaIds = ['replica-a', 'replica-b', 'replica-c'] as const

    for (let seed = 1; seed <= 1000; seed += 1) {
      let rng = seed >>> 0
      const next = (): number => {
        rng = (1664525 * rng + 1013904223) >>> 0
        return rng / 0x100000000
      }

      const server = new InProcessServerHarness([baseCategory], [baseProduct])
      const storages = replicaIds.map(() => createMemoryStorage())
      let nodes = replicaIds.map((id, idx) =>
        createClientNode(
          id,
          storages[idx],
          clientSeed,
          server.createClient({
            injectDuplicatePush: () => next() < 0.25,
            injectOutOfOrderPull: () => next() < 0.3,
          }),
        ),
      )

      try {
        // Execute 12 randomized distributed steps per seed
        for (let step = 0; step < 12; step += 1) {
          const idx = Math.floor(next() * nodes.length)
          const node = nodes[idx]
          const action = next()

          if (action < 0.16) {
            // Toggle offline / online
            if (node.engine.getSnapshot().connectivity === 'online') {
              node.engine.goOffline()
            } else {
              node.engine.goOnline()
              await new Promise((r) => setTimeout(r, 1))
            }
          } else if (action < 0.42) {
            // Concurrent price or name edit on shared product
            const products = await node.repo.getProducts()
            const target = products.find((p) => p.id === 'p-shared')
            if (target) {
              const editPrice = next() < 0.5
              await node.repo.updateProduct(target.id, {
                name: editPrice ? target.name : `Espresso-${seed}-${step}-${idx}`,
                nameAr: target.nameAr,
                description: target.description,
                descriptionAr: target.descriptionAr,
                price: editPrice ? 100 + ((seed * 13 + step * 7 + idx) % 900) : target.price,
                categoryId: target.categoryId,
                availability: next() < 0.5 ? 'available' : 'unavailable',
                stock: target.stock,
                lowStockThreshold: target.lowStockThreshold,
              })
            }
          } else if (action < 0.58) {
            // Escrowed stock restock (+1..3)
            const products = await node.repo.getProducts()
            if (products.some((p) => p.id === 'p-shared')) {
              await node.repo.adjustStock({
                productId: 'p-shared',
                type: 'add',
                quantity: 1 + Math.floor(next() * 3),
                reason: 'restock',
                notes: `s${seed}-${step}`,
              })
            }
          } else if (action < 0.7) {
            // Escrowed stock decrement if local replica holds rights
            try {
              await node.repo.adjustStock({
                productId: 'p-shared',
                type: 'remove',
                quantity: 1,
                reason: 'sale',
                notes: `d${seed}-${step}`,
              })
            } catch {
              // Expected when local replica has 0 escrow rights
            }
          } else if (action < 0.8) {
            // Category edit
            await node.repo.updateCategory('c-shared', {
              name: `Cat-${seed}-${step}-${idx}`,
              nameAr: baseCategory.nameAr,
              description: `desc-${step}`,
            })
          } else if (action < 0.9) {
            // Trigger sync if online
            if (node.engine.getSnapshot().connectivity === 'online') {
              node.engine.syncNow()
              await waitForSyncIdle(node.engine)
            }
          } else if (action < 0.95) {
            // Restart client from persisted KeyValueStorage
            node.engine.dispose()
            nodes[idx] = createClientNode(
              node.replicaId,
              node.storage,
              clientSeed,
              server.createClient({
                injectDuplicatePush: () => next() < 0.25,
                injectOutOfOrderPull: () => next() < 0.3,
              }),
            )
          } else {
            // Restart server from persisted ReplicaStore
            server.restart()
          }
        }

        // Partition heals: all clients go online and complete 2 full sync rounds
        for (const node of nodes) {
          if (node.engine.getSnapshot().connectivity !== 'online') {
            node.engine.goOnline()
          }
        }
        await new Promise((r) => setTimeout(r, 2))
        for (let round = 0; round < 2; round += 1) {
          for (const node of nodes) {
            node.engine.syncNow()
            await waitForSyncIdle(node.engine)
          }
        }

        // Compute independent reference oracle from the set of accepted operations
        const oracle = projectRetailState({
          initialProducts: [baseProduct],
          initialCategories: [baseCategory],
          operations: server.acceptedOperations(),
          stockViewReplicaId: server.replicaId,
        })
        const expectedProducts = canonicalProducts(oracle.catalog.products)
        const expectedCategories = canonicalCategories(oracle.catalog.categories)

        // Verify server equals oracle
        expect(canonicalProducts(server.catalog().products)).toEqual(expectedProducts)
        expect(canonicalCategories(server.catalog().categories)).toEqual(expectedCategories)

        // Verify every real client equals oracle and preserves non-negative stock
        for (const node of nodes) {
          expect(node.engine.getSnapshot().pending).toHaveLength(0)
          const clientProds = canonicalProducts(await node.repo.getProducts())
          const clientCats = canonicalCategories(await node.repo.getCategories())
          expect(clientProds).toEqual(expectedProducts)
          expect(clientCats).toEqual(expectedCategories)
          for (const prod of clientProds) {
            expect(prod.stock).toBeGreaterThanOrEqual(0)
          }
        }
      } finally {
        for (const node of nodes) node.engine.dispose()
      }
    }
  }, 60_000)

  it('F9b: end-to-end real HTTP server convergence across 3 real clients with offline edits, server restart, and client restart', async () => {
    const store = new ReplicaStore()
    let server = await startBackendServer({ port: 0, replicaId: 'f9-http-hub', store })
    servers.push(server)
    const baseUrl = `http://127.0.0.1:${server.port}`
    const baseSeed = buildSeed(1)
    const baseCategory: Category = {
      id: 'c-http',
      name: 'HTTP Cat',
      nameAr: '',
      description: '',
      updatedAt: 1,
    }
    const baseProduct: Product = {
      ...baseSeed.products[0],
      id: 'p-http',
      categoryId: 'c-http',
      name: 'HTTP Coffee',
      price: 120,
      stock: 0,
      updatedAt: 1,
    }
    const clientSeed = { ...baseSeed, categories: [baseCategory], products: [baseProduct], adjustments: [] }

    // Seed server with base category + product
    const adminClient = new BackendApiClient(baseUrl)
    await adminClient.pushVersionedOperations([
      {
        schemaVersion: 2,
        operationId: 'http-seed-cat',
        replicaId: 'f9-http-hub',
        version: { logicalTime: 1, replicaId: 'f9-http-hub', operationId: 'http-seed-cat' },
        kind: 'category.patch',
        categoryId: baseCategory.id,
        changes: { name: baseCategory.name, nameAr: '', description: '' },
      },
      {
        schemaVersion: 2,
        operationId: 'http-seed-prod',
        replicaId: 'f9-http-hub',
        version: { logicalTime: 1, replicaId: 'f9-http-hub', operationId: 'http-seed-prod' },
        kind: 'product.restore',
        productId: baseProduct.id,
        product: baseProduct,
      },
    ])

    const storages = [createMemoryStorage(), createMemoryStorage(), createMemoryStorage()]
    const clients = ['http-r1', 'http-r2', 'http-r3'].map((id, i) =>
      createClientNode(id, storages[i], clientSeed, new BackendApiClient(baseUrl)),
    )

    try {
      // All 3 go offline and perform concurrent edits + restocks
      for (const node of clients) node.engine.goOffline()

      await clients[0].repo.updateProduct(baseProduct.id, { ...baseProduct, price: 250 })
      await clients[0].repo.adjustStock({ productId: baseProduct.id, type: 'add', quantity: 5, reason: 'restock', notes: '' })
      await clients[0].repo.adjustStock({ productId: baseProduct.id, type: 'remove', quantity: 2, reason: 'sale', notes: '' })

      await clients[1].repo.updateProduct(baseProduct.id, { ...baseProduct, name: 'HTTP Espresso Special' })
      await clients[1].repo.adjustStock({ productId: baseProduct.id, type: 'add', quantity: 4, reason: 'restock', notes: '' })

      await clients[2].repo.updateProduct(baseProduct.id, { ...baseProduct, price: 450, availability: 'unavailable' })

      // Restart client 0 from persisted storage while offline
      clients[0].engine.dispose()
      clients[0] = createClientNode('http-r1', storages[0], clientSeed, new BackendApiClient(baseUrl))

      // Restart HTTP server mid-partition from persisted ReplicaStore
      const port = server.port
      await server.close()
      servers.pop()
      server = await startBackendServer({ port, replicaId: 'f9-http-hub', store })
      servers.push(server)

      // All 3 reconnect and sync 2 rounds
      for (const node of clients) node.engine.goOnline()
      await new Promise((r) => setTimeout(r, 15))
      for (let round = 0; round < 2; round += 1) {
        for (const node of clients) {
          node.engine.syncNow()
          await waitForSyncIdle(node.engine)
        }
      }

      const serverCatalog = await adminClient.getRetailCatalog()
      const expectedProducts = canonicalProducts(serverCatalog.products)
      const expectedCategories = canonicalCategories(serverCatalog.categories)
      expect(expectedProducts).toEqual([
        expect.objectContaining({
          id: 'p-http',
          name: 'HTTP Espresso Special',
          price: 450,
          availability: 'unavailable',
          stock: 7, // +5 -2 +4
        }),
      ])

      for (const node of clients) {
        expect(canonicalProducts(await node.repo.getProducts())).toEqual(expectedProducts)
        expect(canonicalCategories(await node.repo.getCategories())).toEqual(expectedCategories)
      }
    } finally {
      for (const node of clients) node.engine.dispose()
    }
  })
})
