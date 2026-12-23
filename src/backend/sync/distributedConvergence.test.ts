import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { startBackendServer, type BackendServer } from '../api/server'
import { FileReplicaStore } from '../persistence/ReplicaStore'
import { BackendApiClient } from '../../services/backendApi'
import { SyncEngine } from '../../services/sync/SyncEngine'
import { MockRepository } from '../../repositories/MockRepository'
import { createMemoryStorage } from '../../lib/storage'
import type { Product } from '../../domain/types'

const canonicalCatalog = (products: Product[], categories: Array<{ id: string; name: string }>) =>
  JSON.stringify({
    products: [...products]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map(({ id, name, price, stock, availability, categoryId }) => ({
        id,
        name,
        price,
        stock,
        availability,
        categoryId,
      })),
    categories: [...categories]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map(({ id, name }) => ({ id, name })),
  })

const createClientReplica = (replicaId: string, baseUrl: string) => {
  const storage = createMemoryStorage()
  const backendClient = new BackendApiClient(baseUrl)
  const sync = new SyncEngine({
    storage,
    replicaId,
    deviceId: `dev-${replicaId}`,
    connectMs: 1,
    syncMs: 1,
    autoSyncDelayMs: 1,
    isAutoSyncEnabled: () => false,
    backendClient,
  })
  const repo = new MockRepository(sync, storage, undefined, { latencyMs: 0 })
  return { storage, sync, repo, backendClient }
}

const flushSync = async (sync: SyncEngine): Promise<void> => {
  sync.syncNow()
  await new Promise((resolve) => setTimeout(resolve, 40))
}

