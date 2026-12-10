import {
  buildEmptyStatsBucket,
  buildStatsBucketDocId,
  buildStatsMemberDocId,
  getStatsGrainKeysForYmd,
  getTotalStatsGrainKey,
} from '../domain/userPeriods';
import {
  USERS_DIRECTORY_COLLECTION,
  USERS_STATS_BUCKETS_COLLECTION,
  USERS_STATS_MEMBERS_COLLECTION,
  type ComplexUserDirectoryDoc,
  type ComplexUserStatsBucketDoc,
  type ComplexUserStatsMemberDoc,
  type UsersProjectionWriteAdapter,
  type UsersStatsGrain,
} from '../types/users.types';

export interface RegistrationBucketDelta {
  grain: UsersStatsGrain;
  periodKey: string;
  delta: number;
}

export interface RegistrationDeltaInput {
  prevActive: boolean;
  prevRegYmd: string | null;
  nextActive: boolean;
  nextRegYmd: string | null;
}

export interface BookingStatsTransition {
  grain: UsersStatsGrain;
  periodKey: string;
  identityKey: string;
  addPlayedBookingId?: string;
  removePlayedBookingId?: string;
  addOrganizedBookingId?: string;
  removeOrganizedBookingId?: string;
}

export interface DirectoryProjectionPlan {
  docId: string;
  initialDoc?: ComplexUserDirectoryDoc | null;
  applyToLiveDoc: (liveDoc: ComplexUserDirectoryDoc | null) => {
    directoryWrite: { kind: 'set'; data: ComplexUserDirectoryDoc } | { kind: 'delete' };
    registrationDeltaInput?: RegistrationDeltaInput;
    bookingTransitions?: BookingStatsTransition[];
  };
}

export function computeRegistrationBucketDeltas(
  input: RegistrationDeltaInput
): RegistrationBucketDelta[] {
  const totalGrain = getTotalStatsGrainKey();
  const buildSet = (active: boolean, regYmd: string | null) => {
    const map = new Map<string, { grain: UsersStatsGrain; periodKey: string }>();
    if (!active) return map;
    map.set(`${totalGrain.grain}::${totalGrain.periodKey}`, totalGrain);
    if (regYmd) {
      for (const g of getStatsGrainKeysForYmd(regYmd)) {
        map.set(`${g.grain}::${g.periodKey}`, g);
      }
    }
    return map;
  };

  const prevSet = buildSet(input.prevActive, input.prevRegYmd);
  const nextSet = buildSet(input.nextActive, input.nextRegYmd);
  const deltas: RegistrationBucketDelta[] = [];

  for (const [k, g] of prevSet.entries()) {
    if (!nextSet.has(k)) {
      deltas.push({ grain: g.grain, periodKey: g.periodKey, delta: -1 });
    }
  }
  for (const [k, g] of nextSet.entries()) {
    if (!prevSet.has(k)) {
      deltas.push({ grain: g.grain, periodKey: g.periodKey, delta: 1 });
    }
  }

  return deltas;
}

function normalizeDirectoryDoc(
  docId: string,
  raw: Record<string, any> | null
): ComplexUserDirectoryDoc | null {
  if (!raw || typeof raw !== 'object') return null;
  return { id: docId, ...(raw as any) } as ComplexUserDirectoryDoc;
}

function normalizeStatsBucketDoc(
  complexId: string,
  bucketDocId: string,
  grain: UsersStatsGrain,
  periodKey: string,
  raw: Record<string, any> | null,
  nowMs: number
): ComplexUserStatsBucketDoc {
  if (!raw) {
    return buildEmptyStatsBucket(complexId, grain, periodKey, nowMs);
  }
  return {
    id: bucketDocId,
    complexId,
    grain,
    periodKey,
    newUsersCount: Number(raw.newUsersCount || 0),
    activePlayersCount: Number(raw.activePlayersCount || 0),
    organizersCount: Number(raw.organizersCount || 0),
    updatedAtMs: Number(raw.updatedAtMs || 0),
  };
}

function normalizeStatsMemberDoc(
  complexId: string,
  memberDocId: string,
  grain: UsersStatsGrain,
  periodKey: string,
  identityKey: string,
  raw: Record<string, any> | null,
  nowMs: number
): { doc: ComplexUserStatsMemberDoc; existed: boolean } {
  if (!raw) {
    return {
      existed: false,
      doc: {
        id: memberDocId,
        complexId,
        grain,
        periodKey,
        identityKey,
        registeredRefCount: 0,
        playedBookingIds: [],
        organizedBookingIds: [],
        updatedAtMs: nowMs,
      },
    };
  }
  return {
    existed: true,
    doc: {
      id: memberDocId,
      complexId,
      grain,
      periodKey,
      identityKey,
      registeredRefCount: raw.registeredRefCount ? 1 : 0,
      playedBookingIds: Array.isArray(raw.playedBookingIds)
        ? raw.playedBookingIds.map(String)
        : [],
      organizedBookingIds: Array.isArray(raw.organizedBookingIds)
        ? raw.organizedBookingIds.map(String)
        : [],
      updatedAtMs: Number(raw.updatedAtMs || 0),
    },
  };
}

