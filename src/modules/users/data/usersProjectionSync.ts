import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  query,
  runTransaction,
  setDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../../../lib/firebase';
import { fetchClientById, findClientByPhone } from '../../../lib/clients/clientQueries';
import { getCachedComplejoDocSnapshot } from '../../../lib/catalogs/catalogCache';
import { isGenericPlaceholderName } from '../../../lib/crmActivityIndex';
import {
  DEFAULT_COMPLEX_TIMEZONE,
  type TemporalContext,
} from '../../../shared/temporal';
import {
  buildDirectoryDocId,
  buildLookupKeys,
  buildSearchTermsForDirectory,
  extractResolvedBookingParticipantIdentities,
  isClientSoftHiddenInComplex,
  resolveRegisteredClientIdentity,
  stripAccents,
  type ResolvedParticipantIdentity,
} from '../domain/identityResolver';
import {
  buildBookingSummaryEntry,
  buildEmptyDirectoryDoc,
  recomputeDirectoryMetricsFromSummaries,
} from '../domain/userDirectoryMetrics';
import {
  getStatsGrainKeysForYmd,
  getTotalStatsGrainKey,
  resolveCreatedAtMs,
  resolveRegistrationYmd,
} from '../domain/userPeriods';
import {
  USERS_DIRECTORY_COLLECTION,
  USERS_PROJECTION_VERSION,
  type ComplexUserDirectoryDoc,
  type UsersBookingSummaryEntry,
  type UsersProjectionWriteAdapter,
  type UsersStatsGrain,
} from '../types/users.types';
import {
  invalidateUsersModuleCache,
  resolveCachedComplexTemporalContext,
} from './usersSharedCache';
import {
  commitDirectoryAndStatsSync,
  type BookingStatsTransition,
  type DirectoryProjectionPlan,
} from './usersStatsSync';

function rethrowIfPermissionDenied(error: any, op: OperationType, path: string): never {
  if (
    error?.code === 'permission-denied' ||
    String(error?.message || '').toLowerCase().includes('missing or insufficient permissions')
  ) {
    handleFirestoreError(error, op, path);
  }
  throw error;
}

export function createFirestoreUsersProjectionWriteAdapter(): UsersProjectionWriteAdapter {
  return {
    db,
    async getDoc(colName, docId) {
      try {
        const snap = await getDoc(doc(db, colName, docId));
        return {
          exists: snap.exists(),
          id: snap.id,
          data: snap.exists() ? (snap.data() as Record<string, any>) : null,
        };
      } catch (error) {
        rethrowIfPermissionDenied(error, OperationType.GET, `${colName}/${docId}`);
      }
    },
    async setDoc(colName, docId, data, options) {
      try {
        if (options?.merge !== undefined) {
          await setDoc(doc(db, colName, docId), data, options);
        } else {
          await setDoc(doc(db, colName, docId), data);
        }
      } catch (error) {
        rethrowIfPermissionDenied(error, OperationType.WRITE, `${colName}/${docId}`);
      }
    },
    async deleteDoc(colName, docId) {
      try {
        await deleteDoc(doc(db, colName, docId));
      } catch (error) {
        rethrowIfPermissionDenied(error, OperationType.DELETE, `${colName}/${docId}`);
      }
    },
    async queryByLookupKeys(colName, complexId, lookupKeys, limitCount = 10) {
      if (!lookupKeys || lookupKeys.length === 0) return [];
      const chunks: string[][] = [];
      for (let i = 0; i < lookupKeys.length; i += 10) {
        chunks.push(lookupKeys.slice(i, i + 10));
      }
      const seen = new Map<string, Record<string, any>>();
      try {
        for (const ch of chunks) {
          const q = query(
            collection(db, colName),
            where('complexId', '==', complexId),
            where('lookupKeys', 'array-contains-any', ch),
            limit(limitCount)
          );
          const snap = await getDocs(q);
          for (const s of snap.docs) {
            if (!seen.has(s.id)) {
              seen.set(s.id, s.data() as Record<string, any>);
            }
          }
        }
        return Array.from(seen.entries()).map(([id, data]) => ({ id, data }));
      } catch (error: any) {
        rethrowIfPermissionDenied(error, OperationType.LIST, colName);
      }
    },
    async findRegisteredClient({ complexId, clientId, canonicalId, normalizedPhone }) {
      const cleanComplexId = String(complexId || '').trim();
      if (!cleanComplexId) return null;

      if (clientId) {
        try {
          const byId = await fetchClientById({
            complexId: cleanComplexId,
            clientId,
            allowHidden: true,
          });
          if (byId.found && byId.client) {
            return {
              id: String(byId.client.id || clientId),
              data: byId.client as Record<string, any>,
            };
          }
        } catch (err: any) {
          rethrowIfPermissionDenied(err, OperationType.GET, `users/${clientId}`);
        }
      }

      if (normalizedPhone || canonicalId) {
        try {
          const byPhoneOrCanon = await findClientByPhone({
            complexId: cleanComplexId,
            phone: normalizedPhone || '',
            canonicalId: canonicalId || undefined,
            includeHidden: true,
          });
          if (byPhoneOrCanon.found && byPhoneOrCanon.client) {
            return {
              id: String(byPhoneOrCanon.client.id),
              data: byPhoneOrCanon.client as Record<string, any>,
            };
          }
        } catch (err: any) {
          rethrowIfPermissionDenied(err, OperationType.LIST, 'users');
        }
      }

      return null;
    },
    async commitBatchWrites(writes) {
      try {
        for (let i = 0; i < writes.length; i += 400) {
          const chunk = writes.slice(i, i + 400);
          const batch = writeBatch(db);
          for (const w of chunk) {
            const ref = doc(db, w.collectionName, w.docId);
            if (w.kind === 'delete') {
              batch.delete(ref);
            } else if (w.merge) {
              batch.set(ref, w.data || {}, { merge: true });
            } else {
              batch.set(ref, w.data || {});
            }
          }
          await batch.commit();
        }
      } catch (error) {
        const firstPath = writes[0]
          ? `${writes[0].collectionName}/${writes[0].docId}`
          : USERS_DIRECTORY_COLLECTION;
        rethrowIfPermissionDenied(error, OperationType.WRITE, firstPath);
      }
    },
    async runTransaction(fn) {
      try {
        return await runTransaction(db, async (t) =>
          fn({
            getDoc: async (colName, docId) => {
              const snap = await t.get(doc(db, colName, docId));
              return {
                exists: snap.exists(),
                id: snap.id,
                data: snap.exists() ? (snap.data() as Record<string, any>) : null,
              };
            },
            setDoc: (colName, docId, data, options) => {
              const ref = doc(db, colName, docId);
              if (options?.merge !== undefined) {
                t.set(ref, data, options);
              } else {
                t.set(ref, data);
              }
            },
            deleteDoc: (colName, docId) => {
              t.delete(doc(db, colName, docId));
            },
          })
        );
      } catch (error) {
        rethrowIfPermissionDenied(error, OperationType.WRITE, USERS_DIRECTORY_COLLECTION);
      }
    },
    async getComplexData(complexId) {
      const cached = getCachedComplejoDocSnapshot(complexId, { allowStale: true });
      if (cached?.exists && cached.data) {
        return cached.data;
      }
      try {
        const snap = await getDoc(doc(db, 'complejos', complexId));
        return snap.exists() ? (snap.data() as Record<string, any>) : null;
      } catch (error) {
        rethrowIfPermissionDenied(error, OperationType.GET, `complejos/${complexId}`);
      }
    },
  };
}

