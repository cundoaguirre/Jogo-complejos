
import {
  readTelemetry,
  sharedEntityStore,
  sharedInFlightCoordinator,
  sharedQueryPageStore,
} from '../shared/data';
import type { FinancialMovementDocument, OperationDocument } from '../types';
import type { BookingQueryAdapter } from './bookings';
import { buildPhoneQueryVariants } from './clients';
import { normalizePhoneNumber } from './crmActivityIndex';
import { getCachedComplejoDocSnapshot } from './catalogs/catalogCache';
import { resolveComplexPhoneCountryCode } from '../shared/phone';
import {
  DEFAULT_FINANCE_CACHE_TTL_MS,
  FINANCIAL_MOVEMENTS_COLLECTION_NAME,
  FINANCE_QUERY_NAMESPACES,
  OPERATIONS_COLLECTION_NAME,
  TRANSACTIONS_COLLECTION_NAME,
  assertValidFinanceComplexId,
  defaultFinanceQueryAdapter,
  fetchFinancePendingDebts,
  fetchMovementsByOperationId,
  getCachedPendingDebts,
  getFinanceCacheEpoch,
  toFinanceQueryError,
  type FinanceQueryAdapter,
  type FinanceRawRecord,
} from './financeQueries';

export const USER_DETAIL_FINANCE_NAMESPACE = 'user_detail_finance';

export const USER_DETAIL_FINANCE_LIMITATION_REASON =
  'Las consultas financieras de UserDetailModal están acotadas al jugador por igualdad en identificadores fuertes y variantes de teléfono dentro del complejo; no ejecutan descargas globales ni asociaciones ambiguas por nombre.';

export interface PlayerFinanceIdentityInput {
  id?: string | number | null;
  name?: string | null;
  phone?: string | null;
  canonicalId?: string | null;
  personId?: string | null;
  erpUserId?: string | null;
  historicalId?: string | number | null;
  historicalIds?: ReadonlyArray<string | number>;
}

export interface FetchPlayerFinanceDataParams {
  complexId: string;
  complexDoc?: unknown;
  countryCode?: string | null;
  player: PlayerFinanceIdentityInput | null | undefined;
  /** Teléfonos adicionales detectados en reservas del jugador para mejorar cobertura sin escaneo global. */
  extraPhones?: ReadonlyArray<string | null | undefined>;
  includePendingDebts?: boolean;
  forceRefresh?: boolean;
  freshnessTtlMs?: number;
  signal?: AbortSignal;
  adapter?: FinanceQueryAdapter;
  bookingAdapter?: BookingQueryAdapter;
}

export interface FetchPlayerFinanceDataResult {
  operations: OperationDocument[];
  legacyTransactions: FinanceRawRecord[];
  fromCache: boolean;
  docsRead: number;
  queriesExecuted: number;
  limitationReason: string;
}

interface InternalPlayerFinancePayload {
  operations: OperationDocument[];
  legacyTransactions: FinanceRawRecord[];
  docsRead: number;
  queriesExecuted: number;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw Object.assign(new Error('Consulta financiera del jugador cancelada.'), {
      name: 'AbortError',
    });
  }
}

function isDerivedOrEmptyId(val: unknown): boolean {
  if (val === undefined || val === null) return true;
  const s = String(val).trim();
  return !s || s === '0' || s.startsWith('derived_');
}