type WriteOp = {
  kind: 'set' | 'delete';
  collectionName: string;
  docId: string;
  data?: Record<string, any>;
  merge?: boolean;
};

async function commitNonTxWrites(
  adapter: UsersProjectionWriteAdapter,
  writes: WriteOp[]
): Promise<void> {
  if (writes.length === 0) return;
  if (adapter.commitBatchWrites) {
    await adapter.commitBatchWrites(writes);
    return;
  }
  for (const w of writes) {
    if (w.kind === 'delete') {
      await adapter.deleteDoc?.(w.collectionName, w.docId);
    } else {
      await adapter.setDoc(w.collectionName, w.docId, w.data || {}, { merge: w.merge });
    }
  }
}

export async function commitDirectoryAndStatsSync(params: {
  complexId: string;
  adapter: UsersProjectionWriteAdapter;
  nowMs: number;
  directoryPlans: DirectoryProjectionPlan[];
  extraDeleteDocIds?: string[];
}): Promise<{ wroteStats: boolean }> {
  const { complexId, adapter, nowMs, directoryPlans, extraDeleteDocIds = [] } = params;

  const executeUnit = async (
    readDocFn: (colName: string, docId: string) => Promise<{
      exists: boolean;
      id: string;
      data: Record<string, any> | null;
    }>,
    useInitialSnapshot: boolean
  ): Promise<{ writes: WriteOp[]; wroteStats: boolean }> => {
    const liveDocs = await Promise.all(
      directoryPlans.map(async (plan) => {
        if (useInitialSnapshot && plan.initialDoc !== undefined) {
          return plan.initialDoc;
        }
        const snap = await readDocFn(USERS_DIRECTORY_COLLECTION, plan.docId);
        if (!snap.exists || !snap.data) return null;
        if (String(snap.data.complexId || '').trim() !== complexId) return null;
        return normalizeDirectoryDoc(plan.docId, snap.data);
      })
    );

    const writes: WriteOp[] = [];
    const regDeltasByBucket = new Map<
      string,
      { grain: UsersStatsGrain; periodKey: string; delta: number }
    >();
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

    for (let i = 0; i < directoryPlans.length; i += 1) {
      const plan = directoryPlans[i];
      const liveDoc = liveDocs[i];
      const outcome = plan.applyToLiveDoc(liveDoc);

      if (outcome.directoryWrite.kind === 'delete') {
        if (liveDoc) {
          writes.push({
            kind: 'delete',
            collectionName: USERS_DIRECTORY_COLLECTION,
            docId: plan.docId,
          });
        }
      } else {
        writes.push({
          kind: 'set',
          collectionName: USERS_DIRECTORY_COLLECTION,
          docId: plan.docId,
          data: outcome.directoryWrite.data,
        });
      }

      if (outcome.registrationDeltaInput) {
        const regDeltas = computeRegistrationBucketDeltas(outcome.registrationDeltaInput);
        for (const d of regDeltas) {
          const bId = buildStatsBucketDocId(complexId, d.grain, d.periodKey);
          const cur = regDeltasByBucket.get(bId);
          if (cur) {
            cur.delta += d.delta;
          } else {
            regDeltasByBucket.set(bId, {
              grain: d.grain,
              periodKey: d.periodKey,
              delta: d.delta,
            });
          }
        }
      }

      if (outcome.bookingTransitions) {
        for (const t of outcome.bookingTransitions) {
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
      }
    }

    const touchedDirIds = new Set(directoryPlans.map((p) => p.docId));
    for (const obsId of extraDeleteDocIds) {
      if (obsId && !touchedDirIds.has(obsId)) {
        writes.push({
          kind: 'delete',
          collectionName: USERS_DIRECTORY_COLLECTION,
          docId: obsId,
        });
      }
    }

    // Collect all unique bucket and member IDs to read BEFORE computing writes
    const neededBuckets = new Map<string, { grain: UsersStatsGrain; periodKey: string }>();
    for (const [bId, item] of regDeltasByBucket.entries()) {
      if (item.delta !== 0) {
        neededBuckets.set(bId, { grain: item.grain, periodKey: item.periodKey });
      }
    }
    const neededMembers = new Map<
      string,
      { grain: UsersStatsGrain; periodKey: string; identityKey: string }
    >();
    for (const g of groupedTransitions.values()) {
      const bId = buildStatsBucketDocId(complexId, g.grain, g.periodKey);
      const mId = buildStatsMemberDocId(complexId, g.grain, g.periodKey, g.identityKey);
      neededBuckets.set(bId, { grain: g.grain, periodKey: g.periodKey });
      neededMembers.set(mId, {
        grain: g.grain,
        periodKey: g.periodKey,
        identityKey: g.identityKey,
      });
    }

    const bucketIds = Array.from(neededBuckets.keys());
    const memberIds = Array.from(neededMembers.keys());

    const [bucketSnaps, memberSnaps] = await Promise.all([
      Promise.all(bucketIds.map((bId) => readDocFn(USERS_STATS_BUCKETS_COLLECTION, bId))),
      Promise.all(memberIds.map((mId) => readDocFn(USERS_STATS_MEMBERS_COLLECTION, mId))),
    ]);

    const bucketMap = new Map<string, ComplexUserStatsBucketDoc>();
    const dirtyBuckets = new Set<string>();

    for (let i = 0; i < bucketIds.length; i += 1) {
      const bId = bucketIds[i];
      const meta = neededBuckets.get(bId)!;
      const snap = bucketSnaps[i];
      bucketMap.set(
        bId,
        normalizeStatsBucketDoc(
          complexId,
          bId,
          meta.grain,
          meta.periodKey,
          snap.exists ? snap.data : null,
          nowMs
        )
      );
    }

    const memberStateMap = new Map<string, { doc: ComplexUserStatsMemberDoc; existed: boolean }>();
    for (let i = 0; i < memberIds.length; i += 1) {
      const mId = memberIds[i];
      const meta = neededMembers.get(mId)!;
      const snap = memberSnaps[i];
      memberStateMap.set(
        mId,
        normalizeStatsMemberDoc(
          complexId,
          mId,
          meta.grain,
          meta.periodKey,
          meta.identityKey,
          snap.exists ? snap.data : null,
          nowMs
        )
      );
    }

    // Apply registration deltas directly to buckets (no stats_members reads/writes)
    for (const [bId, item] of regDeltasByBucket.entries()) {
      if (item.delta === 0) continue;
      const bucket = bucketMap.get(bId);
      if (!bucket) continue;
      bucketMap.set(bId, {
        ...bucket,
        newUsersCount: Math.max(0, bucket.newUsersCount + item.delta),
        updatedAtMs: nowMs,
      });
      dirtyBuckets.add(bId);
    }

    // Apply booking activity transitions to stats_members & stats_buckets
    for (const g of groupedTransitions.values()) {
      const bId = buildStatsBucketDocId(complexId, g.grain, g.periodKey);
      const mId = buildStatsMemberDocId(complexId, g.grain, g.periodKey, g.identityKey);
      const memberState = memberStateMap.get(mId);
      let bucket = bucketMap.get(bId);
      if (!memberState || !bucket) continue;

      const memberDoc = memberState.doc;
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

      const memberChanged =
        nextPlayed.length !== memberDoc.playedBookingIds.length ||
        nextOrg.length !== memberDoc.organizedBookingIds.length ||
        activeDelta !== 0 ||
        orgDelta !== 0 ||
        nextPlayed.some((id, idx) => memberDoc.playedBookingIds[idx] !== id) ||
        nextOrg.some((id, idx) => memberDoc.organizedBookingIds[idx] !== id);

      if (memberChanged) {
        if (nextPlayed.length === 0 && nextOrg.length === 0) {
          if (memberState.existed) {
            writes.push({
              kind: 'delete',
              collectionName: USERS_STATS_MEMBERS_COLLECTION,
              docId: mId,
            });
          }
        } else {
          writes.push({
            kind: 'set',
            collectionName: USERS_STATS_MEMBERS_COLLECTION,
            docId: mId,
            data: {
              ...memberDoc,
              playedBookingIds: nextPlayed,
              organizedBookingIds: nextOrg,
              updatedAtMs: nowMs,
            },
          });
        }
      }

      if (activeDelta !== 0 || orgDelta !== 0) {
        bucket = {
          ...bucket,
          activePlayersCount: Math.max(0, bucket.activePlayersCount + activeDelta),
          organizersCount: Math.max(0, bucket.organizersCount + orgDelta),
          updatedAtMs: nowMs,
        };
        bucketMap.set(bId, bucket);
        dirtyBuckets.add(bId);
      }
    }

    for (const bId of dirtyBuckets) {
      const bucket = bucketMap.get(bId);
      if (!bucket) continue;
      writes.push({
        kind: 'set',
        collectionName: USERS_STATS_BUCKETS_COLLECTION,
        docId: bId,
        data: bucket,
      });
    }

    const wroteStats = writes.some(
      (w) =>
        w.collectionName === USERS_STATS_BUCKETS_COLLECTION ||
        w.collectionName === USERS_STATS_MEMBERS_COLLECTION
    );

    return { writes, wroteStats };
  };

  if (adapter.runTransaction) {
    return adapter.runTransaction(async (tx) => {
      const { writes, wroteStats } = await executeUnit(
        (colName, docId) => tx.getDoc(colName, docId),
        false
      );
      for (const w of writes) {
        if (w.kind === 'delete') {
          tx.deleteDoc(w.collectionName, w.docId);
        } else {
          tx.setDoc(w.collectionName, w.docId, w.data || {}, { merge: w.merge });
        }
      }
      return { wroteStats };
    });
  }

  const { writes, wroteStats } = await executeUnit(
    (colName, docId) => adapter.getDoc(colName, docId),
    true
  );
  await commitNonTxWrites(adapter, writes);
  return { wroteStats };
}
