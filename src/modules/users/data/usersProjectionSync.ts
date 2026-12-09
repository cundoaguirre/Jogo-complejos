import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  query,
  setDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../../../lib/firebase';
import { isGenericPlaceholderName, isSameComplex } from '../../../lib/crmActivityIndex';
import {
  DEFAULT_COMPLEX_TIMEZONE,
  extractCalendarYmdInTimeZone,
  resolveBookingTemporal,
  resolveTemporalTimeZone,
  normalizeComplexSchedule,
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
  buildEmptyStatsBucket,
  buildStatsBucketDocId,
  buildStatsMemberDocId,
  getStatsGrainKeysForYmd,
  getTotalStatsGrainKey,
  resolveCreatedAtMs,
  resolveRegistrationYmd,
} from '../domain/userPeriods';
import {
  USERS_DIRECTORY_COLLECTION,
  USERS_PROJECTION_VERSION,
  USERS_STATS_BUCKETS_COLLECTION,
  USERS_STATS_MEMBERS_COLLECTION,
  type ComplexUserDirectoryDoc,
  type ComplexUserStatsBucketDoc,
  type ComplexUserStatsMemberDoc,
  type UsersBookingSummaryEntry,
  type UsersProjectionWriteAdapter,
  type UsersStatsGrain,
} from '../types/users.types';
import { invalidateUsersModuleCache } from './usersSharedCache';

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
        const firstPath = writes[0] ? `${writes[0].collectionName}/${writes[0].docId}` : USERS_DIRECTORY_COLLECTION;
        rethrowIfPermissionDenied(error, OperationType.WRITE, firstPath);
      }
    },
    async getComplexData(complexId) {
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
}> {
  const { complexId, identity, adapter, nowMs, temporalContext } = params;
  const directDocId = buildDirectoryDocId(complexId, identity.identityKey);

  const matches = await adapter.queryByLookupKeys(
    USERS_DIRECTORY_COLLECTION,
    complexId,
    identity.lookupKeys,
    10
  );

  // Check exact deterministic doc if query returned nothing (safety net)
  const allDocs: ComplexUserDirectoryDoc[] = matches
    .filter((m) => String(m.data?.complexId || '').trim() === complexId)
    .map((m) => ({ id: m.id, ...(m.data as any) }) as ComplexUserDirectoryDoc);

  if (!allDocs.some((d) => d.id === directDocId)) {
    const directSnap = await adapter.getDoc(USERS_DIRECTORY_COLLECTION, directDocId);
    if (directSnap.exists && directSnap.data && String(directSnap.data.complexId || '').trim() === complexId) {
      allDocs.push({ id: directSnap.id, ...(directSnap.data as any) } as ComplexUserDirectoryDoc);
    }
  }

  if (allDocs.length === 0) {
    return {
      doc: buildEmptyDirectoryDoc({
        id: directDocId,
        complexId,
        identityKey: identity.identityKey,
        kind: identity.kind,
        name: identity.name,
        phone: identity.phone,
        normalizedPhone: identity.normalizedPhone,
        email: identity.email,
        lookupKeys: identity.lookupKeys,
        clientId: identity.clientId,
        canonicalId: identity.canonicalId,
        canonicalUserId: identity.canonicalUserId,
        personId: identity.personId,
        erpUserId: identity.erpUserId,
        historicalIds: identity.historicalIds,
        nowMs,
      }),
      obsoleteDocIds: [],
      existed: false,
    };
  }

  // Prefer keeping an existing registered doc or canonical docId as primary
  allDocs.sort((a, b) => {
    const aScore = (a.kind === 'registered' ? 10 : 0) + (a.id === directDocId ? 5 : 0);
    const bScore = (b.kind === 'registered' ? 10 : 0) + (b.id === directDocId ? 5 : 0);
    return bScore - aScore;
  });

  let primary = allDocs[0];
  const obsoleteDocIds: string[] = [];
  for (let i = 1; i < allDocs.length; i += 1) {
    primary = mergeTwoDirectoryDocs(primary, allDocs[i], nowMs, temporalContext);
    obsoleteDocIds.push(allDocs[i].id);
  }

  return { doc: primary, obsoleteDocIds, existed: true };
}