export function extractPlayerFinanceQueryKeys(
  player: PlayerFinanceIdentityInput | null | undefined,
  extraPhones?: ReadonlyArray<string | null | undefined>,
  options?: { countryCode?: string | null; complexDoc?: unknown }
): {
  candidateIds: string[];
  candidatePhones: string[];
  candidateNames: string[];
  scopeKey: string;
} {
  if (!player) {
    return { candidateIds: [], candidatePhones: [], candidateNames: [], scopeKey: 'empty' };
  }

  const countryCode =
    resolveComplexPhoneCountryCode(options?.countryCode ?? options?.complexDoc) ?? null;

  const idSet = new Set<string>();
  const rawIds = [
    player.id,
    player.canonicalId,
    player.personId,
    player.erpUserId,
    player.historicalId,
    ...(Array.isArray(player.historicalIds) ? player.historicalIds : []),
  ];

  for (const rId of rawIds) {
    if (isDerivedOrEmptyId(rId)) continue;
    idSet.add(String(rId).trim());
  }

  const phoneSet = new Set<string>();
  const normPhoneSet = new Set<string>();
  const rawPhones: Array<{ raw: string | null | undefined; isExtra: boolean }> = [
    { raw: player.phone, isExtra: false },
    ...(Array.isArray(extraPhones)
      ? extraPhones.map((raw) => ({ raw, isExtra: true }))
      : []),
  ];

  for (const entry of rawPhones) {
    const info = buildPhoneQueryVariants(entry.raw, { countryCode });
    const hasNormalized = Boolean(info.normalized && info.normalized.length >= 6);

    if (entry.isExtra && hasNormalized && normPhoneSet.has(info.normalized)) {
      if (info.trimmed && !phoneSet.has(info.trimmed)) {
        phoneSet.add(info.trimmed);
      }
      if (phoneSet.size >= 8) break;
      continue;
    }

    if (hasNormalized) {
      normPhoneSet.add(info.normalized);
    }

    for (const variant of info.variants) {
      phoneSet.add(variant);
    }

    if (phoneSet.size >= 8) break;
  }

  const candidateIds = Array.from(idSet).sort();
  const candidatePhones = Array.from(phoneSet).slice(0, 8).sort();
  const candidateNames: string[] = [];

  const scopeKey = [
    `ids:${candidateIds.join(',')}`,
    `phones:${candidatePhones.join(',')}`,
    `normPhones:${Array.from(normPhoneSet).sort().join(',')}`,
  ].join('|');

  return { candidateIds, candidatePhones, candidateNames, scopeKey };
}

function collectScopedDocs(
  docs: ReadonlyArray<{ id: string; data: () => Record<string, any> | undefined }>,
  complexId: string,
  targetMap: Map<string, FinanceRawRecord>
): void {
  for (const d of docs) {
    const docId = String(d?.id || '').trim();
    if (!docId || targetMap.has(docId)) continue;

    const raw = typeof d.data === 'function' ? d.data() : undefined;
    if (!raw || typeof raw !== 'object') continue;

    const docComplexId = String(raw.complexId ?? '').trim();
    if (docComplexId !== complexId) continue;

    targetMap.set(docId, { id: docId, ...raw });
  }
}

function recordMatchesPlayerEntity(
  rec: Record<string, any>,
  keys: {
    candidateIds: string[];
    candidatePhones: string[];
    candidateNames: string[];
  },
  countryCode?: string | null
): boolean {
  const idSet = new Set(keys.candidateIds);
  const normPhones = new Set(
    keys.candidatePhones
      .map((p) => normalizePhoneNumber(p, { countryCode }))
      .filter((p) => p.length >= 6)
  );
  const rawPhones = new Set(keys.candidatePhones);

  const recIds = [
    rec.userId,
    rec.clientId,
    rec.host_id,
    rec.canonicalId,
    rec.historicalId,
  ]
    .filter((v) => v !== undefined && v !== null)
    .map((v) => String(v).trim());

  if (recIds.some((id) => idSet.has(id))) return true;

  if (
    Array.isArray(rec.historicalIds) &&
    rec.historicalIds.some((h: any) => idSet.has(String(h).trim()))
  ) {
    return true;
  }

  for (const rawPhone of [rec.userPhone, rec.clientPhone, rec.phone, rec.host_phone]) {
    const trimmed = typeof rawPhone === 'string' ? rawPhone.trim() : '';
    if (!trimmed) continue;

    if (rawPhones.has(trimmed)) return true;

    const norm = normalizePhoneNumber(trimmed, { countryCode });
    if (norm && normPhones.has(norm)) return true;
  }

  return false;
}

function buildUserDetailOpsDescriptor(complexId: string, scopeKey: string) {
  return {
    complexId,
    collection: OPERATIONS_COLLECTION_NAME,
    namespace: USER_DETAIL_FINANCE_NAMESPACE,
    filters: { scopeKey },
  };
}

function buildUserDetailTxDescriptor(complexId: string, scopeKey: string) {
  return {
    complexId,
    collection: TRANSACTIONS_COLLECTION_NAME,
    namespace: USER_DETAIL_FINANCE_NAMESPACE,
    filters: { scopeKey },
  };
}

export interface CachedPlayerFinanceDataResult {
  operations: OperationDocument[];
  legacyTransactions: FinanceRawRecord[];
}

