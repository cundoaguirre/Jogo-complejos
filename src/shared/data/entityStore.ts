import {
  DataStoreError,
  type DataCollectionName,
  type EntityFidelity,
  type EntityProvenance,
  type EntityRepresentation,
  type EntityRetentionPolicy,
  type EntityRetentionStats,
  type EntityStoreEvent,
  type EntityStoreStats,
  type GetEntityOptions,
  type PatchEntityParams,
  type StoredEntityEntry,
  type UpsertEntitiesBatchParams,
  type UpsertEntityParams,
  type UpsertEntityResult,
} from './dataTypes';

const PROVENANCE_PRIORITY: Record<EntityProvenance, number> = {
  live_listener: 100,
  mutation_patch: 90,
  point_lookup: 80,
  range_query: 70,
  window_query: 70,
  paged_query: 60,
  full_collection_query: 50,
  manual_seed: 40,
};

const FIDELITY_PRIORITY: Record<EntityFidelity, number> = {
  raw: 3,
  transformed: 2,
  partial: 1,
};

export const DEFAULT_ENTITY_RETENTION_POLICY: EntityRetentionPolicy = {
  maxEntitiesPerScope: 5000,
  maxTotalEntities: 15000,
  unreferencedMaxAgeMs: 10 * 60 * 1000,
  staleMaxAgeMs: 5 * 60 * 1000,
};

function inferDefaultRepresentation(fidelity: EntityFidelity): EntityRepresentation {
  if (fidelity === 'raw') return 'firestore_raw';
  if (fidelity === 'transformed') return 'mapped_match';
  return 'partial_projection';
}

function isTimestampLike(val: unknown): boolean {
  return Boolean(
    val &&
      typeof val === 'object' &&
      (typeof (val as any).toMillis === 'function' || typeof (val as any).toDate === 'function')
  );
}

/**
 * Clona defensivamente documentos Firestore preservando instancias especiales (`Timestamp`, `Date`)
 * y manteniendo la estructura e identidad propia de cada entidad sin referencias mutables compartidas.
 */
export function cloneEntityData<T>(value: T, seen = new WeakMap<object, unknown>()): T {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (value instanceof Date) {
    return new Date(value.getTime()) as unknown as T;
  }
  if (isTimestampLike(value)) {
    return value;
  }
  const objRef = value as unknown as object;
  if (seen.has(objRef)) {
    return seen.get(objRef) as T;
  }
  if (Array.isArray(value)) {
    const arrCopy: unknown[] = [];
    seen.set(objRef, arrCopy);
    for (let i = 0; i < value.length; i++) {
      arrCopy.push(cloneEntityData(value[i], seen));
    }
    return arrCopy as unknown as T;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    return value;
  }
  const cloned: Record<string, any> = {};
  seen.set(objRef, cloned);
  for (const key of Object.keys(value as Record<string, any>)) {
    cloned[key] = cloneEntityData((value as Record<string, any>)[key], seen);
  }
  return cloned as T;
}

export function assertValidScopeSegment(
  value: unknown,
  label: 'complexId' | 'collection' | 'documentId',
  context?: { complexId?: string; collection?: string; documentId?: string }
): string {
  const clean = typeof value === 'string' ? value.trim() : String(value ?? '').trim();
  if (!clean || clean.includes('/')) {
    throw new DataStoreError(
      `${label} inválido ("${String(value ?? '')}"): debe ser no vacío y sin "/".`,
      {
        code: 'invalid-argument',
        complexId: context?.complexId,
        collection: context?.collection,
        documentId: context?.documentId,
      }
    );
  }
  return clean;
}

export function buildEntityKey(
  complexId: string,
  collection: DataCollectionName,
  documentId: string
): string {
  return `${complexId}::${collection}::${documentId}`;
}

export interface ClientOriginResolution {
  originComplexId: string | null;
  hasExplicitOrigin: boolean;
  hasConflict: boolean;
}

/**
 * Resuelve el origen explícito y no conflictivo de un documento de cliente (`/users`).
 * - Si existe `complexId`, exige que cualquier campo legacy presente (`complejoId`,
 *   `originComplejoId`, `originComplexId`) coincida exactamente con él.
 * - Si falta `complexId`, solo admite compatibilidad legacy cuando existen campos
 *   de origen explícitos y consistentes apuntando a un único complejo.
 * - Si faltan ambos o hay conflicto entre campos, devuelve `originComplexId: null`.
 */
export function inspectExplicitClientOrigin(
  docData: Record<string, any> | null | undefined
): ClientOriginResolution {
  if (!docData || typeof docData !== 'object') {
    return { originComplexId: null, hasExplicitOrigin: false, hasConflict: false };
  }

  const cleanField = (val: unknown): string =>
    val !== undefined && val !== null ? String(val).trim() : '';

  const canonicalComplexId = cleanField(docData.complexId);
  const legacyOriginFields = [
    cleanField(docData.complejoId),
    cleanField(docData.originComplejoId),
    cleanField(docData.originComplexId),
  ].filter(Boolean);

  if (canonicalComplexId) {
    if (legacyOriginFields.some((id) => id !== canonicalComplexId)) {
      return { originComplexId: null, hasExplicitOrigin: true, hasConflict: true };
    }
    return { originComplexId: canonicalComplexId, hasExplicitOrigin: true, hasConflict: false };
  }

  const uniqueLegacyIds = Array.from(new Set(legacyOriginFields));
  if (uniqueLegacyIds.length === 0) {
    return { originComplexId: null, hasExplicitOrigin: false, hasConflict: false };
  }
  if (uniqueLegacyIds.length > 1) {
    return { originComplexId: null, hasExplicitOrigin: true, hasConflict: true };
  }

  return { originComplexId: uniqueLegacyIds[0], hasExplicitOrigin: true, hasConflict: false };
}

export function resolveExplicitClientOriginComplexId(
  docData: Record<string, any> | null | undefined
): string | null {
  const res = inspectExplicitClientOrigin(docData);
  return res.hasConflict ? null : res.originComplexId;
}

