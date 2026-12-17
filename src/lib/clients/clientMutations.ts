import {
  deleteBookingFromCache,
  extractCanonicalBookingDate,
  getCachedFullComplexBookings,
  invalidateBookingsCache,
  isValidIsoDate,
  patchBookingsInCache,
} from '../bookings';
import {
  getComplexAliasIds,
  isGenericPlaceholderName,
  isSameComplex,
  isUserHiddenForComplex,
  normalizePhoneNumber,
} from '../crmActivityIndex';
import { getCachedComplejoDocSnapshot } from '../catalogs/catalogCache';
import { resolveComplexPhoneCountryCode } from '../../shared/phone';
import { invalidateFinanceCache, patchFinanceEntityInCache } from '../financeQueries';
import type { User } from '../../types';
import { resolveExplicitClientOriginComplexId } from '../../shared/data';
import {
  findHiddenOrExistingClientInCache,
  getCachedClientById,
  invalidateClientsCache,
  isClientsScopeCompleteInMemory,
  markClientHiddenInCache,
  patchClientInCache,
  upsertClientInCache,
} from './clientQueryCache';
import { fetchClientById, findClientByPhone } from './clientQueries';
import {
  ClientQueryError,
  type ClientQueryAdapter,
  type ClientRawRecord,
} from './clientQueryTypes';
import {
  assertValidClientComplexId,
  isClientAccessibleToComplex,
  isSyntheticClientId,
} from './clientQueryValidation';

const SAFE_CASCADE_BATCH_CHUNK_SIZE = 400;

export interface ClientCascadeCheckParams {
  finalClientId: string;
  oldId?: string | number | null;
  oldPhone?: string | null;
  existingName?: string | null;
  existingPhone?: string | null;
  newName: string;
  newPhone: string;
  isNewOrUnmatched: boolean;
  countryCode?: string | null;
}

export interface ClientCascadeWriteItem {
  kind: 'booking' | 'operation' | 'transaction' | 'financial_movement';
  id: string;
  patch: Record<string, any>;
  bookingDate?: string | null;
}

export interface ClientMutationAdapter {
  queryAdapter: ClientQueryAdapter;
  generateNewClientId: () => string;
  getCurrentAuthUid: () => string | null;
  fetchComplexTimeZone: (complexId: string) => Promise<string>;
  getNowParts: (timeZone: string) => { ymd: string; hhmm: string };
  updateClientFields: (clientId: string, patch: Record<string, any>) => Promise<void>;
  setClientDocument: (clientId: string, payload: Record<string, any>) => Promise<void>;
  arrayUnion: (...elements: unknown[]) => unknown;
  arrayRemove: (...elements: unknown[]) => unknown;
  getCachedLegacyOperations?: (complexId: string) => Array<Record<string, any>> | undefined;
  getCachedLegacyTransactions?: (complexId: string) => Array<Record<string, any>> | undefined;
  queryCascadeTargets: (params: {
    complexId: string;
    clientIdCandidates: string[];
    phoneCandidates: string[];
    includeBookings: boolean;
    includeOperations: boolean;
    includeTransactions: boolean;
    includeFinancialMovements: boolean;
  }) => Promise<{
    bookings: Array<{ id: string; data: Record<string, any> }>;
    operations: Array<{ id: string; data: Record<string, any> }>;
    transactions: Array<{ id: string; data: Record<string, any> }>;
    financialMovements: Array<{ id: string; data: Record<string, any> }>;
  }>;
  commitCascadeBatchChunk: (writes: ReadonlyArray<ClientCascadeWriteItem>) => Promise<void>;
  onClientSynced?: (params: {
    complexId: string;
    client: Record<string, any>;
    previousClient?: Record<string, any> | null;
  }) => Promise<void> | void;
}

function isJogoBillingRecord(data: Record<string, any> | null | undefined): boolean {
  if (!data || typeof data !== 'object') return false;
  return (
    data.paymentTrack === 'subscription' ||
    data.paymentTrack === 'commission' ||
    data.operationType === 'jogo_billing'
  );
}

export function shouldRunClientCascade(params: ClientCascadeCheckParams): boolean {
  const countryOpt = params.countryCode ? { countryCode: params.countryCode } : undefined;
  const oldPhoneClean = normalizePhoneNumber(params.oldPhone || params.existingPhone || '', countryOpt);
  const newPhoneClean = normalizePhoneNumber(params.newPhone || '', countryOpt);
  const oldIdStr =
    params.oldId !== undefined && params.oldId !== null ? String(params.oldId).trim() : '';
  const hasValidOldId = Boolean(oldIdStr && oldIdStr !== '0');
  const hasIdentityToMatch = Boolean(
    params.finalClientId || hasValidOldId || oldPhoneClean || newPhoneClean
  );
  if (!hasIdentityToMatch) return false;

  const hadPreviousReference = Boolean(
    (hasValidOldId && oldIdStr !== params.finalClientId) ||
      (params.oldPhone &&
        normalizePhoneNumber(params.oldPhone, countryOpt) !== '' &&
        normalizePhoneNumber(params.oldPhone, countryOpt) !== newPhoneClean)
  );

  if (params.isNewOrUnmatched && !hadPreviousReference) {
    return false;
  }

  const prevName = String(params.existingName || '').trim();
  const nextName = String(params.newName || '').trim();
  const nameChanged = prevName !== nextName;
  const phoneChanged =
    oldPhoneClean !== newPhoneClean ||
    String(params.existingPhone || '').trim() !== String(params.newPhone || '').trim();

  return hadPreviousReference || nameChanged || phoneChanged;
}