describe('3-replica end-to-end distributed convergence over HTTP + FileReplicaStore', () => {
  const tempDirs: string[] = []
  const servers: BackendServer[] = []

  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!.close()
    while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
  })

  it('converges 3 independent replicas across offline partitions, escrowed stock decrements, category deletes, and server restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'syncdesk-dist-'))
    tempDirs.push(dir)
    const storePath = join(dir, 'replicas.json')

    let server = await startBackendServer({
      port: 0,
      replicaId: 'hub-server',
      store: new FileReplicaStore(storePath),
    })
    servers.push(server)
    const baseUrl = `http://127.0.0.1:${server.port}`

    const replicaA = createClientReplica('replica-a', baseUrl)
    const replicaB = createClientReplica('replica-b', baseUrl)
    const replicaC = createClientReplica('replica-c', baseUrl)

    // 1. Replica A creates a new category and a new product with initial stock 5, then syncs to server.
    const cat = await replicaA.repo.createCategory({
      name: 'Pastries',
      nameAr: 'معجنات',
      description: 'Freshly baked',
    })
    const created = await replicaA.repo.createProduct({
      name: 'Croissant',
      nameAr: 'كرواسون',
      description: 'Butter croissant',
      descriptionAr: '',
      price: 120,
      categoryId: cat.id,
      availability: 'available',
      stock: 5,
      lowStockThreshold: 2,
    })
    await flushSync(replicaA.sync)

    // 2. Replicas B and C pull the created product & category.
    await flushSync(replicaB.sync)
    await flushSync(replicaC.sync)

    // 3. Partition: all 3 replicas go offline and make concurrent edits.
    replicaA.sync.goOffline()
    replicaB.sync.goOffline()
    replicaC.sync.goOffline()

    // Replica A decrements 2 units from its escrowed initial tokens and updates price.
    await replicaA.repo.adjustStock({
      productId: created.id,
      type: 'remove',
      quantity: 2,
      reason: 'sale',
      notes: 'Offline sale on A',
    })
    const prodA = await replicaA.repo.getProduct(created.id)
    await replicaA.repo.updateProduct(created.id, {
      name: prodA.name,
      nameAr: prodA.nameAr,
      description: prodA.description,
      descriptionAr: prodA.descriptionAr,
      price: 145,
      categoryId: prodA.categoryId,
      availability: prodA.availability,
      stock: prodA.stock,
      lowStockThreshold: prodA.lowStockThreshold,
    })

    // Replica B cannot decrement tokens owned by A while offline (no overselling!).
    // Restored verbatim from 84794f1 (removed by merge 4612cd0).
    await expect(
      replicaB.repo.adjustStock({
        productId: created.id,
        type: 'remove',
        quantity: 1,
        reason: 'sale',
        notes: 'Unauthorized offline decrement on B',
      }),
    ).rejects.toThrow(/escrow rights/i)

    // Replica B edits product name and restocks +3 units (minting B-owned tokens).
    const prodB = await replicaB.repo.getProduct(created.id)
    await replicaB.repo.updateProduct(created.id, {
      name: 'Almond Croissant',
      nameAr: prodB.nameAr,
      description: prodB.description,
      descriptionAr: prodB.descriptionAr,
      price: prodB.price,
      categoryId: prodB.categoryId,
      availability: prodB.availability,
      stock: prodB.stock,
      lowStockThreshold: prodB.lowStockThreshold,
    })
    await replicaB.repo.adjustStock({
      productId: created.id,
      type: 'add',
      quantity: 3,
      reason: 'restock',
      notes: 'Offline restock on B',
    })

    // Replica C creates and deletes a temporary category while offline.
    const tempCat = await replicaC.repo.createCategory({
      name: 'Seasonal',
      nameAr: 'موسمي',
      description: 'Temp',
    })
    await replicaC.repo.deleteCategory(tempCat.id)

    // 4. Server restarts mid-partition from the persisted FileReplicaStore.
    await server.close()
    servers.pop()
    server = await startBackendServer({
      port: server.port,
      replicaId: 'hub-server',
      store: new FileReplicaStore(storePath),
    })
    servers.push(server)

    // 5. Reconnect all 3 replicas and run two sync rounds so every replica receives all peer operations.
    replicaA.sync.goOnline()
    replicaB.sync.goOnline()
    replicaC.sync.goOnline()
    await new Promise((resolve) => setTimeout(resolve, 60))

    await flushSync(replicaA.sync)
    await flushSync(replicaB.sync)
    await flushSync(replicaC.sync)
    await flushSync(replicaA.sync)
    await flushSync(replicaB.sync)
    await flushSync(replicaC.sync)

    // 6. Convergence oracle: compare canonicalized logical state of created entities across A, B, C, and Server.
    const serverRes = await fetch(`${baseUrl}/v1/sync/catalog`)
    const serverBody = (await serverRes.json()) as {
      catalog: { products: Product[]; categories: Array<{ id: string; name: string }> }
    }

    const [aProducts, bProducts, cProducts] = await Promise.all([
      replicaA.repo.getProducts(),
      replicaB.repo.getProducts(),
      replicaC.repo.getProducts(),
    ])

    const aCroissant = aProducts.find((p) => p.id === created.id)!
    const bCroissant = bProducts.find((p) => p.id === created.id)!
    const cCroissant = cProducts.find((p) => p.id === created.id)!
    const serverCroissant = serverBody.catalog.products.find((p) => p.id === created.id)!

    // Expected: name = 'Almond Croissant' (from B), price = 145 (from A), stock = 5 - 2 + 3 = 6
    // (stock: 6 restored verbatim from 84794f1; removed by merge 4612cd0).
    for (const view of [aCroissant, bCroissant, cCroissant, serverCroissant]) {
      expect(view).toMatchObject({
        id: created.id,
        name: 'Almond Croissant',
        price: 145,
        stock: 6,
      })
    }

    // Deleted temporary category must be absent on server and all replicas
    expect(serverBody.catalog.categories.some((c) => c.id === tempCat.id)).toBe(false)
    // Restored verbatim from 84794f1 (removed by merge 4612cd0).
    expect(canonicalCatalog([aCroissant], [])).toBe(canonicalCatalog([bCroissant], []))
    expect(canonicalCatalog([bCroissant], [])).toBe(canonicalCatalog([cCroissant], []))
    expect(canonicalCatalog([cCroissant], [])).toBe(canonicalCatalog([serverCroissant], []))

    // Strictly stronger than 84794f1: all 3 clients converge to identical full catalogs
    // (including local seed), all synced entities match the server canonically, and
    // tempCat is absent on every replica and the server.
    const [aCategories, bCategories, cCategories] = await Promise.all([
      replicaA.repo.getCategories(),
      replicaB.repo.getCategories(),
      replicaC.repo.getCategories(),
    ])
    expect(canonicalCatalog(aProducts, aCategories)).toBe(canonicalCatalog(bProducts, bCategories))
    expect(canonicalCatalog(bProducts, bCategories)).toBe(canonicalCatalog(cProducts, cCategories))
    const syncedProductIds = new Set(serverBody.catalog.products.map((p) => p.id))
    const syncedCategoryIds = new Set(serverBody.catalog.categories.map((c) => c.id))
    const serverCanonical = canonicalCatalog(serverBody.catalog.products, serverBody.catalog.categories)
    for (const [prods, cats] of [
      [aProducts, aCategories],
      [bProducts, bCategories],
      [cProducts, cCategories],
    ] as const) {
      expect(
        canonicalCatalog(
          prods.filter((p) => syncedProductIds.has(p.id)),
          cats.filter((c) => syncedCategoryIds.has(c.id)),
        ),
      ).toBe(serverCanonical)
      expect(cats.some((c) => c.id === tempCat.id)).toBe(false)
    }

    replicaA.sync.dispose()
    replicaB.sync.dispose()
    replicaC.sync.dispose()
  })

  it('rejects conflicting operationId payloads with 409, sanitizes persistence errors with 503, and hides tombstoned products on /v1/retail/catalog', async () => {
    let failWrites = false
    const memory = new Map<string, { replicaId: string; state: unknown; schemaVersion: number; updatedAt: number }>()
    const store = {
      load: (id: string) => memory.get(id),
      save: (id: string, state: unknown) => {
        if (failWrites) throw new Error('/secret/internal/disk/path EACCES')
        const record = { replicaId: id, state, schemaVersion: 1, updatedAt: Date.now() }
        memory.set(id, record)
        return record
      },
    }

    const server = await startBackendServer({ port: 0, replicaId: 'err-server', store })
    servers.push(server)
    const baseUrl = `http://127.0.0.1:${server.port}`

    const product: Product = {
      id: 'p-tomb',
      name: 'Tea',
      nameAr: 'شاي',
      description: 'Mint tea',
      descriptionAr: '',
      price: 80,
      categoryId: 'c-1',
      availability: 'available',
      stock: 5,
      lowStockThreshold: 1,
      updatedAt: 1,
    }

    // Legacy upsert first
    await fetch(`${baseUrl}/v1/retail/operations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        operations: [{ operationId: 'legacy-1', kind: 'product.upsert', product }],
      }),
    })

    // V2 restore + delete
    const restoreOp = {
      schemaVersion: 2,
      operationId: 'v2-op-1',
      replicaId: 'replica-a',
      version: { logicalTime: 1, replicaId: 'replica-a', operationId: 'v2-op-1' },
      kind: 'product.restore',
      productId: product.id,
      product,
    }
    const okRes = await fetch(`${baseUrl}/v1/sync/operations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ operations: [restoreOp] }),
    })
    expect(okRes.status).toBe(200)

    // Conflicting payload for same operationId -> 409
    const conflictRes = await fetch(`${baseUrl}/v1/sync/operations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        operations: [{ ...restoreOp, product: { ...product, price: 999 } }],
      }),
    })
    expect(conflictRes.status).toBe(409)

    // Delete via V2 -> GET /v1/retail/catalog must NOT leak deleted product from legacy catalog
    const deleteRes = await fetch(`${baseUrl}/v1/sync/operations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        operations: [
          {
            schemaVersion: 2,
            operationId: 'v2-op-2',
            replicaId: 'replica-a',
            version: { logicalTime: 2, replicaId: 'replica-a', operationId: 'v2-op-2' },
            kind: 'product.delete',
            productId: product.id,
          },
        ],
      }),
    })
    expect(deleteRes.status).toBe(200)

    const catalogRes = await fetch(`${baseUrl}/v1/retail/catalog`)
    const catalogBody = (await catalogRes.json()) as { catalog: { products: Product[] } }
    expect(catalogBody.catalog.products.some((p) => p.id === product.id)).toBe(false)

    // Persistence failure on a valid operation -> 503 without leaking filesystem path
    failWrites = true
    const persistFailRes = await fetch(`${baseUrl}/v1/sync/operations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        operations: [
          {
            schemaVersion: 2,
            operationId: 'v2-op-3',
            replicaId: 'replica-a',
            version: { logicalTime: 3, replicaId: 'replica-a', operationId: 'v2-op-3' },
            kind: 'category.patch',
            categoryId: 'c-new',
            changes: { name: 'Bakery', nameAr: 'مخبز', description: 'Fresh' },
          },
        ],
      }),
    })
    expect(persistFailRes.status).toBe(503)
    const persistBody = await persistFailRes.text()
    expect(persistBody).not.toContain('/secret/internal')
    expect(persistBody).toContain('persistence_failed')
  })

  it('exposes real storage/escrow metrics on /v1/sync/metrics and handles remote out-of-order operations in MockRepository', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'syncdesk-metrics-'))
    tempDirs.push(dir)
    const storePath = join(dir, 'replicas.json')

    const server = await startBackendServer({
      port: 0,
      replicaId: 'metrics-server',
      store: new FileReplicaStore(storePath),
    })
    servers.push(server)
    const baseUrl = `http://127.0.0.1:${server.port}`

    const product: Product = {
      id: 'p-ooo',
      name: 'Mocha',
      nameAr: 'موكا',
      description: 'Chocolate coffee',
      descriptionAr: '',
      price: 150,
      categoryId: 'c-1',
      availability: 'available',
      stock: 4,
      lowStockThreshold: 1,
      updatedAt: 1,
    }

    // Push patch and decrement BEFORE restore into server log (simulating out-of-order arrival).
    // Restored from 84794f1: the decrement consumes an INITIAL restore token, exercising
    // initial stock-right ownership (4612cd0 had replaced it with a freshly minted restock token).
    const ops = [
      {
        schemaVersion: 2,
        operationId: 'ooo-patch',
        replicaId: 'replica-b',
        version: { logicalTime: 2, replicaId: 'replica-b', operationId: 'ooo-patch' },
        kind: 'product.patch',
        productId: 'p-ooo',
        changes: { price: 175 },
      },
      {
        schemaVersion: 2,
        operationId: 'ooo-dec',
        replicaId: 'replica-a',
        version: { logicalTime: 3, replicaId: 'replica-a', operationId: 'ooo-dec' },
        kind: 'inventory.decrement',
        productId: 'p-ooo',
        tokenIds: ['p-ooo:ooo-restore:initial:0'],
      },
      {
        schemaVersion: 2,
        operationId: 'ooo-restore',
        replicaId: 'replica-a',
        version: { logicalTime: 1, replicaId: 'replica-a', operationId: 'ooo-restore' },
        kind: 'product.restore',
        productId: 'p-ooo',
        product,
      },
    ]

    const pushRes = await fetch(`${baseUrl}/v1/sync/operations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ operations: ops }),
    })
    expect(pushRes.status).toBe(200)

    // Client replica pulls out-of-order stream and must replay deferred patch + decrement after restore
    const replica = createClientReplica('replica-c', baseUrl)
    await flushSync(replica.sync)
    const products = await replica.repo.getProducts()
    expect(products.find((p) => p.id === 'p-ooo')).toMatchObject({
      id: 'p-ooo',
      price: 175,
      stock: 3,
    })

    // Verify /v1/sync/metrics reports real file size, log bytes, and escrow ledger stats
    const metricsRes = await fetch(`${baseUrl}/v1/sync/metrics`)
    expect(metricsRes.status).toBe(200)
    const metrics = (await metricsRes.json()) as {
      operationLogCount: number
      operationLogBytes: number
      persistentStorageBytes: number | null
      escrowStats: { totalTokens: number; consumedTokens: number }
    }
    expect(metrics.operationLogCount).toBe(3)
    expect(metrics.operationLogBytes).toBeGreaterThan(0)
    expect(metrics.persistentStorageBytes).toBeGreaterThan(0)
    expect(metrics.escrowStats.totalTokens).toBe(4)
    expect(metrics.escrowStats.consumedTokens).toBe(1)

    replica.sync.dispose()
  })
})