function chooseBestPersonName(existingName: string, incomingName: string): string {
  const cleanIncoming = String(incomingName || '').trim();
  const cleanExisting = String(existingName || '').trim();
  if (cleanIncoming && !isGenericPlaceholderName(cleanIncoming)) {
    return cleanIncoming;
  }
  if (cleanExisting && !isGenericPlaceholderName(cleanExisting)) {
    return cleanExisting;
  }
  return cleanIncoming || cleanExisting || 'Jugador';
}

function resolvePriorStatsRegState(doc: ComplexUserDirectoryDoc | null): {
  active: boolean;
  regYmd: string | null;
} {
  if (!doc) return { active: false, regYmd: null };
  if (typeof doc.statsRegActive === 'boolean') {
    return {
      active: doc.statsRegActive,
      regYmd: doc.statsRegYmd ?? null,
    };
  }
  const active = doc.kind === 'registered' && !doc.hidden;
  return {
    active,
    regYmd: active && doc.acquisitionDate ? String(doc.acquisitionDate) : null,
  };
}

function mergeTwoDirectoryDocs(
  target: ComplexUserDirectoryDoc,
  source: ComplexUserDirectoryDoc,
  nowMs: number,
  temporalContext?: TemporalContext
): ComplexUserDirectoryDoc {
  const mergedSummaries: Record<string, UsersBookingSummaryEntry> = {
    ...(source.bookingSummaries || {}),
    ...(target.bookingSummaries || {}),
  };
  const historicalIds = Array.from(
    new Set([
      ...(source.historicalIds || []),
      ...(target.historicalIds || []),
      ...(source.clientId && source.clientId !== target.clientId ? [source.clientId] : []),
    ])
  );
  const clientId = target.clientId || source.clientId || null;
  const canonicalId = target.canonicalId || source.canonicalId || null;
  const canonicalUserId = target.canonicalUserId || source.canonicalUserId || canonicalId;
  const personId = target.personId || source.personId || null;
  const erpUserId = target.erpUserId || source.erpUserId || null;
  const phone = target.phone || source.phone || '';
  const normalizedPhone = target.normalizedPhone || source.normalizedPhone || '';
  const email = target.email || source.email || '';
  const name = chooseBestPersonName(source.name, target.name);
  const lookupKeys = buildLookupKeys({
    clientId,
    canonicalId,
    canonicalUserId,
    personId,
    erpUserId,
    historicalIds,
    normalizedPhone,
    email,
  });

  const createdAtMs =
    target.createdAtMs && source.createdAtMs
      ? Math.min(target.createdAtMs, source.createdAtMs)
      : target.createdAtMs || source.createdAtMs || nowMs;

  const metrics = recomputeDirectoryMetricsFromSummaries({
    bookingSummaries: mergedSummaries,
    createdAtMs,
    now: new Date(nowMs),
    temporalContext,
  });

  const targetReg = resolvePriorStatsRegState(target);
  const sourceReg = resolvePriorStatsRegState(source);
  const statsRegActive = targetReg.active || sourceReg.active;
  const statsRegYmd = targetReg.active
    ? targetReg.regYmd
    : sourceReg.active
    ? sourceReg.regYmd
    : target.statsRegYmd ?? source.statsRegYmd ?? null;

  return {
    ...source,
    ...target,
    kind: target.kind === 'registered' || source.kind === 'registered' ? 'registered' : 'derived',
    clientId,
    canonicalId,
    canonicalUserId,
    personId,
    erpUserId,
    historicalIds,
    lookupKeys,
    name,
    nameLower: stripAccents(name),
    phone,
    normalizedPhone,
    email,
    searchTerms: buildSearchTermsForDirectory({
      name,
      phone,
      normalizedPhone,
    }),
    createdAtMs,
    bookingSummaries: mergedSummaries,
    ...metrics,
    updatedAtMs: nowMs,
    projectionVersion: USERS_PROJECTION_VERSION,
    statsRegActive,
    statsRegYmd,
  };
}

