import type { Category, Product } from "../../domain/types"
import { EscrowedStock, type EscrowedStockState, type StockOperationOutcome } from "../../domain/stock"
import { compareRetailVersions, type VersionedRetailOperation } from "../../domain/retailSync"
import {
  projectRetailState,
  type CategoryProjectionRecord,
  type ProductProjectionRecord,
} from "../../domain/retailProjection"

export interface VersionedRetailRuntimeSnapshot {
  products: Array<[string, ProductProjectionRecord]>
  categories: Array<[string, CategoryProjectionRecord]>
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
  private readonly stockAllocations: Record<string, Record<string, string>> = {}
  private maxVersion: VersionedRetailOperation["version"] | null = null
  private products = new Map<string, ProductProjectionRecord>()
  private categories = new Map<string, CategoryProjectionRecord>()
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
    for (const [productId, state] of Object.entries(this.initialStockStates)) {
      if (state.allocations && Object.keys(state.allocations).length > 0) {
        this.stockAllocations[productId] = structuredClone(state.allocations)
      }
    }
    this.reproject()
  }

  private reproject(): void {
    const result = projectRetailState({
      initialProducts: this.initialProducts,
      initialCategories: this.initialCategories,
      initialStockStates: this.initialStockStates,
      operations: [...this.appliedOperations.values()],
      stockViewReplicaId: this.replicaId,
      seedTokenOwner: this.replicaId,
      stockAllocations: this.stockAllocations,
    })
    this.products = result.products
    this.categories = result.categories
    this.stocks = result.stocks
    this.stockOutcomes = result.stockOutcomes
    this.maxVersion = result.maxVersion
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
    this.reproject()
    if (isOutOfOrder && isStockOp) {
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
    return "applied"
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

  operationIds(): string[] {
    return [...this.appliedOperations.keys()].sort()
  }

  stockStates(): Record<string, EscrowedStockState> {
    return Object.fromEntries([...this.stocks.entries()].map(([productId, stock]) => [productId, stock.stateSnapshot()]))
  }

  allocateRights(productId: string, replicaId: string, count: number): number {
    const stock = this.stocks.get(productId)
    if (!stock) throw new Error(`Unknown stock product: ${productId}`)
    const existing = stock.availableRights(replicaId)
    const needed = Math.max(0, count - existing)
    const allocated = needed > 0 ? stock.allocate(replicaId, needed) : 0
    const alloc = stock.stateSnapshot().allocations
    if (alloc && Object.keys(alloc).length > 0) {
      this.stockAllocations[productId] = structuredClone(alloc)
    }
    const product = this.products.get(productId)
    if (product && !product.tombstone) {
      product.fields = { ...product.fields, stock: stock.value() }
    }
    return Math.min(count, existing + allocated)
  }

  clone(): VersionedRetailRuntime {
    const copy = new VersionedRetailRuntime(
      { products: this.initialProducts, categories: this.initialCategories },
      this.replicaId,
      this.initialStockStates,
    )
    for (const [productId, alloc] of Object.entries(this.stockAllocations)) {
      copy.stockAllocations[productId] = structuredClone(alloc)
    }
    const ordered = [...this.appliedOperations.values()].sort((left, right) =>
      compareRetailVersions(left.version, right.version),
    )
    for (const op of ordered) copy.apply(op)
    copy.reproject()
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
