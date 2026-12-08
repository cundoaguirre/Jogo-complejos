import {
  assertValidScopeSegment,
  cloneEntityData,
  EntityStore,
  sharedEntityStore,
} from './entityStore';
import type {
  DataCollectionName,
  EntityFidelity,
  EntityProvenance,
  EntityRepresentation,
  GetEntityOptions,
  QueryCompleteness,
  QueryCoverageDateRange,
  QueryCoverageMetadata,
  QueryEntry,
  QueryIdentityDescriptor,
  QueryInvalidationScope,
  QueryPageRecord,
  QueryPageStoreStats,
  QuerySortSpec,
  ResolveQueryItemsResult,
  ResolveQueryPagesResult,
} from './dataTypes';

function normalizeSortSpec(sort?: QuerySortSpec | QuerySortSpec[]): QuerySortSpec[] {
  if (!sort) return [];
  const arr = Array.isArray(sort) ? sort : [sort];
  return arr
    .filter((s) => s && typeof s.field === 'string' && s.field.trim() !== '')
    .map((s) => ({
      field: s.field.trim(),
      direction: s.direction === 'asc' ? ('asc' as const) : ('desc' as const),
    }));
}

function stableNormalizeValue(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (value instanceof Date) return value.toISOString();
  if (
    typeof value === 'object' &&
    typeof (value as any).toMillis === 'function'
  ) {
    return { __tsMs: (value as any).toMillis() };
  }
  if (value instanceof Set) {
    return Array.from(value.values())
      .map(stableNormalizeValue)
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  }
  if (Array.isArray(value)) {
    return value.map(stableNormalizeValue);
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    const keys = Object.keys(value as Record<string, unknown>).sort();
    for (const k of keys) {
      const v = (value as Record<string, unknown>)[k];
      if (v === undefined) continue;
      out[k] = stableNormalizeValue(v);
    }
    return out;
  }
  return value;
}

export function normalizeQueryFilters(filters?: Record<string, unknown>): Record<string, unknown> {
  if (!filters || typeof filters !== 'object') return {};
  return stableNormalizeValue(filters) as Record<string, unknown>;
}

/**
 * Construye una clave canónica y determinista para una query independiente del orden
 * de las propiedades en `filters`, aislando estrictamente complejo, colección, namespace,
 * filtros, orden y tamaño de página.
 */
export function buildCanonicalQueryKey(descriptor: QueryIdentityDescriptor): string {
  const cleanComplexId = assertValidScopeSegment(descriptor.complexId, 'complexId');
  const cleanCollection = assertValidScopeSegment(descriptor.collection, 'collection', {
    complexId: cleanComplexId,
  });
  const namespace = descriptor.namespace ? String(descriptor.namespace).trim() : 'default';
  const filters = normalizeQueryFilters(descriptor.filters);
  const sort = normalizeSortSpec(descriptor.sort);
  const pageSize = descriptor.pageSize ?? 'unbounded';

  return JSON.stringify({
    complexId: cleanComplexId,
    collection: cleanCollection,
    namespace,
    filters,
    sort,
    pageSize,
  });
}

function doesIsoRangeOverlap(a: QueryCoverageDateRange, b: QueryCoverageDateRange): boolean {
  return a.startDate <= b.endDate && b.startDate <= a.endDate;
}

function defaultProvenanceForCoverage(coverage: QueryCoverageMetadata): EntityProvenance {
  switch (coverage.kind) {
    case 'range':
      return 'range_query';
    case 'time_window':
      return 'window_query';
    case 'paged_list':
      return 'paged_query';
    case 'full_collection':
      return 'full_collection_query';
    case 'point':
      return 'point_lookup';
    case 'unbounded_filter':
    default:
      return 'range_query';
  }
}