export function buildCollectionScopeKey(
  complexId: string,
  collection: DataCollectionName
): string {
  return `${complexId}::${collection}`;
}

/**
 * Helpers de resolución relacional entre entidades usando identificadores reales
 * sin asumir que toda operación tiene ID derivado de una reserva.
 */
export function resolveRelatedBookingId(record: Record<string, any> | null | undefined): string | null {
  if (!record || typeof record !== 'object') return null;
  if (record.bookingId !== undefined && record.bookingId !== null) {
    const clean = String(record.bookingId).trim();
    if (clean) return clean;
  }
  if (typeof record.operationId === 'string' && record.operationId.endsWith('-booking')) {
    const derived = record.operationId.slice(0, -'-booking'.length).trim();
    if (derived) return derived;
  }
  if (typeof record.id === 'string' && record.id.endsWith('-booking')) {
    const derived = record.id.slice(0, -'-booking'.length).trim();
    if (derived) return derived;
  }
  return null;
}

export function resolveRelatedOperationId(record: Record<string, any> | null | undefined): string | null {
  if (!record || typeof record !== 'object') return null;
  if (record.operationId !== undefined && record.operationId !== null) {
    const clean = String(record.operationId).trim();
    if (clean) return clean;
  }
  if (record.ticketCode !== undefined && record.ticketCode !== null) {
    const clean = String(record.ticketCode).trim();
    if (clean) return clean;
  }
  return null;
}

export type ProtectedEntityIdsProvider = (
  complexId: string,
  collection: DataCollectionName
) => ReadonlySet<string>;

export class EntityStore {
  private readonly entriesByKey = new Map<string, StoredEntityEntry<any>>();
  private readonly keysByComplexCollection = new Map<string, Set<string>>();
  private readonly epochsByComplexCollection = new Map<string, number>();
  private readonly deleteListeners = new Set<(event: EntityStoreEvent) => void>();
  private readonly evictListeners = new Set<(event: EntityStoreEvent) => void>();
  private readonly upsertListeners = new Set<(event: EntityStoreEvent) => void>();
  private readonly referencedProviders = new Map<string, ProtectedEntityIdsProvider>();
  private readonly pinnedProviders = new Map<string, ProtectedEntityIdsProvider>();
  private retentionPolicy: EntityRetentionPolicy;
  private evictedTotal = 0;
  private lastMaintenanceAtMs: number | null = null;
  private sequenceCounter = 1;
  private globalEpochFloor = 0;

  constructor(policy?: Partial<EntityRetentionPolicy>) {
    this.retentionPolicy = {
      ...DEFAULT_ENTITY_RETENTION_POLICY,
      ...(policy ?? {}),
    };
  }

  configureRetentionPolicy(policy: Partial<EntityRetentionPolicy>): EntityRetentionPolicy {
    this.retentionPolicy = {
      maxEntitiesPerScope: Math.max(
        1,
        policy.maxEntitiesPerScope ?? this.retentionPolicy.maxEntitiesPerScope
      ),
      maxTotalEntities: Math.max(
        1,
        policy.maxTotalEntities ?? this.retentionPolicy.maxTotalEntities
      ),
      unreferencedMaxAgeMs: Math.max(
        0,
        policy.unreferencedMaxAgeMs ?? this.retentionPolicy.unreferencedMaxAgeMs
      ),
      staleMaxAgeMs: Math.max(
        0,
        policy.staleMaxAgeMs ?? this.retentionPolicy.staleMaxAgeMs
      ),
    };
    return { ...this.retentionPolicy };
  }

  getRetentionPolicy(): EntityRetentionPolicy {
    return { ...this.retentionPolicy };
  }

  getRetentionStats(): EntityRetentionStats {
    return {
      totalEntities: this.entriesByKey.size,
      scopeCount: this.keysByComplexCollection.size,
      evictedTotal: this.evictedTotal,
      lastMaintenanceAtMs: this.lastMaintenanceAtMs,
      policy: { ...this.retentionPolicy },
    };
  }

  /**
   * Registra proveedores de IDs protegidos:
   * - `referenced`: entidades usadas por consultas/páginas frescas en `QueryPageStore`.
   * - `pinned`: entidades retenidas por listeners activos en vivo (máxima prioridad de retención).
   */
  registerProtectedProvider(
    providerId: string,
    tier: 'referenced' | 'pinned',
    provider: ProtectedEntityIdsProvider
  ): () => void {
    const targetMap = tier === 'pinned' ? this.pinnedProviders : this.referencedProviders;
    targetMap.set(providerId, provider);
    return () => {
      targetMap.delete(providerId);
    };
  }

  onEntityDeleted(listener: (event: EntityStoreEvent) => void): () => void {
    this.deleteListeners.add(listener);
    return () => {
      this.deleteListeners.delete(listener);
    };
  }

  onEntityEvicted(listener: (event: EntityStoreEvent) => void): () => void {
    this.evictListeners.add(listener);
    return () => {
      this.evictListeners.delete(listener);
    };
  }

  onEntityUpserted(listener: (event: EntityStoreEvent) => void): () => void {
    this.upsertListeners.add(listener);
    return () => {
      this.upsertListeners.delete(listener);
    };
  }

  private emitDelete(event: EntityStoreEvent): void {
    for (const listener of Array.from(this.deleteListeners)) {
      try {
        listener(event);
      } catch {}
    }
  }

  private emitEvict(event: EntityStoreEvent): void {
    for (const listener of Array.from(this.evictListeners)) {
      try {
        listener(event);
      } catch {}
    }
  }

  private emitUpsert(event: EntityStoreEvent): void {
    for (const listener of Array.from(this.upsertListeners)) {
      try {
        listener(event);
      } catch {}
    }
  }

  getCollectionEpoch(complexId: string, collection: DataCollectionName): number {
    const cleanComplexId = assertValidScopeSegment(complexId, 'complexId');
    const cleanCollection = assertValidScopeSegment(collection, 'collection', {
      complexId: cleanComplexId,
    });
    const scopeEpoch =
      this.epochsByComplexCollection.get(
        buildCollectionScopeKey(cleanComplexId, cleanCollection)
      ) ?? 0;
    return Math.max(this.globalEpochFloor, scopeEpoch);
  }

