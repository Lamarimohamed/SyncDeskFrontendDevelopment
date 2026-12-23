import type { Category, Product } from "../../domain/types"
import { EscrowedStock, type EscrowedStockState, type StockOperation } from "../../domain/stock"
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
    for (const product of this.initialProducts) {
      this.products.set(product.id, { fields: structuredClone(product), fieldVersions: {} })
      this.stocks.set(
        product.id,
        this.initialStockStates[product.id]
          ? new EscrowedStock(this.replicaId, this.initialStockStates[product.id])
          : EscrowedStock.create(this.replicaId, product.stock, `${product.id}:${this.replicaId}`),
      )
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
    const cloned = structuredClone(operation)
    const isOutOfOrder =
      this.maxVersion !== null && compareRetailVersions(cloned.version, this.maxVersion) < 0
    this.appliedOperations.set(cloned.operationId, cloned)
    if (isOutOfOrder) {
      this.rebuildProjection()
    } else {
      this.applySingle(cloned)
      this.maxVersion = cloned.version
    }
    return "applied"
  }

  private rebuildProjection(): void {
    this.resetProjection()
    const ordered = [...this.appliedOperations.values()].sort((left, right) =>
      compareRetailVersions(left.version, right.version),
    )
    for (const operation of ordered) this.applySingle(operation)
    this.maxVersion = ordered.at(-1)?.version ?? null
  }

  private applySingle(operation: VersionedRetailOperation): void {
    const version = operation.version
    if (operation.kind === "product.patch") {
      const record = this.products.get(operation.productId)
      if (record && !record.tombstone)
        for (const [field, value] of Object.entries(operation.changes) as Array<[keyof VersionedProductField, VersionedProductField[keyof VersionedProductField]]>) {
          const previous = record.fieldVersions[field]
          if ((!record.restoredVersion || compareRetailVersions(version, record.restoredVersion) > 0) &&
              (!previous || compareRetailVersions(version, previous) > 0)) {
            record.fields = { ...record.fields, [field]: value }
            record.fieldVersions[field] = version
          }
        }
    } else if (operation.kind === "product.delete") {
      const record = this.products.get(operation.productId)
      if (record && (!record.tombstone || compareRetailVersions(version, record.tombstone) > 0) && (!record.restoredVersion || compareRetailVersions(version, record.restoredVersion) > 0)) record.tombstone = version
    } else if (operation.kind === "product.restore") {
      const record = this.products.get(operation.product.id)
      if (!record || ((!record.tombstone || compareRetailVersions(version, record.tombstone) > 0) &&
          (!record.restoredVersion || compareRetailVersions(version, record.restoredVersion) > 0))) {
        this.products.set(operation.product.id, {
          fields: structuredClone(operation.product),
          fieldVersions: Object.fromEntries(
            (Object.keys(operation.product) as Array<keyof VersionedProductField>).map((field) => [field, version]),
          ),
          restoredVersion: version,
        })
        if (!this.stocks.has(operation.product.id)) {
          this.stocks.set(
            operation.product.id,
            EscrowedStock.create(
              operation.replicaId,
              operation.product.stock,
              `${operation.product.id}:${operation.operationId}`,
            ),
          )
        } else {
          this.setStockValue(operation.product.id, this.stocks.get(operation.product.id)!.value())
        }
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
          fieldVersions: Object.fromEntries(Object.keys(operation.changes).map((field) => [field, version])),
        })
      } else if (record && (!record.tombstone || compareRetailVersions(version, record.tombstone) > 0)) for (const [field, value] of Object.entries(operation.changes) as Array<[keyof Category, string]>) {
        const previous = record.fieldVersions[field]
        if (!previous || compareRetailVersions(version, previous) > 0) {
          record.fields = { ...record.fields, [field]: value }
          record.fieldVersions[field] = version
        }
      }
    } else if (operation.kind === "category.delete") {
      const record = this.categories.get(operation.categoryId)
      if (record && (!record.tombstone || compareRetailVersions(version, record.tombstone) > 0)) record.tombstone = version
    } else if (operation.kind === "inventory.adjust") {
      const stock = this.stocks.get(operation.productId)
      if (stock) {
        const tokenIds = operation.delta > 0
          ? Array.from({ length: operation.delta }, (_, index) => `${operation.operationId}:${index}`)
          : stock.snapshot().tokens
              ? Object.entries(stock.snapshot().tokens)
                  .filter(([, token]) => token.owner === operation.replicaId && !token.consumedBy)
                  .slice(0, Math.abs(operation.delta))
                  .map(([tokenId]) => tokenId)
              : []
        if (operation.delta > 0) {
          stock.apply({
            operationId: operation.operationId,
            productId: operation.productId,
            replicaId: operation.replicaId,
            version,
            kind: "inventory.restock",
            tokenIds,
          })
        } else if (tokenIds.length === Math.abs(operation.delta)) {
          stock.apply({
            operationId: operation.operationId,
            productId: operation.productId,
            replicaId: operation.replicaId,
            version,
            kind: "inventory.decrement",
            tokenIds,
          })
        }
        this.setStockValue(operation.productId, stock.value())
      }
    } else {
      const stock = this.stocks.get(operation.productId)
      if (stock) {
        stock.apply(operation as StockOperation)
        this.setStockValue(operation.productId, stock.value())
      }
    }
  }

  catalog(): { products: Product[]; categories: Category[] } {
    return {
      products: [...this.products.values()].filter((record) => !record.tombstone).map((record) => structuredClone(record.fields)),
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

  private setStockValue(productId: string, value: number): void {
    const product = this.products.get(productId)
    if (product && !product.tombstone) product.fields = { ...product.fields, stock: value }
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