export function getCachedPlayerCommercialFinanceData(params: {
  complexId: string;
  scopeKey: string;
  freshnessTtlMs?: number;
  recordTelemetry?: boolean;
}): CachedPlayerFinanceDataResult | null {
  const cleanComplexId = assertValidFinanceComplexId(params.complexId, 'fetch_window');
  const opsDescriptor = buildUserDetailOpsDescriptor(cleanComplexId, params.scopeKey);
  const txDescriptor = buildUserDetailTxDescriptor(cleanComplexId, params.scopeKey);
  const ttlMs = params.freshnessTtlMs ?? DEFAULT_FINANCE_CACHE_TTL_MS;

  const cachedOpsEntry = sharedQueryPageStore.findQuery(opsDescriptor);
  const cachedTxEntry = sharedQueryPageStore.findQuery(txDescriptor);

  if (
    !cachedOpsEntry ||
    !cachedTxEntry ||
    cachedOpsEntry.completeness !== 'complete' ||
    cachedTxEntry.completeness !== 'complete' ||
    !sharedQueryPageStore.isFresh(cachedOpsEntry, { freshnessTtlMs: ttlMs }) ||
    !sharedQueryPageStore.isFresh(cachedTxEntry, { freshnessTtlMs: ttlMs })
  ) {
    return null;
  }

  const opsStrict = sharedQueryPageStore.resolveEntriesStrict<FinanceRawRecord>(
    cachedOpsEntry.queryKey,
    { allowStale: false, minFidelity: 'raw' }
  );

  const txStrict = sharedQueryPageStore.resolveEntriesStrict<FinanceRawRecord>(
    cachedTxEntry.queryKey,
    { allowStale: false, minFidelity: 'raw' }
  );

  if (!opsStrict.isIntact || !txStrict.isIntact) {
    return null;
  }

  if (params.recordTelemetry) {
    readTelemetry.recordCacheHit({
      module: 'finance',
      collection: OPERATIONS_COLLECTION_NAME,
      operation: 'user_detail_finance_cache_hit',
      complexId: cleanComplexId,
      docsReturned: opsStrict.items.length + txStrict.items.length,
    });
  }

  return {
    operations: opsStrict.items as OperationDocument[],
    legacyTransactions: txStrict.items,
  };
}

export function storeCompletePlayerCommercialFinanceData(params: {
  complexId: string;
  scopeKey: string;
  candidateIds: string[];
  candidatePhones: string[];
  operations: ReadonlyArray<FinanceRawRecord>;
  legacyTransactions: ReadonlyArray<FinanceRawRecord>;
  updatedAtMs: number;
  expectedWriteEpoch: number;
  expectedOpsEpoch: number;
  expectedTxEpoch: number;
}): boolean {
  const cleanComplexId = assertValidFinanceComplexId(params.complexId, 'fetch_window');

  if (getFinanceCacheEpoch(cleanComplexId) !== params.expectedWriteEpoch) {
    return false;
  }

  const opsDescriptor = buildUserDetailOpsDescriptor(cleanComplexId, params.scopeKey);
  const txDescriptor = buildUserDetailTxDescriptor(cleanComplexId, params.scopeKey);

  const extraMeta = {
    playerScopeKey: params.scopeKey,
    playerCandidateIds: params.candidateIds,
    playerCandidatePhones: params.candidatePhones,
  };

  sharedQueryPageStore.setCompleteResult({
    descriptor: opsDescriptor,
    docs: params.operations as FinanceRawRecord[],
    completeness: 'complete',
    coverage: { kind: 'point' },
    provenance: 'point_lookup',
    fidelity: 'raw',
    representation: 'firestore_raw',
    updatedAtMs: params.updatedAtMs,
    expectedEpoch: params.expectedOpsEpoch,
    extraMeta,
  });

  sharedQueryPageStore.setCompleteResult({
    descriptor: txDescriptor,
    docs: params.legacyTransactions as FinanceRawRecord[],
    completeness: 'complete',
    coverage: { kind: 'point' },
    provenance: 'point_lookup',
    fidelity: 'raw',
    representation: 'firestore_raw',
    updatedAtMs: params.updatedAtMs,
    expectedEpoch: params.expectedTxEpoch,
    extraMeta,
  });

  return true;
}

export const MAX_IN_QUERY_VALUES = 10;