  bumpCollectionEpoch(complexId?: string, collection?: DataCollectionName): void {
    if (!complexId) {
      if (!collection) {
        let maxEpoch = this.globalEpochFloor;
        for (const ep of this.epochsByComplexCollection.values()) {
          if (ep > maxEpoch) maxEpoch = ep;
        }
        this.globalEpochFloor = maxEpoch + 1;
      }

      const seenScopes = new Set<string>(this.epochsByComplexCollection.keys());
      for (const scopeKey of this.keysByComplexCollection.keys()) {
        seenScopes.add(scopeKey);
      }
      for (const scopeKey of seenScopes) {
        if (collection) {
          const cleanCollection = assertValidScopeSegment(collection, 'collection');
          if (!scopeKey.endsWith(`::${cleanCollection}`)) continue;
        }
        const current = Math.max(
          this.globalEpochFloor,
          this.epochsByComplexCollection.get(scopeKey) ?? 0
        );
        this.epochsByComplexCollection.set(scopeKey, current + 1);
      }
      return;
    }

    const cleanComplexId = assertValidScopeSegment(complexId, 'complexId');
    if (collection) {
      const cleanCollection = assertValidScopeSegment(collection, 'collection', {
        complexId: cleanComplexId,
      });
      const scopeKey = buildCollectionScopeKey(cleanComplexId, cleanCollection);
      const current = Math.max(
        this.globalEpochFloor,
        this.epochsByComplexCollection.get(scopeKey) ?? 0
      );
      this.epochsByComplexCollection.set(scopeKey, current + 1);
      return;
    }

    const seenScopes = new Set<string>();
    const prefix = `${cleanComplexId}::`;
    for (const scopeKey of this.epochsByComplexCollection.keys()) {
      if (scopeKey.startsWith(prefix)) seenScopes.add(scopeKey);
    }
    for (const scopeKey of this.keysByComplexCollection.keys()) {
      if (scopeKey.startsWith(prefix)) seenScopes.add(scopeKey);
    }
    for (const scopeKey of seenScopes) {
      const current = Math.max(
        this.globalEpochFloor,
        this.epochsByComplexCollection.get(scopeKey) ?? 0
      );
      this.epochsByComplexCollection.set(scopeKey, current + 1);
    }
  }