export function normalizeClientRegistrationInput(
  rawInput: Partial<User> & Record<string, any>
): Partial<User> & Record<string, any> {
  const trimmedName = String(rawInput?.name ?? '').trim();
  const trimmedPhone = String(rawInput?.phone ?? '').trim();
  const trimmedEmail = String(rawInput?.email ?? '').trim();
  const hasAddressField = rawInput?.address !== undefined;
  const hasCityField = rawInput?.city !== undefined;
  const trimmedAddress = String(rawInput?.address ?? '').trim();
  const trimmedCity = String(rawInput?.city ?? '').trim();
  const resolvedAddress = hasAddressField ? trimmedAddress : trimmedCity;
  const resolvedCity = hasCityField ? trimmedCity : trimmedAddress;

  return {
    ...rawInput,
    name: trimmedName,
    phone: trimmedPhone,
    email: trimmedEmail,
    ...(hasAddressField || hasCityField
      ? {
          address: resolvedAddress,
          city: resolvedCity,
        }
      : {}),
    ...(rawInput?.birthDate !== undefined
      ? { birthDate: String(rawInput.birthDate ?? '').trim() }
      : {}),
    ...(rawInput?.gender !== undefined
      ? { gender: String(rawInput.gender ?? '').trim() }
      : {}),
    ...(rawInput?.acquisitionChannel !== undefined
      ? {
          acquisitionChannel:
            String(rawInput.acquisitionChannel ?? '').trim() || 'WhatsApp',
        }
      : {}),
    ...(rawInput?.category !== undefined
      ? { category: String(rawInput.category ?? '').trim() || 'jugador' }
      : {}),
    ...(rawInput?.preferredFoot !== undefined
      ? { preferredFoot: String(rawInput.preferredFoot ?? '').trim() }
      : {}),
    ...(rawInput?.notes !== undefined
      ? { notes: String(rawInput.notes ?? '').trim() }
      : {}),
  };
}

export function buildUserReactivationPatch(
  uData: Record<string, any> | undefined,
  targetComplexId: string,
  ops: {
    arrayUnion: (...elements: unknown[]) => unknown;
    arrayRemove: (...elements: unknown[]) => unknown;
  }
): Record<string, any> | null {
  if (!uData || !targetComplexId) return null;
  if (!isClientAccessibleToComplex(uData, targetComplexId)) {
    return null;
  }

  const aliases = getComplexAliasIds(targetComplexId);
  const hiddenArr = Array.isArray(uData.hiddenForComplexIds)
    ? uData.hiddenForComplexIds.map(String)
    : [];
  const legacyDeletedArr = Array.isArray(uData.deletedByComplexIds)
    ? uData.deletedByComplexIds.map(String)
    : [];

  const isHiddenHere = aliases.some(
    (a) => hiddenArr.includes(a) || legacyDeletedArr.includes(a)
  );
  const needsStatusReactivate = uData.status === 'inactivo';

  if (!isHiddenHere && !needsStatusReactivate) {
    return null;
  }

  const patch: Record<string, any> = {
    updatedAt: new Date().toISOString(),
  };

  if (hiddenArr.length > 0) {
    patch.hiddenForComplexIds = ops.arrayRemove(...aliases);
  }
  if (legacyDeletedArr.length > 0) {
    patch.deletedByComplexIds = ops.arrayRemove(...aliases);
  }
  if (needsStatusReactivate) {
    patch.status = 'activo';
  }

  return patch;
}

export async function persistClientRegistrationWithAdapter(
  complexId: string,
  clientInput: Partial<User> & Record<string, any>,
  adapter: ClientMutationAdapter
): Promise<string> {
  const targetId = assertValidClientComplexId(complexId, 'mutate_client');
  const normalized = normalizeClientRegistrationInput(clientInput);
  if (!normalized.name || isGenericPlaceholderName(normalized.name)) {
    throw new Error('El nombre y apellido del cliente es obligatorio.');
  }
  if (!normalized.phone) {
    throw new Error('El teléfono del cliente es obligatorio.');
  }

  const createdId = await saveClientWithAdapter(targetId, normalized, adapter);
  const cleanCreatedId = String(createdId || '').trim();
  if (!cleanCreatedId || isSyntheticClientId(cleanCreatedId)) {
    throw new Error('No se pudo obtener un identificador válido para el usuario creado.');
  }
  return cleanCreatedId;
}

