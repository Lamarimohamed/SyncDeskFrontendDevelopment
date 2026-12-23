import { afterEach, describe, expect, it } from 'vitest'
import { startBackendServer, type BackendServer } from '../api/server'
import { ReplicaStore } from '../persistence/ReplicaStore'
import { BackendApiClient } from '@/services/backendApi'
import { SyncEngine } from '@/services/sync/SyncEngine'
import { MockRepository } from '@/repositories/MockRepository'
import { createMemoryStorage } from '@/lib/storage'
import { buildSeed } from '@/data/seed'
import type { VersionedRetailOperation } from '@/domain/retailSync'

const waitForSyncIdle = async (engine: SyncEngine, timeoutMs = 5000): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (engine.getSnapshot().phase === 'idle') return
    if (engine.getSnapshot().phase === 'error') {
      throw new Error(`Sync failed: ${engine.getSnapshot().lastError}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`Timed out waiting for sync idle (phase=${engine.getSnapshot().phase})`)
}

describe('Phase 2 convergence: F6 unified client/server projection (A5, A6)', () => {
  const servers: BackendServer[] = []

  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!.close()
  })

  it('F6a (A5): client and server agree on category deletion even when a lower-version category.patch is applied locally or remotely', async () => {
    const server = await startBackendServer({ port: 0, replicaId: 'f6a-hub', store: new ReplicaStore() })
    servers.push(server)
    const client = new BackendApiClient(`http://127.0.0.1:${server.port}`)
    const seed = { ...buildSeed(1), products: [], categories: [] }

    // Server creates c-temp at v=1 and deletes it at v=3
    const createOp: VersionedRetailOperation = {
      schemaVersion: 2,
      operationId: 'cat-create-1',
      replicaId: 'replica-b',
      version: { logicalTime: 1, replicaId: 'replica-b', operationId: 'cat-create-1' },
      kind: 'category.patch',
      categoryId: 'c-temp',
      changes: { name: 'Temp', nameAr: '', description: '' },
    }
    const deleteOp: VersionedRetailOperation = {
      schemaVersion: 2,
      operationId: 'cat-delete-3',
      replicaId: 'replica-b',
      version: { logicalTime: 3, replicaId: 'replica-b', operationId: 'cat-delete-3' },
      kind: 'category.delete',
      categoryId: 'c-temp',
    }
    await client.pushVersionedOperations([createOp, deleteOp])

    const storage = createMemoryStorage()
    let repoRef: MockRepository | null = null
    const engine = new SyncEngine({
      storage,
      replicaId: 'replica-a',
      deviceId: 'dev-a',
      connectMs: 1,
      syncMs: 1,
      autoSyncDelayMs: 60_000,
      isAutoSyncEnabled: () => false,
      backendClient: client,
      onVersionedOperation: (op, source) => {
        if (repoRef) return (repoRef as unknown as { applyVersionedOperation: (o: VersionedRetailOperation, s: 'local' | 'remote') => boolean }).applyVersionedOperation(op, source)
      },
    })
    const repo = new MockRepository(engine, storage, seed, { latencyMs: 0, now: () => 1 })
    repoRef = repo

    try {
      // Pull create (v=1) and delete (v=3)
      engine.syncNow()
      await waitForSyncIdle(engine)
      expect(await repo.getCategories()).toEqual([])

      // Now a stale/lower-version category.patch (v=2 < v=3) arrives locally on client
      const stalePatch: VersionedRetailOperation = {
        schemaVersion: 2,
        operationId: 'cat-stale-patch-2',
        replicaId: 'replica-a',
        version: { logicalTime: 2, replicaId: 'replica-a', operationId: 'cat-stale-patch-2' },
        kind: 'category.patch',
        categoryId: 'c-temp',
        changes: { name: 'Renamed Offline', nameAr: '', description: '' },
      }
      await client.pushVersionedOperations([stalePatch])
      ;(repo as unknown as { applyVersionedOperation: (o: VersionedRetailOperation, s: 'local' | 'remote') => boolean }).applyVersionedOperation(stalePatch, 'local')

      const serverCatalog = await client.getRetailCatalog()
      const clientCategories = await repo.getCategories()
      expect(serverCatalog.categories).toEqual([])
      // Client must NOT resurrect the deleted category and must match server
      expect(clientCategories.map((c) => c.id)).toEqual(serverCatalog.categories.map((c) => c.id))
    } finally {
      engine.dispose()
    }
  })

  it('F6b (A6): client and server converge to the same winning price (500, not 300) regardless of local vs remote arrival order', async () => {
    const server = await startBackendServer({ port: 0, replicaId: 'f6b-hub', store: new ReplicaStore() })
    servers.push(server)
    const client = new BackendApiClient(`http://127.0.0.1:${server.port}`)
    const baseSeed = buildSeed(1)
    const product = { ...baseSeed.products[0], id: 'p-price-test', price: 100 }
    const seed = { ...baseSeed, products: [product], categories: [baseSeed.categories[0]] }

    const storageA = createMemoryStorage()
    const engineA = new SyncEngine({
      storage: storageA,
      replicaId: 'replica-a',
      deviceId: 'dev-a',
      connectMs: 1,
      syncMs: 1,
      autoSyncDelayMs: 60_000,
      isAutoSyncEnabled: () => false,
      backendClient: client,
    })
    const repoA = new MockRepository(engineA, storageA, seed, { latencyMs: 0, now: () => 1 })

    try {
      // Server already has product + higher-version price=500 (logicalTime: 5, replica-b)
      const restoreOp: VersionedRetailOperation = {
        schemaVersion: 2,
        operationId: 'restore-p-price',
        replicaId: 'replica-b',
        version: { logicalTime: 1, replicaId: 'replica-b', operationId: 'restore-p-price' },
        kind: 'product.restore',
        productId: product.id,
        product,
      }
      const price500: VersionedRetailOperation = {
        schemaVersion: 2,
        operationId: 'price-500',
        replicaId: 'replica-b',
        version: { logicalTime: 5, replicaId: 'replica-b', operationId: 'price-500' },
        kind: 'product.patch',
        productId: product.id,
        changes: { price: 500 },
      }
      await client.pushVersionedOperations([restoreOp, price500])

      // Replica A edits price to 300 offline (logicalTime: 1 < 5)
      engineA.goOffline()
      await repoA.updateProduct(product.id, {
        name: product.name,
        nameAr: product.nameAr,
        description: product.description,
        descriptionAr: product.descriptionAr,
        price: 300,
        categoryId: product.categoryId,
        availability: product.availability,
        stock: product.stock,
        lowStockThreshold: product.lowStockThreshold,
      })
      expect((await repoA.getProduct(product.id)).price).toBe(300)

      // Replica A reconnects and syncs
      engineA.goOnline()
      await new Promise((resolve) => setTimeout(resolve, 15))
      engineA.syncNow()
      await waitForSyncIdle(engineA)

      const serverPrice = (await client.getRetailCatalog()).products.find((p) => p.id === product.id)?.price
      const clientPrice = (await repoA.getProduct(product.id)).price
      expect(serverPrice).toBe(500)
      expect(clientPrice).toBe(500)

      // Also verify applying a lower-version local patch (v=2, price=300) AFTER v=5 (price=500) keeps 500
      const staleLocalPrice: VersionedRetailOperation = {
        schemaVersion: 2,
        operationId: 'stale-local-300',
        replicaId: 'replica-a',
        version: { logicalTime: 2, replicaId: 'replica-a', operationId: 'stale-local-300' },
        kind: 'product.patch',
        productId: product.id,
        changes: { price: 300 },
      }
      ;(repoA as unknown as { applyVersionedOperation: (o: VersionedRetailOperation, s: 'local' | 'remote') => boolean }).applyVersionedOperation(staleLocalPrice, 'local')
      expect((await repoA.getProduct(product.id)).price).toBe(500)
    } finally {
      engineA.dispose()
    }
  })

  it('F6c: projectRetailState is order-independent across arbitrary permutations of mixed product, category, and stock operations', async () => {
    const { projectRetailState } = await import('@/domain/retailProjection')
    const baseSeed = buildSeed(1)
    const p1 = { ...baseSeed.products[0], id: 'p-perm', price: 100, stock: 4, categoryId: 'c-perm' }
    const ops: VersionedRetailOperation[] = [
      {
        schemaVersion: 2,
        operationId: 'op-1-cat-create',
        replicaId: 'r-a',
        version: { logicalTime: 1, replicaId: 'r-a', operationId: 'op-1-cat-create' },
        kind: 'category.patch',
        categoryId: 'c-perm',
        changes: { name: 'Initial', nameAr: '', description: 'v1' },
      },
      {
        schemaVersion: 2,
        operationId: 'op-2-prod-restore',
        replicaId: 'r-a',
        version: { logicalTime: 2, replicaId: 'r-a', operationId: 'op-2-prod-restore' },
        kind: 'product.restore',
        productId: 'p-perm',
        product: p1,
      },
      {
        schemaVersion: 2,
        operationId: 'op-3-price-low',
        replicaId: 'r-a',
        version: { logicalTime: 3, replicaId: 'r-a', operationId: 'op-3-price-low' },
        kind: 'product.patch',
        productId: 'p-perm',
        changes: { price: 300 },
      },
      {
        schemaVersion: 2,
        operationId: 'op-4-price-high',
        replicaId: 'r-b',
        version: { logicalTime: 4, replicaId: 'r-b', operationId: 'op-4-price-high' },
        kind: 'product.patch',
        productId: 'p-perm',
        changes: { price: 500 },
      },
      {
        schemaVersion: 2,
        operationId: 'op-5-name',
        replicaId: 'r-a',
        version: { logicalTime: 4, replicaId: 'r-a', operationId: 'op-5-name' },
        kind: 'product.patch',
        productId: 'p-perm',
        changes: { name: 'Merged Name' },
      },
      {
        schemaVersion: 2,
        operationId: 'op-6-restock',
        replicaId: 'r-b',
        version: { logicalTime: 5, replicaId: 'r-b', operationId: 'op-6-restock' },
        kind: 'inventory.restock',
        productId: 'p-perm',
        tokenIds: ['p-perm:r-b:1', 'p-perm:r-b:2'],
      },
      {
        schemaVersion: 2,
        operationId: 'op-7-decrement',
        replicaId: 'r-b',
        version: { logicalTime: 6, replicaId: 'r-b', operationId: 'op-7-decrement' },
        kind: 'inventory.decrement',
        productId: 'p-perm',
        tokenIds: ['p-perm:r-b:1'],
      },
      {
        schemaVersion: 2,
        operationId: 'op-8-cat-temp',
        replicaId: 'r-a',
        version: { logicalTime: 2, replicaId: 'r-a', operationId: 'op-8-cat-temp' },
        kind: 'category.patch',
        categoryId: 'c-gone',
        changes: { name: 'Temp', nameAr: '', description: '' },
      },
      {
        schemaVersion: 2,
        operationId: 'op-9-cat-del',
        replicaId: 'r-b',
        version: { logicalTime: 7, replicaId: 'r-b', operationId: 'op-9-cat-del' },
        kind: 'category.delete',
        categoryId: 'c-gone',
      },
    ]

    const forward = projectRetailState({ operations: ops, stockViewReplicaId: 'server' })
    const reversed = projectRetailState({ operations: [...ops].reverse(), stockViewReplicaId: 'server' })
    const interleaved = projectRetailState({
      operations: [ops[6], ops[3], ops[8], ops[1], ops[5], ops[0], ops[4], ops[7], ops[2]],
      stockViewReplicaId: 'server',
    })

    expect(reversed.catalog).toEqual(forward.catalog)
    expect(interleaved.catalog).toEqual(forward.catalog)
    expect(forward.catalog.products).toEqual([
      expect.objectContaining({ id: 'p-perm', name: 'Merged Name', price: 500, stock: 5 }),
    ])
    expect(forward.catalog.categories.map((c) => c.id)).toEqual(['c-perm'])
  })
})