  private upsertEntityInternal<T extends Record<string, any>>(
    params: UpsertEntityParams<T>,
    skipRetentionCheck: boolean
  ): UpsertEntityResult {
    const cleanComplexId = assertValidScopeSegment(params.complexId, 'complexId');
    const cleanCollection = assertValidScopeSegment(params.collection, 'collection', {
      complexId: cleanComplexId,
    });
    const cleanDocId = assertValidScopeSegment(params.documentId, 'documentId', {
      complexId: cleanComplexId,
      collection: cleanCollection,
    });

    const entityKey = buildEntityKey(cleanComplexId, cleanCollection, cleanDocId);
    const existing = this.entriesByKey.get(entityKey);
    const isPatch = params.mode === 'patch';

    if (params.data && typeof params.data === 'object') {
      const dataObj = params.data as Record<string, any>;
      const rawDocComplexId = dataObj.complexId;
      const cleanDocComplexId =
        rawDocComplexId !== undefined && rawDocComplexId !== null
          ? String(rawDocComplexId).trim()
          : '';
      if (cleanDocComplexId !== '' && cleanDocComplexId !== cleanComplexId) {
        throw new DataStoreError(
          `Contaminación cruzada bloqueada: el documento "${cleanDocId}" pertenece a "${String(rawDocComplexId)}" y no a "${cleanComplexId}".`,
          {
            code: 'cross-complex-contamination',
            complexId: cleanComplexId,
            collection: cleanCollection,
            documentId: cleanDocId,
          }
        );
      }

      if (cleanCollection === 'complejos' && cleanDocId !== cleanComplexId) {
        throw new DataStoreError(
          `Contaminación cruzada bloqueada: el documento complejos/"${cleanDocId}" no corresponde al complejo "${cleanComplexId}".`,
          {
            code: 'cross-complex-contamination',
            complexId: cleanComplexId,
            collection: cleanCollection,
            documentId: cleanDocId,
          }
        );
      }

      if (cleanCollection === 'products' || cleanCollection === 'categories') {
        const candidateCatalogData =
          isPatch && existing
            ? { ...(existing.data as Record<string, any>), ...dataObj }
            : dataObj;
        const resolvedCatalogComplex =
          candidateCatalogData.complexId !== undefined && candidateCatalogData.complexId !== null
            ? String(candidateCatalogData.complexId).trim()
            : '';
        if (!resolvedCatalogComplex || resolvedCatalogComplex !== cleanComplexId) {
          throw new DataStoreError(
            `Aislamiento multi-tenant bloqueado: el documento ${cleanCollection}/"${cleanDocId}" no acredita complexId="${cleanComplexId}".`,
            {
              code: 'cross-complex-contamination',
              complexId: cleanComplexId,
              collection: cleanCollection,
              documentId: cleanDocId,
            }
          );
        }
      }

      if (cleanCollection === 'clients') {
        const incomingOrigin = inspectExplicitClientOrigin(dataObj);
        if (
          incomingOrigin.hasConflict ||
          (incomingOrigin.hasExplicitOrigin && incomingOrigin.originComplexId !== cleanComplexId)
        ) {
          throw new DataStoreError(
            `Contaminación cruzada bloqueada: el cliente "${cleanDocId}" posee un origen de complejo ajeno o conflictivo respecto a "${cleanComplexId}".`,
            {
              code: 'cross-complex-contamination',
              complexId: cleanComplexId,
              collection: cleanCollection,
              documentId: cleanDocId,
            }
          );
        }

        const candidateClientData =
          isPatch && existing
            ? { ...(existing.data as Record<string, any>), ...dataObj }
            : dataObj;
        const resolvedOrigin = inspectExplicitClientOrigin(candidateClientData);
        if (
          resolvedOrigin.hasConflict ||
          !resolvedOrigin.originComplexId ||
          resolvedOrigin.originComplexId !== cleanComplexId
        ) {
          throw new DataStoreError(
            `Aislamiento multi-tenant bloqueado: el cliente "${cleanDocId}" no acredita pertenencia explícita al complejo "${cleanComplexId}".`,
            {
              code: 'cross-complex-contamination',
              complexId: cleanComplexId,
              collection: cleanCollection,
              documentId: cleanDocId,
            }
          );
        }
      }
    } else if (cleanCollection === 'clients' || cleanCollection === 'products' || cleanCollection === 'categories') {
      throw new DataStoreError(
        `Aislamiento multi-tenant bloqueado: el documento ${cleanCollection}/"${cleanDocId}" carece de datos de pertenencia para "${cleanComplexId}".`,
        {
          code: 'cross-complex-contamination',
          complexId: cleanComplexId,
          collection: cleanCollection,
          documentId: cleanDocId,
        }
      );
    }

    const scopeKey = buildCollectionScopeKey(cleanComplexId, cleanCollection);
    const currentEpoch = Math.max(
      this.globalEpochFloor,
      this.epochsByComplexCollection.get(scopeKey) ?? 0
    );

    if (params.expectedEpoch !== undefined && params.expectedEpoch !== currentEpoch) {
      return { stored: false, reason: 'stale_epoch', key: entityKey };
    }

    const updatedAtMs = params.updatedAtMs ?? Date.now();

    const incomingFidelity: EntityFidelity =
      isPatch && existing
        ? params.fidelity && FIDELITY_PRIORITY[params.fidelity] > FIDELITY_PRIORITY[existing.meta.fidelity]
          ? params.fidelity
          : existing.meta.fidelity
        : (params.fidelity ?? 'raw');

    const incomingRepresentation: EntityRepresentation =
      isPatch && existing && !params.representation
        ? existing.meta.representation ?? inferDefaultRepresentation(incomingFidelity)
        : params.representation ?? inferDefaultRepresentation(incomingFidelity);

    if (existing && !params.forceOverwrite) {
      const existingFidelityRank = FIDELITY_PRIORITY[existing.meta.fidelity];
      const incomingFidelityRank = FIDELITY_PRIORITY[incomingFidelity];

      // Regla estricta de fidelidad: una representación transformada o parcial nunca degrada
      // un documento crudo almacenado en el mismo complejo/colección.
      if (incomingFidelityRank < existingFidelityRank) {
        return { stored: false, reason: 'lower_fidelity', key: entityKey };
      }

      if (!existing.meta.forcedStale && existing.meta.cacheEpoch === currentEpoch) {
        if (incomingFidelityRank === existingFidelityRank) {
          if (updatedAtMs < existing.meta.updatedAtMs) {
            return { stored: false, reason: 'older_timestamp', key: entityKey };
          }
          if (
            updatedAtMs === existing.meta.updatedAtMs &&
            PROVENANCE_PRIORITY[params.provenance] < PROVENANCE_PRIORITY[existing.meta.provenance]
          ) {
            return { stored: false, reason: 'lower_priority_provenance', key: entityKey };
          }
        }
      }
    }

    const clonedIncoming = cloneEntityData(params.data);
    const nextData =
      isPatch && existing
        ? {
            ...cloneEntityData(existing.data),
            ...clonedIncoming,
            id: cleanDocId,
          }
        : {
            ...clonedIncoming,
            id: cleanDocId,
          };

    const accessNowMs = Date.now();
    const entry: StoredEntityEntry<T> = {
      ref: {
        complexId: cleanComplexId,
        collection: cleanCollection,
        id: cleanDocId,
      },
      data: nextData,
      meta: {
        complexId: cleanComplexId,
        collection: cleanCollection,
        id: cleanDocId,
        updatedAtMs,
        lastAccessedAtMs: Math.max(updatedAtMs, accessNowMs),
        sequence: this.sequenceCounter++,
        provenance: params.provenance,
        fidelity: incomingFidelity,
        representation: incomingRepresentation,
        ...(params.sourceQueryKey ? { sourceQueryKey: params.sourceQueryKey } : {}),
        cacheEpoch: currentEpoch,
        forcedStale: false,
      },
    };

    this.entriesByKey.set(entityKey, entry);

    let keySet = this.keysByComplexCollection.get(scopeKey);
    if (!keySet) {
      keySet = new Set<string>();
      this.keysByComplexCollection.set(scopeKey, keySet);
    }
    keySet.add(entityKey);

    this.emitUpsert({
      complexId: cleanComplexId,
      collection: cleanCollection,
      documentId: cleanDocId,
      reason: isPatch ? 'patch' : 'upsert',
    });

    if (
      !skipRetentionCheck &&
      (keySet.size > this.retentionPolicy.maxEntitiesPerScope ||
        this.entriesByKey.size > this.retentionPolicy.maxTotalEntities)
    ) {
      this.runRetentionMaintenance({
        complexId: cleanComplexId,
        collection: cleanCollection,
        nowMs: accessNowMs,
        protectedIdsThisCycle: new Set([cleanDocId]),
      });
    }

    return { stored: true, key: entityKey };
  }

  upsertEntity<T extends Record<string, any>>(
    params: UpsertEntityParams<T>
  ): UpsertEntityResult {
    return this.upsertEntityInternal(params, false);
  }