export async function saveClientWithAdapter(
  complexId: string,
  client: Partial<User>,
  adapter: ClientMutationAdapter
): Promise<string> {
  const targetId = assertValidClientComplexId(complexId, 'mutate_client');
  const aliases = getComplexAliasIds(targetId);
  const complexTz = await adapter.fetchComplexTimeZone(targetId);
  const complexCountryCode =
    resolveComplexPhoneCountryCode(getCachedComplejoDocSnapshot(targetId)?.data) ??
    resolveComplexPhoneCountryCode(complexTz);
  const nowParts = adapter.getNowParts(complexTz);
  const dateStr = nowParts.ymd;
  const timeStr = nowParts.hhmm;

  let existingData: Record<string, any> | null = null;
  let isOwnDocument = false;
  let resolvedDocId: string | null = null;

  // 1. Verificar primero si el llamador pasó un client.id explícito y real
  const explicitClientId =
    client.id !== undefined && client.id !== null && !isSyntheticClientId(client.id)
      ? String(client.id).trim()
      : '';

  if (explicitClientId) {
    const cachedDirect = getCachedClientById(targetId, explicitClientId, { allowStale: true });
    if (cachedDirect && isClientAccessibleToComplex(cachedDirect, targetId)) {
      isOwnDocument = true;
      resolvedDocId = String(cachedDirect.id);
      existingData = cachedDirect;
    } else {
      const pointResult = await fetchClientById({
        complexId: targetId,
        clientId: explicitClientId,
        allowHidden: true,
        adapter: adapter.queryAdapter,
      });
      if (pointResult.accessDeniedByTenant) {
        throw new ClientQueryError(
          'Acceso denegado: la ficha de cliente no pertenece al complejo activo ni acredita pertenencia verificable.',
          {
            code: 'permission-denied',
            operation: 'mutate_client',
            complexId: targetId,
          }
        );
      }
      if (pointResult.found && pointResult.client) {
        if (!isClientAccessibleToComplex(pointResult.client, targetId)) {
          throw new ClientQueryError(
            'Acceso denegado: la ficha de cliente no pertenece al complejo activo ni acredita pertenencia verificable.',
            {
              code: 'permission-denied',
              operation: 'mutate_client',
              complexId: targetId,
            }
          );
        }
        isOwnDocument = true;
        resolvedDocId = String(pointResult.client.id);
        existingData = pointResult.client;
      }
    }
  }

  // 2. Si no se resolvió por ID explícito, buscar ficha local propia por teléfono o canonicalId en caché
  if (!isOwnDocument) {
    const cachedByCriteria = findHiddenOrExistingClientInCache(targetId, {
      phone: client.phone,
      canonicalId: client.canonicalId || (client as any).canonicalUserId,
      countryCode: complexCountryCode,
    });
    if (
      cachedByCriteria?.id &&
      !isSyntheticClientId(cachedByCriteria.id) &&
      isClientAccessibleToComplex(cachedByCriteria, targetId)
    ) {
      isOwnDocument = true;
      resolvedDocId = String(cachedByCriteria.id);
      existingData = cachedByCriteria;
    }
  }

  // 3. Fallback acotado si el alcance de clientes del complejo no está hidratado en memoria
  if (!isOwnDocument && !isClientsScopeCompleteInMemory(targetId, { includeHidden: true })) {
    const candidatePhone = client.phone;
    const canonId = client.canonicalId || (client as any).canonicalUserId;

    if (candidatePhone || canonId) {
      try {
        const phoneLookup = await findClientByPhone({
          complexId: targetId,
          phone: candidatePhone,
          canonicalId: canonId ? String(canonId) : null,
          countryCode: complexCountryCode,
          includeHidden: true,
          adapter: adapter.queryAdapter,
        });
        if (phoneLookup.found && phoneLookup.client) {
          const docData = phoneLookup.client;
          if (isClientAccessibleToComplex(docData, targetId)) {
            resolvedDocId = String(docData.id);
            existingData = docData;
            isOwnDocument = true;
          }
        }
      } catch (err) {
        console.warn('[Firestore] Error buscando ficha local existente acotada:', err);
      }
    }
  }

  // 3. Si aún no hay ID propio, generar un ID real de Firestore
  const finalClientId =
    isOwnDocument && resolvedDocId ? resolvedDocId : adapter.generateNewClientId();

  const candidateName =
    client.name !== undefined ? String(client.name).trim() : String(existingData?.name ?? '').trim();
  const candidatePhone =
    client.phone !== undefined ? String(client.phone).trim() : String(existingData?.phone ?? '').trim();

  if (!isOwnDocument) {
    if (!candidateName || isGenericPlaceholderName(candidateName)) {
      throw new Error('El nombre y apellido del cliente es obligatorio.');
    }
    if (!candidatePhone) {
      throw new Error('El teléfono del cliente es obligatorio.');
    }
  }

  const resolvedCanonId =
    client.canonicalId ||
    (client as any).canonicalUserId ||
    existingData?.canonicalId ||
    existingData?.canonicalUserId;
  const resolvedCanonUserId =
    (client as any).canonicalUserId ||
    client.canonicalId ||
    existingData?.canonicalUserId ||
    existingData?.canonicalId;
  const resolvedCanonName = (client as any).canonicalName || existingData?.canonicalName;

  const histSet = new Set<string>();
  if (Array.isArray(existingData?.historicalIds)) {
    existingData!.historicalIds.forEach((h: any) => histSet.add(String(h)));
  }
  if (Array.isArray(client.historicalIds)) {
    client.historicalIds.forEach((h: any) => histSet.add(String(h)));
  }
  if (client.historicalId) histSet.add(String(client.historicalId));
  if (existingData?.historicalId) histSet.add(String(existingData.historicalId));
  if ((client as any).oldId) histSet.add(String((client as any).oldId));
  if ((client as any).oldPhone) histSet.add(String((client as any).oldPhone));
  if (client.id && String(client.id) !== finalClientId) {
    histSet.add(String(client.id));
  }
  const resolvedHistoricalIds = Array.from(histSet);

  let assignedDebt = 0;
  if (client.debt !== undefined) {
    assignedDebt = Number(client.debt);
  } else if (isOwnDocument && existingData?.debt !== undefined) {
    assignedDebt = Number(existingData.debt);
  }

  const resolvedExistingOrigin = existingData
    ? resolveExplicitClientOriginComplexId(existingData)
    : null;
  if (isOwnDocument && (!resolvedExistingOrigin || !isSameComplex(resolvedExistingOrigin, targetId))) {
    throw new ClientQueryError(
      'Acceso denegado: la ficha de cliente no acredita pertenencia explícita al complejo activo.',
      {
        code: 'permission-denied',
        operation: 'mutate_client',
        complexId: targetId,
      }
    );
  }
  const preservedComplexId =
    isOwnDocument && resolvedExistingOrigin ? resolvedExistingOrigin : targetId;

  const resolvedStatus =
    client.status !== undefined
      ? client.status
      : isOwnDocument && existingData?.status && existingData.status !== 'inactivo'
      ? existingData.status
      : 'activo';

  const payload: ClientRawRecord = {
    id: finalClientId,
    name: candidateName || 'Cliente',
    phone: candidatePhone,
    email: (client.email !== undefined ? client.email : existingData?.email || '').trim(),
    address:
      client.address !== undefined
        ? client.address
        : existingData?.address || existingData?.city || '',
    city:
      client.city !== undefined
        ? client.city
        : client.address !== undefined
        ? client.address
        : existingData?.city || existingData?.address || '',
    preferredFoot:
      client.preferredFoot !== undefined
        ? client.preferredFoot
        : existingData?.preferredFoot || '',
    birthDate:
      client.birthDate !== undefined ? client.birthDate : existingData?.birthDate || '',
    gender: client.gender !== undefined ? client.gender : existingData?.gender || '',
    category:
      client.category !== undefined
        ? client.category
        : (isOwnDocument ? existingData?.category : 'jugador') || 'jugador',
    status: resolvedStatus,
    isActivated:
      client.isActivated !== undefined
        ? client.isActivated
        : isOwnDocument
        ? existingData?.isActivated ?? false
        : false,
    acquisitionChannel:
      client.acquisitionChannel !== undefined
        ? client.acquisitionChannel
        : (isOwnDocument ? existingData?.acquisitionChannel : 'WhatsApp') || 'WhatsApp',
    acquisitionDate:
      (isOwnDocument && existingData?.acquisitionDate) ||
      client.acquisitionDate ||
      client.created_at ||
      dateStr,
    acquisitionTime:
      (isOwnDocument && existingData?.acquisitionTime) || client.acquisitionTime || timeStr,
    activationDate:
      client.activationDate !== undefined
        ? client.activationDate
        : isOwnDocument
        ? existingData?.activationDate || null
        : null,
    activationTime:
      client.activationTime !== undefined
        ? client.activationTime
        : isOwnDocument
        ? existingData?.activationTime || null
        : null,
    complexId: preservedComplexId,
    complexName: (isOwnDocument && existingData?.complexName) || client.complexName || targetId,
    ...(isOwnDocument && Array.isArray(existingData?.hiddenForComplexIds)
      ? {
          hiddenForComplexIds: existingData!.hiddenForComplexIds
            .map(String)
            .filter((id: string) => !aliases.includes(id)),
        }
      : {}),
    ...(isOwnDocument && Array.isArray(existingData?.deletedByComplexIds)
      ? {
          deletedByComplexIds: existingData!.deletedByComplexIds
            .map(String)
            .filter((id: string) => !aliases.includes(id)),
        }
      : {}),
    totalBookings: isOwnDocument
      ? client.totalBookings !== undefined
        ? Number(client.totalBookings)
        : Number(existingData?.totalBookings ?? 0)
      : client.totalBookings !== undefined
      ? Number(client.totalBookings)
      : 0,
    totalMatchesPlayed: isOwnDocument
      ? client.totalMatchesPlayed !== undefined
        ? Number(client.totalMatchesPlayed)
        : Number(existingData?.totalMatchesPlayed ?? existingData?.matches_played ?? 0)
      : 0,
    participatedMatches: isOwnDocument
      ? client.participatedMatches !== undefined
        ? Number(client.participatedMatches)
        : Number(existingData?.participatedMatches ?? 0)
      : 0,
    lastGameDate: isOwnDocument
      ? client.lastGameDate !== undefined
        ? client.lastGameDate
        : existingData?.lastGameDate || ''
      : client.lastGameDate || '',
    lastGameTime: isOwnDocument
      ? client.lastGameTime !== undefined
        ? client.lastGameTime
        : existingData?.lastGameTime || ''
      : client.lastGameTime || '',
    debt: assignedDebt,
    notes: client.notes !== undefined ? client.notes : isOwnDocument ? existingData?.notes || '' : '',
    ownerId:
      (isOwnDocument && existingData?.ownerId) ||
      adapter.getCurrentAuthUid() ||
      client.ownerId ||
      '',
    adminId: (isOwnDocument && existingData?.adminId) || client.adminId || '',
    createdAt:
      (isOwnDocument && existingData?.createdAt) || client.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...(resolvedCanonId ? { canonicalId: resolvedCanonId } : {}),
    ...(resolvedCanonUserId ? { canonicalUserId: resolvedCanonUserId } : {}),
    ...(resolvedCanonName ? { canonicalName: resolvedCanonName } : {}),
    ...(resolvedHistoricalIds.length > 0 ? { historicalIds: resolvedHistoricalIds } : {}),
  };

  await adapter.setClientDocument(finalClientId, payload);

  // Actualizar EntityStore compartido inmediatamente en el alcance local del complejo
  upsertClientInCache(targetId, payload, { provenance: 'mutation_patch', forceOverwrite: true });

  const wasHiddenHere = Boolean(existingData && isUserHiddenForComplex(existingData, targetId));
  const membershipChanged = !isOwnDocument || wasHiddenHere || existingData?.status === 'inactivo';
  const phoneOrCanonChanged =
    normalizePhoneNumber(existingData?.phone, { countryCode: complexCountryCode }) !==
      normalizePhoneNumber(payload.phone, { countryCode: complexCountryCode }) ||
    String(existingData?.canonicalId || '') !== String(payload.canonicalId || '');

  invalidateClientsCache(targetId, {
    clientIds: [finalClientId],
    invalidatePages: membershipChanged,
    invalidateFullComplex: membershipChanged,
    invalidatePhoneLookups: membershipChanged || phoneOrCanonChanged,
    reason: membershipChanged ? 'client_created_or_reactivated' : 'client_updated',
  });

  // 5. Propagación en cascada selectiva
  const newName = payload.name;
  const newPhone = payload.phone;
  const oldPhoneVal = (client as any).oldPhone || existingData?.phone;
  const oldIdVal = (client as any).oldId || client.id;
  const normNewPhone = normalizePhoneNumber(newPhone, { countryCode: complexCountryCode });
  const normOldPhone = normalizePhoneNumber(oldPhoneVal, { countryCode: complexCountryCode });

  const runCascade = shouldRunClientCascade({
    finalClientId,
    oldId: oldIdVal,
    oldPhone: (client as any).oldPhone,
    existingName: existingData?.name,
    existingPhone: existingData?.phone,
    newName,
    newPhone,
    isNewOrUnmatched: !isOwnDocument,
    countryCode: complexCountryCode,
  });

  if (runCascade) {
    await runClientFinancialAndBookingsCascade({
      targetId,
      finalClientId,
      oldIdVal,
      oldPhoneVal,
      newName,
      newPhone,
      normOldPhone,
      normNewPhone,
      countryCode: complexCountryCode,
      adapter,
    });
  }

  if (adapter.onClientSynced) {
    await adapter.onClientSynced({
      complexId: targetId,
      client: payload,
      previousClient: existingData,
    });
  }

  return finalClientId;
}

