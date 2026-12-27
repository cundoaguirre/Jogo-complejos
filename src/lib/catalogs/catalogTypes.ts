import type {
  Court,
  ExpenseEntity,
  ExpenseEntityType,
  LegacyPhoneReviewStatus,
  Product,
  ProductBatch,
  ProductCategory,
} from '../../types';

export const CATALOG_QUERY_NAMESPACES = {
  COMPLEJO_DOC: 'catalogs_complejo_doc',
  COMMERCIAL_PRODUCTS: 'catalogs_commercial_products',
  EXPENSE_ITEMS: 'catalogs_expense_items',
  EXPENSE_CATEGORIES: 'catalogs_expense_categories',
  EXPENSE_ENTITIES: 'catalogs_expense_entities',
  PRODUCT_BY_ID: 'catalogs_product_by_id',
  CATEGORY_BY_ID: 'catalogs_category_by_id',
} as const;

export const DEFAULT_CATALOG_CACHE_TTL_MS = 5 * 60 * 1000;

export type CatalogDomainCollection = 'complejos' | 'products' | 'categories';

export type CatalogRawRecord = Record<string, any> & { id: string };

export interface ComplejoDocSnapshot {
  exists: boolean;
  id: string;
  data: Record<string, any> | null;
}

export interface VenueProfileRecord {
  id: string;
  name: string;
  company: string;
  phone: string;
  email: string;
  address: string;
  country?: string;
  countryCode?: string;
  province?: string;
  locality?: string;
  city?: string;
  coordinates?: { lat: number; lng: number } | null;
  locationSource?: string;
  instagram: string;
  description: string;
  alias: string;
  ownerUid?: string;
  ownerName: string;
  ownerPhone: string;
  ownerEmail: string;
  managerName: string;
  managerPhone: string;
  managerEmail: string;
  contactChannel: string;
  hours: any[];
  weeklySchedule: any;
  openTime: string;
  closeTime: string;
  crossesMidnight: boolean;
  timeZone: string;
  services: Record<string, any>;
  photos: any[];
  courts: Court[];
  onboardingSource?: string;
  legacyPhoneReviewStatus?: LegacyPhoneReviewStatus;
  legacyPhoneReviewedAt?: any;
  legacyPhoneReviewedByUid?: string;
}

export type CatalogQueryErrorCode =
  | 'invalid-complex-id'
  | 'invalid-entity-id'
  | 'invalid-input'
  | 'cross-complex-blocked'
  | 'query-aborted'
  | 'not-found'
  | 'permission-denied'
  | 'duplicate-entity'
  | 'firestore-error';

export type CatalogQueryOperation =
  | 'fetch_complejo'
  | 'fetch_products'
  | 'fetch_product_by_id'
  | 'fetch_expense_items'
  | 'fetch_expense_categories'
  | 'fetch_expense_entities'
  | 'subscribe_catalog'
  | 'seed_expense_categories'
  | 'cache_lookup'
  | 'mutate_catalog';

export class CatalogQueryError extends Error {
  readonly code: CatalogQueryErrorCode;
  readonly operation: CatalogQueryOperation;
  readonly complexId?: string;
  readonly cause?: unknown;

  constructor(
    message: string,
    params: {
      code: CatalogQueryErrorCode;
      operation: CatalogQueryOperation;
      complexId?: string;
      cause?: unknown;
    }
  ) {
    super(message);
    this.name = 'CatalogQueryError';
    this.code = params.code;
    this.operation = params.operation;
    this.complexId = params.complexId;
    this.cause = params.cause;
  }
}

export interface CatalogQueryAdapter {
  fetchComplejoDoc(complexId: string, signal?: AbortSignal): Promise<CatalogRawRecord | null>;
  queryProductsByComplex(complexId: string, signal?: AbortSignal): Promise<CatalogRawRecord[]>;
  fetchProductById(productId: string, signal?: AbortSignal): Promise<CatalogRawRecord | null>;
  queryCategoriesByType(params: {
    complexId: string;
    catalogType: 'expense' | 'entity';
    signal?: AbortSignal;
  }): Promise<CatalogRawRecord[]>;
  fetchCategoryById(categoryId: string, signal?: AbortSignal): Promise<CatalogRawRecord | null>;
}

export interface CatalogSubscriptionAdapter {
  subscribeComplejoDoc(
    complexId: string,
    onData: (snap: ComplejoDocSnapshot) => void,
    onError: (err: unknown) => void
  ): () => void;
  subscribeProducts(
    complexId: string,
    onDocs: (docs: CatalogRawRecord[]) => void,
    onError: (err: unknown) => void
  ): () => void;
  subscribeCategoriesByType(
    complexId: string,
    catalogType: 'expense' | 'entity',
    onDocs: (docs: CatalogRawRecord[]) => void,
    onError: (err: unknown) => void
  ): () => void;
  getComplexCounterDoc(complexId: string): Promise<{ exists: boolean; data: Record<string, any> | null }>;
  getCurrentAuthUid?(): string | null;
  seedDefaultExpenseCategories?(complexId: string): Promise<ProductCategory[]>;
}