  patchEntity<T extends Record<string, any>>(
    params: PatchEntityParams<T>
  ): UpsertEntityResult {
    const cleanComplexId = assertValidScopeSegment(params.complexId, 'complexId');
    const cleanCollection = assertValidScopeSegment(params.collection, 'collection', {
      complexId: cleanComplexId,
    });
    const cleanDocId = assertValidScopeSegment(params.documentId, 'documentId', {
      complexId: cleanComplexId,
      collection: cleanCollection,
    });

    const entityKey = buildEntityKey(cleanComplexId, cleanCollection, cleanDocId);
    const existing = this.entriesByKey.get(entityKey);
    if (!existing && !params.insertIfMissing) {
      return { stored: false, reason: 'not_found', key: entityKey };
    }

    return this.upsertEntityInternal(
      {
        complexId: cleanComplexId,
        collection: cleanCollection,
        documentId: cleanDocId,
        data: params.patch as T,
        provenance: params.provenance ?? 'mutation_patch',
        fidelity: existing ? existing.meta.fidelity : params.fidelity ?? 'partial',
        representation: existing
          ? existing.meta.representation
          : params.representation ?? 'partial_projection',
        sourceQueryKey: params.sourceQueryKey,
        updatedAtMs: params.updatedAtMs,
        expectedEpoch: params.expectedEpoch,
        mode: 'patch',
      },
      false
    );
  }

  upsertEntities<T extends Record<string, any> & { id: string }>(
    params: UpsertEntitiesBatchParams<T>
  ): UpsertEntityResult[] {
    const cleanComplexId = assertValidScopeSegment(params.complexId, 'complexId');
    const cleanCollection = assertValidScopeSegment(params.collection, 'collection', {
      complexId: cleanComplexId,
    });
    const results: UpsertEntityResult[] = [];
    const seen = new Set<string>();
    const batchTime = params.updatedAtMs ?? Date.now();

    for (const doc of params.docs) {
      if (!doc || typeof doc !== 'object' || doc.id === undefined || doc.id === null) continue;
      const docId = String(doc.id).trim();
      if (!docId || seen.has(docId)) continue;
      seen.add(docId);

      results.push(
        this.upsertEntityInternal(
          {
            complexId: cleanComplexId,
            collection: cleanCollection,
            documentId: docId,
            data: doc,
            provenance: params.provenance,
            fidelity: params.fidelity,
            representation: params.representation,
            sourceQueryKey: params.sourceQueryKey,
            updatedAtMs: batchTime,
            expectedEpoch: params.expectedEpoch,
            mode: params.mode,
            forceOverwrite: params.forceOverwrite,
          },
          true
        )
      );
    }

    const scopeKey = buildCollectionScopeKey(cleanComplexId, cleanCollection);
    const keySet = this.keysByComplexCollection.get(scopeKey);
    if (
      (keySet && keySet.size > this.retentionPolicy.maxEntitiesPerScope) ||
      this.entriesByKey.size > this.retentionPolicy.maxTotalEntities
    ) {
      this.runRetentionMaintenance({
        complexId: cleanComplexId,
        collection: cleanCollection,
        nowMs: Date.now(),
        protectedIdsThisCycle: seen,
      });
    }

    return results;
  }

  upsertMany<T extends Record<string, any> & { id: string }>(
    params: UpsertEntitiesBatchParams<T>
  ): UpsertEntityResult[] {
    return this.upsertEntities(params);
  }

  getEntityEntry<T = Record<string, any>>(
    complexId: string,
    collection: DataCollectionName,
    documentId: string,
    options?: GetEntityOptions
  ): StoredEntityEntry<T> | null {
    const cleanComplexId = assertValidScopeSegment(complexId, 'complexId');
    const cleanCollection = assertValidScopeSegment(collection, 'collection', {
      complexId: cleanComplexId,
    });
    const cleanDocId = assertValidScopeSegment(documentId, 'documentId', {
      complexId: cleanComplexId,
      collection: cleanCollection,
    });

    const entityKey = buildEntityKey(cleanComplexId, cleanCollection, cleanDocId);
    const entry = this.entriesByKey.get(entityKey);
    if (!entry) return null;

    if (cleanCollection === 'clients') {
      const originRes = inspectExplicitClientOrigin(entry.data as Record<string, any>);
      if (
        originRes.hasConflict ||
        !originRes.originComplexId ||
        originRes.originComplexId !== cleanComplexId
      ) {
        return null;
      }
    }

    if (
      options?.minFidelity &&
      FIDELITY_PRIORITY[entry.meta.fidelity] < FIDELITY_PRIORITY[options.minFidelity]
    ) {
      return null;
    }

    if (
      options?.requiredRepresentation &&
      entry.meta.representation !== options.requiredRepresentation
    ) {
      return null;
    }

    const allowStale = options?.allowStale ?? false;
    if (!allowStale) {
      if (entry.meta.forcedStale) return null;
      const requireEpoch = options?.requireCurrentEpoch ?? true;
      if (requireEpoch) {
        const currentEpoch = this.getCollectionEpoch(cleanComplexId, cleanCollection);
        if (entry.meta.cacheEpoch !== currentEpoch) {
          return null;
        }
      }
      if (options?.freshnessTtlMs !== undefined) {
        const nowMs = options.nowMs ?? Date.now();
        if (
          options.freshnessTtlMs < 0 ||
          nowMs - entry.meta.updatedAtMs > options.freshnessTtlMs
        ) {
          return null;
        }
      }
    }

    if (options?.touchAccess !== false) {
      entry.meta.lastAccessedAtMs = options?.nowMs ?? Date.now();
    }

    return {
      ref: { ...entry.ref },
      data: cloneEntityData(entry.data),
      meta: { ...entry.meta },
    };
  }

  getEntity<T = Record<string, any>>(
    complexId: string,
    collection: DataCollectionName,
    documentId: string,
    options?: GetEntityOptions
  ): T | null {
    const entry = this.getEntityEntry<T>(complexId, collection, documentId, options);
    return entry ? entry.data : null;
  }

  hasEntity(
    complexId: string,
    collection: DataCollectionName,
    documentId: string,
    options?: GetEntityOptions
  ): boolean {
    return this.getEntityEntry(complexId, collection, documentId, {
      ...options,
      touchAccess: false,
    }) !== null;
  }

  getEntities<T = Record<string, any>>(
    complexId: string,
    collection: DataCollectionName,
    documentIds: ReadonlyArray<string>,
    options?: GetEntityOptions
  ): T[] {
    const cleanComplexId = assertValidScopeSegment(complexId, 'complexId');
    const cleanCollection = assertValidScopeSegment(collection, 'collection', {
      complexId: cleanComplexId,
    });

    const out: T[] = [];
    const seen = new Set<string>();
    for (const rawId of documentIds) {
      const cleanId = String(rawId ?? '').trim();
      if (!cleanId || seen.has(cleanId)) continue;
      seen.add(cleanId);
      const doc = this.getEntity<T>(cleanComplexId, cleanCollection, cleanId, options);
      if (doc) out.push(doc);
    }
    return out;
  }

