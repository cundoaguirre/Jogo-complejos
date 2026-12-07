import {
  sharedEntityStore,
  sharedInFlightCoordinator,
  sharedQueryPageStore,
} from '../shared/data';
import type { FinancialMovementDocument, OperationDocument } from '../types';
import type { BookingQueryAdapter } from './bookings';
import { normalizePhoneNumber } from './crmActivityIndex';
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
  'Las consultas financieras de UserDetailModal están acotadas al jugador por igualdad en identificadores, teléfono y nombre exacto dentro del complejo; no ejecutan descargas globales en tiempo real de operaciones, movimientos ni transacciones.';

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
  extraPhones?: ReadonlyArray<string | null | undefined>
): {
  candidateIds: string[];
  candidatePhones: string[];
  candidateNames: string[];
  scopeKey: string;
} {
  if (!player) {
    return { candidateIds: [], candidatePhones: [], candidateNames: [], scopeKey: 'empty' };
  }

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
  const rawPhones = [player.phone, ...(Array.isArray(extraPhones) ? extraPhones : [])];
  for (const rawP of rawPhones) {
    const trimmed = typeof rawP === 'string' ? rawP.trim() : '';
    if (!trimmed) continue;
    phoneSet.add(trimmed);
    const norm = normalizePhoneNumber(trimmed);
    if (norm && norm.length >= 6) {
      normPhoneSet.add(norm);
    }
    if (phoneSet.size >= 4) break;
  }

  const nameSet = new Set<string>();
  const rawName = typeof player.name === 'string' ? player.name.trim() : '';
  if (rawName && rawName.toLowerCase() !== 'nn' && rawName.toLowerCase() !== 'consumidor final') {
    nameSet.add(rawName);
  }

  const candidateIds = Array.from(idSet).sort();
  const candidatePhones = Array.from(phoneSet).sort();
  const candidateNames = Array.from(nameSet).sort();
  const scopeKey = [
    `ids:${candidateIds.join(',')}`,
    `phones:${candidatePhones.join(',')}`,
    `normPhones:${Array.from(normPhoneSet).sort().join(',')}`,
    `names:${candidateNames.join(',')}`,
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
  }
): boolean {
  const idSet = new Set(keys.candidateIds);
  const nameSet = new Set(keys.candidateNames.map((n) => n.toLowerCase()));
  const normPhones = new Set(
    keys.candidatePhones.map((p) => normalizePhoneNumber(p)).filter((p) => p.length >= 6)
  );
  const rawPhones = new Set(keys.candidatePhones);

  const recIds = [rec.userId, rec.clientId, rec.host_id, rec.canonicalId, rec.historicalId]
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
    const norm = normalizePhoneNumber(trimmed);
    if (norm && normPhones.has(norm)) return true;
  }

  for (const rawName of [rec.userName, rec.clientName]) {
    const lower = typeof rawName === 'string' ? rawName.trim().toLowerCase() : '';
    if (lower && nameSet.has(lower)) return true;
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

/**
 * Consulta financiera bajo demanda y acotada al jugador para `UserDetailModal`:
 * - Nunca abre listeners globales sobre `/operations`, `/financial_movements` o `/transactions`.
 * - Reutiliza `EntityStore` + `QueryPageStore` (incluyendo caché de Finanzas o consultas previas del mismo jugador)
 *   y deduplica solicitudes concurrentes mediante `InFlightCoordinator`.
 * - Ejecuta únicamente consultas de igualdad acotadas por `(complexId, userId|clientId|userPhone|clientPhone|userName|clientName)`
 *   más deuda pendiente compartida si aún no estaba en caché.
 */
export async function fetchPlayerCommercialFinanceData(
  params: FetchPlayerFinanceDataParams
): Promise<FetchPlayerFinanceDataResult> {
  const cleanComplexId = assertValidFinanceComplexId(params?.complexId, 'fetch_window');
  throwIfAborted(params?.signal);

  const keys = extractPlayerFinanceQueryKeys(params?.player, params?.extraPhones);
  if (
    keys.candidateIds.length === 0 &&
    keys.candidatePhones.length === 0 &&
    keys.candidateNames.length === 0
  ) {
    return {
      operations: [],
      legacyTransactions: [],
      fromCache: true,
      docsRead: 0,
      queriesExecuted: 0,
      limitationReason: USER_DETAIL_FINANCE_LIMITATION_REASON,
    };
  }

  const opsDescriptor = buildUserDetailOpsDescriptor(cleanComplexId, keys.scopeKey);
  const txDescriptor = buildUserDetailTxDescriptor(cleanComplexId, keys.scopeKey);
  const ttlMs = params?.freshnessTtlMs ?? DEFAULT_FINANCE_CACHE_TTL_MS;

  if (!params?.forceRefresh) {
    const cachedOpsEntry = sharedQueryPageStore.findQuery(opsDescriptor);
    const cachedTxEntry = sharedQueryPageStore.findQuery(txDescriptor);
    if (
      cachedOpsEntry &&
      cachedTxEntry &&
      cachedOpsEntry.completeness === 'complete' &&
      cachedTxEntry.completeness === 'complete' &&
      sharedQueryPageStore.isFresh(cachedOpsEntry, { freshnessTtlMs: ttlMs }) &&
      sharedQueryPageStore.isFresh(cachedTxEntry, { freshnessTtlMs: ttlMs })
    ) {
      const opsStrict = sharedQueryPageStore.resolveEntriesStrict<FinanceRawRecord>(
        cachedOpsEntry.queryKey,
        { allowStale: false, minFidelity: 'raw' }
      );
      const txStrict = sharedQueryPageStore.resolveEntriesStrict<FinanceRawRecord>(
        cachedTxEntry.queryKey,
        { allowStale: false, minFidelity: 'raw' }
      );
      if (opsStrict.isIntact && txStrict.isIntact) {
        return {
          operations: opsStrict.items as OperationDocument[],
          legacyTransactions: txStrict.items,
          fromCache: true,
          docsRead: 0,
          queriesExecuted: 0,
          limitationReason: USER_DETAIL_FINANCE_LIMITATION_REASON,
        };
      }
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

        // 1. Sembrar desde entidades frescas ya presentes en EntityStore para el complejo
        for (const rec of sharedEntityStore.listEntities<FinanceRawRecord>(
          cleanComplexId,
          OPERATIONS_COLLECTION_NAME,
          (data) => recordMatchesPlayerEntity(data, keys),
          { allowStale: false, minFidelity: 'raw', touchAccess: false }
        )) {
          opsMap.set(String(rec.id), rec);
        }
        for (const rec of sharedEntityStore.listEntities<FinanceRawRecord>(
          cleanComplexId,
          TRANSACTIONS_COLLECTION_NAME,
          (data) => recordMatchesPlayerEntity(data, keys),
          { allowStale: false, minFidelity: 'raw', touchAccess: false }
        )) {
          txMap.set(String(rec.id), rec);
        }

        // 2. Asegurar deudas pendientes acotadas desde caché compartida (o consulta acotada si falta)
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
              if (recordMatchesPlayerEntity(op, keys)) {
                opsMap.set(String(op.id), op);
              }
            }
            for (const tx of cachedPending.legacyTransactions) {
              if (recordMatchesPlayerEntity(tx, keys)) {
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
              if (recordMatchesPlayerEntity(op, keys)) {
                opsMap.set(String(op.id), op);
              }
            }
            for (const tx of pendingRes.legacyTransactions) {
              if (recordMatchesPlayerEntity(tx, keys)) {
                txMap.set(String(tx.id), tx);
              }
            }
          }
        }

        const opsCol = adapter.collection(adapter.db, OPERATIONS_COLLECTION_NAME);
        const txCol = adapter.collection(adapter.db, TRANSACTIONS_COLLECTION_NAME);

        const opsQueries: Array<ReturnType<FinanceQueryAdapter['query']>> = [];
        const txQueries: Array<ReturnType<FinanceQueryAdapter['query']>> = [];

        for (const uid of keys.candidateIds) {
          opsQueries.push(
            adapter.query(
              opsCol,
              adapter.where('complexId', '==', cleanComplexId),
              adapter.where('userId', '==', uid)
            ),
            adapter.query(
              opsCol,
              adapter.where('complexId', '==', cleanComplexId),
              adapter.where('clientId', '==', uid)
            )
          );
          txQueries.push(
            adapter.query(
              txCol,
              adapter.where('complexId', '==', cleanComplexId),
              adapter.where('userId', '==', uid)
            )
          );
        }

        for (const phone of keys.candidatePhones) {
          opsQueries.push(
            adapter.query(
              opsCol,
              adapter.where('complexId', '==', cleanComplexId),
              adapter.where('userPhone', '==', phone)
            ),
            adapter.query(
              opsCol,
              adapter.where('complexId', '==', cleanComplexId),
              adapter.where('clientPhone', '==', phone)
            )
          );
          txQueries.push(
            adapter.query(
              txCol,
              adapter.where('complexId', '==', cleanComplexId),
              adapter.where('userPhone', '==', phone)
            )
          );
        }

        for (const name of keys.candidateNames) {
          opsQueries.push(
            adapter.query(
              opsCol,
              adapter.where('complexId', '==', cleanComplexId),
              adapter.where('userName', '==', name)
            ),
            adapter.query(
              opsCol,
              adapter.where('complexId', '==', cleanComplexId),
              adapter.where('clientName', '==', name)
            )
          );
          txQueries.push(
            adapter.query(
              txCol,
              adapter.where('complexId', '==', cleanComplexId),
              adapter.where('userName', '==', name)
            )
          );
        }

        const [opsSnaps, txSnaps] = await Promise.all([
          Promise.all(opsQueries.map((q) => adapter.getDocs(q))),
          Promise.all(txQueries.map((q) => adapter.getDocs(q))),
        ]);

        queriesExecuted = opsQueries.length + txQueries.length;

        for (const snap of opsSnaps) {
          docsRead += snap.docs.length;
          collectScopedDocs(snap.docs, cleanComplexId, opsMap);
        }
        for (const snap of txSnaps) {
          docsRead += snap.docs.length;
          collectScopedDocs(snap.docs, cleanComplexId, txMap);
        }

        const operationsList = Array.from(opsMap.values());
        const txList = Array.from(txMap.values());

        if (getFinanceCacheEpoch(cleanComplexId) === startWriteEpoch) {
          sharedQueryPageStore.setCompleteResult({
            descriptor: opsDescriptor,
            docs: operationsList,
            completeness: 'complete',
            coverage: { kind: 'point' },
            provenance: 'point_lookup',
            fidelity: 'raw',
            representation: 'firestore_raw',
            updatedAtMs: requestStartedAtMs,
            expectedEpoch: startOpsEpoch,
            extraMeta: {
              playerScopeKey: keys.scopeKey,
              playerCandidateIds: keys.candidateIds,
              playerCandidatePhones: keys.candidatePhones,
            },
          });

          sharedQueryPageStore.setCompleteResult({
            descriptor: txDescriptor,
            docs: txList,
            completeness: 'complete',
            coverage: { kind: 'point' },
            provenance: 'point_lookup',
            fidelity: 'raw',
            representation: 'firestore_raw',
            updatedAtMs: requestStartedAtMs,
            expectedEpoch: startTxEpoch,
            extraMeta: {
              playerScopeKey: keys.scopeKey,
              playerCandidateIds: keys.candidateIds,
              playerCandidatePhones: keys.candidatePhones,
            },
          });
        }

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
 * o OperationTicketCardModal desde `UserDetailModal`, evitando listeners globales sobre `/financial_movements`.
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
        if (bookingId && (m.bookingId === bookingId || m.operationId === `${bookingId}-booking`)) {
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
  sharedQueryPageStore.clearScope(undefined, OPERATIONS_COLLECTION_NAME, USER_DETAIL_FINANCE_NAMESPACE);
  sharedQueryPageStore.clearScope(undefined, TRANSACTIONS_COLLECTION_NAME, USER_DETAIL_FINANCE_NAMESPACE);
}

export { FINANCE_QUERY_NAMESPACES };
