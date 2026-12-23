import { afterEach, describe, expect, it, vi } from 'vitest'
import { startBackendServer, type BackendServer } from './server'
import { ReplicaStore } from '../persistence/ReplicaStore'
import { BackendApiClient, BackendApiError } from '@/services/backendApi'
import { SyncEngine } from '@/services/sync/SyncEngine'
import { createMemoryStorage } from '@/lib/storage'
import { buildSeed } from '@/data/seed'
import { MockRepository } from '@/repositories/MockRepository'
import { initializeBackendBootstrap } from '@/services/container'

const waitForSyncIdleOrError = async (engine: SyncEngine, timeoutMs = 5000): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const snap = engine.getSnapshot()
    if (snap.phase === 'idle' || snap.phase === 'error') return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`Timed out waiting for sync to settle (phase=${engine.getSnapshot().phase})`)
}

describe('Phase 1 safety: F2 poisoned-log quarantine & F3 atomic batches', () => {
  const servers: BackendServer[] = []

  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!.close()
  })

  it('F3: rejects [valid, invalid] batch atomically without persisting the first valid operation', async () => {
    const store = new ReplicaStore()
    const server = await startBackendServer({ port: 0, replicaId: 'atomic-hub', store })
    servers.push(server)
    const baseUrl = `http://127.0.0.1:${server.port}`

    const validOp = {
      schemaVersion: 2,
      operationId: 'batch-valid-1',
      replicaId: 'replica-a',
      version: { logicalTime: 1, replicaId: 'replica-a', operationId: 'batch-valid-1' },
      kind: 'category.patch',
      categoryId: 'c-atomic',
      changes: { name: 'Atomic Cat', nameAr: '', description: '' },
    }
    const invalidOp = {
      schemaVersion: 2,
      operationId: 'batch-invalid-2',
      replicaId: 'replica-a',
      version: { logicalTime: 2, replicaId: 'replica-a', operationId: 'batch-invalid-2' },
      kind: 'category.delete',
      categoryId: 'c-does-not-exist',
    }

    const res = await fetch(`${baseUrl}/v1/sync/operations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ operations: [validOp, invalidOp] }),
    })
    expect(res.status).toBe(400)

    const logRes = await fetch(`${baseUrl}/v1/sync/operations?after=0&limit=100`)
    const logBody = (await logRes.json()) as { operations: unknown[] }
    expect(logBody.operations).toHaveLength(0)

    const catRes = await fetch(`${baseUrl}/v1/sync/catalog`)
    const catBody = (await catRes.json()) as { catalog: { categories: unknown[] } }
    expect(catBody.catalog.categories).toHaveLength(0)
  })

  it('F2: quarantines poisoned persisted log entries on startup instead of bricking the server', async () => {
    const store = new ReplicaStore()
    const validOp = {
      schemaVersion: 2,
      operationId: 'good-op-1',
      replicaId: 'replica-a',
      version: { logicalTime: 1, replicaId: 'replica-a', operationId: 'good-op-1' },
      kind: 'category.patch',
      categoryId: 'c-good',
      changes: { name: 'Survived', nameAr: '', description: '' },
    }
    const poisonedSchemaOp = {
      schemaVersion: 99,
      operationId: 'poison-schema',
      replicaId: 'replica-a',
      kind: 'unknown.kind',
    }
    const poisonedDomainOp = {
      schemaVersion: 2,
      operationId: 'poison-domain',
      replicaId: 'replica-a',
      version: { logicalTime: 2, replicaId: 'replica-a', operationId: 'poison-domain' },
      kind: 'category.delete',
      categoryId: 'c-missing',
    }

    store.save('quarantine-hub:operation-log', {
      operations: [
        { position: 1, operation: validOp },
        { position: 2, operation: poisonedSchemaOp },
        { position: 3, operation: poisonedDomainOp },
      ],
    })

    const server = await startBackendServer({ port: 0, replicaId: 'quarantine-hub', store })
    servers.push(server)
    const baseUrl = `http://127.0.0.1:${server.port}`

    const catRes = await fetch(`${baseUrl}/v1/sync/catalog`)
    expect(catRes.status).toBe(200)
    const catBody = (await catRes.json()) as { catalog: { categories: Array<{ id: string }> } }
    expect(catBody.catalog.categories.map((c) => c.id)).toEqual(['c-good'])

    const metricsRes = await fetch(`${baseUrl}/v1/sync/metrics`)
    expect(metricsRes.status).toBe(200)
    const metrics = (await metricsRes.json()) as {
      quarantinedCount: number
      quarantinedEntries: Array<{ position: number; operationId: string; reason: string }>
    }
    expect(metrics.quarantinedCount).toBe(2)
    expect(metrics.quarantinedEntries.map((e) => e.operationId)).toEqual(['poison-schema', 'poison-domain'])
  })
})

