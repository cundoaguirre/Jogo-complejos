import { isSameComplex } from '../../../lib/crmActivityIndex';
import { resolveExplicitClientOriginComplexId } from '../../../shared/data';
import { DEFAULT_COMPLEX_TIMEZONE, type TemporalContext } from '../../../shared/temporal';
import {
  buildDirectoryDocId,
  buildLookupKeys,
  buildSearchTermsForDirectory,
  extractResolvedBookingParticipantIdentities,
  isClientSoftHiddenInComplex,
  resolveRegisteredClientIdentity,
  stripAccents,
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
  type UsersProjectionWriteAdapter,
  type UsersStatsGrain,
} from '../types/users.types';
import { invalidateUsersModuleCache } from './usersSharedCache';

export interface BackfillComplexUsersSourceAdapter {
  paginateClients: (params: {
    complexId: string;
    batchSize: number;
    onBatch: (docs: Array<{ id: string; data: Record<string, any> }>) => Promise<void> | void;
  }) => Promise<number>;
  paginateBookings: (params: {
    complexId: string;
    batchSize: number;
    onBatch: (docs: Array<{ id: string; data: Record<string, any> }>) => Promise<void> | void;
  }) => Promise<number>;
  listExistingProjectionDocs?: (
    collectionName: string,
    complexId: string
  ) => Promise<Array<{ id: string; data: Record<string, any> }>>;
}

export interface BackfillComplexUsersResult {
  complexId: string;
  clientsProcessed: number;
  bookingsProcessed: number;
  directoryDocsWritten: number;
  directoryDocsRemoved: number;
  statsBucketsWritten: number;
  statsMembersWritten: number;
  unmigratedCount: number;
  warnings: string[];
}

export interface BackfillProgressSnapshot {
  phase: 'clients' | 'bookings' | 'reconciling' | 'writing';
  clientsProcessed: number;
  bookingsProcessed: number;
  writesCommitted: number;
  totalPlannedWrites: number;
}

