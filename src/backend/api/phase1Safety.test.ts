import { afterEach, describe, expect, it } from 'vitest'
import { startBackendServer, type BackendServer } from './server'
import { ReplicaStore } from '../persistence/ReplicaStore'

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
