import type { Category, Product } from './types'
import { EscrowedStock, type EscrowedStockState, type StockOperation, type StockOperationOutcome } from './stock'
import {
  compareRetailVersions,
  type RetailCatalog,
  type RetailVersion,
  type VersionedProductField,
  type VersionedRetailOperation,
} from './retailSync'

export interface ProductProjectionRecord {
  fields: Product
  fieldVersions: Partial<Record<keyof VersionedProductField, RetailVersion>>
  tombstone?: RetailVersion
  restoredVersion?: RetailVersion
}

export interface CategoryProjectionRecord {
  fields: Category
  fieldVersions: Partial<Record<keyof Category, RetailVersion>>
  tombstone?: RetailVersion
}

export interface RetailProjectionInput {
  initialProducts?: readonly Product[]
  initialCategories?: readonly Category[]
  initialStockStates?: Record<string, EscrowedStockState>
  operations: readonly VersionedRetailOperation[]
  /**
   * Replica ID used only when initializing stock ledgers for initialProducts
   * that have no entry in initialStockStates, and as the local replica view
   * on EscrowedStock instances. Newly minted tokens from product.restore
   * always belong to operation.replicaId so every replica projects identical
   * ownership regardless of which replica runs the projection.
   */
  stockViewReplicaId: string
  /**
   * Optional owner for tokens minted by sentinel `replicaId: 'seed'` restores
   * (used by the server runtime so seeded pool stock can be allocated via
   * POST /v1/bootstrap). Client-authored restores always belong to operation.replicaId.
   */
  seedTokenOwner?: string
  /** Optional token allocation overrides (e.g. from server bootstrap allocateRights). */
  stockAllocations?: Record<string, Record<string, string>>
}

export interface RetailProjectionResult {
  products: Map<string, ProductProjectionRecord>
  categories: Map<string, CategoryProjectionRecord>
  stocks: Map<string, EscrowedStock>
  stockOutcomes: Map<string, StockOperationOutcome>
  catalog: RetailCatalog
  tombstonedProductIds: Set<string>
  tombstonedCategoryIds: Set<string>
  stockStates: Record<string, EscrowedStockState>
  maxVersion: RetailVersion | null
}

const EDITABLE_PRODUCT_FIELDS = [
  'name',
  'nameAr',
  'description',
  'descriptionAr',
  'price',
  'availability',
  'lowStockThreshold',
  'categoryId',
] as const

const applyAllocations = (
  stocks: Map<string, EscrowedStock>,
  products: Map<string, ProductProjectionRecord>,
  productId: string,
  allocations: Record<string, Record<string, string>> | undefined,
  stockViewReplicaId: string,
): void => {
  const alloc = allocations?.[productId]
  if (!alloc || Object.keys(alloc).length === 0) return
  const stock = stocks.get(productId)
  if (!stock) return
  const state = stock.stateSnapshot()
  state.allocations = { ...(state.allocations ?? {}), ...alloc }
  const updated = new EscrowedStock(stockViewReplicaId, state)
  stocks.set(productId, updated)
  const record = products.get(productId)
  if (record && !record.tombstone) {
    record.fields = { ...record.fields, stock: updated.value() }
  }
}

const setStockValue = (
  products: Map<string, ProductProjectionRecord>,
  productId: string,
  value: number,
): void => {
  const product = products.get(productId)
  if (product && !product.tombstone) {
    product.fields = { ...product.fields, stock: value }
  }
}

/**
 * Pure, order-independent projection of retail catalog and escrowed stock state
 * from an initial baseline and an unordered set of versioned operations.
 *
 * Shared by both the server (`VersionedRetailRuntime`) and the browser client
 * (`MockRepository`) so client and server cannot diverge on merge semantics.
 */