async function resolveOrBuildDirectoryDoc(params: {
  complexId: string;
  identity: ResolvedParticipantIdentity;
  adapter: UsersProjectionWriteAdapter;
  nowMs: number;
  temporalContext?: TemporalContext;
}): Promise<{
  doc: ComplexUserDirectoryDoc;
  obsoleteDocIds: string[];
  existed: boolean;
  effectiveIdentity: ResolvedParticipantIdentity;
  matchedRegisteredClient: { id: string; data: Record<string, any> } | null;
}> {
  const { complexId, identity, adapter, nowMs, temporalContext } = params;
  let effectiveIdentity = identity;
  let matchedRegisteredClient: { id: string; data: Record<string, any> } | null = null;

  const directDocId = buildDirectoryDocId(complexId, effectiveIdentity.identityKey);

  const matches = await adapter.queryByLookupKeys(
    USERS_DIRECTORY_COLLECTION,
    complexId,
    effectiveIdentity.lookupKeys,
    10
  );

  const byId = new Map<string, ComplexUserDirectoryDoc>();
  for (const m of matches) {
    if (String(m.data?.complexId || '').trim() === complexId) {
      byId.set(m.id, { id: m.id, ...(m.data as any) } as ComplexUserDirectoryDoc);
    }
  }

  if (!byId.has(directDocId)) {
    const directSnap = await adapter.getDoc(USERS_DIRECTORY_COLLECTION, directDocId);
    if (
      directSnap.exists &&
      directSnap.data &&
      String(directSnap.data.complexId || '').trim() === complexId
    ) {
      byId.set(directSnap.id, { id: directSnap.id, ...(directSnap.data as any) } as ComplexUserDirectoryDoc);
    }
  }

  // If participant resolved as 'derived' and directory has no 'registered' doc yet,
  // verify /users (source of truth) within complexId so existing registered companions
  // never spawn duplicate derived rows (e.g. when players[] omits canonicalId or predates backfill).
  const hasRegisteredDirMatch = Array.from(byId.values()).some((d) => d.kind === 'registered');
  if (
    effectiveIdentity.kind === 'derived' &&
    !hasRegisteredDirMatch &&
    adapter.findRegisteredClient &&
    (effectiveIdentity.clientId ||
      effectiveIdentity.canonicalId ||
      effectiveIdentity.normalizedPhone.length >= 7 ||
      effectiveIdentity.email)
  ) {
    const clientMatch = await adapter.findRegisteredClient({
      complexId,
      clientId: effectiveIdentity.clientId,
      canonicalId: effectiveIdentity.canonicalId,
      normalizedPhone: effectiveIdentity.normalizedPhone,
      email: effectiveIdentity.email,
    });
    if (clientMatch) {
      const regIdentity = resolveRegisteredClientIdentity(
        { id: clientMatch.id, ...clientMatch.data },
        complexId
      );
      if (regIdentity) {
        matchedRegisteredClient = { id: clientMatch.id, data: clientMatch.data };
        effectiveIdentity = {
          ...regIdentity,
          isOrganizer: effectiveIdentity.isOrganizer,
          lookupKeys: Array.from(
            new Set([...regIdentity.lookupKeys, ...effectiveIdentity.lookupKeys])
          ),
        };
        const regMatches = await adapter.queryByLookupKeys(
          USERS_DIRECTORY_COLLECTION,
          complexId,
          effectiveIdentity.lookupKeys,
          10
        );
        for (const m of regMatches) {
          if (String(m.data?.complexId || '').trim() === complexId) {
            byId.set(m.id, { id: m.id, ...(m.data as any) } as ComplexUserDirectoryDoc);
          }
        }
        const regDirectDocId = buildDirectoryDocId(complexId, effectiveIdentity.identityKey);
        if (!byId.has(regDirectDocId)) {
          const regDirectSnap = await adapter.getDoc(USERS_DIRECTORY_COLLECTION, regDirectDocId);
          if (
            regDirectSnap.exists &&
            regDirectSnap.data &&
            String(regDirectSnap.data.complexId || '').trim() === complexId
          ) {
            byId.set(regDirectSnap.id, {
              id: regDirectSnap.id,
              ...(regDirectSnap.data as any),
            } as ComplexUserDirectoryDoc);
          }
        }
      }
    }
  }

  const allDocs = Array.from(byId.values());
  const targetDirectDocId = buildDirectoryDocId(complexId, effectiveIdentity.identityKey);

  if (allDocs.length === 0) {
    const clientPayload: Record<string, any> | null = matchedRegisteredClient
      ? { id: matchedRegisteredClient.id, ...(matchedRegisteredClient.data as Record<string, any>) }
      : null;
    const isHidden = clientPayload
      ? isClientSoftHiddenInComplex(clientPayload, complexId)
      : false;
    const regYmd = clientPayload ? resolveRegistrationYmd(clientPayload, temporalContext) : null;
    const createdAtMs = clientPayload
      ? resolveCreatedAtMs(clientPayload, temporalContext) || nowMs
      : nowMs;

    const emptyDoc = buildEmptyDirectoryDoc({
      id: targetDirectDocId,
      complexId,
      identityKey: effectiveIdentity.identityKey,
      kind: effectiveIdentity.kind,
      name: effectiveIdentity.name,
      phone: effectiveIdentity.phone,
      normalizedPhone: effectiveIdentity.normalizedPhone,
      email: effectiveIdentity.email,
      lookupKeys: effectiveIdentity.lookupKeys,
      clientId: effectiveIdentity.clientId,
      canonicalId: effectiveIdentity.canonicalId,
      canonicalUserId: effectiveIdentity.canonicalUserId,
      personId: effectiveIdentity.personId,
      erpUserId: effectiveIdentity.erpUserId,
      historicalIds: effectiveIdentity.historicalIds,
      acquisitionChannel: clientPayload
        ? String(clientPayload.acquisitionChannel || 'WhatsApp')
        : 'Jogo',
      acquisitionDate: regYmd || '',
      statsRegYmd: null,
      statsRegActive: false,
      createdAtMs,
      nowMs,
    });

    if (clientPayload) {
      emptyDoc.hidden = isHidden;
      emptyDoc.status = isHidden ? 'inactivo' : 'activo';
      emptyDoc.category = String(clientPayload.category || 'jugador');
      emptyDoc.gender = String(clientPayload.gender || '');
      emptyDoc.birthDate = String(clientPayload.birthDate || '');
      emptyDoc.address = String(clientPayload.address || clientPayload.city || '');
      emptyDoc.city = String(clientPayload.city || clientPayload.address || '');
      emptyDoc.preferredFoot = String(clientPayload.preferredFoot || '');
    }

    return {
      doc: emptyDoc,
      obsoleteDocIds: [],
      existed: false,
      effectiveIdentity,
      matchedRegisteredClient,
    };
  }

  allDocs.sort((a, b) => {
    const aScore = (a.kind === 'registered' ? 10 : 0) + (a.id === targetDirectDocId ? 5 : 0);
    const bScore = (b.kind === 'registered' ? 10 : 0) + (b.id === targetDirectDocId ? 5 : 0);
    return bScore - aScore;
  });

  let primary = allDocs[0];
  const obsoleteDocIds: string[] = [];
  for (let i = 1; i < allDocs.length; i += 1) {
    primary = mergeTwoDirectoryDocs(primary, allDocs[i], nowMs, temporalContext);
    obsoleteDocIds.push(allDocs[i].id);
  }

  return {
    doc: primary,
    obsoleteDocIds,
    existed: true,
    effectiveIdentity,
    matchedRegisteredClient,
  };
}