  listEntities<T = Record<string, any>>(
    complexId: string,
    collection: DataCollectionName,
    predicate?: (data: T, meta: StoredEntityMetadataSnapshot) => boolean,
    options?: GetEntityOptions
  ): T[] {
    const cleanComplexId = assertValidScopeSegment(complexId, 'complexId');
    const cleanCollection = assertValidScopeSegment(collection, 'collection', {
      complexId: cleanComplexId,
    });
    const scopeKey = buildCollectionScopeKey(cleanComplexId, cleanCollection);
    const keySet = this.keysByComplexCollection.get(scopeKey);
    if (!keySet || keySet.size === 0) return [];

    const allowStale = options?.allowStale ?? true;
    const nowMs = options?.nowMs ?? Date.now();
    const currentEpoch = this.getCollectionEpoch(cleanComplexId, cleanCollection);
    const results: T[] = [];

    for (const entityKey of keySet) {
      const entry = this.entriesByKey.get(entityKey);
      if (!entry) continue;
      if (cleanCollection === 'clients') {
        const originRes = inspectExplicitClientOrigin(entry.data as Record<string, any>);
        if (
          originRes.hasConflict ||
          !originRes.originComplexId ||
          originRes.originComplexId !== cleanComplexId
        ) {
          continue;
        }
      }
      if (
        options?.minFidelity &&
        FIDELITY_PRIORITY[entry.meta.fidelity] < FIDELITY_PRIORITY[options.minFidelity]
      ) {
        continue;
      }
      if (
        options?.requiredRepresentation &&
        entry.meta.representation !== options.requiredRepresentation
      ) {
        continue;
      }
      if (!allowStale) {
        if (entry.meta.forcedStale || entry.meta.cacheEpoch !== currentEpoch) continue;
        if (
          options?.freshnessTtlMs !== undefined &&
          (options.freshnessTtlMs < 0 || nowMs - entry.meta.updatedAtMs > options.freshnessTtlMs)
        ) {
          continue;
        }
      }
      const cloned = cloneEntityData(entry.data) as T;
      if (predicate && !predicate(cloned, { ...entry.meta })) continue;
      results.push(cloned);
    }

    return results;
  }

  markEntitiesStale(
    complexId: string,
    collection: DataCollectionName,
    predicate?: (data: Record<string, any>) => boolean
  ): number {
    const cleanComplexId = assertValidScopeSegment(complexId, 'complexId');
    const cleanCollection = assertValidScopeSegment(collection, 'collection', {
      complexId: cleanComplexId,
    });
    const scopeKey = buildCollectionScopeKey(cleanComplexId, cleanCollection);
    const keySet = this.keysByComplexCollection.get(scopeKey);
    if (!keySet) return 0;

    let marked = 0;
    for (const entityKey of keySet) {
      const entry = this.entriesByKey.get(entityKey);
      if (!entry || entry.meta.forcedStale) continue;
      if (predicate && !predicate(entry.data)) continue;
      entry.meta.forcedStale = true;
      marked += 1;
    }
    return marked;
  }

  /**
   * Evicción de memoria (distinta de eliminación de dominio):
   * retira el documento del `EntityStore` sin afirmar que desapareció en Firestore,
   * notificando a `QueryPageStore` para invalidar la integridad de cualquier página afectada.
   */
  evictEntity(
    complexId: string,
    collection: DataCollectionName,
    documentId: string,
    reason = 'retention_evicted'
  ): boolean {
    const cleanComplexId = assertValidScopeSegment(complexId, 'complexId');
    const cleanCollection = assertValidScopeSegment(collection, 'collection', {
      complexId: cleanComplexId,
    });
    const cleanDocId = assertValidScopeSegment(documentId, 'documentId', {
      complexId: cleanComplexId,
      collection: cleanCollection,
    });

    const entityKey = buildEntityKey(cleanComplexId, cleanCollection, cleanDocId);
    const deleted = this.entriesByKey.delete(entityKey);
    if (!deleted) return false;

    const scopeKey = buildCollectionScopeKey(cleanComplexId, cleanCollection);
    const keySet = this.keysByComplexCollection.get(scopeKey);
    if (keySet) {
      keySet.delete(entityKey);
      if (keySet.size === 0) {
        this.keysByComplexCollection.delete(scopeKey);
      }
    }

    this.evictedTotal += 1;
    this.emitEvict({
      complexId: cleanComplexId,
      collection: cleanCollection,
      documentId: cleanDocId,
      reason,
    });
    return true;
  }

  deleteEntity(
    complexId: string,
    collection: DataCollectionName,
    documentId: string,
    reason = 'deleted'
  ): boolean {
    const cleanComplexId = assertValidScopeSegment(complexId, 'complexId');
    const cleanCollection = assertValidScopeSegment(collection, 'collection', {
      complexId: cleanComplexId,
    });
    const cleanDocId = assertValidScopeSegment(documentId, 'documentId', {
      complexId: cleanComplexId,
      collection: cleanCollection,
    });

    const entityKey = buildEntityKey(cleanComplexId, cleanCollection, cleanDocId);
    const deleted = this.entriesByKey.delete(entityKey);
    if (!deleted) return false;

    const scopeKey = buildCollectionScopeKey(cleanComplexId, cleanCollection);
    const keySet = this.keysByComplexCollection.get(scopeKey);
    if (keySet) {
      keySet.delete(entityKey);
      if (keySet.size === 0) {
        this.keysByComplexCollection.delete(scopeKey);
      }
    }

    this.emitDelete({
      complexId: cleanComplexId,
      collection: cleanCollection,
      documentId: cleanDocId,
      reason,
    });
    return true;
  }