function chunkUniqueStrings(
  values: ReadonlyArray<string>,
  chunkSize: number = MAX_IN_QUERY_VALUES
): string[][] {
  const uniqueSorted = Array.from(
    new Set(values.map((v) => String(v ?? '').trim()).filter(Boolean))
  ).sort();

  if (uniqueSorted.length === 0) return [];

  const chunks: string[][] = [];

  for (let i = 0; i < uniqueSorted.length; i += chunkSize) {
    chunks.push(uniqueSorted.slice(i, i + chunkSize));
  }

  return chunks;
}

function buildFieldConstraint(
  adapter: FinanceQueryAdapter,
  field: string,
  chunk: ReadonlyArray<string>
) {
  return chunk.length === 1
    ? adapter.where(field, '==', chunk[0])
    : adapter.where(field, 'in', chunk);
}

async function executePlayerFinanceFieldQueries(params: {
  adapter: FinanceQueryAdapter;
  cleanComplexId: string;
  candidateIds: ReadonlyArray<string>;
  candidatePhones: ReadonlyArray<string>;
  opsMap: Map<string, FinanceRawRecord>;
  txMap: Map<string, FinanceRawRecord>;
}): Promise<{ docsRead: number; queriesExecuted: number }> {
  const { adapter, cleanComplexId, candidateIds, candidatePhones, opsMap, txMap } = params;

  const opsCol = adapter.collection(adapter.db, OPERATIONS_COLLECTION_NAME);
  const txCol = adapter.collection(adapter.db, TRANSACTIONS_COLLECTION_NAME);

  const opsQueries: Array<ReturnType<FinanceQueryAdapter['query']>> = [];
  const txQueries: Array<ReturnType<FinanceQueryAdapter['query']>> = [];

  for (const idChunk of chunkUniqueStrings(candidateIds, MAX_IN_QUERY_VALUES)) {
    opsQueries.push(
      adapter.query(
        opsCol,
        adapter.where('complexId', '==', cleanComplexId),
        buildFieldConstraint(adapter, 'userId', idChunk)
      ),
      adapter.query(
        opsCol,
        adapter.where('complexId', '==', cleanComplexId),
        buildFieldConstraint(adapter, 'clientId', idChunk)
      )
    );

    txQueries.push(
      adapter.query(
        txCol,
        adapter.where('complexId', '==', cleanComplexId),
        buildFieldConstraint(adapter, 'userId', idChunk)
      )
    );
  }

  for (const phoneChunk of chunkUniqueStrings(candidatePhones, MAX_IN_QUERY_VALUES)) {
    opsQueries.push(
      adapter.query(
        opsCol,
        adapter.where('complexId', '==', cleanComplexId),
        buildFieldConstraint(adapter, 'userPhone', phoneChunk)
      ),
      adapter.query(
        opsCol,
        adapter.where('complexId', '==', cleanComplexId),
        buildFieldConstraint(adapter, 'clientPhone', phoneChunk)
      )
    );

    txQueries.push(
      adapter.query(
        txCol,
        adapter.where('complexId', '==', cleanComplexId),
        buildFieldConstraint(adapter, 'userPhone', phoneChunk)
      )
    );
  }

  if (opsQueries.length === 0 && txQueries.length === 0) {
    return { docsRead: 0, queriesExecuted: 0 };
  }

  const [opsSnaps, txSnaps] = await Promise.all([
    Promise.all(opsQueries.map((q) => adapter.getDocs(q))),
    Promise.all(txQueries.map((q) => adapter.getDocs(q))),
  ]);

  let docsRead = 0;

  for (const snap of opsSnaps) {
    docsRead += snap.docs.length;
    collectScopedDocs(snap.docs, cleanComplexId, opsMap);
  }

  for (const snap of txSnaps) {
    docsRead += snap.docs.length;
    collectScopedDocs(snap.docs, cleanComplexId, txMap);
  }

  return {
    docsRead,
    queriesExecuted: opsQueries.length + txQueries.length,
  };
}

export interface FetchPlayerFinanceKeyDeltaParams {
  complexId: string;
  candidateIds: ReadonlyArray<string>;
  candidatePhones: ReadonlyArray<string>;
  signal?: AbortSignal;
  adapter?: FinanceQueryAdapter;
}