function buildBookingTransitionsForSummaries(params: {
  identityKey: string;
  bookingId: string;
  isHiddenClient: boolean;
  beforeEntry: UsersBookingSummaryEntry | null;
  projectedBeforeEntry: UsersBookingSummaryEntry | null;
  afterEntry: UsersBookingSummaryEntry | null;
}): BookingStatsTransition[] {
  const {
    identityKey,
    bookingId,
    isHiddenClient,
    beforeEntry,
    projectedBeforeEntry,
    afterEntry,
  } = params;
  const transitions: BookingStatsTransition[] = [];
  const totalGrain = getTotalStatsGrainKey();

  const priorEntryForDelta = projectedBeforeEntry || (!afterEntry ? beforeEntry : null);
  const beforeYmd = priorEntryForDelta?.d || beforeEntry?.d || null;
  const afterYmd = afterEntry?.d || null;

  const wasPlayed = Boolean(
    !isHiddenClient && priorEntryForDelta && priorEntryForDelta.c === 0 && priorEntryForDelta.p === 1
  );
  const isPlayed = Boolean(!isHiddenClient && afterEntry && afterEntry.c === 0 && afterEntry.p === 1);

  const wasOrg = Boolean(
    !isHiddenClient && priorEntryForDelta && priorEntryForDelta.c === 0 && priorEntryForDelta.o === 1
  );
  const isOrg = Boolean(!isHiddenClient && afterEntry && afterEntry.c === 0 && afterEntry.o === 1);

  if (beforeYmd && (wasPlayed || wasOrg)) {
    const sameDate = afterYmd === beforeYmd;
    for (const g of getStatsGrainKeysForYmd(beforeYmd)) {
      if (wasPlayed && (!sameDate || !isPlayed)) {
        transitions.push({
          grain: g.grain,
          periodKey: g.periodKey,
          identityKey,
          removePlayedBookingId: bookingId,
        });
      }
      if (wasOrg && (!sameDate || !isOrg)) {
        transitions.push({
          grain: g.grain,
          periodKey: g.periodKey,
          identityKey,
          removeOrganizedBookingId: bookingId,
        });
      }
    }
  }

  if (afterYmd && (isPlayed || isOrg)) {
    const sameDate = beforeYmd === afterYmd;
    for (const g of getStatsGrainKeysForYmd(afterYmd)) {
      if (isPlayed && (!sameDate || !wasPlayed)) {
        transitions.push({
          grain: g.grain,
          periodKey: g.periodKey,
          identityKey,
          addPlayedBookingId: bookingId,
        });
      }
      if (isOrg && (!sameDate || !wasOrg)) {
        transitions.push({
          grain: g.grain,
          periodKey: g.periodKey,
          identityKey,
          addOrganizedBookingId: bookingId,
        });
      }
    }
  }

  if (wasPlayed !== isPlayed || wasOrg !== isOrg) {
    transitions.push({
      grain: totalGrain.grain,
      periodKey: totalGrain.periodKey,
      identityKey,
      ...(wasPlayed && !isPlayed ? { removePlayedBookingId: bookingId } : {}),
      ...(isPlayed && !wasPlayed ? { addPlayedBookingId: bookingId } : {}),
      ...(wasOrg && !isOrg ? { removeOrganizedBookingId: bookingId } : {}),
      ...(isOrg && !wasOrg ? { addOrganizedBookingId: bookingId } : {}),
    });
  }

  return transitions;
}