function deduplicateDocIds(ids: ReadonlyArray<string>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const rawId of ids) {
    const clean = String(rawId ?? '').trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function cloneCoverage(coverage: QueryCoverageMetadata): QueryCoverageMetadata {
  return {
    ...coverage,
    ...(coverage.coveredRanges
      ? { coveredRanges: coverage.coveredRanges.map((r) => ({ ...r })) }
      : {}),
    ...(coverage.missingRanges
      ? { missingRanges: coverage.missingRanges.map((r) => ({ ...r })) }
      : {}),
  };
}

function cloneQueryEntry<TCursor>(entry: QueryEntry<TCursor>): QueryEntry<TCursor> {
  return {
    ...entry,
    filters: cloneEntityData(entry.filters),
    sort: entry.sort.map((s) => ({ ...s })),
    pages: entry.pages.map((p) => ({
      ...p,
      docIds: [...p.docIds],
    })),
    docIds: [...entry.docIds],
    coverage: cloneCoverage(entry.coverage),
    ...(entry.missingEntityIds ? { missingEntityIds: [...entry.missingEntityIds] } : {}),
    ...(entry.extraMeta ? { extraMeta: cloneEntityData(entry.extraMeta) } : {}),
  };
}

function doesQueryMatchInvalidationScope(
  entry: QueryEntry<any>,
  scope: QueryInvalidationScope
): boolean {
  if (scope.complexId && entry.complexId !== scope.complexId) {
    return false;
  }

  if (scope.collection !== undefined) {
    const allowedCols = Array.isArray(scope.collection) ? scope.collection : [scope.collection];
    if (!allowedCols.includes(entry.collection)) {
      return false;
    }
  }

  if (scope.namespace && entry.namespace !== scope.namespace) {
    return false;
  }

  if (scope.queryKeys && scope.queryKeys.length > 0 && !scope.queryKeys.includes(entry.queryKey)) {
    return false;
  }

  const targetRanges: QueryCoverageDateRange[] = [];
  if (scope.range) {
    targetRanges.push(scope.range);
  }
  if (scope.ranges && scope.ranges.length > 0) {
    for (const r of scope.ranges) {
      if (r) targetRanges.push(r);
    }
  }

  if (targetRanges.length > 0) {
    const cov = entry.coverage;
    if (cov.kind === 'range' && cov.startDate && cov.endDate) {
      const entryRange = { startDate: cov.startDate, endDate: cov.endDate };
      if (!targetRanges.some((r) => doesIsoRangeOverlap(entryRange, r))) {
        return false;
      }
    } else if (cov.kind === 'paged_list') {
      const boundStart = cov.startDate ?? '0000-01-01';
      const boundEnd = cov.endDate ?? '9999-12-31';
      const entryRange = { startDate: boundStart, endDate: boundEnd };
      if (!targetRanges.some((r) => doesIsoRangeOverlap(entryRange, r))) {
        return false;
      }
    } else if (cov.kind === 'time_window' && cov.startDate && cov.endDate) {
      const entryRange = { startDate: cov.startDate, endDate: cov.endDate };
      if (!targetRanges.some((r) => doesIsoRangeOverlap(entryRange, r))) {
        return false;
      }
    }
  }

  if (scope.timeWindowMs) {
    const cov = entry.coverage;
    if (cov.startMs !== undefined && cov.endMs !== undefined) {
      if (cov.endMs < scope.timeWindowMs.startMs || cov.startMs > scope.timeWindowMs.endMs) {
        return false;
      }
    }
  }

  if (scope.predicate && !scope.predicate(cloneQueryEntry(entry))) {
    return false;
  }

  return true;
}

export interface SetCompleteResultParams<
  T extends Record<string, any> & { id: string } = Record<string, any> & { id: string },
  TCursor = unknown,
> {
  descriptor: QueryIdentityDescriptor;
  docs?: ReadonlyArray<T>;
  docIds?: ReadonlyArray<string>;
  completeness?: 'complete' | 'partial';
  coverage: QueryCoverageMetadata;
  hasMore?: boolean;
  nextCursor?: TCursor | null;
  rawDocCount?: number;
  updatedAtMs?: number;
  expectedEpoch?: number;
  provenance?: EntityProvenance;
  fidelity?: EntityFidelity;
  representation?: EntityRepresentation;
  skipEntityUpsert?: boolean;
  extraMeta?: Record<string, unknown>;
  maxEntriesInNamespace?: number;
}

export interface AppendQueryPageParams<
  T extends Record<string, any> & { id: string } = Record<string, any> & { id: string },
  TCursor = unknown,
> {
  descriptor: QueryIdentityDescriptor;
  pageIndex?: number;
  docs?: ReadonlyArray<T>;
  docIds?: ReadonlyArray<string>;
  cursor?: TCursor | null;
  previousCursor?: TCursor | null;
  hasMore: boolean;
  rawDocCount?: number;
  coverage?: QueryCoverageMetadata;
  reset?: boolean;
  updatedAtMs?: number;
  expectedEpoch?: number;
  provenance?: EntityProvenance;
  fidelity?: EntityFidelity;
  representation?: EntityRepresentation;
  skipEntityUpsert?: boolean;
  extraMeta?: Record<string, unknown>;
}

/**
 * Store transversal de consultas y páginas independiente del `EntityStore`:
 * - Indexa cada consulta por su clave canónica `(complexId, collection, namespace, filters, sort, pageSize)`.
 * - Almacena únicamente referencias ordenadas de IDs (`docIds`), páginas (`pages`), cursores,
 *   estado (`loading | error | success`), `hasMore`, cobertura y completitud (`none | partial | complete | stale`).
 * - Los documentos sueltos almacenados en `EntityStore` jamás convierten una query en `complete`.
 * - Distingue eliminación de dominio (poda referencias) vs evicción de memoria (marca integridad rota/stale
 *   para impedir devolver páginas incompletas como íntegras).
 */
export class QueryPageStore {
  private readonly queriesByKey = new Map<string, QueryEntry<any>>();
  private readonly unsubscribeDelete: () => void;
  private readonly unsubscribeEvict: () => void;
  private readonly unregisterProtectedProvider: () => void;

  constructor(private readonly entityStore: EntityStore = sharedEntityStore) {
    this.unsubscribeDelete = this.entityStore.onEntityDeleted((event) => {
      this.pruneDeletedEntityReferences(event.complexId, event.collection, event.documentId);
    });
    this.unsubscribeEvict = this.entityStore.onEntityEvicted((event) => {
      this.markEvictedEntityReferences(event.complexId, event.collection, event.documentId);
    });
    this.unregisterProtectedProvider = this.entityStore.registerProtectedProvider(
      'query_page_store_active_refs',
      'referenced',
      (complexId, collection) => this.collectReferencedDocIds(complexId, collection)
    );
  }

  dispose(): void {
    this.unsubscribeDelete();
    this.unsubscribeEvict();
    this.unregisterProtectedProvider();
  }

  buildKey(descriptor: QueryIdentityDescriptor): string {
    return buildCanonicalQueryKey(descriptor);
  }

  private collectReferencedDocIds(
    complexId: string,
    collection: DataCollectionName
  ): ReadonlySet<string> {
    const out = new Set<string>();
    const currentEpoch = this.entityStore.getCollectionEpoch(complexId, collection);
    for (const entry of this.queriesByKey.values()) {
      if (entry.complexId !== complexId || entry.collection !== collection) continue;
      if (
        entry.forcedStale ||
        entry.integrityBroken ||
        entry.completeness === 'stale' ||
        entry.epoch !== currentEpoch
      ) {
        continue;
      }
      for (const id of entry.docIds) {
        out.add(id);
      }
    }
    return out;
  }

  private pruneDeletedEntityReferences(
    complexId: string,
    collection: DataCollectionName,
    documentId: string
  ): void {
    for (const entry of this.queriesByKey.values()) {
      if (entry.complexId !== complexId || entry.collection !== collection) continue;
      if (!entry.docIds.includes(documentId)) continue;

      entry.docIds = entry.docIds.filter((id) => id !== documentId);
      entry.pages = entry.pages.map((p) => ({
        ...p,
        docIds: p.docIds.filter((id) => id !== documentId),
      }));
      if (entry.missingEntityIds) {
        entry.missingEntityIds = entry.missingEntityIds.filter((id) => id !== documentId);
        if (entry.missingEntityIds.length === 0) {
          entry.missingEntityIds = undefined;
          entry.integrityBroken = false;
        }
      }
    }
  }

  private markEvictedEntityReferences(
    complexId: string,
    collection: DataCollectionName,
    documentId: string
  ): void {
    for (const entry of this.queriesByKey.values()) {
      if (entry.complexId !== complexId || entry.collection !== collection) continue;
      if (!entry.docIds.includes(documentId)) continue;

      const missing = new Set(entry.missingEntityIds ?? []);
      missing.add(documentId);
      entry.missingEntityIds = Array.from(missing);
      entry.integrityBroken = true;
      entry.forcedStale = true;
      entry.completeness = 'stale';
    }
  }

  private createSkeletonEntry<TCursor>(
    descriptor: QueryIdentityDescriptor,
    coverage?: QueryCoverageMetadata
  ): QueryEntry<TCursor> {
    const queryKey = buildCanonicalQueryKey(descriptor);
    const cleanComplexId = assertValidScopeSegment(descriptor.complexId, 'complexId');
    const cleanCollection = assertValidScopeSegment(descriptor.collection, 'collection', {
      complexId: cleanComplexId,
    });
    const currentEpoch = this.entityStore.getCollectionEpoch(cleanComplexId, cleanCollection);

    return {
      queryKey,
      complexId: cleanComplexId,
      collection: cleanCollection,
      namespace: descriptor.namespace ? String(descriptor.namespace).trim() : 'default',
      filters: normalizeQueryFilters(descriptor.filters),
      sort: normalizeSortSpec(descriptor.sort),
      pageSize: descriptor.pageSize ?? 'unbounded',
      pages: [],
      docIds: [],
      nextCursor: null,
      status: 'idle',
      error: null,
      hasMore: false,
      coverage: coverage ? cloneCoverage(coverage) : { kind: 'paged_list' },
      completeness: 'none',
      updatedAtMs: null,
      forcedStale: false,
      epoch: currentEpoch,
      integrityBroken: false,
    };
  }

  private evictNamespaceOverflow(
    complexId: string,
    collection: DataCollectionName,
    namespace: string,
    maxEntries: number
  ): void {
    if (maxEntries <= 0) return;
    const candidates: QueryEntry<any>[] = [];
    for (const entry of this.queriesByKey.values()) {
      if (
        entry.complexId === complexId &&
        entry.collection === collection &&
        entry.namespace === namespace
      ) {
        candidates.push(entry);
      }
    }
    if (candidates.length <= maxEntries) return;
    candidates.sort((a, b) => (a.updatedAtMs ?? 0) - (b.updatedAtMs ?? 0));
    const toRemove = candidates.length - maxEntries;
    for (let i = 0; i < toRemove; i++) {
      this.queriesByKey.delete(candidates[i].queryKey);
    }
  }

  setLoading(
    descriptor: QueryIdentityDescriptor,
    options?: {
      coverage?: QueryCoverageMetadata;
      clearExisting?: boolean;
      extraMeta?: Record<string, unknown>;
    }
  ): QueryEntry<any> {
    const queryKey = buildCanonicalQueryKey(descriptor);
    const existing = this.queriesByKey.get(queryKey);
    const base =
      existing && !options?.clearExisting
        ? existing
        : this.createSkeletonEntry(descriptor, options?.coverage);

    base.status = 'loading';
    base.error = null;
    if (options?.coverage) {
      base.coverage = cloneCoverage(options.coverage);
    }
    if (options?.extraMeta) {
      base.extraMeta = { ...(base.extraMeta ?? {}), ...cloneEntityData(options.extraMeta) };
    }

    this.queriesByKey.set(queryKey, base);
    return cloneQueryEntry(base);
  }

  setError(
    descriptor: QueryIdentityDescriptor,
    error: unknown,
    options?: { coverage?: QueryCoverageMetadata }
  ): QueryEntry<any> {
    const queryKey = buildCanonicalQueryKey(descriptor);
    const entry =
      this.queriesByKey.get(queryKey) ?? this.createSkeletonEntry(descriptor, options?.coverage);

    entry.status = 'error';
    entry.error = error;
    if (options?.coverage) {
      entry.coverage = cloneCoverage(options.coverage);
    }

    this.queriesByKey.set(queryKey, entry);
    return cloneQueryEntry(entry);
  }

  setCompleteResult<
    T extends Record<string, any> & { id: string },
    TCursor = unknown,
  >(params: SetCompleteResultParams<T, TCursor>): { stored: boolean; entry: QueryEntry<TCursor> | null } {
    const queryKey = buildCanonicalQueryKey(params.descriptor);
    const cleanComplexId = assertValidScopeSegment(params.descriptor.complexId, 'complexId');
    const cleanCollection = assertValidScopeSegment(params.descriptor.collection, 'collection', {
      complexId: cleanComplexId,
    });
    const currentEpoch = this.entityStore.getCollectionEpoch(cleanComplexId, cleanCollection);

    if (params.expectedEpoch !== undefined && params.expectedEpoch !== currentEpoch) {
      return { stored: false, entry: null };
    }

    const updatedAtMs = params.updatedAtMs ?? Date.now();
    const docs = params.docs ?? [];
    if (docs.length > 0 && !params.skipEntityUpsert) {
      this.entityStore.upsertEntities({
        complexId: cleanComplexId,
        collection: cleanCollection,
        docs,
        provenance: params.provenance ?? defaultProvenanceForCoverage(params.coverage),
        fidelity: params.fidelity,
        representation: params.representation,
        sourceQueryKey: queryKey,
        updatedAtMs,
        expectedEpoch: params.expectedEpoch,
      });
    }

    const orderedDocIds = deduplicateDocIds(
      params.docIds ?? docs.map((d) => String(d.id))
    );
    const hasMore = Boolean(params.hasMore);
    const resolvedCompleteness: QueryCompleteness =
      hasMore || params.completeness === 'partial' ? 'partial' : 'complete';

    const page: QueryPageRecord<TCursor> = {
      pageIndex: 0,
      docIds: orderedDocIds,
      previousCursor: null,
      cursor: params.nextCursor ?? null,
      hasMore,
      rawDocCount: params.rawDocCount ?? orderedDocIds.length,
      fetchedAtMs: updatedAtMs,
    };

    const entry = this.createSkeletonEntry<TCursor>(params.descriptor, params.coverage);
    entry.pages = [page];
    entry.docIds = orderedDocIds;
    entry.nextCursor = hasMore ? (params.nextCursor ?? null) : null;
    entry.status = 'success';
    entry.error = null;
    entry.hasMore = hasMore;
    entry.coverage = cloneCoverage(params.coverage);
    entry.completeness = resolvedCompleteness;
    entry.updatedAtMs = updatedAtMs;
    entry.forcedStale = false;
    entry.integrityBroken = false;
    entry.missingEntityIds = undefined;
    entry.epoch = currentEpoch;
    if (params.extraMeta) {
      entry.extraMeta = cloneEntityData(params.extraMeta);
    }

    this.queriesByKey.set(queryKey, entry);

    if (params.maxEntriesInNamespace !== undefined) {
      this.evictNamespaceOverflow(
        cleanComplexId,
        cleanCollection,
        entry.namespace ?? 'default',
        params.maxEntriesInNamespace
      );
    }

    return { stored: true, entry: cloneQueryEntry(entry) };
  }

  /**
   * Inserta o actualiza de forma segura una única entidad dentro de una query `complete` ya existente
   * e íntegra (por ejemplo, `FULL_COMPLEX` ordenada por `documentId()`), preservando orden y completitud
   * sin re-descargar la colección completa. Devuelve `updated: false` si la query no existe, no está completa
   * o perdió integridad/frescura.
   */
  upsertDocIntoCompleteQuery<
    T extends Record<string, any> & { id: string },
  >(params: {
    descriptor: QueryIdentityDescriptor;
    doc: T;
    sortByDocIdAsc?: boolean;
    updatedAtMs?: number;
    provenance?: EntityProvenance;
    fidelity?: EntityFidelity;
    representation?: EntityRepresentation;
  }): { updated: boolean; reason?: string } {
    const queryKey = buildCanonicalQueryKey(params.descriptor);
    const entry = this.queriesByKey.get(queryKey);
    if (!entry) {
      return { updated: false, reason: 'query_not_found' };
    }
    const currentEpoch = this.entityStore.getCollectionEpoch(entry.complexId, entry.collection);
    if (
      entry.status !== 'success' ||
      entry.completeness !== 'complete' ||
      entry.forcedStale ||
      entry.integrityBroken ||
      entry.epoch !== currentEpoch
    ) {
      return { updated: false, reason: 'query_not_intact_complete' };
    }

    const docId = String(params.doc?.id || '').trim();
    if (!docId) {
      return { updated: false, reason: 'invalid_doc_id' };
    }

    const updatedAtMs = params.updatedAtMs ?? Date.now();
    const upsertRes = this.entityStore.upsertEntity({
      complexId: entry.complexId,
      collection: entry.collection,
      documentId: docId,
      data: params.doc,
      provenance: params.provenance ?? 'mutation_patch',
      fidelity: params.fidelity ?? 'raw',
      representation: params.representation ?? 'firestore_raw',
      sourceQueryKey: queryKey,
      updatedAtMs,
      forceOverwrite: true,
    });
    if (!upsertRes.stored) {
      return { updated: false, reason: upsertRes.reason || 'entity_upsert_rejected' };
    }

    if (!entry.docIds.includes(docId)) {
      const nextDocIds = [...entry.docIds, docId];
      if (params.sortByDocIdAsc) {
        nextDocIds.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      }
      entry.docIds = nextDocIds;
      if (entry.pages.length <= 1) {
        if (entry.pages.length === 0) {
          entry.pages = [
            {
              pageIndex: 0,
              docIds: [...nextDocIds],
              previousCursor: null,
              cursor: null,
              hasMore: false,
              rawDocCount: nextDocIds.length,
              fetchedAtMs: updatedAtMs,
            },
          ];
        } else {
          entry.pages[0] = {
            ...entry.pages[0],
            docIds: [...nextDocIds],
            rawDocCount: nextDocIds.length,
            fetchedAtMs: updatedAtMs,
          };
        }
      } else {
        const lastIdx = entry.pages.length - 1;
        entry.pages[lastIdx] = {
          ...entry.pages[lastIdx],
          docIds: [...entry.pages[lastIdx].docIds, docId],
          rawDocCount: entry.pages[lastIdx].rawDocCount + 1,
          fetchedAtMs: updatedAtMs,
        };
      }
    }

    return { updated: true };
  }

  appendPage<
    T extends Record<string, any> & { id: string },
    TCursor = unknown,
  >(params: AppendQueryPageParams<T, TCursor>): { stored: boolean; entry: QueryEntry<TCursor> | null } {
    const queryKey = buildCanonicalQueryKey(params.descriptor);
    const cleanComplexId = assertValidScopeSegment(params.descriptor.complexId, 'complexId');
    const cleanCollection = assertValidScopeSegment(params.descriptor.collection, 'collection', {
      complexId: cleanComplexId,
    });
    const currentEpoch = this.entityStore.getCollectionEpoch(cleanComplexId, cleanCollection);

    if (params.expectedEpoch !== undefined && params.expectedEpoch !== currentEpoch) {
      return { stored: false, entry: null };
    }

    const existing = this.queriesByKey.get(queryKey) as QueryEntry<TCursor> | undefined;
    const isFollowUpPage =
      !params.reset &&
      ((params.pageIndex !== undefined && params.pageIndex > 0) ||
        (params.previousCursor !== undefined && params.previousCursor !== null));

    // Nunca fabricar una página 0 rota a partir de una página 2+ si la consulta anterior fue evictada,
    // venció su epoch o perdió integridad.
    if (
      isFollowUpPage &&
      (!existing ||
        existing.epoch !== currentEpoch ||
        existing.forcedStale ||
        existing.integrityBroken ||
        existing.completeness === 'stale' ||
        existing.pages.length === 0)
    ) {
      return { stored: false, entry: null };
    }

    const updatedAtMs = params.updatedAtMs ?? Date.now();
    const docs = params.docs ?? [];
    if (docs.length > 0 && !params.skipEntityUpsert) {
      this.entityStore.upsertEntities({
        complexId: cleanComplexId,
        collection: cleanCollection,
        docs,
        provenance: params.provenance ?? 'paged_query',
        fidelity: params.fidelity,
        representation: params.representation,
        sourceQueryKey: queryKey,
        updatedAtMs,
        expectedEpoch: params.expectedEpoch,
      });
    }

    const pageDocIds = deduplicateDocIds(
      params.docIds ?? docs.map((d) => String(d.id))
    );

    const shouldReset =
      Boolean(params.reset) || !existing || existing.epoch !== currentEpoch;

    const entry = shouldReset
      ? this.createSkeletonEntry<TCursor>(params.descriptor, params.coverage ?? { kind: 'paged_list' })
      : existing!;

    const targetPageIndex =
      params.pageIndex !== undefined ? params.pageIndex : entry.pages.length;

    const newPage: QueryPageRecord<TCursor> = {
      pageIndex: targetPageIndex,
      docIds: pageDocIds,
      previousCursor: params.previousCursor ?? null,
      cursor: params.cursor ?? null,
      hasMore: Boolean(params.hasMore),
      rawDocCount: params.rawDocCount ?? pageDocIds.length,
      fetchedAtMs: updatedAtMs,
    };

    const existingIdx = entry.pages.findIndex((p) => p.pageIndex === targetPageIndex);
    if (existingIdx >= 0) {
      entry.pages[existingIdx] = newPage;
    } else {
      entry.pages.push(newPage);
      entry.pages.sort((a, b) => a.pageIndex - b.pageIndex);
    }

    entry.docIds = deduplicateDocIds(entry.pages.flatMap((p) => p.docIds));
    entry.nextCursor = params.hasMore ? (params.cursor ?? null) : null;
    entry.hasMore = Boolean(params.hasMore);
    entry.status = 'success';
    entry.error = null;
    if (params.coverage) {
      entry.coverage = cloneCoverage(params.coverage);
    }
    entry.completeness =
      params.hasMore || entry.coverage.kind === 'unbounded_filter'
        ? 'partial'
        : 'complete';
    entry.updatedAtMs = updatedAtMs;
    entry.forcedStale = false;
    entry.integrityBroken = false;
    entry.missingEntityIds = undefined;
    entry.epoch = currentEpoch;
    if (params.extraMeta) {
      entry.extraMeta = { ...(entry.extraMeta ?? {}), ...cloneEntityData(params.extraMeta) };
    }

    this.queriesByKey.set(queryKey, entry);
    return { stored: true, entry: cloneQueryEntry(entry) };
  }

  /**
   * Incorpora un `documentId` recién persistido dentro de una entrada `complete` e íntegra
   * (p. ej. `FULL_COMPLEX`) sin invalidar ni perder las garantías de frescura/completitud.
   * Si la consulta no existe, está stale o perdió integridad, no hace nada.
   */
  appendDocIdToIntactCompleteQuery(
    descriptor: QueryIdentityDescriptor,
    documentId: string,
    options?: { updatedAtMs?: number }
  ): boolean {
    const cleanDocId = String(documentId ?? '').trim();
    if (!cleanDocId) return false;

    const queryKey = buildCanonicalQueryKey(descriptor);
    const entry = this.queriesByKey.get(queryKey);
    if (!entry) return false;

    const currentEpoch = this.entityStore.getCollectionEpoch(entry.complexId, entry.collection);
    if (
      entry.forcedStale ||
      entry.integrityBroken ||
      entry.completeness !== 'complete' ||
      entry.status !== 'success' ||
      entry.epoch !== currentEpoch
    ) {
      return false;
    }

    if (
      !this.entityStore.hasEntity(entry.complexId, entry.collection, cleanDocId, {
        allowStale: false,
        minFidelity: 'raw',
        touchAccess: false,
      })
    ) {
      return false;
    }

    if (!entry.docIds.includes(cleanDocId)) {
      entry.docIds = [...entry.docIds, cleanDocId];
      if (entry.pages.length > 0) {
        const lastIdx = entry.pages.length - 1;
        entry.pages = entry.pages.map((p, idx) =>
          idx === lastIdx ? { ...p, docIds: [...p.docIds, cleanDocId] } : p
        );
      } else {
        entry.pages = [
          {
            pageIndex: 0,
            docIds: [cleanDocId],
            previousCursor: null,
            cursor: null,
            hasMore: false,
            rawDocCount: 1,
            fetchedAtMs: options?.updatedAtMs ?? entry.updatedAtMs ?? Date.now(),
          },
        ];
      }
    }

    if (options?.updatedAtMs !== undefined) {
      entry.updatedAtMs = options.updatedAtMs;
    }
    return true;
  }

  /**
   * Remueve un `documentId` eliminado explícitamente de una entrada `complete` e íntegra
   * (p. ej. `FULL_COMPLEX` tras `deleteBookingFromCache`) sin disparar relectura completa.
   */
  removeDocIdFromIntactCompleteQuery(
    descriptor: QueryIdentityDescriptor,
    documentId: string,
    options?: { updatedAtMs?: number }
  ): boolean {
    const cleanDocId = String(documentId ?? '').trim();
    if (!cleanDocId) return false;

    const queryKey = buildCanonicalQueryKey(descriptor);
    const entry = this.queriesByKey.get(queryKey);
    if (!entry) return false;

    const currentEpoch = this.entityStore.getCollectionEpoch(entry.complexId, entry.collection);
    if (
      entry.forcedStale ||
      entry.integrityBroken ||
      entry.completeness !== 'complete' ||
      entry.status !== 'success' ||
      entry.epoch !== currentEpoch
    ) {
      return false;
    }

    if (!entry.docIds.includes(cleanDocId)) {
      return false;
    }

    entry.docIds = entry.docIds.filter((id) => id !== cleanDocId);
    entry.pages = entry.pages.map((p) =>
      p.docIds.includes(cleanDocId)
        ? { ...p, docIds: p.docIds.filter((id) => id !== cleanDocId) }
        : p
    );
    if (options?.updatedAtMs !== undefined) {
      entry.updatedAtMs = options.updatedAtMs;
    }
    return true;
  }

  getQuery<TCursor = unknown>(queryKey: string): QueryEntry<TCursor> | null {
    const entry = this.queriesByKey.get(queryKey);
    return entry ? cloneQueryEntry<TCursor>(entry) : null;
  }

  findQuery<TCursor = unknown>(descriptor: QueryIdentityDescriptor): QueryEntry<TCursor> | null {
    return this.getQuery<TCursor>(buildCanonicalQueryKey(descriptor));
  }

  isFresh(
    entry: QueryEntry<any>,
    options?: {
      freshnessTtlMs?: number;
      nowMs?: number;
      requireCurrentEpoch?: boolean;
      verifyEntitiesIntact?: boolean;
      minFidelity?: EntityFidelity;
    }
  ): boolean {
    if (!entry) return false;
    if (entry.forcedStale || entry.integrityBroken || entry.completeness === 'stale') return false;
    if (entry.missingEntityIds && entry.missingEntityIds.length > 0) return false;
    if (entry.completeness === 'none' || entry.status === 'error') return false;
    if (options?.requireCurrentEpoch ?? true) {
      const currentEpoch = this.entityStore.getCollectionEpoch(entry.complexId, entry.collection);
      if (entry.epoch !== currentEpoch) return false;
    }
    if (options?.freshnessTtlMs !== undefined) {
      const nowMs = options.nowMs ?? Date.now();
      if (
        options.freshnessTtlMs < 0 ||
        entry.updatedAtMs === null ||
        nowMs - entry.updatedAtMs > options.freshnessTtlMs
      ) {
        return false;
      }
    }
    if (options?.verifyEntitiesIntact) {
      for (const docId of entry.docIds) {
        if (
          !this.entityStore.hasEntity(entry.complexId, entry.collection, docId, {
            allowStale: false,
            minFidelity: options.minFidelity,
            nowMs: options.nowMs,
          })
        ) {
          return false;
        }
      }
    }
    return true;
  }

  /**
   * Resuelve todas las entidades de una query comprobando integridad referencial y fidelidad.
   * Si alguna entidad referenciada desapareció de memoria por evicción, marca la query como
   * `stale` / `integrityBroken = true` para evitar servir resultados incompletos silenciosamente.
   */
  resolveEntriesStrict<T extends Record<string, any> = Record<string, any>>(
    queryKeyOrDescriptor: string | QueryIdentityDescriptor,
    options?: GetEntityOptions
  ): ResolveQueryItemsResult<T> {
    const queryKey =
      typeof queryKeyOrDescriptor === 'string'
        ? queryKeyOrDescriptor
        : buildCanonicalQueryKey(queryKeyOrDescriptor);
    const entry = this.queriesByKey.get(queryKey);
    if (!entry) {
      return {
        items: [],
        missingDocIds: [],
        staleOrIncompatibleDocIds: [],
        isIntact: false,
        entry: null,
      };
    }

    const items: T[] = [];
    const missingDocIds: string[] = [];
    const staleOrIncompatibleDocIds: string[] = [];

    for (const docId of entry.docIds) {
      const doc = this.entityStore.getEntity<T>(entry.complexId, entry.collection, docId, options);
      if (doc) {
        items.push(doc);
        continue;
      }
      const existsAtAnyFidelity = this.entityStore.hasEntity(
        entry.complexId,
        entry.collection,
        docId,
        { allowStale: true, touchAccess: false }
      );
      if (!existsAtAnyFidelity) {
        missingDocIds.push(docId);
      } else {
        staleOrIncompatibleDocIds.push(docId);
      }
    }

    if (missingDocIds.length > 0) {
      const mergedMissing = new Set([...(entry.missingEntityIds ?? []), ...missingDocIds]);
      entry.missingEntityIds = Array.from(mergedMissing);
      entry.integrityBroken = true;
      entry.forcedStale = true;
      entry.completeness = 'stale';
    }

    const isIntact =
      !entry.integrityBroken &&
      missingDocIds.length === 0 &&
      staleOrIncompatibleDocIds.length === 0;

    return {
      items,
      missingDocIds,
      staleOrIncompatibleDocIds,
      isIntact,
      entry: cloneQueryEntry(entry),
    };
  }

  resolvePagesStrict<T extends Record<string, any> = Record<string, any>, TCursor = unknown>(
    queryKeyOrDescriptor: string | QueryIdentityDescriptor,
    options?: GetEntityOptions
  ): ResolveQueryPagesResult<T, TCursor> {
    const queryKey =
      typeof queryKeyOrDescriptor === 'string'
        ? queryKeyOrDescriptor
        : buildCanonicalQueryKey(queryKeyOrDescriptor);
    const entry = this.queriesByKey.get(queryKey) as QueryEntry<TCursor> | undefined;
    if (!entry) {
      return {
        pages: [],
        missingDocIds: [],
        staleOrIncompatibleDocIds: [],
        isIntact: false,
        entry: null,
      };
    }

    const missingSet = new Set<string>();
    const staleSet = new Set<string>();
    const pages = entry.pages.map((page) => {
      const pageItems: T[] = [];
      const pageMissing: string[] = [];
      for (const docId of page.docIds) {
        const doc = this.entityStore.getEntity<T>(entry.complexId, entry.collection, docId, options);
        if (doc) {
          pageItems.push(doc);
          continue;
        }
        const existsAtAny = this.entityStore.hasEntity(entry.complexId, entry.collection, docId, {
          allowStale: true,
          touchAccess: false,
        });
        if (!existsAtAny) {
          pageMissing.push(docId);
          missingSet.add(docId);
        } else {
          staleSet.add(docId);
        }
      }
      return {
        ...page,
        docIds: [...page.docIds],
        items: pageItems,
        missingDocIds: pageMissing,
      };
    });

    const missingDocIds = Array.from(missingSet);
    const staleOrIncompatibleDocIds = Array.from(staleSet);
    if (missingDocIds.length > 0) {
      const mergedMissing = new Set([...(entry.missingEntityIds ?? []), ...missingDocIds]);
      entry.missingEntityIds = Array.from(mergedMissing);
      entry.integrityBroken = true;
      entry.forcedStale = true;
      entry.completeness = 'stale';
    }

    const isIntact =
      !entry.integrityBroken &&
      missingDocIds.length === 0 &&
      staleOrIncompatibleDocIds.length === 0;

    return {
      pages,
      missingDocIds,
      staleOrIncompatibleDocIds,
      isIntact,
      entry: cloneQueryEntry(entry),
    };
  }

  getResolvedItems<T extends Record<string, any> = Record<string, any>>(
    queryKeyOrDescriptor: string | QueryIdentityDescriptor,
    options?: GetEntityOptions
  ): T[] {
    return this.resolveEntriesStrict<T>(queryKeyOrDescriptor, {
      allowStale: options?.allowStale ?? true,
      freshnessTtlMs: options?.freshnessTtlMs,
      nowMs: options?.nowMs,
      requireCurrentEpoch: options?.requireCurrentEpoch,
      minFidelity: options?.minFidelity,
      requiredRepresentation: options?.requiredRepresentation,
      touchAccess: options?.touchAccess,
    }).items;
  }

  getResolvedPages<T extends Record<string, any> = Record<string, any>, TCursor = unknown>(
    queryKeyOrDescriptor: string | QueryIdentityDescriptor,
    options?: GetEntityOptions
  ): Array<QueryPageRecord<TCursor> & { items: T[] }> {
    const res = this.resolvePagesStrict<T, TCursor>(queryKeyOrDescriptor, {
      allowStale: options?.allowStale ?? true,
      freshnessTtlMs: options?.freshnessTtlMs,
      nowMs: options?.nowMs,
      requireCurrentEpoch: options?.requireCurrentEpoch,
      minFidelity: options?.minFidelity,
      requiredRepresentation: options?.requiredRepresentation,
      touchAccess: options?.touchAccess,
    });
    return res.pages.map(({ missingDocIds: _ignored, ...rest }) => rest);
  }

  listQueries<TCursor = unknown>(filter?: {
    complexId?: string;
    collection?: DataCollectionName;
    namespace?: string;
    predicate?: (entry: QueryEntry<TCursor>) => boolean;
  }): QueryEntry<TCursor>[] {
    const out: QueryEntry<TCursor>[] = [];
    for (const entry of this.queriesByKey.values()) {
      if (filter?.complexId && entry.complexId !== filter.complexId) continue;
      if (filter?.collection && entry.collection !== filter.collection) continue;
      if (filter?.namespace && entry.namespace !== filter.namespace) continue;
      const cloned = cloneQueryEntry<TCursor>(entry);
      if (filter?.predicate && !filter.predicate(cloned)) continue;
      out.push(cloned);
    }
    return out;
  }

  invalidateQueries(scope: QueryInvalidationScope = {}): number {
    if (scope.bumpEpoch) {
      if (Array.isArray(scope.collection)) {
        for (const col of scope.collection) {
          this.entityStore.bumpCollectionEpoch(scope.complexId, col);
        }
      } else {
        this.entityStore.bumpCollectionEpoch(scope.complexId, scope.collection);
      }
    }

    const mode = scope.mode ?? 'stale';
    let affected = 0;

    for (const [key, entry] of Array.from(this.queriesByKey.entries())) {
      if (!doesQueryMatchInvalidationScope(entry, scope)) continue;
      if (mode === 'evict') {
        this.queriesByKey.delete(key);
        affected += 1;
      } else {
        if (!entry.forcedStale || entry.completeness !== 'stale') {
          affected += 1;
        }
        entry.forcedStale = true;
        entry.completeness = 'stale';
      }
    }

    return affected;
  }

  clearScope(
    complexId?: string,
    collection?: DataCollectionName,
    namespace?: string
  ): number {
    if (!complexId && !collection && !namespace) {
      const removed = this.queriesByKey.size;
      this.queriesByKey.clear();
      return removed;
    }

    let removed = 0;
    for (const [key, entry] of Array.from(this.queriesByKey.entries())) {
      if (complexId && entry.complexId !== complexId) continue;
      if (collection && entry.collection !== collection) continue;
      if (namespace && entry.namespace !== namespace) continue;
      this.queriesByKey.delete(key);
      removed += 1;
    }
    return removed;
  }

  getStats(
    complexId?: string,
    collection?: DataCollectionName,
    namespace?: string
  ): QueryPageStoreStats {
    let totalQueries = 0;
    let completeQueries = 0;
    let partialQueries = 0;
    let staleQueries = 0;
    let errorQueries = 0;
    let totalPages = 0;
    const queryKeys: string[] = [];

    for (const entry of this.queriesByKey.values()) {
      if (complexId && entry.complexId !== complexId) continue;
      if (collection && entry.collection !== collection) continue;
      if (namespace && entry.namespace !== namespace) continue;

      totalQueries += 1;
      queryKeys.push(entry.queryKey);
      totalPages += entry.pages.length;
      if (entry.status === 'error') errorQueries += 1;
      if (entry.forcedStale || entry.integrityBroken || entry.completeness === 'stale') staleQueries += 1;
      else if (entry.completeness === 'complete') completeQueries += 1;
      else if (entry.completeness === 'partial') partialQueries += 1;
    }

    return {
      totalQueries,
      completeQueries,
      partialQueries,
      staleQueries,
      errorQueries,
      totalPages,
      queryKeys,
    };
  }
}

export const sharedQueryPageStore = new QueryPageStore(sharedEntityStore);