describe('Phase 1 safety: F4 chunked offline queue sync', () => {
  const servers: BackendServer[] = []

  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!.close()
  })

  it('F4a: chunks >100 offline versioned operations in FIFO order and drains the pending queue', async () => {
    const server = await startBackendServer({ port: 0, replicaId: 'chunk-hub', store: new ReplicaStore() })
    servers.push(server)
    const baseUrl = `http://127.0.0.1:${server.port}`
    const client = new BackendApiClient(baseUrl)

    const engine = new SyncEngine({
      storage: createMemoryStorage(),
      replicaId: 'replica-chunk-a',
      deviceId: 'dev-chunk-a',
      connectMs: 1,
      syncMs: 1,
      autoSyncDelayMs: 60_000,
      isAutoSyncEnabled: () => false,
      backendClient: client,
    })

    engine.goOffline()
    for (let i = 1; i <= 150; i += 1) {
      engine.enqueue({
        kind: 'category.create',
        entityType: 'category',
        entityId: `cat-${i}`,
        entityLabel: `Category ${i}`,
        summary: `Created category ${i}`,
        crdt: 'LWW Register',
        discardable: false,
        retailOperation: {
          operationId: `op-cat-${i}`,
          kind: 'category.patch',
          categoryId: `cat-${i}`,
          changes: { name: `Category ${i}`, nameAr: '', description: '' },
        },
      })
    }
    expect(engine.getSnapshot().pending).toHaveLength(150)

    engine.goOnline()
    await new Promise((resolve) => setTimeout(resolve, 15))
    engine.syncNow()
    await waitForSyncIdleOrError(engine)

    expect(engine.getSnapshot().phase).toBe('idle')
    expect(engine.getSnapshot().lastError).toBeNull()
    expect(engine.getSnapshot().pending).toHaveLength(0)

    const catRes = await fetch(`${baseUrl}/v1/sync/catalog`)
    const catBody = (await catRes.json()) as { catalog: { categories: Array<{ id: string }> } }
    expect(catBody.catalog.categories).toHaveLength(150)
  })

  it('F4b: chunks versioned operations by byte size to stay under the 1 MiB server body limit', async () => {
    const server = await startBackendServer({ port: 0, replicaId: 'bytes-hub', store: new ReplicaStore() })
    servers.push(server)
    const baseUrl = `http://127.0.0.1:${server.port}`
    const client = new BackendApiClient(baseUrl)
    const pushSpy = vi.spyOn(client, 'pushVersionedOperations')

    const engine = new SyncEngine({
      storage: createMemoryStorage(),
      replicaId: 'replica-bytes-a',
      deviceId: 'dev-bytes-a',
      connectMs: 1,
      syncMs: 1,
      autoSyncDelayMs: 60_000,
      isAutoSyncEnabled: () => false,
      backendClient: client,
    })

    engine.goOffline()
    // First create a product so restocks apply cleanly
    engine.enqueue({
      kind: 'product.create',
      entityType: 'product',
      entityId: 'p-bulk',
      entityLabel: 'Bulk Product',
      summary: 'Created bulk product',
      crdt: 'OR-Set',
      discardable: false,
      retailOperation: {
        operationId: 'op-p-bulk-create',
        kind: 'product.upsert',
        product: {
          id: 'p-bulk',
          name: 'Bulk Product',
          nameAr: '',
          description: '',
          descriptionAr: '',
          price: 100,
          categoryId: 'c-1',
          availability: 'available',
          stock: 0,
          lowStockThreshold: 5,
          updatedAt: 1,
        },
      },
    })

    // Enqueue 6 large restock operations (~210 KB each, >1.2 MiB total, well under 100 ops)
    for (let batch = 1; batch <= 6; batch += 1) {
      const tokenIds = Array.from({ length: 6000 }, (_, idx) => `p-bulk:replica-bytes-a:b${batch}:t${idx}`)
      engine.enqueue({
        kind: 'stock.adjust',
        entityType: 'stock',
        entityId: 'p-bulk',
        entityLabel: 'Bulk Product',
        summary: `Restock batch ${batch}`,
        crdt: 'PN-Counter',
        discardable: false,
        retailOperation: {
          operationId: `op-restock-${batch}`,
          kind: 'inventory.restock',
          productId: 'p-bulk',
          tokenIds,
        },
      })
    }

    engine.goOnline()
    await new Promise((resolve) => setTimeout(resolve, 15))
    engine.syncNow()
    await waitForSyncIdleOrError(engine)

    expect(engine.getSnapshot().phase).toBe('idle')
    expect(engine.getSnapshot().lastError).toBeNull()
    expect(engine.getSnapshot().pending).toHaveLength(0)
    expect(pushSpy.mock.calls.length).toBeGreaterThanOrEqual(3)

    const catRes = await fetch(`${baseUrl}/v1/sync/catalog`)
    const catBody = (await catRes.json()) as { catalog: { products: Array<{ id: string; stock: number }> } }
    expect(catBody.catalog.products.find((p) => p.id === 'p-bulk')?.stock).toBe(36_000)
  })

  it('F4c: acknowledges each chunk immediately so a mid-way failure resumes from the failed chunk', async () => {
    const server = await startBackendServer({ port: 0, replicaId: 'resume-hub', store: new ReplicaStore() })
    servers.push(server)
    const baseUrl = `http://127.0.0.1:${server.port}`
    const client = new BackendApiClient(baseUrl)

    const originalPush = client.pushVersionedOperations.bind(client)
    let callCount = 0
    const pushedBatches: string[][] = []
    vi.spyOn(client, 'pushVersionedOperations').mockImplementation(async (ops) => {
      callCount += 1
      pushedBatches.push(ops.map((o) => o.operationId))
      if (callCount === 2) {
        throw new BackendApiError(0, 'backend_unavailable', 'Simulated drop on chunk 2')
      }
      return originalPush(ops)
    })

    const engine = new SyncEngine({
      storage: createMemoryStorage(),
      replicaId: 'replica-resume-a',
      deviceId: 'dev-resume-a',
      connectMs: 1,
      syncMs: 1,
      autoSyncDelayMs: 60_000,
      isAutoSyncEnabled: () => false,
      backendClient: client,
    })

    engine.goOffline()
    for (let i = 1; i <= 150; i += 1) {
      engine.enqueue({
        kind: 'category.create',
        entityType: 'category',
        entityId: `cat-r-${i}`,
        entityLabel: `Resume Cat ${i}`,
        summary: `Created resume cat ${i}`,
        crdt: 'LWW Register',
        discardable: false,
        retailOperation: {
          operationId: `op-resume-${i}`,
          kind: 'category.patch',
          categoryId: `cat-r-${i}`,
          changes: { name: `Resume Cat ${i}`, nameAr: '', description: '' },
        },
      })
    }

    engine.goOnline()
    await new Promise((resolve) => setTimeout(resolve, 15))
    engine.syncNow()
    await waitForSyncIdleOrError(engine)

    // Chunk 1 (100 ops) succeeded and was acknowledged; only 50 ops remain failed in pending.
    expect(engine.getSnapshot().phase).toBe('error')
    expect(engine.getSnapshot().pending).toHaveLength(50)
    expect(engine.getSnapshot().pending[0]?.versionedOperation?.operationId).toBe('op-resume-101')

    // Retry resumes from chunk 2 (only the remaining 50 ops, never re-sending chunk 1).
    engine.syncNow()
    await waitForSyncIdleOrError(engine)

    expect(engine.getSnapshot().phase).toBe('idle')
    expect(engine.getSnapshot().pending).toHaveLength(0)
    expect(pushedBatches).toHaveLength(3)
    expect(pushedBatches[0]).toHaveLength(100)
    expect(pushedBatches[1]).toHaveLength(50)
    expect(pushedBatches[2]).toHaveLength(50)
    expect(pushedBatches[2]?.[0]).toBe('op-resume-101')
  })
})