type ProjectionWriteItem = {
  kind: 'set' | 'delete';
  collectionName: string;
  docId: string;
  data?: Record<string, any>;
  merge?: boolean;
};

function getLatestBufferedDocData(
  writeBuffer: ReadonlyArray<ProjectionWriteItem>,
  collectionName: string,
  docId: string
): { found: boolean; data?: Record<string, any> } {
  for (let i = writeBuffer.length - 1; i >= 0; i -= 1) {
    const item = writeBuffer[i];
    if (item.collectionName === collectionName && item.docId === docId) {
      return item.kind === 'set' ? { found: true, data: item.data } : { found: true, data: undefined };
    }
  }
  return { found: false };
}

type BucketTransition = {
  grain: UsersStatsGrain;
  periodKey: string;
  identityKey: string;
  addPlayedBookingId?: string;
  removePlayedBookingId?: string;
  addOrganizedBookingId?: string;
  removeOrganizedBookingId?: string;
};

async function applyMemberBookingTransitions(params: {
  complexId: string;
  transitions: BucketTransition[];
  adapter: UsersProjectionWriteAdapter;
  nowMs: number;
  writeBuffer: ProjectionWriteItem[];
}): Promise<boolean> {
  const { complexId, transitions, adapter, nowMs, writeBuffer } = params;
  if (transitions.length === 0) return false;

  const groupedTransitions = new Map<
    string,
    {
      grain: UsersStatsGrain;
      periodKey: string;
      identityKey: string;
      addPlayed: Set<string>;
      remPlayed: Set<string>;
      addOrg: Set<string>;
      remOrg: Set<string>;
    }
  >();

  for (const t of transitions) {
    const k = `${t.grain}::${t.periodKey}::${t.identityKey}`;
    let g = groupedTransitions.get(k);
    if (!g) {
      g = {
        grain: t.grain,
        periodKey: t.periodKey,
        identityKey: t.identityKey,
        addPlayed: new Set(),
        remPlayed: new Set(),
        addOrg: new Set(),
        remOrg: new Set(),
      };
      groupedTransitions.set(k, g);
    }
    if (t.addPlayedBookingId) g.addPlayed.add(t.addPlayedBookingId);
    if (t.removePlayedBookingId) g.remPlayed.add(t.removePlayedBookingId);
    if (t.addOrganizedBookingId) g.addOrg.add(t.addOrganizedBookingId);
    if (t.removeOrganizedBookingId) g.remOrg.add(t.removeOrganizedBookingId);
  }

  const bucketCache = new Map<string, ComplexUserStatsBucketDoc>();
  const changedBucketIds = new Set<string>();

  for (const g of groupedTransitions.values()) {
    const bucketDocId = buildStatsBucketDocId(complexId, g.grain, g.periodKey);
    const memberDocId = buildStatsMemberDocId(complexId, g.grain, g.periodKey, g.identityKey);

    let bucketDoc = bucketCache.get(bucketDocId);
    if (!bucketDoc) {
      const stagedBucket = getLatestBufferedDocData(
        writeBuffer,
        USERS_STATS_BUCKETS_COLLECTION,
        bucketDocId
      );
      if (stagedBucket.found) {
        bucketDoc = stagedBucket.data
          ? {
              id: bucketDocId,
              complexId,
              grain: g.grain,
              periodKey: g.periodKey,
              newUsersCount: Number(stagedBucket.data.newUsersCount || 0),
              activePlayersCount: Number(stagedBucket.data.activePlayersCount || 0),
              organizersCount: Number(stagedBucket.data.organizersCount || 0),
              updatedAtMs: Number(stagedBucket.data.updatedAtMs || 0),
            }
          : buildEmptyStatsBucket(complexId, g.grain, g.periodKey, nowMs);
      } else {
        const bSnap = await adapter.getDoc(USERS_STATS_BUCKETS_COLLECTION, bucketDocId);
        bucketDoc =
          bSnap.exists && bSnap.data
            ? {
                id: bucketDocId,
                complexId,
                grain: g.grain,
                periodKey: g.periodKey,
                newUsersCount: Number(bSnap.data.newUsersCount || 0),
                activePlayersCount: Number(bSnap.data.activePlayersCount || 0),
                organizersCount: Number(bSnap.data.organizersCount || 0),
                updatedAtMs: Number(bSnap.data.updatedAtMs || 0),
              }
            : buildEmptyStatsBucket(complexId, g.grain, g.periodKey, nowMs);
      }
      bucketCache.set(bucketDocId, bucketDoc);
    }

    const stagedMember = getLatestBufferedDocData(
      writeBuffer,
      USERS_STATS_MEMBERS_COLLECTION,
      memberDocId
    );
    const existingMemberData = stagedMember.found
      ? stagedMember.data
      : (() => undefined)();
    const mSnap = stagedMember.found
      ? null
      : await adapter.getDoc(USERS_STATS_MEMBERS_COLLECTION, memberDocId);
    const resolvedMemberData = stagedMember.found
      ? existingMemberData
      : mSnap && mSnap.exists && mSnap.data
      ? mSnap.data
      : undefined;

    const memberDoc: ComplexUserStatsMemberDoc = resolvedMemberData
      ? {
          id: memberDocId,
          complexId,
          grain: g.grain,
          periodKey: g.periodKey,
          identityKey: g.identityKey,
          registeredRefCount: resolvedMemberData.registeredRefCount ? 1 : 0,
          playedBookingIds: Array.isArray(resolvedMemberData.playedBookingIds)
            ? resolvedMemberData.playedBookingIds.map(String)
            : [],
          organizedBookingIds: Array.isArray(resolvedMemberData.organizedBookingIds)
            ? resolvedMemberData.organizedBookingIds.map(String)
            : [],
          updatedAtMs: Number(resolvedMemberData.updatedAtMs || 0),
        }
      : {
          id: memberDocId,
          complexId,
          grain: g.grain,
          periodKey: g.periodKey,
          identityKey: g.identityKey,
          registeredRefCount: 0,
          playedBookingIds: [],
          organizedBookingIds: [],
          updatedAtMs: nowMs,
        };

    const wasActive = memberDoc.playedBookingIds.length > 0 ? 1 : 0;
    const wasOrg = memberDoc.organizedBookingIds.length > 0 ? 1 : 0;

    const nextPlayedSet = new Set(memberDoc.playedBookingIds);
    g.remPlayed.forEach((id) => nextPlayedSet.delete(id));
    g.addPlayed.forEach((id) => nextPlayedSet.add(id));

    const nextOrgSet = new Set(memberDoc.organizedBookingIds);
    g.remOrg.forEach((id) => nextOrgSet.delete(id));
    g.addOrg.forEach((id) => nextOrgSet.add(id));

    const nextPlayed = Array.from(nextPlayedSet);
    const nextOrg = Array.from(nextOrgSet);
    const isActive = nextPlayed.length > 0 ? 1 : 0;
    const isOrg = nextOrg.length > 0 ? 1 : 0;

    const activeDelta = isActive - wasActive;
    const orgDelta = isOrg - wasOrg;

    const changedMember =
      nextPlayed.length !== memberDoc.playedBookingIds.length ||
      nextOrg.length !== memberDoc.organizedBookingIds.length ||
      activeDelta !== 0 ||
      orgDelta !== 0 ||
      nextPlayed.some((id, idx) => memberDoc.playedBookingIds[idx] !== id) ||
      nextOrg.some((id, idx) => memberDoc.organizedBookingIds[idx] !== id);

    if (changedMember) {
      const nextMemberDoc: ComplexUserStatsMemberDoc = {
        ...memberDoc,
        playedBookingIds: nextPlayed,
        organizedBookingIds: nextOrg,
        updatedAtMs: nowMs,
      };
      writeBuffer.push({
        kind: 'set',
        collectionName: USERS_STATS_MEMBERS_COLLECTION,
        docId: memberDocId,
        data: nextMemberDoc,
      });
    }

    if (activeDelta !== 0 || orgDelta !== 0) {
      bucketDoc = {
        ...bucketDoc,
        activePlayersCount: Math.max(0, bucketDoc.activePlayersCount + activeDelta),
        organizersCount: Math.max(0, bucketDoc.organizersCount + orgDelta),
        updatedAtMs: nowMs,
      };
      bucketCache.set(bucketDocId, bucketDoc);
      changedBucketIds.add(bucketDocId);
    }
  }

  for (const bucketDocId of changedBucketIds) {
    const bucketDoc = bucketCache.get(bucketDocId);
    if (!bucketDoc) continue;
    writeBuffer.push({
      kind: 'set',
      collectionName: USERS_STATS_BUCKETS_COLLECTION,
      docId: bucketDocId,
      data: bucketDoc,
    });
  }

  return changedBucketIds.size > 0;
}