async function runClientFinancialAndBookingsCascade(params: {
  targetId: string;
  finalClientId: string;
  oldIdVal: unknown;
  oldPhoneVal: unknown;
  newName: string;
  newPhone: string;
  normOldPhone: string;
  normNewPhone: string;
  countryCode?: string | null;
  adapter: ClientMutationAdapter;
}): Promise<void> {
  const {
    targetId,
    finalClientId,
    oldIdVal,
    oldPhoneVal,
    newName,
    newPhone,
    normOldPhone,
    normNewPhone,
    countryCode,
    adapter,
  } = params;

  const bookingPatchesForCache: Array<{ id: string; patch: Record<string, any> }> = [];
  const bookingDatesForInvalidation: string[] = [];
  const opIdsForInvalidation: string[] = [];
  const txIdsForInvalidation: string[] = [];
  const movIdsForInvalidation: string[] = [];
  let anyWriteCommitted = false;

  try {
    const cachedBookingsLookup = getCachedFullComplexBookings(targetId);
    const cachedOps = adapter.getCachedLegacyOperations?.(targetId);
    const cachedTxs = adapter.getCachedLegacyTransactions?.(targetId);

    const clientIdCandidates = Array.from(
      new Set(
        [finalClientId, String(oldIdVal ?? '')]
          .map((s) => s.trim())
          .filter((s) => s && !isSyntheticClientId(s))
      )
    );
    const phoneCandidates = Array.from(
      new Set(
        [oldPhoneVal ? String(oldPhoneVal).trim() : '', newPhone ? String(newPhone).trim() : '']
          .filter(Boolean)
      )
    );

    const queried = await adapter.queryCascadeTargets({
      complexId: targetId,
      clientIdCandidates,
      phoneCandidates,
      includeBookings: !cachedBookingsLookup.hit,
      includeOperations: !cachedOps,
      includeTransactions: !cachedTxs,
      includeFinancialMovements: true,
    });

    const bookingEntries = cachedBookingsLookup.hit
      ? cachedBookingsLookup.rawDocs.map((b) => ({ id: String(b.id), data: b }))
      : queried.bookings;
    const opEntries = cachedOps
      ? cachedOps.map((op) => ({ id: String(op.id), data: op }))
      : queried.operations;
    const txEntries = cachedTxs
      ? cachedTxs.map((tx) => ({ id: String(tx.id), data: tx }))
      : queried.transactions;
    const movEntries = queried.financialMovements;

    const pendingUpdates: ClientCascadeWriteItem[] = [];
    const oldIdStr = String(oldIdVal ?? '');

    for (const { id: bId, data: bData } of bookingEntries) {
      let shouldUpdate = false;
      const bPatch: Record<string, any> = {};

      const isHost =
        (bData.userId &&
          (String(bData.userId) === finalClientId || String(bData.userId) === oldIdStr)) ||
        (bData.host_id &&
          (String(bData.host_id) === finalClientId || String(bData.host_id) === oldIdStr)) ||
        (normOldPhone &&
          normalizePhoneNumber(bData.userPhone || bData.host_phone || bData.clientPhone, { countryCode }) ===
            normOldPhone);

      if (isHost) {
        const curNameMatch =
          String(bData.userName || '') === newName &&
          String(bData.clientName || '') === newName &&
          String(bData.host_name || '') === newName;
        const curPhoneMatch =
          String(bData.userPhone || '') === newPhone &&
          String(bData.clientPhone || '') === newPhone &&
          String(bData.host_phone || '') === newPhone;
        if (!curNameMatch || !curPhoneMatch) {
          shouldUpdate = true;
          bPatch.userName = newName;
          bPatch.clientName = newName;
          bPatch.host_name = newName;
          bPatch.userPhone = newPhone;
          bPatch.clientPhone = newPhone;
          bPatch.host_phone = newPhone;
        }
      }

      if (Array.isArray(bData.players) && bData.players.length > 0) {
        let playersChanged = false;
        const updatedPlayers = bData.players.map((p: any) => {
          if (!p) return p;
          const pId = String(p.id || p.userId || '');
          const pNorm = normalizePhoneNumber(p.phone || '', { countryCode });
          const isMatch =
            (pId && (pId === finalClientId || pId === oldIdStr)) ||
            (normOldPhone && pNorm && pNorm === normOldPhone) ||
            (normNewPhone && pNorm && pNorm === normNewPhone);
          if (isMatch && (String(p.name || '') !== newName || String(p.phone || '') !== newPhone)) {
            playersChanged = true;
            return { ...p, name: newName, phone: newPhone };
          }
          return p;
        });
        if (playersChanged) {
          shouldUpdate = true;
          bPatch.players = updatedPlayers;
        }
      }

      if (shouldUpdate) {
        const d = extractCanonicalBookingDate(bData);
        pendingUpdates.push({
          kind: 'booking',
          id: bId,
          patch: bPatch,
          bookingDate: d && isValidIsoDate(d) ? d : null,
        });
      }
    }

    for (const { id: opId, data: opData } of opEntries) {
      if (isJogoBillingRecord(opData)) continue;
      const isOpMatch =
        (opData.userId &&
          (String(opData.userId) === finalClientId || String(opData.userId) === oldIdStr)) ||
        (opData.clientId &&
          (String(opData.clientId) === finalClientId || String(opData.clientId) === oldIdStr)) ||
        (normOldPhone &&
          normalizePhoneNumber(opData.userPhone || opData.clientPhone, { countryCode }) === normOldPhone);

      const alreadySynced =
        String(opData.userName || '') === newName &&
        String(opData.clientName || '') === newName &&
        String(opData.userPhone || '') === newPhone &&
        String(opData.clientPhone || '') === newPhone;

      if (isOpMatch && !alreadySynced) {
        pendingUpdates.push({
          kind: 'operation',
          id: opId,
          patch: {
            userName: newName,
            clientName: newName,
            userPhone: newPhone,
            clientPhone: newPhone,
          },
        });
      }
    }

    for (const { id: txId, data: txData } of txEntries) {
      const isTxMatch =
        (txData.userId &&
          (String(txData.userId) === finalClientId || String(txData.userId) === oldIdStr)) ||
        (txData.clientId &&
          (String(txData.clientId) === finalClientId || String(txData.clientId) === oldIdStr)) ||
        (normOldPhone &&
          normalizePhoneNumber(txData.userPhone || txData.clientPhone, { countryCode }) === normOldPhone);

      const alreadySynced =
        String(txData.userName || '') === newName &&
        String(txData.userPhone || '') === newPhone &&
        (txData.clientName === undefined || String(txData.clientName || '') === newName) &&
        (txData.clientPhone === undefined || String(txData.clientPhone || '') === newPhone);

      if (isTxMatch && !alreadySynced) {
        pendingUpdates.push({
          kind: 'transaction',
          id: txId,
          patch: {
            userName: newName,
            userPhone: newPhone,
            ...(txData.clientName !== undefined ? { clientName: newName } : {}),
            ...(txData.clientPhone !== undefined ? { clientPhone: newPhone } : {}),
          },
        });
      }
    }

    for (const { id: movId, data: movData } of movEntries) {
      if (isJogoBillingRecord(movData)) continue;
      const isMovMatch =
        (movData.userId &&
          (String(movData.userId) === finalClientId || String(movData.userId) === oldIdStr)) ||
        (movData.clientId &&
          (String(movData.clientId) === finalClientId || String(movData.clientId) === oldIdStr)) ||
        (normOldPhone &&
          normalizePhoneNumber(movData.userPhone || movData.clientPhone, { countryCode }) === normOldPhone);

      const alreadySynced =
        String(movData.responsibleName || '') === newName &&
        String(movData.userPhone || '') === newPhone &&
        (movData.userName === undefined || String(movData.userName || '') === newName) &&
        (movData.clientName === undefined || String(movData.clientName || '') === newName) &&
        (movData.clientPhone === undefined || String(movData.clientPhone || '') === newPhone);

      if (isMovMatch && !alreadySynced) {
        pendingUpdates.push({
          kind: 'financial_movement',
          id: movId,
          patch: {
            responsibleName: newName,
            userPhone: newPhone,
            ...(movData.userName !== undefined ? { userName: newName } : {}),
            ...(movData.clientName !== undefined ? { clientName: newName } : {}),
            ...(movData.clientPhone !== undefined ? { clientPhone: newPhone } : {}),
          },
        });
      }
    }

    for (
      let offset = 0;
      offset < pendingUpdates.length;
      offset += SAFE_CASCADE_BATCH_CHUNK_SIZE
    ) {
      const chunk = pendingUpdates.slice(offset, offset + SAFE_CASCADE_BATCH_CHUNK_SIZE);
      await adapter.commitCascadeBatchChunk(chunk);
      anyWriteCommitted = true;

      const chunkBookingPatches: Array<{ id: string; patch: Record<string, any> }> = [];
      for (const item of chunk) {
        if (item.kind === 'booking') {
          chunkBookingPatches.push({ id: item.id, patch: item.patch });
          bookingPatchesForCache.push({ id: item.id, patch: item.patch });
          if (item.bookingDate) {
            bookingDatesForInvalidation.push(item.bookingDate);
          }
        } else if (item.kind === 'operation') {
          patchFinanceEntityInCache(targetId, 'operations', item.id, item.patch);
          opIdsForInvalidation.push(item.id);
        } else if (item.kind === 'transaction') {
          patchFinanceEntityInCache(targetId, 'transactions', item.id, item.patch);
          txIdsForInvalidation.push(item.id);
        } else {
          patchFinanceEntityInCache(targetId, 'financial_movements', item.id, item.patch);
          movIdsForInvalidation.push(item.id);
        }
      }

      if (chunkBookingPatches.length > 0) {
        patchBookingsInCache(targetId, chunkBookingPatches);
      }
    }
  } finally {
    if (anyWriteCommitted) {
      if (bookingPatchesForCache.length > 0) {
        const uniqueDates = Array.from(new Set(bookingDatesForInvalidation)).sort();
        const discreteRanges = uniqueDates.map((d) => ({ startDate: d, endDate: d }));
        invalidateBookingsCache(targetId, {
          ...(discreteRanges.length > 0 ? { ranges: discreteRanges } : {}),
          bookingIds: bookingPatchesForCache.map((p) => p.id),
          preserveEntityStore: true,
          preserveFullComplex: true,
          preservePageListOnUpdate: true,
          preserveAgendaSections: true,
          preserveRangeEntries: true,
          mutationKind: 'updated_owner',
          affectsFinance:
            opIdsForInvalidation.length > 0 ||
            txIdsForInvalidation.length > 0 ||
            movIdsForInvalidation.length > 0,
          affectsSchedule: false,
          affectsStatus: false,
          affectsMembership: false,
          reason: 'client_cascade_updated',
        });
      }

      const affectedFinanceCollections: Array<'operations' | 'transactions' | 'financial_movements'> =
        [];
      if (opIdsForInvalidation.length > 0) affectedFinanceCollections.push('operations');
      if (txIdsForInvalidation.length > 0) affectedFinanceCollections.push('transactions');
      if (movIdsForInvalidation.length > 0) affectedFinanceCollections.push('financial_movements');

      if (affectedFinanceCollections.length > 0) {
        const invUserIds = Array.from(
          new Set(
            [finalClientId, String(oldIdVal ?? '').trim()].filter(
              (s) => s && !isSyntheticClientId(s)
            )
          )
        );
        invalidateFinanceCache(targetId, {
          collections: affectedFinanceCollections,
          operationIds: opIdsForInvalidation,
          affectsPending: false,
          userIds: invUserIds,
          reason: 'client_cascade_updated',
        });
      }
    }
  }
}