export async function syncClientProjectionAndStats(params: {
  complexId: string;
  client: Record<string, any>;
  previousClient?: Record<string, any> | null;
  adapter: UsersProjectionWriteAdapter;
  temporalContext?: TemporalContext;
  now?: Date;
}): Promise<void> {
  const cleanComplexId = String(params.complexId || '').trim();
  if (!cleanComplexId || !params.client) return;

  const now = params.now ?? new Date();
  const nowMs = now.getTime();
  const context = await resolveCachedComplexTemporalContext({
    complexId: cleanComplexId,
    temporalContext: params.temporalContext,
    getComplexData: params.adapter.getComplexData,
  });

  const identity = resolveRegisteredClientIdentity(params.client, cleanComplexId);
  if (!identity) return;

  const isHidden = isClientSoftHiddenInComplex(params.client, cleanComplexId);
  const resolved = await resolveOrBuildDirectoryDoc({
    complexId: cleanComplexId,
    identity,
    adapter: params.adapter,
    nowMs,
    temporalContext: context,
  });

  const regYmd = resolveRegistrationYmd(params.client, context);
  const createdAtMsFallback = resolveCreatedAtMs(params.client, context) || nowMs;
  const totalGrain = getTotalStatsGrainKey();

  const plan: DirectoryProjectionPlan = {
    docId: resolved.doc.id,
    initialDoc: resolved.existed ? resolved.doc : null,
    applyToLiveDoc: (liveDoc) => {
      const baseDoc = liveDoc
        ? resolved.doc.id === liveDoc.id && resolved.obsoleteDocIds.length > 0
          ? mergeTwoDirectoryDocs(resolved.doc, liveDoc, nowMs, context)
          : liveDoc
        : resolved.doc;

      const priorReg = liveDoc
        ? resolvePriorStatsRegState(liveDoc)
        : resolved.existed
        ? resolvePriorStatsRegState(resolved.doc)
        : { active: false, regYmd: null };

      const wasHidden = params.previousClient
        ? isClientSoftHiddenInComplex(params.previousClient, cleanComplexId)
        : liveDoc
        ? Boolean(liveDoc.hidden)
        : resolved.existed
        ? Boolean(resolved.doc.hidden)
        : true;

      const prevRegFallback = params.previousClient
        ? resolveRegistrationYmd(params.previousClient, context)
        : priorReg.regYmd;
      const effectivePrevActive = liveDoc
        ? typeof liveDoc.statsRegActive === 'boolean'
          ? liveDoc.statsRegActive
          : !wasHidden && liveDoc.kind === 'registered'
        : priorReg.active;
      const effectivePrevRegYmd = liveDoc
        ? typeof liveDoc.statsRegActive === 'boolean'
          ? liveDoc.statsRegYmd ?? null
          : prevRegFallback
        : priorReg.regYmd;

      const createdAtMs =
        resolveCreatedAtMs(params.client, context) || baseDoc.createdAtMs || createdAtMsFallback;

      const combinedHistoricalIds = Array.from(
        new Set([...(baseDoc.historicalIds || []), ...identity.historicalIds])
      );
      const combinedLookupKeys = buildLookupKeys({
        clientId: identity.clientId || baseDoc.clientId,
        canonicalId: identity.canonicalId || baseDoc.canonicalId,
        canonicalUserId: identity.canonicalUserId || baseDoc.canonicalUserId,
        personId: identity.personId || baseDoc.personId,
        erpUserId: identity.erpUserId || baseDoc.erpUserId,
        historicalIds: combinedHistoricalIds,
        normalizedPhone: identity.normalizedPhone,
        email: identity.email,
      });

      const updatedName = chooseBestPersonName(baseDoc.name, identity.name);
      const updatedPhone = identity.phone || baseDoc.phone || '';
      const updatedNormPhone = identity.normalizedPhone || baseDoc.normalizedPhone || '';
      const updatedEmail = identity.email || baseDoc.email || '';

      const metrics = recomputeDirectoryMetricsFromSummaries({
        bookingSummaries: baseDoc.bookingSummaries || {},
        createdAtMs,
        now,
        temporalContext: context,
      });

      const nextRegActive = !isHidden;
      const nextRegYmd = regYmd;

      const nextDirectoryDoc: ComplexUserDirectoryDoc = {
        ...baseDoc,
        complexId: cleanComplexId,
        kind: 'registered',
        clientId: identity.clientId || baseDoc.clientId,
        canonicalId: identity.canonicalId || baseDoc.canonicalId,
        canonicalUserId: identity.canonicalUserId || baseDoc.canonicalUserId,
        personId: identity.personId || baseDoc.personId,
        erpUserId: identity.erpUserId || baseDoc.erpUserId,
        historicalIds: combinedHistoricalIds,
        lookupKeys: combinedLookupKeys,
        name: updatedName,
        nameLower: stripAccents(updatedName),
        phone: updatedPhone,
        normalizedPhone: updatedNormPhone,
        email: updatedEmail,
        searchTerms: buildSearchTermsForDirectory({
          name: updatedName,
          canonicalName: params.client.canonicalName,
          phone: updatedPhone,
          normalizedPhone: updatedNormPhone,
        }),
        category: String(params.client.category || baseDoc.category || 'jugador'),
        gender: String(params.client.gender || baseDoc.gender || ''),
        birthDate: String(params.client.birthDate || baseDoc.birthDate || ''),
        address: String(params.client.address || params.client.city || baseDoc.address || ''),
        city: String(params.client.city || params.client.address || baseDoc.city || ''),
        preferredFoot: String(params.client.preferredFoot || baseDoc.preferredFoot || ''),
        acquisitionChannel: String(
          params.client.acquisitionChannel || baseDoc.acquisitionChannel || 'WhatsApp'
        ),
        acquisitionDate:
          regYmd || String(params.client.acquisitionDate || baseDoc.acquisitionDate || ''),
        createdAtMs,
        hidden: isHidden,
        status: isHidden ? 'inactivo' : 'activo',
        ...metrics,
        updatedAtMs: nowMs,
        projectionVersion: USERS_PROJECTION_VERSION,
        statsRegActive: nextRegActive,
        statsRegYmd: nextRegYmd,
      };

      const bookingTransitions: BookingStatsTransition[] = [];
      const shouldRemoveSummariesFromStats = isHidden && (Boolean(liveDoc) || resolved.existed || !wasHidden);
      const shouldEnsureSummariesInStats =
        !isHidden && (wasHidden || resolved.obsoleteDocIds.length > 0);

      if (shouldRemoveSummariesFromStats || shouldEnsureSummariesInStats) {
        for (const [bId, entry] of Object.entries(nextDirectoryDoc.bookingSummaries || {})) {
          if (!entry || entry.c === 1) continue;
          const isElapsed = entry.endMs !== null && entry.endMs <= nowMs;
          const isPlayed = entry.p === 1 || isElapsed;
          const isOrg = entry.o === 1;
          if (!isPlayed && !isOrg) continue;

          const summaryGrains: Array<{ grain: UsersStatsGrain; periodKey: string }> = [
            ...(entry.d ? getStatsGrainKeysForYmd(entry.d) : []),
            totalGrain,
          ];

          for (const g of summaryGrains) {
            bookingTransitions.push({
              grain: g.grain,
              periodKey: g.periodKey,
              identityKey: nextDirectoryDoc.identityKey,
              ...(shouldRemoveSummariesFromStats
                ? {
                    ...(isPlayed ? { removePlayedBookingId: bId } : {}),
                    ...(isOrg ? { removeOrganizedBookingId: bId } : {}),
                  }
                : {
                    ...(isPlayed ? { addPlayedBookingId: bId } : {}),
                    ...(isOrg ? { addOrganizedBookingId: bId } : {}),
                  }),
            });
          }
        }
      }

      return {
        directoryWrite: { kind: 'set', data: nextDirectoryDoc },
        registrationDeltaInput: {
          prevActive: effectivePrevActive,
          prevRegYmd: effectivePrevRegYmd,
          nextActive: nextRegActive,
          nextRegYmd,
        },
        bookingTransitions,
      };
    },
  };

  const { wroteStats } = await commitDirectoryAndStatsSync({
    complexId: cleanComplexId,
    adapter: params.adapter,
    nowMs,
    directoryPlans: [plan],
    extraDeleteDocIds: resolved.obsoleteDocIds,
  });

  invalidateUsersModuleCache(cleanComplexId, {
    affectsStats: wroteStats || !resolved.existed,
    affectsDirectory: true,
    reason: isHidden ? 'client_hidden' : 'client_synced',
  });
}

