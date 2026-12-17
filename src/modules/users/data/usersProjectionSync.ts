import {
  collection,
  deleteDoc,
  doc,
  documentId,
  limit,
  query,
  runTransaction,
  setDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../../../lib/firebase';
import { instrumentedGetDoc, instrumentedGetDocs } from '../../../shared/data';
import {
  fetchClientById,
  findClientByPhone,
  getCachedClientById,
  isClientAccessibleToComplex,
  isSyntheticClientId,
  upsertClientInCache,
  type ClientRawRecord,
} from '../../../lib/clients';
import { getCachedComplejoDocSnapshot } from '../../../lib/catalogs/catalogCache';
import { isGenericPlaceholderName } from '../../../lib/crmActivityIndex';
import { resolveComplexPhoneCountryCode } from '../../../shared/phone';
import {
  DEFAULT_COMPLEX_TIMEZONE,
  type TemporalContext,
} from '../../../shared/temporal';
import {
  areIdentityRecordsConflicting,
  buildDirectoryDocId,
  buildLookupKeys,
  buildSearchTermsForDirectory,
  extractResolvedBookingParticipantIdentities,
  isClientSoftHiddenInComplex,
  isDirectoryDocEligibleForUsersKpi,
  resolveBookingProvenance,
  resolveClientProvenance,
  resolveRegisteredClientIdentity,
  stripAccents,
  type ResolvedParticipantIdentity,
  type UserProvenanceSource,
} from '../domain/identityResolver';
import {
  buildBookingSummaryEntry,
  buildEmptyDirectoryDoc,
  recomputeDirectoryMetricsFromSummaries,
  resolveDirectoryDocEffectiveRegYmd,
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

function isPermissionDeniedError(error: any): boolean {
  return (
    error?.code === 'permission-denied' ||
    String(error?.message || '').toLowerCase().includes('missing or insufficient permissions')
  );
}

function rethrowIfPermissionDenied(error: any, op: OperationType, path: string): never {
  if (isPermissionDeniedError(error)) {
    handleFirestoreError(error, op, path);
  }
  throw error;
}

export function createFirestoreUsersProjectionWriteAdapter(): UsersProjectionWriteAdapter {
  return {
    db,
    async getDoc(colName, docId) {
      try {
        const snap = await instrumentedGetDoc(doc(db, colName, docId), {
          module: 'users',
          operation: 'projection_get_doc',
          collection: colName,
        });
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
          const snap = await instrumentedGetDocs(q, {
            module: 'users',
            operation: 'projection_query_lookup_keys',
            collection: colName,
            complexId,
          });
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
    async findRegisteredClient({ complexId, clientId, canonicalId, normalizedPhone, email }) {
      const cleanComplexId = String(complexId || '').trim();
      if (!cleanComplexId) return null;

      if (normalizedPhone || canonicalId) {
        try {
          const byPhoneOrCanon = await findClientByPhone({
            complexId: cleanComplexId,
            phone: normalizedPhone || '',
            canonicalId: canonicalId || undefined,
            countryCode: resolveComplexPhoneCountryCode(
              getCachedComplejoDocSnapshot(cleanComplexId)?.data
            ),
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

      const cleanClientId = String(clientId || '').trim();
      if (cleanClientId && !isSyntheticClientId(cleanClientId)) {
        const cached = getCachedClientById(cleanComplexId, cleanClientId, { allowStale: true });
        if (cached && isClientAccessibleToComplex(cached, cleanComplexId)) {
          return {
            id: String(cached.id || cleanClientId),
            data: cached as Record<string, any>,
          };
        }
        try {
          const scopedSnap = await instrumentedGetDocs(
            query(
              collection(db, 'users'),
              where('complexId', '==', cleanComplexId),
              where(documentId(), '==', cleanClientId),
              limit(1)
            ),
            {
              module: 'users',
              operation: 'projection_find_registered_by_id',
              collection: 'users',
              complexId: cleanComplexId,
            }
          );
          if (!scopedSnap.empty) {
            const d = scopedSnap.docs[0];
            const raw = { id: d.id, ...d.data() } as ClientRawRecord;
            if (isClientAccessibleToComplex(raw, cleanComplexId)) {
              upsertClientInCache(cleanComplexId, raw, {
                provenance: 'point_lookup',
                forceOverwrite: false,
              });
              return { id: String(d.id), data: raw as Record<string, any> };
            }
          }
          return null;
        } catch (err: any) {
          const code = String(err?.code || '').toLowerCase();
          const msg = String(err?.message || '').toLowerCase();
          if (isPermissionDeniedError(err)) {
            return null;
          }
          if (code === 'failed-precondition' || msg.includes('index')) {
            try {
              const byId = await fetchClientById({
                complexId: cleanComplexId,
                clientId: cleanClientId,
                allowHidden: true,
              });
              if (byId.found && byId.client) {
                return {
                  id: String(byId.client.id || cleanClientId),
                  data: byId.client as Record<string, any>,
                };
              }
            } catch (fbErr: any) {
              if (!isPermissionDeniedError(fbErr)) {
                rethrowIfPermissionDenied(fbErr, OperationType.GET, `users/${cleanClientId}`);
              }
            }
          } else {
            throw err;
          }
        }
      }

      const rawEmail = String(email || '').trim();
      const cleanEmail = rawEmail.toLowerCase();
      if (cleanEmail && cleanEmail.includes('@') && !cleanEmail.includes('@sin-correo.com')) {
        try {
          const emailQueries = Array.from(new Set([cleanEmail, rawEmail].filter(Boolean)));
          const emailMatches = new Map<string, ClientRawRecord>();
          for (const candidateEmail of emailQueries) {
            const emailSnap = await instrumentedGetDocs(
              query(
                collection(db, 'users'),
                where('complexId', '==', cleanComplexId),
                where('email', '==', candidateEmail),
                limit(5)
              ),
              {
                module: 'users',
                operation: 'projection_find_registered_by_email',
                collection: 'users',
                complexId: cleanComplexId,
              }
            );
            for (const d of emailSnap.docs) {
              const raw = { id: d.id, ...d.data() } as ClientRawRecord;
              if (isClientAccessibleToComplex(raw, cleanComplexId)) {
                emailMatches.set(String(d.id), raw);
              }
            }
          }
          if (emailMatches.size === 1) {
            const uniqueMatch = Array.from(emailMatches.values())[0];
            upsertClientInCache(cleanComplexId, uniqueMatch, {
              provenance: 'point_lookup',
              forceOverwrite: false,
            });
            return {
              id: String(uniqueMatch.id),
              data: uniqueMatch as Record<string, any>,
            };
          }
          // Más de 1 ficha distinta con el mismo email => colisión ambigua, no fusionar
          return null;
        } catch (err: any) {
          if (isPermissionDeniedError(err)) {
            return null;
          }
          const code = String(err?.code || '').toLowerCase();
          const msg = String(err?.message || '').toLowerCase();
          if (code === 'failed-precondition' || msg.includes('index')) {
            return null;
          }
          throw err;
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
        const snap = await instrumentedGetDoc(doc(db, 'complejos', complexId), {
          module: 'users',
          operation: 'projection_get_complejo',
          collection: 'complejos',
          complexId,
        });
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
  const mergedKind: 'registered' | 'derived' =
    target.kind === 'registered' || source.kind === 'registered' ? 'registered' : 'derived';
  const resolvedRegisteredClientId =
    (target.kind === 'registered' ? target.clientId : null) ||
    (source.kind === 'registered' ? source.clientId : null) ||
    target.clientId ||
    source.clientId ||
    null;
  const clientId = mergedKind === 'registered' ? resolvedRegisteredClientId : null;
  const historicalIds = Array.from(
    new Set([
      ...(source.historicalIds || []),
      ...(target.historicalIds || []),
      ...(source.clientId && source.clientId !== clientId ? [source.clientId] : []),
      ...(mergedKind === 'derived' && target.clientId ? [target.clientId] : []),
    ])
  );
  const canonicalId = target.canonicalId || source.canonicalId || null;
  const canonicalUserId = target.canonicalUserId || source.canonicalUserId || canonicalId;
  const personId = target.personId || source.personId || null;
  const erpUserId = target.erpUserId || source.erpUserId || null;
  const phone = target.phone || source.phone || '';
  const normalizedPhone = target.normalizedPhone || source.normalizedPhone || '';
  const email = target.email || source.email || '';
  const name = chooseBestPersonName(source.name, target.name);
  const countryCode =
    resolveComplexPhoneCountryCode(temporalContext) ??
    resolveComplexPhoneCountryCode(
      getCachedComplejoDocSnapshot(target.complexId || source.complexId)?.data
    );
  const lookupKeys = buildLookupKeys({
    clientId,
    canonicalId,
    canonicalUserId,
    personId,
    erpUserId,
    historicalIds,
    normalizedPhone,
    email,
    countryCode,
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

  const mergedProvenance =
    target.provenanceSource && target.provenanceSource !== 'unknown'
      ? target.provenanceSource
      : source.provenanceSource || 'unknown';
  const mergedChannel = target.acquisitionChannel || source.acquisitionChannel || '';

  return {
    ...source,
    ...target,
    kind: mergedKind,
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
    acquisitionChannel: mergedChannel,
    provenanceSource: mergedProvenance,
    searchTerms: buildSearchTermsForDirectory({
      name,
      phone,
      normalizedPhone,
      countryCode,
    }),
    createdAtMs,
    bookingSummaries: mergedSummaries,
    ...metrics,
    updatedAtMs: nowMs,
    projectionVersion: USERS_PROJECTION_VERSION,
    statsRegActive,
    statsRegYmd,
    membershipEligible: isDirectoryDocEligibleForUsersKpi(
      {
        complexId: target.complexId || source.complexId,
        kind: mergedKind,
        clientId,
        identityKey: target.identityKey || source.identityKey,
        canonicalId,
        canonicalUserId,
        personId,
        erpUserId,
        normalizedPhone,
        phone,
        email,
        name,
        hidden: target.hidden ?? source.hidden,
        status: target.status ?? source.status,
      },
      target.complexId || source.complexId,
      { countryCode }
    ),
  };
}

function hasIncompatibleDirectoryPair(
  docs: ComplexUserDirectoryDoc[],
  countryCode?: string | null
): boolean {
  for (let i = 0; i < docs.length; i += 1) {
    for (let j = i + 1; j < docs.length; j += 1) {
      if (areIdentityRecordsConflicting(docs[i], docs[j], { countryCode })) {
        return true;
      }
    }
  }
  return false;
}

async function resolveOrBuildDirectoryDoc(params: {
  complexId: string;
  identity: ResolvedParticipantIdentity;
  adapter: UsersProjectionWriteAdapter;
  nowMs: number;
  temporalContext?: TemporalContext;
  isExternalBookingSource?: boolean;
  bookingProvenance?: { provenanceSource: UserProvenanceSource; acquisitionChannel: string };
}): Promise<{
  doc: ComplexUserDirectoryDoc;
  obsoleteDocIds: string[];
  existed: boolean;
  effectiveIdentity: ResolvedParticipantIdentity;
  matchedRegisteredClient: { id: string; data: Record<string, any> } | null;
}> {
  const {
    complexId,
    identity,
    adapter,
    nowMs,
    temporalContext,
    isExternalBookingSource,
    bookingProvenance,
  } = params;
  let effectiveIdentity = identity;
  let matchedRegisteredClient: { id: string; data: Record<string, any> } | null = null;

  const directDocId = buildDirectoryDocId(complexId, effectiveIdentity.identityKey);
  const directoryProbeKeys = Array.from(
    new Set([
      ...effectiveIdentity.lookupKeys,
      ...(effectiveIdentity.kind === 'derived'
        ? effectiveIdentity.historicalIds.map((h) => `id:${h}`)
        : []),
    ])
  );

  const matches = await adapter.queryByLookupKeys(
    USERS_DIRECTORY_COLLECTION,
    complexId,
    directoryProbeKeys,
    10
  );

  const countryCode =
    resolveComplexPhoneCountryCode(temporalContext) ??
    resolveComplexPhoneCountryCode(getCachedComplejoDocSnapshot(complexId)?.data);

  const byId = new Map<string, ComplexUserDirectoryDoc>();
  for (const m of matches) {
    if (String(m.data?.complexId || '').trim() !== complexId) continue;
    const candidateDoc = { id: m.id, ...(m.data as any) } as ComplexUserDirectoryDoc;
    if (
      candidateDoc.id === directDocId ||
      !areIdentityRecordsConflicting(effectiveIdentity, candidateDoc, { countryCode })
    ) {
      byId.set(m.id, candidateDoc);
    }
  }

  if (!byId.has(directDocId)) {
    const directSnap = await adapter.getDoc(USERS_DIRECTORY_COLLECTION, directDocId);
    if (
      directSnap.exists &&
      directSnap.data &&
      String(directSnap.data.complexId || '').trim() === complexId
    ) {
      byId.set(directSnap.id, {
        id: directSnap.id,
        ...(directSnap.data as any),
      } as ComplexUserDirectoryDoc);
    }
  }

  // Detectar ambigüedad de colisión (p. ej. 2 fichas distintas con mismo email y distinta persona)
  let ambiguousMatchDetected = false;
  const nonConflictingMatchedList = Array.from(byId.values());
  if (
    nonConflictingMatchedList.length > 1 &&
    hasIncompatibleDirectoryPair(nonConflictingMatchedList, countryCode)
  ) {
    ambiguousMatchDetected = true;
    const directHit = byId.get(directDocId) || null;
    byId.clear();
    if (directHit) {
      byId.set(directHit.id, directHit);
    }
  }

  // If participant resolved as 'derived' and directory has no 'registered' doc yet,
  // verify /users within complexId. For external Jogo bookings, never run speculative
  // point reads by external booking userId; only lookup by scoped phone/canonicalId/email.
  const hasRegisteredDirMatch = Array.from(byId.values()).some((d) => d.kind === 'registered');
  const candidateLocalClientId =
    !isExternalBookingSource
      ? effectiveIdentity.clientId || effectiveIdentity.historicalIds[0] || null
      : null;
  if (
    effectiveIdentity.kind === 'derived' &&
    !hasRegisteredDirMatch &&
    !ambiguousMatchDetected &&
    adapter.findRegisteredClient &&
    (candidateLocalClientId ||
      effectiveIdentity.canonicalId ||
      effectiveIdentity.normalizedPhone.length >= 7 ||
      effectiveIdentity.email)
  ) {
    const clientMatch = await adapter.findRegisteredClient({
      complexId,
      clientId: candidateLocalClientId,
      canonicalId: effectiveIdentity.canonicalId,
      normalizedPhone: effectiveIdentity.normalizedPhone,
      email: effectiveIdentity.email,
    });
    if (clientMatch) {
      const regIdentity = resolveRegisteredClientIdentity(
        { id: clientMatch.id, ...clientMatch.data },
        complexId,
        { countryCode }
      );
      if (regIdentity && !areIdentityRecordsConflicting(effectiveIdentity, regIdentity, { countryCode })) {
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
          if (String(m.data?.complexId || '').trim() !== complexId) continue;
          const candidateDoc = { id: m.id, ...(m.data as any) } as ComplexUserDirectoryDoc;
          if (!areIdentityRecordsConflicting(effectiveIdentity, candidateDoc, { countryCode })) {
            byId.set(m.id, candidateDoc);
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
    const provenance = clientPayload
      ? resolveClientProvenance(clientPayload)
      : bookingProvenance ?? { provenanceSource: 'unknown' as const, acquisitionChannel: '' };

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
      acquisitionChannel: provenance.acquisitionChannel,
      provenanceSource: provenance.provenanceSource,
      acquisitionDate: regYmd || '',
      statsRegYmd: null,
      statsRegActive: false,
      membershipEligible: false,
      countryCode,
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
    if (areIdentityRecordsConflicting(primary, allDocs[i], { countryCode })) {
      continue;
    }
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
  const countryCode =
    resolveComplexPhoneCountryCode(context) ??
    resolveComplexPhoneCountryCode(getCachedComplejoDocSnapshot(cleanComplexId)?.data);

  const identity = resolveRegisteredClientIdentity(params.client, cleanComplexId, { countryCode });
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
        countryCode,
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

      const clientProvenance = resolveClientProvenance(params.client);
      const preserveEarlierDerivedHistory = baseDoc.kind === 'derived';
      const resolvedRegYmd = resolveDirectoryDocEffectiveRegYmd({
        kind: 'registered',
        clientRegYmd: regYmd,
        existingStatsRegYmd: baseDoc.statsRegYmd,
        existingAcquisitionDate: baseDoc.acquisitionDate,
        firstPlayedYmd: baseDoc.firstPlayedYmd,
        bookingSummaries: baseDoc.bookingSummaries,
        preserveEarlierDerivedHistory,
      });

      const nextRegActive = !isHidden;
      const nextRegYmd = nextRegActive ? resolvedRegYmd : null;

      const resolvedProvenanceChannel =
        clientProvenance.acquisitionChannel ||
        (baseDoc.provenanceSource === 'jogo' || baseDoc.acquisitionChannel === 'Jogo'
          ? 'Jogo'
          : baseDoc.acquisitionChannel || '');
      const resolvedProvenanceSource =
        clientProvenance.provenanceSource !== 'unknown'
          ? clientProvenance.provenanceSource
          : baseDoc.provenanceSource || 'unknown';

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
          countryCode,
        }),
        category: String(params.client.category || baseDoc.category || 'jugador'),
        gender: String(params.client.gender || baseDoc.gender || ''),
        birthDate: String(params.client.birthDate || baseDoc.birthDate || ''),
        address: String(params.client.address || params.client.city || baseDoc.address || ''),
        city: String(params.client.city || params.client.address || baseDoc.city || ''),
        preferredFoot: String(params.client.preferredFoot || baseDoc.preferredFoot || ''),
        acquisitionChannel: resolvedProvenanceChannel,
        provenanceSource: resolvedProvenanceSource,
        acquisitionDate:
          resolvedRegYmd || String(params.client.acquisitionDate || baseDoc.acquisitionDate || ''),
        createdAtMs,
        hidden: isHidden,
        status: isHidden ? 'inactivo' : 'activo',
        ...metrics,
        updatedAtMs: nowMs,
        projectionVersion: USERS_PROJECTION_VERSION,
        statsRegActive: nextRegActive,
        statsRegYmd: nextRegYmd,
        membershipEligible: nextRegActive,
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
  const countryCode =
    resolveComplexPhoneCountryCode(context) ??
    resolveComplexPhoneCountryCode(getCachedComplejoDocSnapshot(cleanComplexId)?.data);

  const beforeIdentities = params.beforeBooking
    ? extractResolvedBookingParticipantIdentities(params.beforeBooking, { countryCode })
    : [];
  const afterIdentities = params.afterBooking
    ? extractResolvedBookingParticipantIdentities(params.afterBooking, { countryCode })
    : [];

  const bookingProvenance = resolveBookingProvenance(params.afterBooking ?? params.beforeBooking);
  const isExternalBookingSource = bookingProvenance.provenanceSource === 'jogo';

  const allIdentitiesMap = new Map<string, ResolvedParticipantIdentity>();
  for (const iden of [...beforeIdentities, ...afterIdentities]) {
    const prev = allIdentitiesMap.get(iden.identityKey);
    if (!prev) {
      allIdentitiesMap.set(iden.identityKey, iden);
    } else {
      const mergedKind: 'registered' | 'derived' =
        prev.kind === 'registered' || iden.kind === 'registered' ? 'registered' : 'derived';
      allIdentitiesMap.set(iden.identityKey, {
        ...prev,
        ...iden,
        kind: mergedKind,
        clientId: mergedKind === 'registered' ? prev.clientId || iden.clientId : null,
        isOrganizer: prev.isOrganizer || iden.isOrganizer,
        historicalIds: Array.from(new Set([...prev.historicalIds, ...iden.historicalIds])),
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
      isExternalBookingSource,
      bookingProvenance,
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
          : dirDoc.hidden === true || dirDoc.status === 'inactivo';

        const priorReg = resolvePriorStatsRegState(liveDoc ?? (resolved.existed ? resolved.doc : null));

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
            ...(priorReg.active
              ? {
                  registrationDeltaInput: {
                    prevActive: true,
                    prevRegYmd: priorReg.regYmd,
                    nextActive: false,
                    nextRegYmd: null,
                  },
                }
              : {}),
            bookingTransitions,
          };
        }

        const nextKind: 'registered' | 'derived' = isPromotedToRegistered ? 'registered' : 'derived';
        const nextClientId =
          nextKind === 'registered' ? effIdentity.clientId || dirDoc.clientId || null : null;
        const staleDerivedClientId =
          nextKind === 'derived' && dirDoc.clientId && String(dirDoc.clientId).trim()
            ? String(dirDoc.clientId).trim()
            : null;
        const nextHistoricalIds = Array.from(
          new Set([
            ...(dirDoc.historicalIds || []),
            ...effIdentity.historicalIds,
            ...(staleDerivedClientId ? [staleDerivedClientId] : []),
          ])
        );
        const nextLookupKeys = Array.from(
          new Set([
            ...(dirDoc.lookupKeys || []).filter(
              (k) => nextKind === 'registered' || !String(k).startsWith('id:')
            ),
            ...effIdentity.lookupKeys,
            ...(staleDerivedClientId ? [`hist:${staleDerivedClientId}`] : []),
          ])
        );
        const nextName = chooseBestPersonName(dirDoc.name, effIdentity.name);
        const nextPhone = dirDoc.phone || effIdentity.phone || '';
        const nextNormPhone = dirDoc.normalizedPhone || effIdentity.normalizedPhone || '';
        const nextEmail = dirDoc.email || effIdentity.email || '';
        const nextCanonicalId = effIdentity.canonicalId || dirDoc.canonicalId;
        const nextCanonicalUserId = effIdentity.canonicalUserId || dirDoc.canonicalUserId;
        const nextPersonId = effIdentity.personId || dirDoc.personId;
        const nextErpUserId = effIdentity.erpUserId || dirDoc.erpUserId;
        const metrics = recomputeDirectoryMetricsFromSummaries({
          bookingSummaries: prevSummaries,
          createdAtMs: dirDoc.createdAtMs || nowMs,
          now,
          temporalContext: context,
        });

        const nextMembershipEligible = isDirectoryDocEligibleForUsersKpi(
          {
            complexId: cleanComplexId,
            kind: nextKind,
            clientId: nextClientId,
            identityKey: dirDoc.identityKey,
            canonicalId: nextCanonicalId,
            canonicalUserId: nextCanonicalUserId,
            personId: nextPersonId,
            erpUserId: nextErpUserId,
            normalizedPhone: nextNormPhone,
            phone: nextPhone,
            email: nextEmail,
            name: nextName,
            hidden: isHiddenClient,
            status: isHiddenClient ? 'inactivo' : 'activo',
          },
          cleanComplexId,
          { countryCode }
        );

        const regYmdFromMatchedClient = matchedClientPayload
          ? resolveRegistrationYmd(matchedClientPayload, context)
          : null;
        const nextEffectiveRegYmd = nextMembershipEligible
          ? resolveDirectoryDocEffectiveRegYmd({
              kind: nextKind,
              clientRegYmd: regYmdFromMatchedClient,
              existingStatsRegYmd: dirDoc.statsRegYmd,
              existingAcquisitionDate: dirDoc.acquisitionDate,
              firstPlayedYmd: metrics.firstPlayedYmd,
              bookingSummaries: prevSummaries,
              preserveEarlierDerivedHistory:
                dirDoc.kind === 'derived' && Boolean(matchedClientPayload),
            })
          : null;
        const nextRegActive = nextMembershipEligible;
        const nextRegYmd = nextRegActive ? nextEffectiveRegYmd : null;

        const clientProvenance = matchedClientPayload
          ? resolveClientProvenance(matchedClientPayload)
          : null;
        const nextProvenanceSource = clientProvenance
          ? clientProvenance.provenanceSource !== 'unknown'
            ? clientProvenance.provenanceSource
            : dirDoc.provenanceSource || bookingProvenance.provenanceSource
          : dirDoc.provenanceSource && dirDoc.provenanceSource !== 'unknown'
          ? dirDoc.provenanceSource
          : bookingProvenance.provenanceSource;
        const nextAcquisitionChannel = clientProvenance
          ? clientProvenance.acquisitionChannel ||
            dirDoc.acquisitionChannel ||
            bookingProvenance.acquisitionChannel
          : dirDoc.acquisitionChannel || bookingProvenance.acquisitionChannel || '';

        const nextDirDoc: ComplexUserDirectoryDoc = {
          ...dirDoc,
          complexId: cleanComplexId,
          kind: nextKind,
          clientId: nextClientId,
          canonicalId: nextCanonicalId,
          canonicalUserId: nextCanonicalUserId,
          personId: nextPersonId,
          erpUserId: nextErpUserId,
          historicalIds: nextHistoricalIds,
          lookupKeys: nextLookupKeys,
          name: nextName,
          nameLower: stripAccents(nextName),
          phone: nextPhone,
          normalizedPhone: nextNormPhone,
          email: nextEmail,
          searchTerms: buildSearchTermsForDirectory({
            name: nextName,
            phone: nextPhone,
            normalizedPhone: nextNormPhone,
            countryCode,
          }),
          hidden: isHiddenClient,
          status: isHiddenClient ? 'inactivo' : 'activo',
          acquisitionChannel: nextAcquisitionChannel,
          provenanceSource: nextProvenanceSource,
          acquisitionDate:
            nextRegYmd || dirDoc.acquisitionDate || '',
          bookingSummaries: prevSummaries,
          ...metrics,
          updatedAtMs: nowMs,
          projectionVersion: USERS_PROJECTION_VERSION,
          statsRegActive: nextRegActive,
          statsRegYmd: nextRegYmd,
          membershipEligible: nextMembershipEligible,
        };

        return {
          directoryWrite: { kind: 'set', data: nextDirDoc },
          ...(matchedClientPayload ||
          priorReg.active !== nextRegActive ||
          priorReg.regYmd !== nextRegYmd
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