  deleteEntities(
    complexId: string,
    collection: DataCollectionName,
    documentIds: ReadonlyArray<string>,
    reason = 'deleted_batch'
  ): number {
    let count = 0;
    for (const docId of documentIds) {
      if (this.deleteEntity(complexId, collection, docId, reason)) {
        count += 1;
      }
    }
    return count;
  }

  private collectScopeProtectedIds(
    tier: 'referenced' | 'pinned',
    complexId: string,
    collection: DataCollectionName
  ): Set<string> {
    const out = new Set<string>();
    const map = tier === 'pinned' ? this.pinnedProviders : this.referencedProviders;
    for (const provider of map.values()) {
      try {
        const ids = provider(complexId, collection);
        for (const id of ids) {
          out.add(id);
        }
      } catch {}
    }
    return out;
  }

  /**
   * Política de retención consciente de referencias y listeners:
   * 1. Fase stale/old-epoch: limpia entidades vencidas o forzadas a stale no protegidas por listeners vivos.
   * 2. Fase unreferenced: limpia entidades huérfanas (p. ej. point lookups sin consulta activa) si exceden
   *    `unreferencedMaxAgeMs` o si un scope/store supera sus límites.
   * 3. Fase hard-cap LRU: solo si aún se supera el tope duro, evicta LRU no cubierto por listeners
   *    vivos emitiendo `onEntityEvicted` para que `QueryPageStore` marque las páginas afectadas como rotas/stale.
   */
  runRetentionMaintenance(options?: {
    complexId?: string;
    collection?: DataCollectionName;
    nowMs?: number;
    protectedIdsThisCycle?: ReadonlySet<string>;
  }): { evictedCount: number } {
    const nowMs = options?.nowMs ?? Date.now();
    this.lastMaintenanceAtMs = nowMs;
    let evictedCount = 0;

    const targetScopes: Array<{ scopeKey: string; complexId: string; collection: DataCollectionName }> = [];
    for (const scopeKey of this.keysByComplexCollection.keys()) {
      const sepIdx = scopeKey.indexOf('::');
      if (sepIdx <= 0) continue;
      const scopeComplex = scopeKey.slice(0, sepIdx);
      const scopeCol = scopeKey.slice(sepIdx + 2);
      if (options?.complexId && scopeComplex !== options.complexId) continue;
      if (options?.collection && scopeCol !== options.collection) continue;
      targetScopes.push({ scopeKey, complexId: scopeComplex, collection: scopeCol });
    }

    const scopeCaches = new Map<
      string,
      { pinned: Set<string>; referenced: Set<string>; epoch: number }
    >();

    const getScopeMeta = (complexId: string, collection: DataCollectionName) => {
      const sk = buildCollectionScopeKey(complexId, collection);
      let cached = scopeCaches.get(sk);
      if (!cached) {
        cached = {
          pinned: this.collectScopeProtectedIds('pinned', complexId, collection),
          referenced: this.collectScopeProtectedIds('referenced', complexId, collection),
          epoch: this.getCollectionEpoch(complexId, collection),
        };
        scopeCaches.set(sk, cached);
      }
      return cached;
    };

    const sortByLruAsc = (a: StoredEntityEntry<any>, b: StoredEntityEntry<any>) => {
      if (a.meta.lastAccessedAtMs !== b.meta.lastAccessedAtMs) {
        return a.meta.lastAccessedAtMs - b.meta.lastAccessedAtMs;
      }
      return a.meta.sequence - b.meta.sequence;
    };

    // Fase 1 y Fase 2 por scope objetivo
    for (const scope of targetScopes) {
      const keySet = this.keysByComplexCollection.get(scope.scopeKey);
      if (!keySet || keySet.size === 0) continue;
      const meta = getScopeMeta(scope.complexId, scope.collection);

      const staleUnpinned: StoredEntityEntry<any>[] = [];
      const unreferencedCandidates: StoredEntityEntry<any>[] = [];
      const referencedCandidates: StoredEntityEntry<any>[] = [];

      for (const entityKey of Array.from(keySet)) {
        const entry = this.entriesByKey.get(entityKey);
        if (!entry) continue;
        const docId = entry.ref.id;
        if (meta.pinned.has(docId)) continue;
        if (
          options?.protectedIdsThisCycle &&
          options.protectedIdsThisCycle.has(docId) &&
          (!options.complexId || options.complexId === scope.complexId)
        ) {
          continue;
        }

        const isStaleOrOldEpoch =
          entry.meta.forcedStale || entry.meta.cacheEpoch !== meta.epoch;
        if (isStaleOrOldEpoch) {
          staleUnpinned.push(entry);
          continue;
        }

        if (meta.referenced.has(docId)) {
          referencedCandidates.push(entry);
        } else {
          unreferencedCandidates.push(entry);
        }
      }

      // Fase 1: Evictar stale / epoch antiguo si expiró staleMaxAgeMs o si el scope excede capacidad
      staleUnpinned.sort(sortByLruAsc);
      for (const entry of staleUnpinned) {
        const currentScopeSize = this.keysByComplexCollection.get(scope.scopeKey)?.size ?? 0;
        const staleAge = nowMs - entry.meta.updatedAtMs;
        if (
          staleAge > this.retentionPolicy.staleMaxAgeMs ||
          currentScopeSize > this.retentionPolicy.maxEntitiesPerScope ||
          this.entriesByKey.size > this.retentionPolicy.maxTotalEntities
        ) {
          if (
            this.evictEntity(
              entry.ref.complexId,
              entry.ref.collection,
              entry.ref.id,
              'retention_stale_sweep'
            )
          ) {
            evictedCount += 1;
          }
        }
      }

      // Fase 2: Evictar entidades no referenciadas por consultas/páginas activas si superan edad o capacidad
      unreferencedCandidates.sort(sortByLruAsc);
      for (const entry of unreferencedCandidates) {
        const currentScopeSize = this.keysByComplexCollection.get(scope.scopeKey)?.size ?? 0;
        const idleAge = nowMs - entry.meta.lastAccessedAtMs;
        if (
          idleAge > this.retentionPolicy.unreferencedMaxAgeMs ||
          currentScopeSize > this.retentionPolicy.maxEntitiesPerScope ||
          this.entriesByKey.size > this.retentionPolicy.maxTotalEntities
        ) {
          if (
            this.evictEntity(
              entry.ref.complexId,
              entry.ref.collection,
              entry.ref.id,
              'retention_unreferenced_lru'
            )
          ) {
            evictedCount += 1;
          }
        }
      }

      // Fase 3A: Si el scope sigue excediendo `maxEntitiesPerScope` tras limpiar stale + huérfanas,
      // evictar LRU incluso si estaba referenciado por páginas conservadas (notificando a QueryPageStore).
      let remainingScopeSize = this.keysByComplexCollection.get(scope.scopeKey)?.size ?? 0;
      if (remainingScopeSize > this.retentionPolicy.maxEntitiesPerScope) {
        referencedCandidates.sort(sortByLruAsc);
        for (const entry of referencedCandidates) {
          if (remainingScopeSize <= this.retentionPolicy.maxEntitiesPerScope) break;
          if (
            this.evictEntity(
              entry.ref.complexId,
              entry.ref.collection,
              entry.ref.id,
              'retention_scope_cap_lru'
            )
          ) {
            evictedCount += 1;
            remainingScopeSize -= 1;
          }
        }
      }
    }

    // Fase 3B: Si el total global aún supera `maxTotalEntities` (ej. muchos complejos en sesión larga),
    // limpiar globalmente priorizando huérfanas/stale y luego LRU referenciado sin tocar listeners vivos.
    if (this.entriesByKey.size > this.retentionPolicy.maxTotalEntities) {
      const globalCandidates: Array<{ entry: StoredEntityEntry<any>; referenced: boolean }> = [];
      for (const entry of this.entriesByKey.values()) {
        const meta = getScopeMeta(entry.ref.complexId, entry.ref.collection);
        if (meta.pinned.has(entry.ref.id)) continue;
        if (
          options?.protectedIdsThisCycle &&
          options.protectedIdsThisCycle.has(entry.ref.id) &&
          (!options.complexId || options.complexId === entry.ref.complexId)
        ) {
          continue;
        }
        globalCandidates.push({
          entry,
          referenced:
            !entry.meta.forcedStale &&
            entry.meta.cacheEpoch === meta.epoch &&
            meta.referenced.has(entry.ref.id),
        });
      }

      globalCandidates.sort((a, b) => {
        if (a.referenced !== b.referenced) return a.referenced ? 1 : -1;
        return sortByLruAsc(a.entry, b.entry);
      });

      for (const item of globalCandidates) {
        if (this.entriesByKey.size <= this.retentionPolicy.maxTotalEntities) break;
        if (
          this.evictEntity(
            item.entry.ref.complexId,
            item.entry.ref.collection,
            item.entry.ref.id,
            item.referenced ? 'retention_global_cap_lru' : 'retention_global_unreferenced_lru'
          )
        ) {
          evictedCount += 1;
        }
      }
    }

    return { evictedCount };
  }

