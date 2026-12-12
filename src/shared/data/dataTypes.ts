export type DataCollectionName =
  | 'bookings'
  | 'operations'
  | 'financial_movements'
  | 'transactions'
  | 'clients'
  | 'complejos'
  | 'products'
  | 'categories'
  | (string & {});

export type EntityProvenance =
  | 'live_listener'
  | 'mutation_patch'
  | 'point_lookup'
  | 'range_query'
  | 'paged_query'
  | 'window_query'
  | 'full_collection_query'
  | 'manual_seed';

export type EntityFidelity = 'raw' | 'transformed' | 'partial';

export type EntityRepresentation =
  | 'firestore_raw'
  | 'mapped_match'
  | 'partial_projection'
  | (string & {});

export interface EntityRef {
  complexId: string;
  collection: DataCollectionName;
  id: string;
}

export interface StoredEntityMetadata {
  complexId: string;
  collection: DataCollectionName;
  id: string;
  updatedAtMs: number;
  lastAccessedAtMs: number;
  sequence: number;
  provenance: EntityProvenance;
  fidelity: EntityFidelity;
  representation?: EntityRepresentation;
  sourceQueryKey?: string;
  cacheEpoch: number;
  forcedStale: boolean;
}

export interface StoredEntityEntry<T = Record<string, any>> {
  ref: EntityRef;
  data: T;
  meta: StoredEntityMetadata;
}

export type EntityUpsertMode = 'replace' | 'patch';

export interface UpsertEntityParams<T = Record<string, any>> {
  complexId: string;
  collection: DataCollectionName;
  documentId: string;
  data: T;
  provenance: EntityProvenance;
  fidelity?: EntityFidelity;
  representation?: EntityRepresentation;
  sourceQueryKey?: string;
  updatedAtMs?: number;
  expectedEpoch?: number;
  mode?: EntityUpsertMode;
  forceOverwrite?: boolean;
}

export interface UpsertEntitiesBatchParams<T = Record<string, any>> {
  complexId: string;
  collection: DataCollectionName;
  docs: ReadonlyArray<T & { id: string }>;
  provenance: EntityProvenance;
  fidelity?: EntityFidelity;
  representation?: EntityRepresentation;
  sourceQueryKey?: string;
  updatedAtMs?: number;
  expectedEpoch?: number;
  mode?: EntityUpsertMode;
  forceOverwrite?: boolean;
}

export interface PatchEntityParams<T = Record<string, any>> {
  complexId: string;
  collection: DataCollectionName;
  documentId: string;
  patch: Partial<T>;
  provenance?: EntityProvenance;
  sourceQueryKey?: string;
  updatedAtMs?: number;
  expectedEpoch?: number;
  insertIfMissing?: boolean;
  fidelity?: EntityFidelity;
  representation?: EntityRepresentation;
}

export interface UpsertEntityResult {
  stored: boolean;
  reason?:
    | 'stale_epoch'
    | 'older_timestamp'
    | 'lower_priority_provenance'
    | 'lower_fidelity'
    | 'not_found';
  key: string;
}

export interface GetEntityOptions {
  freshnessTtlMs?: number;
  nowMs?: number;
  allowStale?: boolean;
  requireCurrentEpoch?: boolean;
  minFidelity?: EntityFidelity;
  requiredRepresentation?: EntityRepresentation;
  touchAccess?: boolean;
}

export interface EntityStoreEvent {
  complexId: string;
  collection: DataCollectionName;
  documentId: string;
  reason?: string;
}

export interface EntityRetentionPolicy {
  maxEntitiesPerScope: number;
  maxTotalEntities: number;
  unreferencedMaxAgeMs: number;
  staleMaxAgeMs: number;
}

export interface EntityRetentionStats {
  totalEntities: number;
  scopeCount: number;
  evictedTotal: number;
  lastMaintenanceAtMs: number | null;
  policy: EntityRetentionPolicy;
}

export interface EntityStoreStats {
  totalEntities: number;
  byCollection: Record<string, number>;
  complexCount: number;
}

export type QueryCompleteness = 'none' | 'partial' | 'complete' | 'stale';

