import type { Category, Product } from "../../domain/types"
import { EscrowedStock, type EscrowedStockState, type StockOperation, type StockOperationOutcome } from "../../domain/stock"
import {
  compareRetailVersions,
  type VersionedProductField,
  type VersionedRetailOperation,
} from "../../domain/retailSync"

type ProductRecord = { fields: Product; fieldVersions: Partial<Record<keyof VersionedProductField, VersionedRetailOperation["version"]>>; tombstone?: VersionedRetailOperation["version"]; restoredVersion?: VersionedRetailOperation["version"] }
type CategoryRecord = { fields: Category; fieldVersions: Partial<Record<keyof Category, VersionedRetailOperation["version"]>>; tombstone?: VersionedRetailOperation["version"] }

export interface VersionedRetailRuntimeSnapshot {
  products: Array<[string, ProductRecord]>
  categories: Array<[string, CategoryRecord]>
  inventory: Array<[string, number]>
  appliedOperationIds: string[]
  stocks: Array<[string, EscrowedStockState]>
}

export class VersionedRetailRuntime {
  private readonly replicaId: string
  private readonly initialProducts: Product[]
  private readonly initialCategories: Category[]
  private readonly initialStockStates: Record<string, EscrowedStockState>
  private readonly appliedOperations = new Map<string, VersionedRetailOperation>()
  private maxVersion: VersionedRetailOperation["version"] | null = null
  private products = new Map<string, ProductRecord>()
  private categories = new Map<string, CategoryRecord>()
  private inventory = new Map<string, number>()
  private stocks = new Map<string, EscrowedStock>()
  private stockOutcomes = new Map<string, StockOperationOutcome>()

  constructor(
    initial: { products: Product[]; categories: Category[] } = { products: [], categories: [] },
    replicaId = "server",
    stockStates: Record<string, EscrowedStockState> = {},
  ) {
    this.replicaId = replicaId
    this.initialProducts = structuredClone(initial.products)
    this.initialCategories = structuredClone(initial.categories)
    this.initialStockStates = structuredClone(stockStates)
    this.resetProjection()
  }

  private resetProjection(): void {
    this.products = new Map()
    this.categories = new Map()
    this.inventory = new Map()
    this.stocks = new Map()
    this.stockOutcomes = new Map()
    for (const [productId, state] of Object.entries(this.initialStockStates)) {
      this.stocks.set(productId, new EscrowedStock(this.replicaId, state))
    }
    for (const product of this.initialProducts) {
      this.products.set(product.id, { fields: structuredClone(product), fieldVersions: {} })
      if (!this.stocks.has(product.id)) {
        this.stocks.set(
          product.id,
          EscrowedStock.create(this.replicaId, product.stock, `${product.id}:${this.replicaId}`),
        )
      }
      this.setStockValue(product.id, this.stocks.get(product.id)!.value())
    }
    for (const category of this.initialCategories) {
      this.categories.set(category.id, { fields: structuredClone(category), fieldVersions: {} })
    }
  }

  apply(operation: VersionedRetailOperation): "applied" | "duplicate" {
    const existing = this.appliedOperations.get(operation.operationId)
    if (existing) {
      if (JSON.stringify(existing) !== JSON.stringify(operation)) {
        throw new Error(`Conflicting payload for operation ${operation.operationId}`)
      }
      return "duplicate"
    }
    this.validateDomainOperation(operation)
    const cloned = structuredClone(operation)
    const isOutOfOrder =
      this.maxVersion !== null && compareRetailVersions(cloned.version, this.maxVersion) < 0
    const isStockOp =
      cloned.kind === "inventory.adjust" ||
      cloned.kind === "inventory.restock" ||
      cloned.kind === "inventory.decrement" ||
      cloned.kind === "inventory.transfer"
    const beforeStock =
      isOutOfOrder && isStockOp ? this.stocks.get(cloned.productId)?.snapshot() : undefined
    this.appliedOperations.set(cloned.operationId, cloned)
    if (isOutOfOrder) {
      this.rebuildProjection()
      if (isStockOp) {
        const afterStock = this.stocks.get(cloned.productId)?.snapshot()
        const changed =
          beforeStock !== undefined &&
          afterStock !== undefined &&
          JSON.stringify({
            value: beforeStock.value,
            availableRights: beforeStock.availableRights,
            tokens: beforeStock.tokens,
          }) !==
            JSON.stringify({
              value: afterStock.value,
              availableRights: afterStock.availableRights,
              tokens: afterStock.tokens,
            })
        if (changed) {
          this.stockOutcomes.set(cloned.operationId, {
            operationId: cloned.operationId,
            status: "applied",
          })
        }
      }
    } else {
      this.applySingle(cloned)
      this.maxVersion = cloned.version
    }
    return "applied"
  }