/**
 * Consulta incremental para claves (IDs o variantes de teléfono) incorporadas después
 * de la carga inicial del jugador, evitando repetir búsquedas ya ejecutadas y sin
 * re-ejecutar fetchFinancePendingDebts. No escribe entradas parciales en QueryPageStore.
 */
export async function fetchPlayerFinanceKeyDelta(
  params: FetchPlayerFinanceKeyDeltaParams
): Promise<Omit<FetchPlayerFinanceDataResult, 'fromCache' | 'limitationReason'>> {
  const cleanComplexId = assertValidFinanceComplexId(params?.complexId, 'fetch_window');
  throwIfAborted(params?.signal);

  const deltaIds = Array.from(
    new Set(
      params.candidateIds
        .map((id) => String(id || '').trim())
        .filter((id) => !isDerivedOrEmptyId(id))
    )
  ).sort();

  const deltaPhones = Array.from(
    new Set(params.candidatePhones.map((p) => String(p || '').trim()).filter(Boolean))
  ).sort();

  if (deltaIds.length === 0 && deltaPhones.length === 0) {
    return {
      operations: [],
      legacyTransactions: [],
      docsRead: 0,
      queriesExecuted: 0,
    };
  }

  const adapter = params?.adapter ?? defaultFinanceQueryAdapter;
  const dedupeKey = `user_detail_finance_delta::${cleanComplexId}::ids:${deltaIds.join(',')}::phones:${deltaPhones.join(',')}`;

  try {
    const payload = await sharedInFlightCoordinator.run<InternalPlayerFinancePayload>({
      scope: adapter,
      key: dedupeKey,
      signal: params?.signal,
      abortMessage: 'Consulta financiera incremental del jugador cancelada.',
      task: async () => {
        const opsMap = new Map<string, FinanceRawRecord>();
        const txMap = new Map<string, FinanceRawRecord>();

        const { docsRead, queriesExecuted } = await executePlayerFinanceFieldQueries({
          adapter,
          cleanComplexId,
          candidateIds: deltaIds,
          candidatePhones: deltaPhones,
          opsMap,
          txMap,
        });

        return {
          operations: Array.from(opsMap.values()) as OperationDocument[],
          legacyTransactions: Array.from(txMap.values()),
          docsRead,
          queriesExecuted,
        };
      },
    });

    throwIfAborted(params?.signal);
    return payload;
  } catch (err) {
    if ((err as any)?.name === 'AbortError') throw err;

    throw toFinanceQueryError(err, {
      operation: 'fetch_window',
      complexId: cleanComplexId,
    });
  }
}

/**
 * Consulta financiera bajo demanda y acotada al jugador para UserDetailModal:
 * - Nunca abre listeners globales sobre /operations, /financial_movements o /transactions.
 * - Reutiliza EntityStore + QueryPageStore (incluyendo caché de Finanzas o consultas previas del mismo jugador)
 *   y deduplica solicitudes concurrentes mediante InFlightCoordinator.
 * - Ejecuta únicamente consultas de igualdad acotadas por (complexId, userId|clientId|userPhone|clientPhone)
 *   más deuda pendiente compartida si aún no estaba en caché.
 */