export type QueryStatus = 'idle' | 'loading' | 'success' | 'error';

export interface QuerySortSpec {
  field: string;
  direction: 'asc' | 'desc';
}

export interface QueryCoverageDateRange {
  startDate: string;
  endDate: string;
}

export interface QueryCoverageMetadata {
  kind: 'range' | 'time_window' | 'paged_list' | 'full_collection' | 'unbounded_filter' | 'point' | 'filtered_debtors';
  startDate?: string;
  endDate?: string;
  startMs?: number;
  endMs?: number;
  timeZone?: string;
  coveredRanges?: QueryCoverageDateRange[];
  missingRanges?: QueryCoverageDateRange[];
  excludesLegacyWithoutDate?: boolean;
  hasActiveListener?: boolean;
}

export interface QueryIdentityDescriptor {
  complexId: string;
  collection: DataCollectionName;
  namespace?: string;
  filters?: Record<string, unknown>;
  sort?: QuerySortSpec | QuerySortSpec[];
  pageSize?: number | 'unbounded';
}

export interface QueryPageRecord<TCursor = unknown> {
  pageIndex: number;
  docIds: string[];
  cursor: TCursor | null;
  previousCursor: TCursor | null;
  hasMore: boolean;
  rawDocCount: number;
  fetchedAtMs: number;
}

export interface QueryEntry<TCursor = unknown> {
  queryKey: string;
  complexId: string;
  collection: DataCollectionName;
  namespace?: string;
  filters: Record<string, unknown>;
  sort: QuerySortSpec[];
  pageSize: number | 'unbounded';
  pages: QueryPageRecord<TCursor>[];
  docIds: string[];
  nextCursor: TCursor | null;
  status: QueryStatus;
  error: unknown | null;
  hasMore: boolean;
  coverage: QueryCoverageMetadata;
  completeness: QueryCompleteness;
  updatedAtMs: number | null;
  forcedStale: boolean;
  epoch: number;
  missingEntityIds?: string[];
  integrityBroken?: boolean;
  extraMeta?: Record<string, unknown>;
}

export interface ResolveQueryItemsResult<T = Record<string, any>> {
  items: T[];
  missingDocIds: string[];
  staleOrIncompatibleDocIds: string[];
  isIntact: boolean;
  entry: QueryEntry<any> | null;
}

export interface ResolveQueryPagesResult<T = Record<string, any>, TCursor = unknown> {
  pages: Array<QueryPageRecord<TCursor> & { items: T[]; missingDocIds: string[] }>;
  missingDocIds: string[];
  staleOrIncompatibleDocIds: string[];
  isIntact: boolean;
  entry: QueryEntry<TCursor> | null;
}

export interface QueryInvalidationScope {
  complexId?: string;
  collection?: DataCollectionName | DataCollectionName[];
  namespace?: string;
  queryKeys?: string[];
  range?: QueryCoverageDateRange;
  ranges?: QueryCoverageDateRange[];
  timeWindowMs?: { startMs: number; endMs: number };
  reason?: string;
  createdSource?: string;
  mode?: 'stale' | 'evict';
  bumpEpoch?: boolean;
  predicate?: (entry: QueryEntry<any>) => boolean;
}

export interface QueryPageStoreStats {
  totalQueries: number;
  completeQueries: number;
  partialQueries: number;
  staleQueries: number;
  errorQueries: number;
  totalPages: number;
  queryKeys: string[];
}

export class DataStoreError extends Error {
  readonly code:
    | 'invalid-argument'
    | 'cross-complex-contamination'
    | 'conflict';
  readonly complexId?: string;
  readonly collection?: string;
  readonly documentId?: string;

  constructor(
    message: string,
    details: {
      code: 'invalid-argument' | 'cross-complex-contamination' | 'conflict';
      complexId?: string;
      collection?: string;
      documentId?: string;
    }
  ) {
    super(message);
    this.name = 'DataStoreError';
    this.code = details.code;
    this.complexId = details.complexId;
    this.collection = details.collection;
    this.documentId = details.documentId;
  }
}