export function projectRetailState(input: RetailProjectionInput): RetailProjectionResult {
  const {
    initialProducts = [],
    initialCategories = [],
    initialStockStates = {},
    operations,
    stockViewReplicaId,
    stockAllocations,
  } = input

  const deduped = new Map<string, VersionedRetailOperation>()
  for (const op of operations) {
    const existing = deduped.get(op.operationId)
    if (existing) {
      if (JSON.stringify(existing) !== JSON.stringify(op)) {
        throw new Error(`Conflicting payload for operation ${op.operationId}`)
      }
      continue
    }
    deduped.set(op.operationId, structuredClone(op))
  }

  const ordered = [...deduped.values()].sort((left, right) =>
    compareRetailVersions(left.version, right.version),
  )

  const products = new Map<string, ProductProjectionRecord>()
  const categories = new Map<string, CategoryProjectionRecord>()
  const stocks = new Map<string, EscrowedStock>()
  const stockOutcomes = new Map<string, StockOperationOutcome>()

  for (const [productId, state] of Object.entries(initialStockStates)) {
    stocks.set(productId, new EscrowedStock(stockViewReplicaId, state))
  }
  for (const product of initialProducts) {
    products.set(product.id, { fields: structuredClone(product), fieldVersions: {} })
    if (!stocks.has(product.id)) {
      stocks.set(
        product.id,
        EscrowedStock.create(stockViewReplicaId, product.stock, `${product.id}:${stockViewReplicaId}`),
      )
    }
    applyAllocations(stocks, products, product.id, stockAllocations, stockViewReplicaId)
    setStockValue(products, product.id, stocks.get(product.id)!.value())
  }
  for (const category of initialCategories) {
    categories.set(category.id, { fields: structuredClone(category), fieldVersions: {} })
  }

  for (const operation of ordered) {
    const version = operation.version
    if (operation.kind === 'product.patch') {
      const record = products.get(operation.productId)
      if (!record) {
        products.set(operation.productId, {
          fields: { ...(operation.changes as unknown as Product), id: operation.productId },
          fieldVersions: Object.fromEntries(
            Object.keys(operation.changes).map((field) => [field, version]),
          ),
        })
      } else if (!record.tombstone || compareRetailVersions(version, record.tombstone) > 0) {
        for (const [field, value] of Object.entries(operation.changes) as Array<
          [keyof VersionedProductField, VersionedProductField[keyof VersionedProductField]]
        >) {
          const previous = record.fieldVersions[field]
          if (
            (!record.restoredVersion || compareRetailVersions(version, record.restoredVersion) > 0) &&
            (!previous || compareRetailVersions(version, previous) > 0)
          ) {
            record.fields = { ...record.fields, [field]: value }
            record.fieldVersions[field] = version
          }
        }
      }
    } else if (operation.kind === 'product.delete') {
      const record = products.get(operation.productId)
      if (!record) {
        products.set(operation.productId, {
          fields: { id: operation.productId } as Product,
          fieldVersions: {},
          tombstone: version,
        })
      } else if (
        (!record.tombstone || compareRetailVersions(version, record.tombstone) > 0) &&
        (!record.restoredVersion || compareRetailVersions(version, record.restoredVersion) > 0)
      ) {
        record.tombstone = version
      }
    } else if (operation.kind === 'product.restore') {
      const record = products.get(operation.product.id)
      const existingTombstone = record?.tombstone
      if (!record || !record.restoredVersion || compareRetailVersions(version, record.restoredVersion) > 0) {
        let stock = stocks.get(operation.product.id)
        // Authoritative ownership of rights minted by a restore is the replica that
        // authored the restore (operation.replicaId). Only sentinel 'seed' restores
        // transfer initial custody to the server's bootstrap allocation pool.
        const tokenOwner =
          operation.replicaId === 'seed'
            ? (input.seedTokenOwner ?? 'seed')
            : operation.replicaId
        if (!stock) {
          const initialState = EscrowedStock.create(
            tokenOwner,
            operation.product.stock,
            `${operation.product.id}:${operation.operationId}`,
          ).stateSnapshot()
          stock = new EscrowedStock(stockViewReplicaId, initialState)
          stocks.set(operation.product.id, stock)
        } else if (
          existingTombstone &&
          compareRetailVersions(version, existingTombstone) > 0 &&
          stock.value() < operation.product.stock
        ) {
          const state = stock.stateSnapshot()
          const deficit = operation.product.stock - stock.value()
          for (let index = 0; index < deficit; index += 1) {
            state.initialTokens[`${operation.product.id}:restore:${operation.operationId}:${index}`] = tokenOwner
          }
          stock = new EscrowedStock(stockViewReplicaId, state)
          stocks.set(operation.product.id, stock)
        } else if (
          !existingTombstone &&
          Object.keys(stock.stateSnapshot().initialTokens).length === 0 &&
          operation.product.stock > 0
        ) {
          const state = stock.stateSnapshot()
          for (let index = 0; index < operation.product.stock; index += 1) {
            state.initialTokens[`${operation.product.id}:${operation.operationId}:initial:${index}`] = tokenOwner
          }
          stock = new EscrowedStock(stockViewReplicaId, state)
          stocks.set(operation.product.id, stock)
        }
        applyAllocations(stocks, products, operation.product.id, stockAllocations, stockViewReplicaId)
        stock = stocks.get(operation.product.id)!
        const currentStock = stock.value()
        const mergedFields: Product = { ...structuredClone(operation.product), stock: currentStock }
        const mergedFieldVersions: Partial<Record<keyof VersionedProductField, RetailVersion>> = {}
        for (const field of EDITABLE_PRODUCT_FIELDS) {
          const prevVersion = record?.fieldVersions[field]
          if (
            prevVersion &&
            compareRetailVersions(prevVersion, version) > 0 &&
            (!existingTombstone || compareRetailVersions(prevVersion, existingTombstone) > 0)
          ) {
            ;(mergedFields as unknown as Record<string, unknown>)[field] = (
              record!.fields as unknown as Record<string, unknown>
            )[field]
            mergedFieldVersions[field] = prevVersion
          } else {
            mergedFieldVersions[field] = version
          }
        }
        const survivingTombstone =
          existingTombstone && compareRetailVersions(existingTombstone, version) >= 0
            ? existingTombstone
            : undefined
        products.set(operation.product.id, {
          fields: mergedFields,
          fieldVersions: mergedFieldVersions,
          tombstone: survivingTombstone,
          restoredVersion: version,
        })
      }
    } else if (operation.kind === 'category.patch') {
      const record = categories.get(operation.categoryId)
      if (!record && typeof operation.changes.name === 'string') {
        categories.set(operation.categoryId, {
          fields: {
            id: operation.categoryId,
            name: operation.changes.name,
            nameAr: operation.changes.nameAr ?? '',
            description: operation.changes.description ?? '',
            updatedAt: version.logicalTime,
          },
          fieldVersions: Object.fromEntries(
            Object.keys(operation.changes).map((field) => [field, version]),
          ),
        })
      } else if (record) {
        if (
          record.tombstone &&
          typeof operation.changes.name === 'string' &&
          compareRetailVersions(version, record.tombstone) > 0
        ) {
          record.tombstone = undefined
        }
        for (const [field, value] of Object.entries(operation.changes) as Array<[keyof Category, string]>) {
          const previous = record.fieldVersions[field]
          if (!previous || compareRetailVersions(version, previous) > 0) {
            record.fields = { ...record.fields, [field]: value }
            record.fieldVersions[field] = version
          }
        }
        const latestNameVersion = record.fieldVersions.name
        if (latestNameVersion) {
          record.fields = { ...record.fields, updatedAt: latestNameVersion.logicalTime }
        }
      }
    } else if (operation.kind === 'category.delete') {
      const record = categories.get(operation.categoryId)
      const latestNameVersion = record?.fieldVersions.name
      if (
        record &&
        (!record.tombstone || compareRetailVersions(version, record.tombstone) > 0) &&
        (!latestNameVersion || compareRetailVersions(version, latestNameVersion) > 0)
      ) {
        record.tombstone = version
      }
    } else if (operation.kind === 'inventory.adjust') {
      let stock = stocks.get(operation.productId)
      if (!stock) {
        stock = new EscrowedStock(
          stockViewReplicaId,
          EscrowedStock.create(operation.replicaId, 0, `${operation.productId}:restore`).stateSnapshot(),
        )
        stocks.set(operation.productId, stock)
      }
      applyAllocations(stocks, products, operation.productId, stockAllocations, stockViewReplicaId)
      stock = stocks.get(operation.productId)!
      const tokenIds =
        operation.delta > 0
          ? Array.from({ length: operation.delta }, (_, index) => `${operation.operationId}:${index}`)
          : stock.snapshot().tokens
            ? Object.entries(stock.snapshot().tokens)
                .filter(([, token]) => token.owner === operation.replicaId && !token.consumedBy)
                .slice(0, Math.abs(operation.delta))
                .map(([tokenId]) => tokenId)
            : []
      if (operation.delta > 0) {
        stockOutcomes.set(
          operation.operationId,
          stock.apply({
            operationId: operation.operationId,
            productId: operation.productId,
            replicaId: operation.replicaId,
            version,
            kind: 'inventory.restock',
            tokenIds,
          }),
        )
      } else if (tokenIds.length === Math.abs(operation.delta)) {
        stockOutcomes.set(
          operation.operationId,
          stock.apply({
            operationId: operation.operationId,
            productId: operation.productId,
            replicaId: operation.replicaId,
            version,
            kind: 'inventory.decrement',
            tokenIds,
          }),
        )
      } else {
        stockOutcomes.set(operation.operationId, {
          operationId: operation.operationId,
          status: 'no-effect',
          reason: 'Insufficient rights for decrement',
        })
      }
      setStockValue(products, operation.productId, stock.value())
    } else {
      let stock = stocks.get(operation.productId)
      if (!stock) {
        stock = new EscrowedStock(
          stockViewReplicaId,
          EscrowedStock.create(operation.replicaId, 0, `${operation.productId}:restore`).stateSnapshot(),
        )
        stocks.set(operation.productId, stock)
      }
      applyAllocations(stocks, products, operation.productId, stockAllocations, stockViewReplicaId)
      stock = stocks.get(operation.productId)!
      stockOutcomes.set(operation.operationId, stock.apply(operation as StockOperation))
      setStockValue(products, operation.productId, stock.value())
    }
  }

  const catalog: RetailCatalog = {
    products: [...products.values()]
      .filter((record) => !record.tombstone && typeof record.fields.name === 'string' && typeof record.fields.price === 'number')
      .map((record) => structuredClone(record.fields)),
    categories: [...categories.values()]
      .filter((record) => !record.tombstone)
      .map((record) => structuredClone(record.fields)),
  }

  const tombstonedProductIds = new Set(
    [...products.entries()].filter(([, record]) => Boolean(record.tombstone)).map(([id]) => id),
  )
  const tombstonedCategoryIds = new Set(
    [...categories.entries()].filter(([, record]) => Boolean(record.tombstone)).map(([id]) => id),
  )
  const stockStates = Object.fromEntries(
    [...stocks.entries()].map(([productId, stock]) => [productId, stock.stateSnapshot()]),
  )

  return {
    products,
    categories,
    stocks,
    stockOutcomes,
    catalog,
    tombstonedProductIds,
    tombstonedCategoryIds,
    stockStates,
    maxVersion: ordered.at(-1)?.version ?? null,
  }
}