export async function fetchPlayerCommercialFinanceData(
  params: FetchPlayerFinanceDataParams
): Promise<FetchPlayerFinanceDataResult> {
  const cleanComplexId = assertValidFinanceComplexId(params?.complexId, 'fetch_window');
  throwIfAborted(params?.signal);

  const resolvedCountryCode =
    resolveComplexPhoneCountryCode(
      params?.countryCode ??
        params?.complexDoc ??
        getCachedComplejoDocSnapshot(cleanComplexId)?.data
    ) ?? null;

  const keys = extractPlayerFinanceQueryKeys(params?.player, params?.extraPhones, {
    countryCode: resolvedCountryCode,
    complexDoc: params?.complexDoc,
  });

  if (keys.candidateIds.length === 0 && keys.candidatePhones.length === 0) {
    return {
      operations: [],
      legacyTransactions: [],
      fromCache: true,
      docsRead: 0,
      queriesExecuted: 0,
      limitationReason: USER_DETAIL_FINANCE_LIMITATION_REASON,
    };
  }

  const ttlMs = params?.freshnessTtlMs ?? DEFAULT_FINANCE_CACHE_TTL_MS;

  if (!params?.forceRefresh) {
    const cached = getCachedPlayerCommercialFinanceData({
      complexId: cleanComplexId,
      scopeKey: keys.scopeKey,
      freshnessTtlMs: ttlMs,
      recordTelemetry: true,
    });

    if (cached) {
      return {
        operations: cached.operations,
        legacyTransactions: cached.legacyTransactions,
        fromCache: true,
        docsRead: 0,
        queriesExecuted: 0,
        limitationReason: USER_DETAIL_FINANCE_LIMITATION_REASON,
      };
    }
  }

  const adapter = params?.adapter ?? defaultFinanceQueryAdapter;
  const dedupeKey = `user_detail_finance::${cleanComplexId}::${keys.scopeKey}`;

  try {
    const payload = await sharedInFlightCoordinator.run<InternalPlayerFinancePayload>({
      scope: adapter,
      key: dedupeKey,
      signal: params?.signal,
      forceNew: params?.forceRefresh,
      abortMessage: 'Consulta financiera del jugador cancelada.',
      task: async () => {
        const requestStartedAtMs = Date.now();
        const startWriteEpoch = getFinanceCacheEpoch(cleanComplexId);

        const startOpsEpoch = sharedEntityStore.getCollectionEpoch(
          cleanComplexId,
          OPERATIONS_COLLECTION_NAME
        );

        const startTxEpoch = sharedEntityStore.getCollectionEpoch(
          cleanComplexId,
          TRANSACTIONS_COLLECTION_NAME
        );

        const opsMap = new Map<string, FinanceRawRecord>();
        const txMap = new Map<string, FinanceRawRecord>();
        let docsRead = 0;
        let queriesExecuted = 0;

        // 1. Sembrar desde entidades frescas ya presentes en EntityStore para el complejo.
        for (const rec of sharedEntityStore.listEntities<FinanceRawRecord>(
          cleanComplexId,
          OPERATIONS_COLLECTION_NAME,
          (data) => recordMatchesPlayerEntity(data, keys, resolvedCountryCode),
          { allowStale: false, minFidelity: 'raw', touchAccess: false }
        )) {
          opsMap.set(String(rec.id), rec);
        }

        for (const rec of sharedEntityStore.listEntities<FinanceRawRecord>(
          cleanComplexId,
          TRANSACTIONS_COLLECTION_NAME,
          (data) => recordMatchesPlayerEntity(data, keys, resolvedCountryCode),
          { allowStale: false, minFidelity: 'raw', touchAccess: false }
        )) {
          txMap.set(String(rec.id), rec);
        }

        // 2. Asegurar deudas pendientes acotadas desde caché compartida (o consulta acotada si falta).
        if (params?.includePendingDebts !== false) {
          const cachedPending = !params?.forceRefresh
            ? getCachedPendingDebts({
                complexId: cleanComplexId,
                requireLegacyBookings: false,
                requireLegacyTransactions: true,
                freshnessTtlMs: ttlMs,
              })
            : { hit: false as const };

          if (cachedPending.hit) {
            for (const op of cachedPending.operations) {
              if (recordMatchesPlayerEntity(op, keys, resolvedCountryCode)) {
                opsMap.set(String(op.id), op);
              }
            }

            for (const tx of cachedPending.legacyTransactions) {
              if (recordMatchesPlayerEntity(tx, keys, resolvedCountryCode)) {
                txMap.set(String(tx.id), tx);
              }
            }
          } else {
            const pendingRes = await fetchFinancePendingDebts(cleanComplexId, {
              adapter,
              includeLegacyBookings: false,
              includeLegacyTransactions: true,
              forceRefresh: params?.forceRefresh,
              freshnessTtlMs: ttlMs,
            });

            for (const op of pendingRes.operations) {
              if (recordMatchesPlayerEntity(op, keys, resolvedCountryCode)) {
                opsMap.set(String(op.id), op);
              }
            }

            for (const tx of pendingRes.legacyTransactions) {
              if (recordMatchesPlayerEntity(tx, keys, resolvedCountryCode)) {
                txMap.set(String(tx.id), tx);
              }
            }
          }
        }

        const {
          docsRead: fieldDocsRead,
          queriesExecuted: fieldQueriesExecuted,
        } = await executePlayerFinanceFieldQueries({
          adapter,
          cleanComplexId,
          candidateIds: keys.candidateIds,
          candidatePhones: keys.candidatePhones,
          opsMap,
          txMap,
        });

        docsRead += fieldDocsRead;
        queriesExecuted += fieldQueriesExecuted;

        const operationsList = Array.from(opsMap.values());
        const txList = Array.from(txMap.values());

        storeCompletePlayerCommercialFinanceData({
          complexId: cleanComplexId,
          scopeKey: keys.scopeKey,
          candidateIds: keys.candidateIds,
          candidatePhones: keys.candidatePhones,
          operations: operationsList,
          legacyTransactions: txList,
          updatedAtMs: requestStartedAtMs,
          expectedWriteEpoch: startWriteEpoch,
          expectedOpsEpoch: startOpsEpoch,
          expectedTxEpoch: startTxEpoch,
        });

        return {
          operations: operationsList as OperationDocument[],
          legacyTransactions: txList,
          docsRead,
          queriesExecuted,
        };
      },
    });

    throwIfAborted(params?.signal);

    return {
      ...payload,
      fromCache: false,
      limitationReason: USER_DETAIL_FINANCE_LIMITATION_REASON,
    };
  } catch (err) {
    if ((err as any)?.name === 'AbortError') throw err;

    throw toFinanceQueryError(err, {
      operation: 'fetch_window',
      complexId: cleanComplexId,
    });
  }
}