export async function backfillComplexUsersDirectoryAndAggregates(params: {
  complexId: string;
  sourceAdapter: BackfillComplexUsersSourceAdapter;
  writeAdapter: UsersProjectionWriteAdapter;
  temporalContext?: TemporalContext;
  batchSize?: number;
  now?: Date;
  skipInvalidation?: boolean;
  onPhaseChange?: (progress: BackfillProgressSnapshot) => Promise<void> | void;
}): Promise<BackfillComplexUsersResult> {
  const cleanComplexId = String(params.complexId || '').trim();
  if (!cleanComplexId) {
    throw new Error('complexId inválido para backfill del módulo Usuarios.');
  }

  const now = params.now ?? new Date();
  const nowMs = now.getTime();
  const batchSize = Math.max(25, Math.min(400, Number(params.batchSize || 200)));
  const context =
    params.temporalContext ??
    (params.writeAdapter.getComplexData
      ? await params.writeAdapter.getComplexData(cleanComplexId).catch(() => null)
      : null) ??
    DEFAULT_COMPLEX_TIMEZONE;

  const warnings: string[] = [];
  let unmigratedCount = 0;
  let clientsProcessed = 0;
  let bookingsProcessed = 0;

  const directoryByIdentityKey = new Map<string, ComplexUserDirectoryDoc>();
  const lookupIndex = new Map<string, string>(); // lookupKey -> canonical identityKey

  const indexDirectoryKeys = (identityKey: string, lookupKeys: string[]) => {
    for (const k of lookupKeys) {
      lookupIndex.set(k, identityKey);
    }
  };

  const findExistingIdentityKey = (lookupKeys: string[]): string | null => {
    for (const k of lookupKeys) {
      const hit = lookupIndex.get(k);
      if (hit) return hit;
    }
    return null;
  };

  await params.onPhaseChange?.({
    phase: 'clients',
    clientsProcessed: 0,
    bookingsProcessed: 0,
    writesCommitted: 0,
    totalPlannedWrites: 0,
  });

  // 1. Procesar clientes registrados (/users) por lotes paginados
  await params.sourceAdapter.paginateClients({
    complexId: cleanComplexId,
    batchSize,
    onBatch: async (batch) => {
      for (const row of batch) {
        clientsProcessed += 1;
        try {
          const raw = row.data || {};
          const origin = resolveExplicitClientOriginComplexId(raw);
          if (!origin || !isSameComplex(origin, cleanComplexId)) {
            unmigratedCount += 1;
            warnings.push(`Cliente ${row.id} ignorado: complexId ausente o ajeno (${String(origin || 'none')}).`);
            continue;
          }

          const clientPayload = { id: row.id, ...raw };
          const identity = resolveRegisteredClientIdentity(clientPayload, cleanComplexId);
          if (!identity) {
            unmigratedCount += 1;
            warnings.push(`Cliente ${row.id} ignorado: identidad inválida o incompleta.`);
            continue;
          }

          const isHidden = isClientSoftHiddenInComplex(clientPayload, cleanComplexId);
          const regYmd = resolveRegistrationYmd(clientPayload, context);
          const createdAtMs = resolveCreatedAtMs(clientPayload, context) || nowMs;

          const matchedKey = findExistingIdentityKey(identity.lookupKeys);
          const targetIdentityKey = matchedKey || identity.identityKey;
          const existing = directoryByIdentityKey.get(targetIdentityKey);

          const mergedLookupKeys = Array.from(
            new Set([...(existing?.lookupKeys || []), ...identity.lookupKeys])
          );
          const mergedHist = Array.from(
            new Set([...(existing?.historicalIds || []), ...identity.historicalIds])
          );

          const docId = buildDirectoryDocId(cleanComplexId, targetIdentityKey);
          const doc: ComplexUserDirectoryDoc = {
            ...(existing ||
              buildEmptyDirectoryDoc({
                id: docId,
                complexId: cleanComplexId,
                identityKey: targetIdentityKey,
                kind: 'registered',
                name: identity.name,
                phone: identity.phone,
                normalizedPhone: identity.normalizedPhone,
                email: identity.email,
                lookupKeys: mergedLookupKeys,
                clientId: identity.clientId,
                canonicalId: identity.canonicalId,
                canonicalUserId: identity.canonicalUserId,
                personId: identity.personId,
                erpUserId: identity.erpUserId,
                historicalIds: mergedHist,
                acquisitionChannel: String(raw.acquisitionChannel || 'WhatsApp'),
                acquisitionDate: regYmd || '',
                createdAtMs,
                nowMs,
              })),
            id: docId,
            kind: 'registered',
            clientId: identity.clientId || existing?.clientId || null,
            canonicalId: identity.canonicalId || existing?.canonicalId || null,
            canonicalUserId: identity.canonicalUserId || existing?.canonicalUserId || null,
            personId: identity.personId || existing?.personId || null,
            erpUserId: identity.erpUserId || existing?.erpUserId || null,
            historicalIds: mergedHist,
            lookupKeys: mergedLookupKeys,
            name: identity.name,
            nameLower: stripAccents(identity.name),
            phone: identity.phone || existing?.phone || '',
            normalizedPhone: identity.normalizedPhone || existing?.normalizedPhone || '',
            email: identity.email || existing?.email || '',
            searchTerms: buildSearchTermsForDirectory({
              name: identity.name,
              canonicalName: raw.canonicalName,
              phone: identity.phone || existing?.phone || '',
              normalizedPhone: identity.normalizedPhone || existing?.normalizedPhone || '',
            }),
            category: String(raw.category || existing?.category || 'jugador'),
            gender: String(raw.gender || existing?.gender || ''),
            birthDate: String(raw.birthDate || existing?.birthDate || ''),
            address: String(raw.address || raw.city || existing?.address || ''),
            city: String(raw.city || raw.address || existing?.city || ''),
            preferredFoot: String(raw.preferredFoot || existing?.preferredFoot || ''),
            acquisitionChannel: String(raw.acquisitionChannel || existing?.acquisitionChannel || 'WhatsApp'),
            acquisitionDate: regYmd || existing?.acquisitionDate || '',
            createdAtMs: existing ? Math.min(existing.createdAtMs, createdAtMs) : createdAtMs,
            hidden: isHidden,
            status: isHidden ? 'inactivo' : 'activo',
            updatedAtMs: nowMs,
            projectionVersion: USERS_PROJECTION_VERSION,
          };

          directoryByIdentityKey.set(targetIdentityKey, doc);
          indexDirectoryKeys(targetIdentityKey, mergedLookupKeys);
        } catch (err: any) {
          unmigratedCount += 1;
          warnings.push(`Cliente ${row.id} falló en backfill: ${err?.message || 'error'}`);
        }
      }
      await params.onPhaseChange?.({
        phase: 'clients',
        clientsProcessed,
        bookingsProcessed,
        writesCommitted: 0,
        totalPlannedWrites: 0,
      });
    },
  });

  await params.onPhaseChange?.({
    phase: 'bookings',
    clientsProcessed,
    bookingsProcessed,
    writesCommitted: 0,
    totalPlannedWrites: 0,
  });

  // 2. Procesar reservas (/bookings) por lotes paginados
  await params.sourceAdapter.paginateBookings({
    complexId: cleanComplexId,
    batchSize,
    onBatch: async (batch) => {
      for (const row of batch) {
        bookingsProcessed += 1;
        try {
          const booking: Record<string, any> = { id: row.id, ...row.data };
          const bComplex = String(booking.complexId || '').trim();
          if (!bComplex || !isSameComplex(bComplex, cleanComplexId)) {
            unmigratedCount += 1;
            warnings.push(`Reserva ${row.id} ignorada: complexId inválido (${bComplex || 'none'}).`);
            continue;
          }

          const participants = extractResolvedBookingParticipantIdentities(booking);
          if (participants.length === 0) {
            unmigratedCount += 1;
            warnings.push(`Reserva ${row.id} sin participantes identificables.`);
            continue;
          }

          for (const p of participants) {
            const matchedKey = findExistingIdentityKey(p.lookupKeys);
            const targetKey = matchedKey || p.identityKey;
            let doc = directoryByIdentityKey.get(targetKey);

            if (!doc) {
              const docId = buildDirectoryDocId(cleanComplexId, targetKey);
              doc = buildEmptyDirectoryDoc({
                id: docId,
                complexId: cleanComplexId,
                identityKey: targetKey,
                kind: 'derived',
                name: p.name,
                phone: p.phone,
                normalizedPhone: p.normalizedPhone,
                email: p.email,
                lookupKeys: p.lookupKeys,
                clientId: p.clientId,
                canonicalId: p.canonicalId,
                canonicalUserId: p.canonicalUserId,
                historicalIds: p.historicalIds,
                nowMs,
              });
            }

            const summary = buildBookingSummaryEntry({
              booking,
              isOrganizer: p.isOrganizer,
              temporalContext: context,
              now,
            });
            doc.bookingSummaries[String(row.id)] = summary;
            doc.lookupKeys = Array.from(new Set([...doc.lookupKeys, ...p.lookupKeys]));
            directoryByIdentityKey.set(targetKey, doc);
            indexDirectoryKeys(targetKey, doc.lookupKeys);
          }
        } catch (err: any) {
          unmigratedCount += 1;
          warnings.push(`Reserva ${row.id} falló en backfill: ${err?.message || 'error'}`);
        }
      }
      await params.onPhaseChange?.({
        phase: 'bookings',
        clientsProcessed,
        bookingsProcessed,
        writesCommitted: 0,
        totalPlannedWrites: 0,
      });
    },
  });

  await params.onPhaseChange?.({
    phase: 'reconciling',
    clientsProcessed,
    bookingsProcessed,
    writesCommitted: 0,
    totalPlannedWrites: 0,
  });

  // 3. Recalcular métricas finales y buckets/members agregados de KPI
  const bucketsMap = new Map<string, ComplexUserStatsBucketDoc>();
  const membersMap = new Map<string, ComplexUserStatsMemberDoc>();

  const ensureBucket = (grain: UsersStatsGrain, periodKey: string) => {
    const id = buildStatsBucketDocId(cleanComplexId, grain, periodKey);
    let b = bucketsMap.get(id);
    if (!b) {
      b = buildEmptyStatsBucket(cleanComplexId, grain, periodKey, nowMs);
      bucketsMap.set(id, b);
    }
    return b;
  };

  const ensureMember = (grain: UsersStatsGrain, periodKey: string, identityKey: string) => {
    const id = buildStatsMemberDocId(cleanComplexId, grain, periodKey, identityKey);
    let m = membersMap.get(id);
    if (!m) {
      m = {
        id,
        complexId: cleanComplexId,
        grain,
        periodKey,
        identityKey,
        registeredRefCount: 0,
        playedBookingIds: [],
        organizedBookingIds: [],
        updatedAtMs: nowMs,
      };
      membersMap.set(id, m);
    }
    return m;
  };

  const totalGrain = getTotalStatsGrainKey();
  ensureBucket(totalGrain.grain, totalGrain.periodKey);

  for (const doc of directoryByIdentityKey.values()) {
    const metrics = recomputeDirectoryMetricsFromSummaries({
      bookingSummaries: doc.bookingSummaries,
      createdAtMs: doc.createdAtMs,
      now,
      temporalContext: context,
    });
    const isRegActive = !doc.hidden && doc.kind === 'registered';
    const regYmd = isRegActive && doc.acquisitionDate ? String(doc.acquisitionDate) : null;
    Object.assign(doc, metrics, {
      updatedAtMs: nowMs,
      projectionVersion: USERS_PROJECTION_VERSION,
      statsRegActive: isRegActive,
      statsRegYmd: regYmd,
    });

    if (doc.hidden) continue;

    if (doc.kind === 'registered') {
      const regGrains: Array<{ grain: UsersStatsGrain; periodKey: string }> = [
        ...(regYmd ? getStatsGrainKeysForYmd(regYmd) : []),
        totalGrain,
      ];
      for (const g of regGrains) {
        const bucket = ensureBucket(g.grain, g.periodKey);
        bucket.newUsersCount += 1;
      }
    }

    for (const [bId, entry] of Object.entries(doc.bookingSummaries)) {
      if (!entry || entry.c === 1) continue;
      const isElapsed = entry.endMs !== null && entry.endMs <= nowMs;
      const isPlayed = entry.p === 1 || isElapsed;
      const isOrg = entry.o === 1;
      if (!isPlayed && !isOrg) continue;

      const bookingGrains: Array<{ grain: UsersStatsGrain; periodKey: string }> = [
        ...(entry.d ? getStatsGrainKeysForYmd(entry.d) : []),
        totalGrain,
      ];

      for (const g of bookingGrains) {
        const member = ensureMember(g.grain, g.periodKey, doc.identityKey);
        const bucket = ensureBucket(g.grain, g.periodKey);

        if (isPlayed && !member.playedBookingIds.includes(bId)) {
          if (member.playedBookingIds.length === 0) {
            bucket.activePlayersCount += 1;
          }
          member.playedBookingIds.push(bId);
        }

        if (isOrg && !member.organizedBookingIds.includes(bId)) {
          if (member.organizedBookingIds.length === 0) {
            bucket.organizersCount += 1;
          }
          member.organizedBookingIds.push(bId);
        }
      }
    }
  }

  // 4. Construir escrituras idempotentes (y limpieza de proyecciones obsoletas si listExistingProjectionDocs provisto)
  const writes: Array<{
    kind: 'set' | 'delete';
    collectionName: string;
    docId: string;
    data?: Record<string, any>;
  }> = [];

  const desiredDirIds = new Set<string>();
  for (const doc of directoryByIdentityKey.values()) {
    desiredDirIds.add(doc.id);
    writes.push({
      kind: 'set',
      collectionName: USERS_DIRECTORY_COLLECTION,
      docId: doc.id,
      data: doc,
    });
  }

  let directoryDocsRemoved = 0;
  const listExisting =
    params.sourceAdapter.listExistingProjectionDocs ??
    (params.writeAdapter.queryAllInComplex
      ? (colName, cid) => params.writeAdapter.queryAllInComplex!(colName, cid)
      : undefined);

  if (listExisting) {
    const [existingDirs, existingBuckets, existingMembers] = await Promise.all([
      listExisting(USERS_DIRECTORY_COLLECTION, cleanComplexId),
      listExisting(USERS_STATS_BUCKETS_COLLECTION, cleanComplexId),
      listExisting(USERS_STATS_MEMBERS_COLLECTION, cleanComplexId),
    ]);

    for (const ex of existingDirs) {
      if (!desiredDirIds.has(ex.id)) {
        directoryDocsRemoved += 1;
        writes.push({ kind: 'delete', collectionName: USERS_DIRECTORY_COLLECTION, docId: ex.id });
      }
    }
    for (const ex of existingBuckets) {
      if (
        ex.data?.kind === 'backfill_marker' ||
        String(ex.id).includes('__backfill_v')
      ) {
        continue;
      }
      if (!bucketsMap.has(ex.id)) {
        writes.push({ kind: 'delete', collectionName: USERS_STATS_BUCKETS_COLLECTION, docId: ex.id });
      }
    }
    for (const ex of existingMembers) {
      if (!membersMap.has(ex.id)) {
        writes.push({ kind: 'delete', collectionName: USERS_STATS_MEMBERS_COLLECTION, docId: ex.id });
      }
    }
  }

  for (const bucket of bucketsMap.values()) {
    writes.push({
      kind: 'set',
      collectionName: USERS_STATS_BUCKETS_COLLECTION,
      docId: bucket.id,
      data: bucket,
    });
  }

  for (const member of membersMap.values()) {
    writes.push({
      kind: 'set',
      collectionName: USERS_STATS_MEMBERS_COLLECTION,
      docId: member.id,
      data: member,
    });
  }

  const totalPlannedWrites = writes.length;
  let writesCommitted = 0;

  if (params.writeAdapter.commitBatchWrites) {
    const chunkSize = 400;
    for (let i = 0; i < writes.length; i += chunkSize) {
      const chunk = writes.slice(i, i + chunkSize);
      await params.writeAdapter.commitBatchWrites(chunk);
      writesCommitted += chunk.length;
      await params.onPhaseChange?.({
        phase: 'writing',
        clientsProcessed,
        bookingsProcessed,
        writesCommitted,
        totalPlannedWrites,
      });
    }
    if (writes.length === 0) {
      await params.onPhaseChange?.({
        phase: 'writing',
        clientsProcessed,
        bookingsProcessed,
        writesCommitted: 0,
        totalPlannedWrites: 0,
      });
    }
  } else {
    for (const w of writes) {
      if (w.kind === 'delete') {
        await params.writeAdapter.deleteDoc?.(w.collectionName, w.docId);
      } else {
        await params.writeAdapter.setDoc(w.collectionName, w.docId, w.data || {});
      }
      writesCommitted += 1;
    }
    await params.onPhaseChange?.({
      phase: 'writing',
      clientsProcessed,
      bookingsProcessed,
      writesCommitted,
      totalPlannedWrites,
    });
  }

  if (!params.skipInvalidation) {
    invalidateUsersModuleCache(cleanComplexId, {
      affectsStats: true,
      affectsDirectory: true,
      reason: 'backfill_completed',
    });
  }

  return {
    complexId: cleanComplexId,
    clientsProcessed,
    bookingsProcessed,
    directoryDocsWritten: directoryByIdentityKey.size,
    directoryDocsRemoved,
    statsBucketsWritten: bucketsMap.size,
    statsMembersWritten: membersMap.size,
    unmigratedCount,
    warnings,
  };
}