export async function deleteClientNonDestructiveWithAdapter(
  clientId: string | number,
  complexId: string | undefined,
  adapter: Pick<
    ClientMutationAdapter,
    'updateClientFields' | 'arrayUnion' | 'arrayRemove' | 'onClientSynced'
  > & { queryAdapter?: ClientQueryAdapter }
): Promise<void> {
  const strId = String(clientId || '').trim();
  if (!strId || isSyntheticClientId(strId)) return;

  const targetId = String(complexId || '').trim();
  if (!targetId) return;
  const aliases = getComplexAliasIds(targetId);

  let targetClient: Record<string, any> | null = null;
  const cachedOwn = getCachedClientById(targetId, strId, { allowStale: true });
  if (cachedOwn && isClientAccessibleToComplex(cachedOwn, targetId)) {
    targetClient = cachedOwn;
  } else {
    const pointResult = await fetchClientById({
      complexId: targetId,
      clientId: strId,
      allowHidden: true,
      adapter: adapter.queryAdapter,
    });
    if (pointResult.accessDeniedByTenant) {
      throw new ClientQueryError(
        'Acceso denegado: no se puede ocultar una ficha de cliente ajena o sin pertenencia verificable al complejo.',
        {
          code: 'permission-denied',
          operation: 'mutate_client',
          complexId: targetId,
        }
      );
    }
    if (!pointResult.found || !pointResult.client || !isClientAccessibleToComplex(pointResult.client, targetId)) {
      markClientHiddenInCache(targetId, strId);
      invalidateClientsCache(targetId, {
        clientIds: [strId],
        invalidatePages: true,
        invalidateFullComplex: true,
        invalidatePhoneLookups: true,
        reason: 'client_hidden_not_found',
      });
      return;
    }
    targetClient = pointResult.client;
  }

  try {
    const updatedIso = new Date().toISOString();
    await adapter.updateClientFields(strId, {
      hiddenForComplexIds: adapter.arrayUnion(...aliases),
      updatedAt: updatedIso,
    });
    markClientHiddenInCache(targetId, strId);
    invalidateClientsCache(targetId, {
      clientIds: [strId],
      invalidatePages: true,
      invalidateFullComplex: true,
      invalidatePhoneLookups: true,
      reason: 'client_hidden',
    });
    if (adapter.onClientSynced && targetClient) {
      const nextHiddenArr = Array.from(
        new Set([
          ...(Array.isArray(targetClient.hiddenForComplexIds)
            ? targetClient.hiddenForComplexIds.map(String)
            : []),
          ...aliases,
        ])
      );
      await adapter.onClientSynced({
        complexId: targetId,
        client: {
          ...targetClient,
          id: strId,
          hiddenForComplexIds: nextHiddenArr,
          updatedAt: updatedIso,
        },
        previousClient: targetClient,
      });
    }
    console.log(
      `[Firestore] Cliente ${strId} ocultado para sede ${targetId} de forma no destructiva`
    );
  } catch (e: any) {
    if (e?.code === 'not-found') {
      markClientHiddenInCache(targetId, strId);
      invalidateClientsCache(targetId, {
        clientIds: [strId],
        invalidatePages: true,
        invalidateFullComplex: true,
        invalidatePhoneLookups: true,
        reason: 'client_hidden_not_found',
      });
      return;
    }
    console.error('[Firestore] Error ocultando cliente de sede:', e);
    throw e;
  }
}

export function patchClientDebtInCache(
  complexId: string,
  clientId: string,
  nextDebt: number
): boolean {
  const cleanComplexId = String(complexId ?? '').trim();
  const cleanClientId = String(clientId ?? '').trim();
  if (!cleanComplexId || !cleanClientId || isSyntheticClientId(cleanClientId)) return false;

  const existing = getCachedClientById(cleanComplexId, cleanClientId, { allowStale: true });
  if (!existing) return false;

  return patchClientInCache(
    cleanComplexId,
    cleanClientId,
    {
      debt: Math.max(0, Number(nextDebt) || 0),
    },
    { reason: 'client_debt_updated' }
  );
}

export { getCachedClientById, deleteBookingFromCache };