/**
 * Carga puntual de movimientos reales asociados a una operación específica al abrir TicketModal
 * o OperationTicketCardModal desde UserDetailModal, evitando listeners globales sobre /financial_movements.
 */
export async function fetchMovementsForPlayerOperation(
  complexId: string,
  operation: Pick<OperationDocument, 'id' | 'bookingId'>,
  options?: {
    adapter?: FinanceQueryAdapter;
    forceRefresh?: boolean;
    freshnessTtlMs?: number;
    signal?: AbortSignal;
  }
): Promise<FinancialMovementDocument[]> {
  const cleanComplexId = assertValidFinanceComplexId(complexId, 'fetch_by_operation');
  const opId = String(operation?.id || '').trim();
  const bookingId = operation?.bookingId ? String(operation.bookingId).trim() : '';

  const collected = new Map<string, FinancialMovementDocument>();

  const collectExistingFromStore = () => {
    for (const mov of sharedEntityStore.listEntities<FinancialMovementDocument>(
      cleanComplexId,
      FINANCIAL_MOVEMENTS_COLLECTION_NAME,
      (m) => {
        if (opId && m.operationId === opId) return true;

        if (
          bookingId &&
          (m.bookingId === bookingId || m.operationId === `${bookingId}-booking`)
        ) {
          return true;
        }

        if (opId.endsWith('-booking')) {
          const cleanBId = opId.replace(/-booking$/, '');
          if (m.bookingId === cleanBId || m.operationId === opId) return true;
        }

        return false;
      },
      { allowStale: false, minFidelity: 'raw', touchAccess: false }
    )) {
      collected.set(String(mov.id), mov);
    }
  };

  collectExistingFromStore();

  const queryOpIds = new Set<string>();

  if (opId) queryOpIds.add(opId);
  if (bookingId) queryOpIds.add(`${bookingId}-booking`);

  const fetchedGroups = await Promise.all(
    Array.from(queryOpIds).map((idToFetch) =>
      fetchMovementsByOperationId(cleanComplexId, idToFetch, {
        adapter: options?.adapter,
        forceRefresh: options?.forceRefresh,
        freshnessTtlMs: options?.freshnessTtlMs,
        signal: options?.signal,
      }).catch(() => [] as FinanceRawRecord[])
    )
  );

  for (const group of fetchedGroups) {
    for (const mov of group) {
      if (mov?.id) {
        collected.set(String(mov.id), mov as FinancialMovementDocument);
      }
    }
  }

  return Array.from(collected.values());
}

export function resetUserDetailFinanceCacheForTests(): void {
  sharedQueryPageStore.clearScope(
    undefined,
    OPERATIONS_COLLECTION_NAME,
    USER_DETAIL_FINANCE_NAMESPACE
  );

  sharedQueryPageStore.clearScope(
    undefined,
    TRANSACTIONS_COLLECTION_NAME,
    USER_DETAIL_FINANCE_NAMESPACE
  );
}

export { FINANCE_QUERY_NAMESPACES };