async function applyStatsMemberRegistrationDelta(params: {
  complexId: string;
  grain: UsersStatsGrain;
  periodKey: string;
  identityKey: string;
  nextRegisteredRef: 0 | 1;
  adapter: UsersProjectionWriteAdapter;
  nowMs: number;
  writeBuffer: Array<{
    kind: 'set' | 'delete';
    collectionName: string;
    docId: string;
    data?: Record<string, any>;
    merge?: boolean;
  }>;
}): Promise<void> {
  const { complexId, grain, periodKey, identityKey, nextRegisteredRef, adapter, nowMs, writeBuffer } = params;
  const bucketDocId = buildStatsBucketDocId(complexId, grain, periodKey);
  const memberDocId = buildStatsMemberDocId(complexId, grain, periodKey, identityKey);

  const stagedBucket = getLatestBufferedDocData(
    writeBuffer,
    USERS_STATS_BUCKETS_COLLECTION,
    bucketDocId
  );
  const stagedMember = getLatestBufferedDocData(
    writeBuffer,
    USERS_STATS_MEMBERS_COLLECTION,
    memberDocId
  );

  const [bucketSnap, memberSnap] = await Promise.all([
    stagedBucket.found
      ? Promise.resolve(null)
      : adapter.getDoc(USERS_STATS_BUCKETS_COLLECTION, bucketDocId),
    stagedMember.found
      ? Promise.resolve(null)
      : adapter.getDoc(USERS_STATS_MEMBERS_COLLECTION, memberDocId),
  ]);

  const resolvedMemberData = stagedMember.found
    ? stagedMember.data
    : memberSnap && memberSnap.exists && memberSnap.data
    ? memberSnap.data
    : undefined;

  const currentMember: ComplexUserStatsMemberDoc = resolvedMemberData
    ? {
        id: memberDocId,
        complexId,
        grain,
        periodKey,
        identityKey,
        registeredRefCount: resolvedMemberData.registeredRefCount ? 1 : 0,
        playedBookingIds: Array.isArray(resolvedMemberData.playedBookingIds)
          ? resolvedMemberData.playedBookingIds.map(String)
          : [],
        organizedBookingIds: Array.isArray(resolvedMemberData.organizedBookingIds)
          ? resolvedMemberData.organizedBookingIds.map(String)
          : [],
        updatedAtMs: Number(resolvedMemberData.updatedAtMs || 0),
      }
    : {
        id: memberDocId,
        complexId,
        grain,
        periodKey,
        identityKey,
        registeredRefCount: 0,
        playedBookingIds: [],
        organizedBookingIds: [],
        updatedAtMs: nowMs,
      };

  const prevRef = currentMember.registeredRefCount ? 1 : 0;
  const delta = nextRegisteredRef - prevRef;

  if (delta === 0) return;

  const nextMember: ComplexUserStatsMemberDoc = {
    ...currentMember,
    registeredRefCount: nextRegisteredRef,
    updatedAtMs: nowMs,
  };

  const resolvedBucketData = stagedBucket.found
    ? stagedBucket.data
    : bucketSnap && bucketSnap.exists && bucketSnap.data
    ? bucketSnap.data
    : undefined;

  const currentBucket: ComplexUserStatsBucketDoc = resolvedBucketData
    ? {
        id: bucketDocId,
        complexId,
        grain,
        periodKey,
        newUsersCount: Number(resolvedBucketData.newUsersCount || 0),
        activePlayersCount: Number(resolvedBucketData.activePlayersCount || 0),
        organizersCount: Number(resolvedBucketData.organizersCount || 0),
        updatedAtMs: Number(resolvedBucketData.updatedAtMs || 0),
      }
    : buildEmptyStatsBucket(complexId, grain, periodKey, nowMs);

  const nextBucket: ComplexUserStatsBucketDoc = {
    ...currentBucket,
    newUsersCount: Math.max(0, currentBucket.newUsersCount + delta),
    updatedAtMs: nowMs,
  };

  writeBuffer.push(
    {
      kind: 'set',
      collectionName: USERS_STATS_MEMBERS_COLLECTION,
      docId: memberDocId,
      data: nextMember,
    },
    {
      kind: 'set',
      collectionName: USERS_STATS_BUCKETS_COLLECTION,
      docId: bucketDocId,
      data: nextBucket,
    }
  );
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
  const context =
    params.temporalContext ??
    (params.adapter.getComplexData
      ? await params.adapter.getComplexData(cleanComplexId).catch(() => null)
      : null) ??
    DEFAULT_COMPLEX_TIMEZONE;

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

  const wasHidden = params.previousClient
    ? isClientSoftHiddenInComplex(params.previousClient, cleanComplexId)
    : resolved.existed
      ? Boolean(resolved.doc.hidden)
      : true;

  const regYmd = resolveRegistrationYmd(params.client, context);
  const prevRegYmd = params.previousClient
    ? resolveRegistrationYmd(params.previousClient, context)
    : resolved.existed && resolved.doc.acquisitionDate
      ? String(resolved.doc.acquisitionDate)
      : null;

  const createdAtMs =
    resolveCreatedAtMs(params.client, context) || resolved.doc.createdAtMs || nowMs;

  const combinedHistoricalIds = Array.from(
    new Set([...(resolved.doc.historicalIds || []), ...identity.historicalIds])
  );
  const combinedLookupKeys = buildLookupKeys({
    clientId: identity.clientId || resolved.doc.clientId,
    canonicalId: identity.canonicalId || resolved.doc.canonicalId,
    canonicalUserId: identity.canonicalUserId || resolved.doc.canonicalUserId,
    personId: identity.personId || resolved.doc.personId,
    erpUserId: identity.erpUserId || resolved.doc.erpUserId,
    historicalIds: combinedHistoricalIds,
    normalizedPhone: identity.normalizedPhone,
    email: identity.email,
  });

  const updatedName = chooseBestPersonName(resolved.doc.name, identity.name);
  const updatedPhone = identity.phone || resolved.doc.phone || '';
  const updatedNormPhone = identity.normalizedPhone || resolved.doc.normalizedPhone || '';
  const updatedEmail = identity.email || resolved.doc.email || '';

  const metrics = recomputeDirectoryMetricsFromSummaries({
    bookingSummaries: resolved.doc.bookingSummaries || {},
    createdAtMs,
    now,
    temporalContext: context,
  });

  const nextDirectoryDoc: ComplexUserDirectoryDoc = {
    ...resolved.doc,
    complexId: cleanComplexId,
    kind: 'registered',
    clientId: identity.clientId || resolved.doc.clientId,
    canonicalId: identity.canonicalId || resolved.doc.canonicalId,
    canonicalUserId: identity.canonicalUserId || resolved.doc.canonicalUserId,
    personId: identity.personId || resolved.doc.personId,
    erpUserId: identity.erpUserId || resolved.doc.erpUserId,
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
    category: String(params.client.category || resolved.doc.category || 'jugador'),
    gender: String(params.client.gender || resolved.doc.gender || ''),
    birthDate: String(params.client.birthDate || resolved.doc.birthDate || ''),
    address: String(params.client.address || params.client.city || resolved.doc.address || ''),
    city: String(params.client.city || params.client.address || resolved.doc.city || ''),
    preferredFoot: String(params.client.preferredFoot || resolved.doc.preferredFoot || ''),
    acquisitionChannel: String(
      params.client.acquisitionChannel || resolved.doc.acquisitionChannel || 'WhatsApp'
    ),
    acquisitionDate:
      regYmd || String(params.client.acquisitionDate || resolved.doc.acquisitionDate || ''),
    createdAtMs,
    hidden: isHidden,
    status: isHidden ? 'inactivo' : 'activo',
    ...metrics,
    updatedAtMs: nowMs,
    projectionVersion: USERS_PROJECTION_VERSION,
  };

  const writeBuffer: ProjectionWriteItem[] = [
    {
      kind: 'set',
      collectionName: USERS_DIRECTORY_COLLECTION,
      docId: nextDirectoryDoc.id,
      data: nextDirectoryDoc,
    },
  ];

  for (const obsId of resolved.obsoleteDocIds) {
    if (obsId && obsId !== nextDirectoryDoc.id) {
      writeBuffer.push({
        kind: 'delete',
        collectionName: USERS_DIRECTORY_COLLECTION,
        docId: obsId,
      });
    }
  }

  // Sync KPI 'Usuarios' registration buckets (period grains + all-time total bucket)
  const totalGrain = getTotalStatsGrainKey();
  const nextRegRef: 0 | 1 = isHidden ? 0 : 1;
  const regGrainsTarget: Array<{ grain: UsersStatsGrain; periodKey: string }> = [
    ...(regYmd ? getStatsGrainKeysForYmd(regYmd) : []),
    totalGrain,
  ];
  const regTargetKeys = new Set(regGrainsTarget.map((g) => `${g.grain}::${g.periodKey}`));

  if (prevRegYmd && prevRegYmd !== regYmd) {
    for (const pg of getStatsGrainKeysForYmd(prevRegYmd)) {
      if (!regTargetKeys.has(`${pg.grain}::${pg.periodKey}`)) {
        await applyStatsMemberRegistrationDelta({
          complexId: cleanComplexId,
          grain: pg.grain,
          periodKey: pg.periodKey,
          identityKey: nextDirectoryDoc.identityKey,
          nextRegisteredRef: 0,
          adapter: params.adapter,
          nowMs,
          writeBuffer,
        });
      }
    }
  }

  for (const g of regGrainsTarget) {
    await applyStatsMemberRegistrationDelta({
      complexId: cleanComplexId,
      grain: g.grain,
      periodKey: g.periodKey,
      identityKey: nextDirectoryDoc.identityKey,
      nextRegisteredRef: nextRegRef,
      adapter: params.adapter,
      nowMs,
      writeBuffer,
    });
  }

  // Sync KPI 'Activos' / 'Organizadores' when hiding or reactivating/merging summaries
  const bookingTransitions: BucketTransition[] = [];
  const shouldRemoveSummariesFromStats = isHidden && (resolved.existed || !wasHidden);
  const shouldEnsureSummariesInStats = !isHidden && (wasHidden || resolved.obsoleteDocIds.length > 0);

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

  await applyMemberBookingTransitions({
    complexId: cleanComplexId,
    transitions: bookingTransitions,
    adapter: params.adapter,
    nowMs,
    writeBuffer,
  });

  const wroteStats = writeBuffer.some(
    (w) =>
      w.collectionName === USERS_STATS_BUCKETS_COLLECTION ||
      w.collectionName === USERS_STATS_MEMBERS_COLLECTION
  );

  await commitWrites(params.adapter, writeBuffer);
  invalidateUsersModuleCache(cleanComplexId, {
    affectsStats: wroteStats || isHidden !== wasHidden || !resolved.existed,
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
  const context =
    params.temporalContext ??
    (params.adapter.getComplexData
      ? await params.adapter.getComplexData(cleanComplexId).catch(() => null)
      : null) ??
    DEFAULT_COMPLEX_TIMEZONE;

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
        lookupKeys: Array.from(new Set([...prev.lookupKeys, ...iden.lookupKeys])),
      });
    }
  }

  const afterByIdentity = new Map(afterIdentities.map((i) => [i.identityKey, i]));
  const beforeByIdentity = new Map(beforeIdentities.map((i) => [i.identityKey, i]));

  const writeBuffer: ProjectionWriteItem[] = [];
  const memberTransitions: BucketTransition[] = [];
  const totalGrain = getTotalStatsGrainKey();

  for (const [identityKey, identity] of allIdentitiesMap.entries()) {
    const resolved = await resolveOrBuildDirectoryDoc({
      complexId: cleanComplexId,
      identity,
      adapter: params.adapter,
      nowMs,
      temporalContext: context,
    });

    const dirDoc = resolved.doc;
    const prevSummaries = { ...(dirDoc.bookingSummaries || {}) };
    const projectedBeforeEntry = prevSummaries[cleanBookingId] || null;
    const beforeEntry =
      projectedBeforeEntry ||
      (beforeByIdentity.has(identityKey) && params.beforeBooking
        ? buildBookingSummaryEntry({
            booking: params.beforeBooking,
            isOrganizer: Boolean(beforeByIdentity.get(identityKey)?.isOrganizer),
            temporalContext: context,
            now,
          })
        : null);

    const afterIdent = afterByIdentity.get(identityKey);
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

    const summaryCount = Object.keys(prevSummaries).length;
    if (dirDoc.kind === 'derived' && summaryCount === 0) {
      // Derived player with no bookings left -> delete phantom directory entry
      writeBuffer.push({
        kind: 'delete',
        collectionName: USERS_DIRECTORY_COLLECTION,
        docId: dirDoc.id,
      });
    } else {
      const nextLookupKeys = Array.from(new Set([...(dirDoc.lookupKeys || []), ...identity.lookupKeys]));
      const nextName = chooseBestPersonName(dirDoc.name, identity.name);
      const nextPhone = dirDoc.phone || identity.phone || '';
      const nextNormPhone = dirDoc.normalizedPhone || identity.normalizedPhone || '';
      const metrics = recomputeDirectoryMetricsFromSummaries({
        bookingSummaries: prevSummaries,
        createdAtMs: dirDoc.createdAtMs || nowMs,
        now,
        temporalContext: context,
      });

      const nextDirDoc: ComplexUserDirectoryDoc = {
        ...dirDoc,
        complexId: cleanComplexId,
        clientId: dirDoc.clientId || identity.clientId,
        canonicalId: dirDoc.canonicalId || identity.canonicalId,
        canonicalUserId: dirDoc.canonicalUserId || identity.canonicalUserId,
        lookupKeys: nextLookupKeys,
        name: nextName,
        nameLower: stripAccents(nextName),
        phone: nextPhone,
        normalizedPhone: nextNormPhone,
        email: dirDoc.email || identity.email || '',
        searchTerms: buildSearchTermsForDirectory({
          name: nextName,
          phone: nextPhone,
          normalizedPhone: nextNormPhone,
        }),
        bookingSummaries: prevSummaries,
        ...metrics,
        updatedAtMs: nowMs,
        projectionVersion: USERS_PROJECTION_VERSION,
      };
      writeBuffer.push({
        kind: 'set',
        collectionName: USERS_DIRECTORY_COLLECTION,
        docId: nextDirDoc.id,
        data: nextDirDoc,
      });
    }

    for (const obsId of resolved.obsoleteDocIds) {
      if (obsId && obsId !== dirDoc.id) {
        writeBuffer.push({
          kind: 'delete',
          collectionName: USERS_DIRECTORY_COLLECTION,
          docId: obsId,
        });
      }
    }

    // Track KPI bucket membership transitions using canonical directory identityKey
    const canonicalIdentityKey = dirDoc.identityKey;
    const isHiddenClient = dirDoc.hidden === true;

    const beforeYmd = beforeEntry?.d || null;
    const afterYmd = afterEntry?.d || null;

    // When booking wasn't yet projected in dirDoc.bookingSummaries (and still has an active afterEntry),
    // treat wasPlayed/wasOrg as false so idempotent addPlayed/addOrganized transitions still run.
    const priorEntryForDelta = projectedBeforeEntry || (!afterEntry ? beforeEntry : null);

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
          memberTransitions.push({
            grain: g.grain,
            periodKey: g.periodKey,
            identityKey: canonicalIdentityKey,
            removePlayedBookingId: cleanBookingId,
          });
        }
        if (wasOrg && (!sameDate || !isOrg)) {
          memberTransitions.push({
            grain: g.grain,
            periodKey: g.periodKey,
            identityKey: canonicalIdentityKey,
            removeOrganizedBookingId: cleanBookingId,
          });
        }
      }
    }

    if (afterYmd && (isPlayed || isOrg)) {
      const sameDate = beforeYmd === afterYmd;
      for (const g of getStatsGrainKeysForYmd(afterYmd)) {
        if (isPlayed && (!sameDate || !wasPlayed)) {
          memberTransitions.push({
            grain: g.grain,
            periodKey: g.periodKey,
            identityKey: canonicalIdentityKey,
            addPlayedBookingId: cleanBookingId,
          });
        }
        if (isOrg && (!sameDate || !wasOrg)) {
          memberTransitions.push({
            grain: g.grain,
            periodKey: g.periodKey,
            identityKey: canonicalIdentityKey,
            addOrganizedBookingId: cleanBookingId,
          });
        }
      }
    }

    if (wasPlayed !== isPlayed || wasOrg !== isOrg) {
      memberTransitions.push({
        grain: totalGrain.grain,
        periodKey: totalGrain.periodKey,
        identityKey: canonicalIdentityKey,
        ...(wasPlayed && !isPlayed ? { removePlayedBookingId: cleanBookingId } : {}),
        ...(isPlayed && !wasPlayed ? { addPlayedBookingId: cleanBookingId } : {}),
        ...(wasOrg && !isOrg ? { removeOrganizedBookingId: cleanBookingId } : {}),
        ...(isOrg && !wasOrg ? { addOrganizedBookingId: cleanBookingId } : {}),
      });
    }
  }

  const affectsStats = await applyMemberBookingTransitions({
    complexId: cleanComplexId,
    transitions: memberTransitions,
    adapter: params.adapter,
    nowMs,
    writeBuffer,
  });

  await commitWrites(params.adapter, writeBuffer);
  invalidateUsersModuleCache(cleanComplexId, {
    affectsStats,
    affectsDirectory: true,
    reason: 'booking_synced',
  });
}