export interface CatalogMutationAdapter {
  queryAdapter: CatalogQueryAdapter;
  environment?: 'staging' | 'production';
  getCurrentAuthUid?(): string | null;
  serverTimestamp(): unknown;
  deleteField?(): unknown;
  generateId?(prefix: string): string;
  setComplejoMerge(complexId: string, payload: Record<string, any>): Promise<void>;
  setComplexPrivateOwnerMerge?(complexId: string, payload: Record<string, any>): Promise<void>;
  updateComplejoFields(complexId: string, patch: Record<string, any>): Promise<void>;
  fetchProductDoc(productId: string): Promise<CatalogRawRecord | null>;
  setProductDocMerge(productId: string, payload: Record<string, any>): Promise<void>;
  setProductDoc(productId: string, payload: Record<string, any>): Promise<void>;
  updateProductFields(productId: string, patch: Record<string, any>): Promise<void>;
  deleteProductDoc(productId: string): Promise<void>;
  fetchCategoryDoc(categoryId: string): Promise<CatalogRawRecord | null>;
  setCategoryDocMerge(categoryId: string, payload: Record<string, any>): Promise<void>;
  updateCategoryFields(categoryId: string, patch: Record<string, any>): Promise<void>;
  deleteCategoryDoc(categoryId: string): Promise<void>;
  setComplexCounterMerge(complexId: string, payload: Record<string, any>): Promise<void>;
  commitDefaultExpenseCategoriesBatch(params: {
    complexId: string;
    entries: Array<{ id: string; payload: Record<string, any> }>;
    counterPayload: Record<string, any>;
  }): Promise<void>;
  cascadeRenameExpenseCategoryItems?(params: {
    complexId: string;
    categoryId: string;
    previousName: string;
    newName: string;
  }): Promise<string[]>;
  checkProductHasHistoricalSales?(params: {
    complexId: string;
    productId: string;
  }): Promise<boolean>;
  appendInventoryMovement?(payload: Record<string, any>): Promise<void>;
  fetchComplexTimeZone?(complexId: string): Promise<string>;
  getNowParts?(timeZone: string): { ymd: string; hhmm: string };
}

export interface FetchComplexDocOptions {
  complexId: string;
  forceRefresh?: boolean;
  freshnessTtlMs?: number;
  signal?: AbortSignal;
  adapter?: CatalogQueryAdapter;
}

export interface FetchComplexDocResult {
  exists: boolean;
  complexId: string;
  data: CatalogRawRecord | null;
  fromCache: boolean;
  docsRead: number;
}

export interface FetchCatalogListOptions {
  complexId: string;
  forceRefresh?: boolean;
  freshnessTtlMs?: number;
  signal?: AbortSignal;
  adapter?: CatalogQueryAdapter;
}

export interface FetchProductsResult {
  products: Product[];
  fromCache: boolean;
  docsRead: number;
}

export interface FetchExpenseCategoriesResult {
  categories: ProductCategory[];
  fromCache: boolean;
  docsRead: number;
}

export interface FetchExpenseEntitiesResult {
  entities: ExpenseEntity[];
  fromCache: boolean;
  docsRead: number;
}

export interface FetchProductByIdOptions {
  complexId: string;
  productId: string;
  forceRefresh?: boolean;
  freshnessTtlMs?: number;
  signal?: AbortSignal;
  adapter?: CatalogQueryAdapter;
}

export interface FetchProductByIdResult {
  product: Product | null;
  found: boolean;
  accessDeniedByTenant: boolean;
  fromCache: boolean;
  docsRead: number;
}

export interface CatalogCacheInvalidationOptions {
  reason?: string;
  collections?: CatalogDomainCollection[];
  productIds?: string[];
  categoryIds?: string[];
  bumpEpoch?: boolean;
}

export interface CatalogCacheInvalidationEvent {
  complexId?: string;
  reason?: string;
  collections?: CatalogDomainCollection[];
  productIds?: string[];
  categoryIds?: string[];
  invalidatedAtMs: number;
}

export interface CatalogCacheStats {
  activeChannelCount: number;
  entityStoreCount: number;
  queryPageCount: number;
  retainedScopeCount: number;
}

export type SaveExpenseEntityInput = Partial<ExpenseEntity> & {
  name: string;
  type: ExpenseEntityType;
};

export type { Court, ExpenseEntity, ExpenseEntityType, Product, ProductBatch, ProductCategory };