  clearScope(complexId?: string, collection?: DataCollectionName): number {
    let removed = 0;

    if (!complexId && !collection) {
      let maxEpoch = this.globalEpochFloor;
      for (const ep of this.epochsByComplexCollection.values()) {
        if (ep > maxEpoch) maxEpoch = ep;
      }
      this.globalEpochFloor = maxEpoch + 1;

      removed = this.entriesByKey.size;
      this.entriesByKey.clear();
      this.keysByComplexCollection.clear();
      this.epochsByComplexCollection.clear();
      this.evictedTotal = 0;
      this.lastMaintenanceAtMs = null;
      return removed;
    }

    for (const [scopeKey, keySet] of Array.from(this.keysByComplexCollection.entries())) {
      const sepIdx = scopeKey.indexOf('::');
      const scopeComplex = sepIdx >= 0 ? scopeKey.slice(0, sepIdx) : scopeKey;
      const scopeCol = sepIdx >= 0 ? scopeKey.slice(sepIdx + 2) : '';
      if (complexId && scopeComplex !== complexId) continue;
      if (collection && scopeCol !== collection) continue;

      for (const entityKey of keySet) {
        if (this.entriesByKey.delete(entityKey)) {
          removed += 1;
        }
      }
      this.keysByComplexCollection.delete(scopeKey);
      const prevEpoch = Math.max(
        this.globalEpochFloor,
        this.epochsByComplexCollection.get(scopeKey) ?? 0
      );
      this.epochsByComplexCollection.set(scopeKey, prevEpoch + 1);
    }

    return removed;
  }

  listScopeComplexIds(collection: DataCollectionName): string[] {
    const cleanCollection = assertValidScopeSegment(collection, 'collection');
    const out = new Set<string>();
    for (const [scopeKey, keySet] of this.keysByComplexCollection.entries()) {
      if (!keySet || keySet.size === 0) continue;
      const sepIdx = scopeKey.indexOf('::');
      if (sepIdx < 0) continue;
      const scopeComplex = scopeKey.slice(0, sepIdx);
      const scopeCol = scopeKey.slice(sepIdx + 2);
      if (scopeCol === cleanCollection && scopeComplex) {
        out.add(scopeComplex);
      }
    }
    return Array.from(out);
  }

  getStats(complexId?: string, collection?: DataCollectionName): EntityStoreStats {
    const byCollection: Record<string, number> = {};
    const complexes = new Set<string>();
    let totalEntities = 0;

    for (const entry of this.entriesByKey.values()) {
      if (complexId && entry.ref.complexId !== complexId) continue;
      if (collection && entry.ref.collection !== collection) continue;
      totalEntities += 1;
      complexes.add(entry.ref.complexId);
      byCollection[entry.ref.collection] = (byCollection[entry.ref.collection] ?? 0) + 1;
    }

    return {
      totalEntities,
      byCollection,
      complexCount: complexes.size,
    };
  }
}

type StoredEntityMetadataSnapshot = StoredEntityEntry['meta'];

export const sharedEntityStore = new EntityStore();