export async function syncBookingProjectionAndStats(params: {
  complexId: string;
  bookingId: string;
  beforeBooking?: Record<string, any> | null;
  afterBooking?: Record<string, any> | null;
  adapter: UsersProjectionWriteAdapter;
  temporalContext?: TemporalContext;
  now?: Date;
}): Promise<void> {
  const cleanComplexId = String(params.complexId || '').trim();
  const cleanBookingId = String(params.bookingId || '').trim();
  if (!cleanComplexId || !cleanBookingId) return;

  const now = params.now ?? new Date();
  const nowMs = now.getTime();
  const context = await resolveCachedComplexTemporalContext({
    complexId: cleanComplexId,
    temporalContext: params.temporalContext,
    getComplexData: params.adapter.getComplexData,
  });

  const beforeIdentities = params.beforeBooking
    ? extractResolvedBookingParticipantIdentities(params.beforeBooking)
    : [];
  const afterIdentities = params.afterBooking
    ? extractResolvedBookingParticipantIdentities(params.afterBooking)
    : [];

  const allIdentitiesMap = new Map<string, ResolvedParticipantIdentity>();
  for (const iden of [...beforeIdentities, ...afterIdentities]) {
    const prev = allIdentitiesMap.get(iden.identityKey);
    if (!prev) {
      allIdentitiesMap.set(iden.identityKey, iden);
    } else {
      allIdentitiesMap.set(iden.identityKey, {
        ...prev,
        ...iden,
        isOrganizer: prev.isOrganizer || iden.isOrganizer,
        lookupKeys: Array.from(new Set([...prev.lookupKeys, ...iden.lookupKeys])),
      });
    }
  }

  const afterByIdentity = new Map(afterIdentities.map((i) => [i.identityKey, i]));
  const beforeByIdentity = new Map(beforeIdentities.map((i) => [i.identityKey, i]));

  const directoryPlans: DirectoryProjectionPlan[] = [];
  const extraDeleteDocIds: string[] = [];

  const mergedByDocId = new Map<
    string,
    {
      resolved: Awaited<ReturnType<typeof resolveOrBuildDirectoryDoc>>;
      beforeIdent: ResolvedParticipantIdentity | null;
      afterIdent: ResolvedParticipantIdentity | null;
    }
  >();

  for (const [identityKey, identity] of allIdentitiesMap.entries()) {
    const resolved = await resolveOrBuildDirectoryDoc({
      complexId: cleanComplexId,
      identity,
      adapter: params.adapter,
      nowMs,
      temporalContext: context,
    });

    for (const obsId of resolved.obsoleteDocIds) {
      if (obsId && obsId !== resolved.doc.id) {
        extraDeleteDocIds.push(obsId);
      }
    }

    const bIden = beforeByIdentity.get(identityKey) ?? null;
    const aIden = afterByIdentity.get(identityKey) ?? null;
    const prevEntry = mergedByDocId.get(resolved.doc.id);

    if (!prevEntry) {
      mergedByDocId.set(resolved.doc.id, {
        resolved,
        beforeIdent: bIden,
        afterIdent: aIden,
      });
    } else {
      const mergedDoc = prevEntry.resolved.existed
        ? prevEntry.resolved.doc
        : resolved.existed
        ? resolved.doc
        : prevEntry.resolved.doc;
      mergedByDocId.set(resolved.doc.id, {
        resolved: {
          ...prevEntry.resolved,
          doc: mergedDoc,
          existed: prevEntry.resolved.existed || resolved.existed,
          matchedRegisteredClient:
            prevEntry.resolved.matchedRegisteredClient ?? resolved.matchedRegisteredClient,
          effectiveIdentity: {
            ...prevEntry.resolved.effectiveIdentity,
            isOrganizer:
              prevEntry.resolved.effectiveIdentity.isOrganizer ||
              resolved.effectiveIdentity.isOrganizer,
            lookupKeys: Array.from(
              new Set([
                ...prevEntry.resolved.effectiveIdentity.lookupKeys,
                ...resolved.effectiveIdentity.lookupKeys,
              ])
            ),
          },
        },
        beforeIdent:
          prevEntry.beforeIdent && bIden
            ? {
                ...prevEntry.beforeIdent,
                isOrganizer: prevEntry.beforeIdent.isOrganizer || bIden.isOrganizer,
              }
            : prevEntry.beforeIdent || bIden,
        afterIdent:
          prevEntry.afterIdent && aIden
            ? {
                ...prevEntry.afterIdent,
                isOrganizer: prevEntry.afterIdent.isOrganizer || aIden.isOrganizer,
              }
            : prevEntry.afterIdent || aIden,
      });
    }
  }

  for (const { resolved, beforeIdent, afterIdent } of mergedByDocId.values()) {
    const effIdentity = resolved.effectiveIdentity;
    const matchedClientPayload = resolved.matchedRegisteredClient
      ? { id: resolved.matchedRegisteredClient.id, ...resolved.matchedRegisteredClient.data }
      : null;

    directoryPlans.push({
      docId: resolved.doc.id,
      initialDoc: resolved.existed ? resolved.doc : null,
      applyToLiveDoc: (liveDoc) => {
        const dirDoc = liveDoc
          ? resolved.doc.id === liveDoc.id && resolved.obsoleteDocIds.length > 0
            ? mergeTwoDirectoryDocs(resolved.doc, liveDoc, nowMs, context)
            : liveDoc
          : resolved.doc;

        const prevSummaries = { ...(dirDoc.bookingSummaries || {}) };
        const projectedBeforeEntry = prevSummaries[cleanBookingId] || null;
        const beforeEntry =
          projectedBeforeEntry ||
          (beforeIdent && params.beforeBooking
            ? buildBookingSummaryEntry({
                booking: params.beforeBooking,
                isOrganizer: Boolean(beforeIdent.isOrganizer),
                temporalContext: context,
                now,
              })
            : null);

        const afterEntry =
          afterIdent && params.afterBooking
            ? buildBookingSummaryEntry({
                booking: params.afterBooking,
                isOrganizer: afterIdent.isOrganizer,
                temporalContext: context,
                now,
              })
            : null;

        if (afterEntry) {
          prevSummaries[cleanBookingId] = afterEntry;
        } else {
          delete prevSummaries[cleanBookingId];
        }

        const isPromotedToRegistered =
          dirDoc.kind === 'registered' || Boolean(matchedClientPayload);
        const isHiddenClient = matchedClientPayload
          ? isClientSoftHiddenInComplex(matchedClientPayload, cleanComplexId)
          : dirDoc.hidden === true;

        const regYmdFromMatchedClient = matchedClientPayload
          ? resolveRegistrationYmd(matchedClientPayload, context)
          : null;
        const priorReg = resolvePriorStatsRegState(liveDoc ?? (resolved.existed ? resolved.doc : null));
        const nextRegActive = isPromotedToRegistered && !isHiddenClient;
        const nextRegYmd = isPromotedToRegistered
          ? regYmdFromMatchedClient ?? (dirDoc.acquisitionDate ? String(dirDoc.acquisitionDate) : priorReg.regYmd)
          : null;

        const bookingTransitions = buildBookingTransitionsForSummaries({
          identityKey: dirDoc.identityKey,
          bookingId: cleanBookingId,
          isHiddenClient,
          beforeEntry,
          projectedBeforeEntry,
          afterEntry,
        });

        const summaryCount = Object.keys(prevSummaries).length;
        if (!isPromotedToRegistered && summaryCount === 0) {
          return {
            directoryWrite: { kind: 'delete' },
            bookingTransitions,
          };
        }

        const nextLookupKeys = Array.from(
          new Set([...(dirDoc.lookupKeys || []), ...effIdentity.lookupKeys])
        );
        const nextName = chooseBestPersonName(dirDoc.name, effIdentity.name);
        const nextPhone = dirDoc.phone || effIdentity.phone || '';
        const nextNormPhone = dirDoc.normalizedPhone || effIdentity.normalizedPhone || '';
        const metrics = recomputeDirectoryMetricsFromSummaries({
          bookingSummaries: prevSummaries,
          createdAtMs: dirDoc.createdAtMs || nowMs,
          now,
          temporalContext: context,
        });

        const nextDirDoc: ComplexUserDirectoryDoc = {
          ...dirDoc,
          complexId: cleanComplexId,
          kind: isPromotedToRegistered ? 'registered' : 'derived',
          clientId: effIdentity.clientId || dirDoc.clientId,
          canonicalId: effIdentity.canonicalId || dirDoc.canonicalId,
          canonicalUserId: effIdentity.canonicalUserId || dirDoc.canonicalUserId,
          personId: effIdentity.personId || dirDoc.personId,
          erpUserId: effIdentity.erpUserId || dirDoc.erpUserId,
          historicalIds: Array.from(
            new Set([...(dirDoc.historicalIds || []), ...effIdentity.historicalIds])
          ),
          lookupKeys: nextLookupKeys,
          name: nextName,
          nameLower: stripAccents(nextName),
          phone: nextPhone,
          normalizedPhone: nextNormPhone,
          email: dirDoc.email || effIdentity.email || '',
          searchTerms: buildSearchTermsForDirectory({
            name: nextName,
            phone: nextPhone,
            normalizedPhone: nextNormPhone,
          }),
          hidden: isHiddenClient,
          status: isHiddenClient ? 'inactivo' : 'activo',
          acquisitionDate:
            nextRegYmd || dirDoc.acquisitionDate || '',
          bookingSummaries: prevSummaries,
          ...metrics,
          updatedAtMs: nowMs,
          projectionVersion: USERS_PROJECTION_VERSION,
          statsRegActive: nextRegActive,
          statsRegYmd: nextRegYmd,
        };

        return {
          directoryWrite: { kind: 'set', data: nextDirDoc },
          ...(matchedClientPayload || priorReg.active !== nextRegActive
            ? {
                registrationDeltaInput: {
                  prevActive: priorReg.active,
                  prevRegYmd: priorReg.regYmd,
                  nextActive: nextRegActive,
                  nextRegYmd,
                },
              }
            : {}),
          bookingTransitions,
        };
      },
    });
  }

  const { wroteStats } = await commitDirectoryAndStatsSync({
    complexId: cleanComplexId,
    adapter: params.adapter,
    nowMs,
    directoryPlans,
    extraDeleteDocIds,
  });

  invalidateUsersModuleCache(cleanComplexId, {
    affectsStats: wroteStats,
    affectsDirectory: true,
    reason: 'booking_synced',
  });
}

export async function syncPlayedBookingsProjectionBatch(params: {
  complexId: string;
  bookings: Array<{
    id: string;
    beforeBooking?: Record<string, any> | null;
    afterBooking: Record<string, any>;
  }>;
  adapter: UsersProjectionWriteAdapter;
  temporalContext?: TemporalContext;
  now?: Date;
}): Promise<void> {
  const cleanComplexId = String(params.complexId || '').trim();
  if (!cleanComplexId || !Array.isArray(params.bookings) || params.bookings.length === 0) return;

  const context = await resolveCachedComplexTemporalContext({
    complexId: cleanComplexId,
    temporalContext: params.temporalContext,
    getComplexData: params.adapter.getComplexData,
  });

  for (const item of params.bookings) {
    if (!item?.id || !item.afterBooking) continue;
    await syncBookingProjectionAndStats({
      complexId: cleanComplexId,
      bookingId: String(item.id),
      beforeBooking: item.beforeBooking ?? { ...item.afterBooking, status: 'confirmado' },
      afterBooking: { ...item.afterBooking, status: 'jugado' },
      adapter: params.adapter,
      temporalContext: context,
      now: params.now,
    });
  }
}