  private rebuildProjection(): void {
    const savedAllocations = new Map<string, Record<string, string>>()
    for (const [productId, stock] of this.stocks.entries()) {
      const alloc = stock.stateSnapshot().allocations
      if (alloc && Object.keys(alloc).length > 0) {
        savedAllocations.set(productId, structuredClone(alloc))
      }
    }
    this.resetProjection()
    const ordered = [...this.appliedOperations.values()].sort((left, right) =>
      compareRetailVersions(left.version, right.version),
    )
    for (const operation of ordered) {
      this.applySingle(operation)
      const alloc = savedAllocations.get(
        'productId' in operation ? operation.productId : '',
      )
      if (alloc && 'productId' in operation) {
        const stock = this.stocks.get(operation.productId)
        if (stock) {
          const state = stock.stateSnapshot()
          state.allocations = { ...(state.allocations ?? {}), ...alloc }
          const updated = new EscrowedStock(this.replicaId, state)
          this.stocks.set(operation.productId, updated)
          this.setStockValue(operation.productId, updated.value())
        }
      }
    }
    this.maxVersion = ordered.at(-1)?.version ?? null
  }

  private applySingle(operation: VersionedRetailOperation): void {
    const version = operation.version
    if (operation.kind === "product.patch") {
      const record = this.products.get(operation.productId)
      if (!record) {
        this.products.set(operation.productId, {
          fields: { ...(operation.changes as unknown as Product), id: operation.productId },
          fieldVersions: Object.fromEntries(
            Object.keys(operation.changes).map((field) => [field, version]),
          ),
        })
      } else if (!record.tombstone || compareRetailVersions(version, record.tombstone) > 0) {
        for (const [field, value] of Object.entries(operation.changes) as Array<[keyof VersionedProductField, VersionedProductField[keyof VersionedProductField]]>) {
          const previous = record.fieldVersions[field]
          if ((!record.restoredVersion || compareRetailVersions(version, record.restoredVersion) > 0) &&
              (!previous || compareRetailVersions(version, previous) > 0)) {
            record.fields = { ...record.fields, [field]: value }
            record.fieldVersions[field] = version
          }
        }
      }
    } else if (operation.kind === "product.delete") {
      const record = this.products.get(operation.productId)
      if (!record) {
        this.products.set(operation.productId, {
          fields: { id: operation.productId } as Product,
          fieldVersions: {},
          tombstone: version,
        })
      } else if ((!record.tombstone || compareRetailVersions(version, record.tombstone) > 0) && (!record.restoredVersion || compareRetailVersions(version, record.restoredVersion) > 0)) {
        record.tombstone = version
      }
    } else if (operation.kind === "product.restore") {
      const record = this.products.get(operation.product.id)
      const existingTombstone = record?.tombstone
      if (!record || !record.restoredVersion || compareRetailVersions(version, record.restoredVersion) > 0) {
        let stock = this.stocks.get(operation.product.id)
        if (!stock) {
          stock = EscrowedStock.create(this.replicaId, operation.product.stock, `${operation.product.id}:restore`)
          this.stocks.set(operation.product.id, stock)
        } else if (existingTombstone && compareRetailVersions(version, existingTombstone) > 0 && stock.value() < operation.product.stock) {
          const state = stock.stateSnapshot()
          const deficit = operation.product.stock - stock.value()
          for (let index = 0; index < deficit; index += 1) {
            state.initialTokens[`${operation.product.id}:restore:${operation.operationId}:${index}`] = this.replicaId
          }
          stock = new EscrowedStock(this.replicaId, state)
          this.stocks.set(operation.product.id, stock)
        } else if (!existingTombstone && Object.keys(stock.stateSnapshot().initialTokens).length === 0 && operation.product.stock > 0) {
          const state = stock.stateSnapshot()
          for (let index = 0; index < operation.product.stock; index += 1) {
            state.initialTokens[`${operation.product.id}:restore:initial:${index}`] = this.replicaId
          }
          stock = new EscrowedStock(this.replicaId, state)
          this.stocks.set(operation.product.id, stock)
        }
        const currentStock = stock.value()
        const mergedFields: Product = { ...structuredClone(operation.product), stock: currentStock }
        const mergedFieldVersions: Partial<Record<keyof VersionedProductField, VersionedRetailOperation["version"]>> = {}
        const editableFields = [
          "name",
          "nameAr",
          "description",
          "descriptionAr",
          "price",
          "availability",
          "lowStockThreshold",
          "categoryId",
        ] as const
        for (const field of editableFields) {
          const prevVersion = record?.fieldVersions[field]
          if (prevVersion && compareRetailVersions(prevVersion, version) > 0 && (!existingTombstone || compareRetailVersions(prevVersion, existingTombstone) > 0)) {
            ;(mergedFields as unknown as Record<string, unknown>)[field] = (record!.fields as unknown as Record<string, unknown>)[field]
            mergedFieldVersions[field] = prevVersion
          } else {
            mergedFieldVersions[field] = version
          }
        }
        const survivingTombstone =
          existingTombstone && compareRetailVersions(existingTombstone, version) >= 0
            ? existingTombstone
            : undefined
        this.products.set(operation.product.id, {
          fields: mergedFields,
          fieldVersions: mergedFieldVersions,
          tombstone: survivingTombstone,
          restoredVersion: version,
        })
      }
    } else if (operation.kind === "category.patch") {
      const record = this.categories.get(operation.categoryId)
      if (!record && typeof operation.changes.name === "string") {
        this.categories.set(operation.categoryId, {
          fields: {
            id: operation.categoryId,
            name: operation.changes.name,
            nameAr: operation.changes.nameAr ?? "",
            description: operation.changes.description ?? "",
            updatedAt: version.logicalTime,
          },
          fieldVersions: Object.fromEntries(
            Object.keys(operation.changes).map((field) => [field, version]),
          ),
        })
      } else if (record) {
        if (record.tombstone && typeof operation.changes.name === "string" && compareRetailVersions(version, record.tombstone) > 0) {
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
    } else if (operation.kind === "category.delete") {
      const record = this.categories.get(operation.categoryId)
      const latestNameVersion = record?.fieldVersions.name
      if (
        record &&
        (!record.tombstone || compareRetailVersions(version, record.tombstone) > 0) &&
        (!latestNameVersion || compareRetailVersions(version, latestNameVersion) > 0)
      ) {
        record.tombstone = version
      }
    } else if (operation.kind === "inventory.adjust") {
      let stock = this.stocks.get(operation.productId)
      if (!stock) {
        stock = EscrowedStock.create(this.replicaId, 0, `${operation.productId}:restore`)
        this.stocks.set(operation.productId, stock)
      }
      const tokenIds = operation.delta > 0
        ? Array.from({ length: operation.delta }, (_, index) => `${operation.operationId}:${index}`)
        : stock.snapshot().tokens
            ? Object.entries(stock.snapshot().tokens)
                .filter(([, token]) => token.owner === operation.replicaId && !token.consumedBy)
                .slice(0, Math.abs(operation.delta))
                .map(([tokenId]) => tokenId)
            : []
      if (operation.delta > 0) {
        this.stockOutcomes.set(operation.operationId, stock.apply({
          operationId: operation.operationId,
          productId: operation.productId,
          replicaId: operation.replicaId,
          version,
          kind: "inventory.restock",
          tokenIds,
        }))
      } else if (tokenIds.length === Math.abs(operation.delta)) {
        this.stockOutcomes.set(operation.operationId, stock.apply({
          operationId: operation.operationId,
          productId: operation.productId,
          replicaId: operation.replicaId,
          version,
          kind: "inventory.decrement",
          tokenIds,
        }))
      } else {
        this.stockOutcomes.set(operation.operationId, {
          operationId: operation.operationId,
          status: "no-effect",
          reason: "Insufficient rights for decrement",
        })
      }
      this.setStockValue(operation.productId, stock.value())
    } else {
      let stock = this.stocks.get(operation.productId)
      if (!stock) {
        stock = EscrowedStock.create(this.replicaId, 0, `${operation.productId}:restore`)
        this.stocks.set(operation.productId, stock)
      }
      this.stockOutcomes.set(operation.operationId, stock.apply(operation as StockOperation))
      this.setStockValue(operation.productId, stock.value())
    }
  }

  validate(operation: VersionedRetailOperation): void {
    if (!this.appliedOperations.has(operation.operationId)) this.validateDomainOperation(operation)
  }

  stockOutcome(operationId: string): StockOperationOutcome | undefined {
    const outcome = this.stockOutcomes.get(operationId)
    return outcome ? structuredClone(outcome) : undefined
  }

  private validateDomainOperation(operation: VersionedRetailOperation): void {
    if (operation.kind === "category.delete") {
      const record = this.categories.get(operation.categoryId)
      if (!record || record.tombstone) throw new Error("Cannot delete a category that does not exist")
      if ([...this.products.values()].some((product) => !product.tombstone && product.fields.categoryId === operation.categoryId))
        throw new Error("Cannot delete a category referenced by products")
    }
  }

  catalog(): { products: Product[]; categories: Category[] } {
    return {
      products: [...this.products.values()]
        .filter((record) => !record.tombstone && typeof record.fields.name === "string" && typeof record.fields.price === "number")
        .map((record) => structuredClone(record.fields)),
      categories: [...this.categories.values()].filter((record) => !record.tombstone).map((record) => structuredClone(record.fields)),
    }
  }

  tombstonedProductIds(): Set<string> {
    return new Set(
      [...this.products.entries()].filter(([, record]) => Boolean(record.tombstone)).map(([id]) => id),
    )
  }

  tombstonedCategoryIds(): Set<string> {
    return new Set(
      [...this.categories.entries()].filter(([, record]) => Boolean(record.tombstone)).map(([id]) => id),
    )
  }

  operationIds(): string[] { return [...this.appliedOperations.keys()].sort() }

  stockStates(): Record<string, EscrowedStockState> {
    return Object.fromEntries([...this.stocks.entries()].map(([productId, stock]) => [productId, stock.stateSnapshot()]))
  }

  allocateRights(productId: string, replicaId: string, count: number): number {
    const stock = this.stocks.get(productId)
    if (!stock) throw new Error(`Unknown stock product: ${productId}`)
    const allocated = stock.allocate(replicaId, count)
    this.setStockValue(productId, stock.value())
    return allocated
  }

  private setStockValue(productId: string, value: number): void {
    const product = this.products.get(productId)
    if (product && !product.tombstone) product.fields = { ...product.fields, stock: value }
  }

  clone(): VersionedRetailRuntime {
    const copy = new VersionedRetailRuntime(
      { products: this.initialProducts, categories: this.initialCategories },
      this.replicaId,
      this.initialStockStates,
    )
    const ordered = [...this.appliedOperations.values()].sort((left, right) =>
      compareRetailVersions(left.version, right.version),
    )
    for (const op of ordered) copy.apply(op)
    for (const [productId, stock] of this.stocks.entries()) {
      const alloc = stock.stateSnapshot().allocations
      if (alloc && Object.keys(alloc).length > 0) {
        const target = copy.stocks.get(productId)
        if (target) {
          const state = target.stateSnapshot()
          state.allocations = structuredClone(alloc)
          const updated = new EscrowedStock(this.replicaId, state)
          copy.stocks.set(productId, updated)
          copy.setStockValue(productId, updated.value())
        }
      }
    }
    return copy
  }

  snapshot(): VersionedRetailRuntimeSnapshot {
    return structuredClone({
      products: [...this.products.entries()].sort(([left], [right]) => left.localeCompare(right)),
      categories: [...this.categories.entries()].sort(([left], [right]) => left.localeCompare(right)),
      inventory: [...this.inventory.entries()].sort(([left], [right]) => left.localeCompare(right)),
      appliedOperationIds: this.operationIds(),
      stocks: [...this.stocks.entries()].map(([productId, stock]) => [productId, stock.stateSnapshot()]),
    })
  }
}