describe('Phase 1 safety: F5 first-sync bootstrap & absence != delete', () => {
  const servers: BackendServer[] = []

  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!.close()
  })

  it('F5a: hydrateCatalog against an empty snapshot does not wipe the 11 local seeded products or fabricate tombstones', async () => {
    const storage = createMemoryStorage()
    const seed = buildSeed(1)
    expect(seed.products).toHaveLength(11)
    const engine = new SyncEngine({
      storage,
      replicaId: 'replica-f5a',
      deviceId: 'dev-f5a',
      isAutoSyncEnabled: () => false,
    })
    const repo = new MockRepository(engine, storage, seed, { latencyMs: 0, now: () => 1 })

    try {
      await repo.hydrateCatalog({ products: [], categories: [] })
      const products = await repo.getProducts()
      const categories = await repo.getCategories()
      expect(products).toHaveLength(11)
      expect(categories).toHaveLength(seed.categories.length)

      // Verify no tombstones were fabricated from absence
      const persistedRaw = storage.getItem('syncdesk.data.v1')
      const persisted = persistedRaw ? (JSON.parse(persistedRaw) as { tombstones: string[] }) : { tombstones: [] }
      expect(persisted.tombstones).toEqual([])
    } finally {
      engine.dispose()
    }
  })

  it('F5b: absence from a non-empty snapshot does not create tombstones; only explicit tombstonedProductIds do', async () => {
    const storage = createMemoryStorage()
    const seed = buildSeed(1)
    const engine = new SyncEngine({
      storage,
      replicaId: 'replica-f5b',
      deviceId: 'dev-f5b',
      isAutoSyncEnabled: () => false,
    })
    const repo = new MockRepository(engine, storage, seed, { latencyMs: 0, now: () => 1 })

    try {
      await repo.hydrateCatalog(
        { products: [seed.products[0]], categories: [seed.categories[0]] },
        {},
        { tombstonedProductIds: [seed.products[1].id] },
      )
      const persistedRaw = storage.getItem('syncdesk.data.v1')
      const persisted = persistedRaw ? (JSON.parse(persistedRaw) as { tombstones: string[] }) : { tombstones: [] }
      // Only explicitly tombstoned product is in tombstones, NOT the other 9 absent products
      expect(persisted.tombstones).toEqual([seed.products[1].id])
    } finally {
      engine.dispose()
    }
  })

  it('F5c: first client seeds an empty server, receives initial stock rights, and can sell offline without losing catalog', async () => {
    const server = await startBackendServer({ port: 0, replicaId: 'f5-hub', store: new ReplicaStore() })
    servers.push(server)
    const client = new BackendApiClient(`http://127.0.0.1:${server.port}`)
    const seed = buildSeed(1)
    const storageA = createMemoryStorage()
    const engineA = new SyncEngine({
      storage: storageA,
      replicaId: 'browser-f5-a',
      deviceId: 'dev-f5-a',
      connectMs: 1,
      syncMs: 1,
      autoSyncDelayMs: 60_000,
      isAutoSyncEnabled: () => false,
      backendClient: client,
    })
    const repoA = new MockRepository(engineA, storageA, seed, { latencyMs: 0, now: () => 1 })

    try {
      await initializeBackendBootstrap(client, engineA, repoA)
      const productsAfterBootstrap = await repoA.getProducts()
      expect(productsAfterBootstrap).toHaveLength(11)

      const target = productsAfterBootstrap.find((p) => p.stock >= 5)!
      const initialStock = target.stock

      // Sell 2 units offline and sync to server
      engineA.goOffline()
      await repoA.adjustStock({
        productId: target.id,
        type: 'remove',
        quantity: 2,
        reason: 'sale',
        notes: 'F5 bootstrap sale',
      })
      engineA.goOnline()
      await new Promise((resolve) => setTimeout(resolve, 15))
      engineA.syncNow()
      await waitForSyncIdleOrError(engineA)

      expect(engineA.getSnapshot().phase).toBe('idle')
      expect(engineA.getSnapshot().latestStockOutcome).toMatchObject({ status: 'applied' })
      const serverCatalog = await client.getRetailCatalog()
      expect(serverCatalog.products).toHaveLength(11)
      expect(serverCatalog.products.find((p) => p.id === target.id)?.stock).toBe(initialStock - 2)
    } finally {
      engineA.dispose()
    }
  })
})