export async function syncPlayedBookingsProjectionBatch(params: {
  complexId: string;
  bookings: Array<{ id: string; beforeBooking?: Record<string, any> | null; afterBooking: Record<string, any> }>;
  adapter: UsersProjectionWriteAdapter;
  temporalContext?: TemporalContext;
  now?: Date;
}): Promise<void> {
  const cleanComplexId = String(params.complexId || '').trim();
  if (!cleanComplexId || !Array.isArray(params.bookings) || params.bookings.length === 0) return;

  for (const item of params.bookings) {
    if (!item?.id || !item.afterBooking) continue;
    await syncBookingProjectionAndStats({
      complexId: cleanComplexId,
      bookingId: String(item.id),
      beforeBooking: item.beforeBooking ?? { ...item.afterBooking, status: 'confirmado' },
      afterBooking: { ...item.afterBooking, status: 'jugado' },
      adapter: params.adapter,
      temporalContext: params.temporalContext,
      now: params.now,
    });
  }
}

async function commitWrites(
  adapter: UsersProjectionWriteAdapter,
  writes: Array<{
    kind: 'set' | 'delete';
    collectionName: string;
    docId: string;
    data?: Record<string, any>;
    merge?: boolean;
  }>
): Promise<void> {
  if (writes.length === 0) return;
  if (adapter.commitBatchWrites) {
    await adapter.commitBatchWrites(writes);
    return;
  }
  for (const w of writes) {
    if (w.kind === 'delete') {
      if (adapter.deleteDoc) {
        await adapter.deleteDoc(w.collectionName, w.docId);
      }
    } else {
      await adapter.setDoc(w.collectionName, w.docId, w.data || {}, { merge: w.merge });
    }
  }
}
