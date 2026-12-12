import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  USERS_DIRECTORY_COLLECTION,
  USERS_PROJECTION_VERSION,
  USERS_STATS_BUCKETS_COLLECTION,
  USERS_TOTAL_PERIOD_KEY,
  backfillComplexUsersDirectoryAndAggregates,
  buildBackfillMarkerDocId,
  buildDirectoryDocId,
  buildStatsBucketDocId,
  createStatsReadAdapterFromQueryAdapter,
  ensureComplexUsersProjectionReady,
  fetchUsersDirectoryPage,
  fetchUsersPeriodKpis,
  hydrateDirectoryDocDynamicFields,
  isDirectoryDocEligibleForUsersKpi,
  resetUsersModuleStateForTests,
  syncBookingProjectionAndStats,
  syncClientProjectionAndStats,
  type BackfillComplexUsersSourceAdapter,
  type UsersBootstrapAdapter,
  type UsersDirectoryQueryAdapter,
  type UsersProjectionWriteAdapter,
} from '../src/modules/users';
import { resetSharedDataStoresForTests } from '../src/shared/data';

function clone<T>(val: T): T {
  return structuredClone(val);
}

function createV5MemoryEnv(complexConfigs: Record<string, { timeZone: string }> = {}) {
  const store = new Map<string, Record<string, any>>();
  const userPointReads: string[] = [];
  const unauthorizedUserReads: string[] = [];
  const blockedExternalUserIds = new Set<string>();

  const getCol = (colName: string): Array<{ id: string; data: Record<string, any> }> => {
    const out: Array<{ id: string; data: Record<string, any> }> = [];
    const prefix = `${colName}/`;
    for (const [k, v] of store.entries()) {
      if (k.startsWith(prefix)) {
        out.push({ id: k.slice(prefix.length), data: clone(v) });
      }
    }
    return out;
  };

  const guardUserRead = (colName: string, docId: string) => {
    if (colName !== 'users') return;
    userPointReads.push(docId);
    if (blockedExternalUserIds.has(docId)) {
      unauthorizedUserReads.push(docId);
      const err: any = new Error(`permission-denied reading users/${docId}`);
      err.code = 'permission-denied';
      throw err;
    }
  };

  const writeAdapter: UsersProjectionWriteAdapter = {
    async getDoc(colName, docId) {
      guardUserRead(colName, docId);
      const hit = store.get(`${colName}/${docId}`);
      return {
        exists: Boolean(hit),
        id: docId,
        data: hit ? clone(hit) : null,
      };
    },
    async setDoc(colName, docId, data, options) {
      const key = `${colName}/${docId}`;
      const prev = options?.merge ? store.get(key) || {} : {};
      store.set(key, clone({ ...prev, ...data, id: docId }));
    },
    async deleteDoc(colName, docId) {
      store.delete(`${colName}/${docId}`);
    },
    async queryByLookupKeys(colName, complexId, lookupKeys, limitCount = 10) {
      const wanted = new Set(lookupKeys);
      const res: Array<{ id: string; data: Record<string, any> }> = [];
      for (const row of getCol(colName)) {
        if (String(row.data.complexId || '').trim() !== complexId) continue;
        const keys: string[] = Array.isArray(row.data.lookupKeys) ? row.data.lookupKeys : [];
        if (keys.some((k) => wanted.has(k))) {
          res.push(row);
          if (res.length >= limitCount) break;
        }
      }
      return res;
    },
    async queryAllInComplex(colName, complexId) {
      return getCol(colName).filter((r) => String(r.data.complexId || '').trim() === complexId);
    },
    async commitBatchWrites(writes) {
      for (const w of writes) {
        if (w.kind === 'delete') {
          await writeAdapter.deleteDoc!(w.collectionName, w.docId);
        } else {
          await writeAdapter.setDoc(w.collectionName, w.docId, w.data || {}, { merge: w.merge });
        }
      }
    },
    async getComplexData(complexId) {
      return complexConfigs[complexId] || { timeZone: 'America/Argentina/Buenos_Aires' };
    },
    async findRegisteredClient({ complexId, clientId, canonicalId, normalizedPhone, email }) {
      const users = getCol('users').filter(
        (u) => String(u.data.complexId || '').trim() === complexId
      );
      if (canonicalId) {
        const canonHit = users.find((u) =>
          [u.data.canonicalId, u.data.canonicalUserId, u.data.personId, u.data.erpUserId]
            .map((v) => String(v || '').trim())
            .includes(canonicalId)
        );
        if (canonHit) return canonHit;
      }
      if (normalizedPhone) {
        const digits = String(normalizedPhone).replace(/\D/g, '');
        const phoneHits = users.filter((u) => {
          const ud = String(u.data.phone || '').replace(/\D/g, '');
          return ud && (ud === digits || (ud.length >= 10 && digits.length >= 10 && ud.slice(-10) === digits.slice(-10)));
        });
        if (phoneHits.length === 1) return phoneHits[0];
      }
      if (clientId && !clientId.startsWith('derived_')) {
        const idHit = users.find((u) => u.id === clientId);
        if (idHit) return idHit;
      }
      const cleanEmail = String(email || '').trim().toLowerCase();
      if (cleanEmail && cleanEmail.includes('@') && !cleanEmail.includes('@sin-correo.com')) {
        const emailHits = users.filter(
          (u) => String(u.data.email || '').trim().toLowerCase() === cleanEmail
        );
        if (emailHits.length === 1) return emailHits[0];
      }
      return null;
    },
    async runTransaction(fn) {
      const staged: Array<{
        op: 'set' | 'delete';
        col: string;
        id: string;
        data?: Record<string, any>;
        merge?: boolean;
      }> = [];
      let wrote = false;
      const result = await fn({
        getDoc: async (colName, docId) => {
          if (wrote) throw new Error('TX violation: read after write');
          return writeAdapter.getDoc(colName, docId);
        },
        setDoc: (colName, docId, data, opts) => {
          wrote = true;
          staged.push({ op: 'set', col: colName, id: docId, data: clone(data), merge: opts?.merge });
        },
        deleteDoc: (colName, docId) => {
          wrote = true;
          staged.push({ op: 'delete', col: colName, id: docId });
        },
      });
      for (const s of staged) {
        if (s.op === 'delete') {
          await writeAdapter.deleteDoc!(s.col, s.id);
        } else {
          await writeAdapter.setDoc(s.col, s.id, s.data || {}, { merge: s.merge });
        }
      }
      return result;
    },
  };

  type Constraint =
    | { kind: 'where'; field: string; op: string; value: any }
    | { kind: 'orderBy'; field: string; direction: 'asc' | 'desc' }
    | { kind: 'limit'; value: number }
    | { kind: 'startAfter'; cursor: any };

  const queryAdapter: UsersDirectoryQueryAdapter = {
    db: { kind: 'memory' },
    collection: (_db, colName: string) => ({ colName }),
    doc: (_db, colName: string, docId: string) => ({ colName, docId }),
    query: (colRef: { colName: string }, ...constraints: Constraint[]) => ({
      colName: colRef.colName,
      constraints,
    }),
    where: (field: string, op: string, value: any): Constraint => ({ kind: 'where', field, op, value }),
    orderBy: (field: any, direction: 'asc' | 'desc' = 'asc'): Constraint => ({
      kind: 'orderBy',
      field: String(field),
      direction,
    }),
    limit: (value: number): Constraint => ({ kind: 'limit', value }),
    startAfter: (cursor: any): Constraint => ({ kind: 'startAfter', cursor }),
    documentId: () => '__name__',
    async getDoc(ref: { colName: string; docId: string }) {
      const hit = store.get(`${ref.colName}/${ref.docId}`);
      return {
        id: ref.docId,
        exists: () => Boolean(hit),
        data: () => (hit ? clone(hit) : undefined),
      };
    },
    async getDocs(q: { colName: string; constraints: Constraint[] }) {
      const wheres = q.constraints.filter((c): c is Extract<Constraint, { kind: 'where' }> => c.kind === 'where');
      const orders = q.constraints.filter((c): c is Extract<Constraint, { kind: 'orderBy' }> => c.kind === 'orderBy');
      const startAfterC = q.constraints.find((c): c is Extract<Constraint, { kind: 'startAfter' }> => c.kind === 'startAfter');
      const limitC = q.constraints.find((c): c is Extract<Constraint, { kind: 'limit' }> => c.kind === 'limit');

      let rows = getCol(q.colName).filter(({ id, data }) => {
        for (const w of wheres) {
          const val = w.field === '__name__' ? id : data[w.field];
          if (w.op === '==' && val !== w.value) return false;
          if (w.op === '>=' && (val == null || String(val) < String(w.value))) return false;
          if (w.op === '<=' && (val == null || String(val) > String(w.value))) return false;
          if (w.op === 'array-contains' && (!Array.isArray(val) || !val.includes(w.value))) return false;
          if (
            w.op === 'array-contains-any' &&
            (!Array.isArray(val) || !Array.isArray(w.value) || !w.value.some((t: any) => val.includes(t)))
          ) {
            return false;
          }
        }
        return true;
      });

      if (orders.length > 0) {
        rows.sort((a, b) => {
          for (const o of orders) {
            const av = o.field === '__name__' ? a.id : a.data[o.field];
            const bv = o.field === '__name__' ? b.id : b.data[o.field];
            const sign = o.direction === 'desc' ? -1 : 1;
            if (av === bv) continue;
            if (av == null) return -1 * sign;
            if (bv == null) return 1 * sign;
            if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * sign;
            const cmp = String(av).localeCompare(String(bv)) * sign;
            if (cmp !== 0) return cmp;
          }
          return 0;
        });
      }

      if (startAfterC?.cursor) {
        const idx = rows.findIndex((r) => r.id === startAfterC.cursor.id);
        if (idx >= 0) rows = rows.slice(idx + 1);
      }
      if (limitC) rows = rows.slice(0, limitC.value);

      return {
        docs: rows.map((r) => ({
          id: r.id,
          exists: () => true,
          data: () => clone(r.data),
        })),
      };
    },
  };

  const makeSourceAdapter = (): BackfillComplexUsersSourceAdapter => ({
    async paginateClients({ complexId, onBatch }) {
      const rows = getCol('users').filter((u) => String(u.data.complexId || '').trim() === complexId);
      if (rows.length > 0) await onBatch(rows);
      return rows.length;
    },
    async paginateBookings({ complexId, onBatch }) {
      const rows = getCol('bookings').filter((b) => String(b.data.complexId || '').trim() === complexId);
      if (rows.length > 0) await onBatch(rows);
      return rows.length;
    },
    async listExistingProjectionDocs(colName, complexId) {
      return getCol(colName).filter((d) => String(d.data.complexId || '').trim() === complexId);
    },
  });

  const makeBootstrapAdapter = (): UsersBootstrapAdapter => ({
    async readMarker(complexId) {
      const m = store.get(`${USERS_STATS_BUCKETS_COLLECTION}/${buildBackfillMarkerDocId(complexId)}`);
      if (!m) {
        const legacyV4 = store.get(`${USERS_STATS_BUCKETS_COLLECTION}/${buildBackfillMarkerDocId(complexId).replace('__backfill_v5', '__backfill_v4')}`);
        if (!legacyV4) return { exists: false, projectionVersion: 0 };
        return {
          exists: true,
          projectionVersion: Number(legacyV4.projectionVersion || 4),
          status: legacyV4.status,
          needsReconcile: Boolean(legacyV4.needsReconcile),
        };
      }
      return {
        exists: true,
        projectionVersion: Number(m.projectionVersion || 0),
        status: m.status,
        needsReconcile: Boolean(m.needsReconcile),
      };
    },
    async writeMarker(complexId, payload) {
      const id = buildBackfillMarkerDocId(complexId);
      const prev = store.get(`${USERS_STATS_BUCKETS_COLLECTION}/${id}`) || {};
      store.set(`${USERS_STATS_BUCKETS_COLLECTION}/${id}`, clone({ ...prev, ...payload, id }));
    },
    sourceAdapter: makeSourceAdapter(),
    writeAdapter,
  });

  return {
    store,
    userPointReads,
    unauthorizedUserReads,
    blockedExternalUserIds,
    writeAdapter,
    queryAdapter,
    makeSourceAdapter,
    makeBootstrapAdapter,
    seed: (colName: string, docId: string, data: Record<string, any>) => {
      store.set(`${colName}/${docId}`, clone({ ...data, id: docId }));
    },
    getDoc: (colName: string, docId: string) => store.get(`${colName}/${docId}`) || null,
    listCol: getCol,
  };
}

beforeEach(() => {
  resetSharedDataStoresForTests();
  resetUsersModuleStateForTests();
});

test('V5 — 1 a 4: Elegibilidad de derived (Jogo teléfono, ERP canónico, email válido) y exclusión de solo-nombre/placeholders', async () => {
  const env = createV5MemoryEnv();
  const now = new Date('2026-11-20T15:00:00Z');
  const tz = { timeZone: 'America/Argentina/Buenos_Aires' };
  const complexId = 'comp_v5_elig';
  env.blockedExternalUserIds.add('ext_jogo_user');
  env.blockedExternalUserIds.add('ext_erp_user');

  // 1) Reserva creada desde Jogo sin ficha local en /users, con teléfono válido
  await syncBookingProjectionAndStats({
    complexId,
    bookingId: 'bk_1_jogo_phone',
    afterBooking: {
      complexId,
      date: '2026-11-18',
      startTime: '19:00',
      status: 'confirmado',
      createdSource: 'jogo',
      userId: 'ext_jogo_user',
      userName: 'Matías Jogo',
      userPhone: '+54 9 11 5511-2233',
    },
    adapter: env.writeAdapter,
    temporalContext: tz,
    now,
  });

  // 2) Reserva de ERP con canonicalId / canonicalUserId / personId / erpUserId sin ficha local en /users
  await syncBookingProjectionAndStats({
    complexId,
    bookingId: 'bk_2_erp_canon',
    afterBooking: {
      complexId,
      date: '2026-11-19',
      startTime: '20:00',
      status: 'confirmado',
      createdSource: 'erp',
      userId: 'ext_erp_user',
      erpUserId: 'erp_person_900',
      userName: 'Lucía ERP',
    },
    adapter: env.writeAdapter,
    temporalContext: tz,
    now,
  });

  // 3) Reserva con solo email válido sin ficha local en /users + 4) Participante solo nombre y placeholders
  await syncBookingProjectionAndStats({
    complexId,
    bookingId: 'bk_3_email_and_weak',
    afterBooking: {
      complexId,
      date: '2026-11-20',
      startTime: '21:00',
      status: 'jugado',
      userName: 'Camila Mail',
      userEmail: 'camila@padel.com',
      players: [
        { name: 'Pedro' }, // solo nombre => excluido
        { name: 'Jugador 1' }, // placeholder genérico => excluido
        { userId: 'nn', name: 'Invitado' }, // placeholder => excluido
        { userId: '0', name: 'NN' }, // token inválido => excluido
        { userId: 'undefined', name: 'Cliente' }, // token inválido => excluido
      ],
    },
    adapter: env.writeAdapter,
    temporalContext: tz,
    now,
  });

  // Cero lecturas especulativas en /users/{externalId}
  assert.deepEqual(env.unauthorizedUserReads, []);

  // Todos los válidos tienen kind='derived' y clientId=null
  const dirs = env.listCol(USERS_DIRECTORY_COLLECTION);
  const juegoDoc = dirs.find((d) => d.data.normalizedPhone === '1155112233')?.data;
  const erpDoc = dirs.find((d) => d.data.canonicalId === 'erp_person_900')?.data;
  const emailDoc = dirs.find((d) => d.data.email === 'camila@padel.com')?.data;
  const nameOnlyDoc = dirs.find((d) => d.data.name === 'Pedro')?.data;

  assert.equal(juegoDoc?.kind, 'derived');
  assert.equal(juegoDoc?.clientId, null);
  assert.equal(juegoDoc?.membershipEligible, true);

  assert.equal(erpDoc?.kind, 'derived');
  assert.equal(erpDoc?.clientId, null);
  assert.equal(erpDoc?.membershipEligible, true);

  assert.equal(emailDoc?.kind, 'derived');
  assert.equal(emailDoc?.clientId, null);
  assert.equal(emailDoc?.membershipEligible, true);

  assert.equal(nameOnlyDoc?.membershipEligible, false);
  assert.equal(isDirectoryDocEligibleForUsersKpi(nameOnlyDoc, complexId), false);
  assert.equal(isDirectoryDocEligibleForUsersKpi({ kind: 'derived', name: 'Jugador 1', identityKey: 'name:jugador 1' }, complexId), false);
  assert.equal(isDirectoryDocEligibleForUsersKpi({ kind: 'derived', erpUserId: 'erp_1', complexId }, complexId), true);
  assert.equal(isDirectoryDocEligibleForUsersKpi({ kind: 'derived', personId: 'per_1', complexId }, complexId), true);
  assert.equal(isDirectoryDocEligibleForUsersKpi({ kind: 'derived', canonicalUserId: 'cu_1', complexId }, complexId), true);

  const kpis = await fetchUsersPeriodKpis({
    complexId,
    period: 'this_month',
    now,
    temporalContext: tz,
    adapter: createStatsReadAdapterFromQueryAdapter(env.queryAdapter),
  });
  // Exactamente 3 usuarios elegibles (Matías Jogo, Lucía ERP, Camila Mail); excluye Pedro y placeholders
  assert.equal(kpis.snapshot.cards.find((c) => c.key === 'usuarios')?.value, 3);
  assert.equal(kpis.snapshot.cards.find((c) => c.key === 'usuarios')?.periodAdditions, 3);
});

test('V5 — 5 a 8: Registrado con 0 reservas cuenta, ocultos/inactivos (registered y derived) y otros complejos se excluyen', async () => {
  const env = createV5MemoryEnv();
  const now = new Date('2026-11-20T15:00:00Z');
  const tz = { timeZone: 'America/Argentina/Buenos_Aires' };
  const complexId = 'comp_a';

  // 5) Registrado válido con 0 reservas
  env.seed('users', 'u_reg_zero', {
    complexId,
    name: 'Sofía Sin Reservas',
    phone: '1155000001',
    status: 'activo',
    acquisitionDate: '2026-11-10',
  });
  // 6) Registrados ocultos/inactivos
  env.seed('users', 'u_hidden_flag', {
    complexId,
    name: 'Oculto Flag',
    phone: '1155000002',
    hidden: true,
    acquisitionDate: '2026-11-10',
  });
  env.seed('users', 'u_inactive', {
    complexId,
    name: 'Inactivo',
    phone: '1155000003',
    status: 'inactivo',
    acquisitionDate: '2026-11-10',
  });
  env.seed('users', 'u_hidden_complex', {
    complexId,
    name: 'Oculto Complex',
    phone: '1155000004',
    hiddenForComplexIds: [complexId],
    acquisitionDate: '2026-11-10',
  });
  env.seed('users', 'u_deleted_legacy', {
    complexId,
    name: 'Deleted Complex',
    phone: '1155000005',
    deletedByComplexIds: [complexId],
    acquisitionDate: '2026-11-10',
  });
  // 8) Usuario de otro complejo
  env.seed('users', 'u_other_complex', {
    complexId: 'comp_other',
    name: 'De Otra Sede',
    phone: '1155000006',
    status: 'activo',
    acquisitionDate: '2026-11-10',
  });
  env.seed('bookings', 'bk_other', {
    complexId: 'comp_other',
    date: '2026-11-12',
    startTime: '18:00',
    status: 'jugado',
    userName: 'Derivado Otra Sede',
    userPhone: '1155000007',
  });

  // Derivado visible vs derivado oculto
  await backfillComplexUsersDirectoryAndAggregates({
    complexId,
    sourceAdapter: env.makeSourceAdapter(),
    writeAdapter: env.writeAdapter,
    temporalContext: tz,
    now,
  });

  const kpiBefore = await fetchUsersPeriodKpis({
    complexId,
    period: 'total',
    now,
    temporalContext: tz,
    adapter: createStatsReadAdapterFromQueryAdapter(env.queryAdapter),
  });
  assert.equal(kpiBefore.snapshot.cards.find((c) => c.key === 'usuarios')?.value, 1);
  assert.equal(kpiBefore.snapshot.cards.find((c) => c.key === 'activos')?.value, 0);
  assert.equal(kpiBefore.snapshot.cards.find((c) => c.key === 'organizadores')?.value, 0);

  // 7) Derivado marcado hidden o status=inactivo no debe contar en KPI
  assert.equal(
    isDirectoryDocEligibleForUsersKpi(
      { complexId, kind: 'derived', normalizedPhone: '1155998877', hidden: true, status: 'activo' },
      complexId
    ),
    false
  );
  assert.equal(
    isDirectoryDocEligibleForUsersKpi(
      { complexId, kind: 'derived', normalizedPhone: '1155998877', hidden: false, status: 'inactivo' },
      complexId
    ),
    false
  );
  assert.equal(
    isDirectoryDocEligibleForUsersKpi(
      { complexId: 'comp_other', kind: 'derived', normalizedPhone: '1155998877', hidden: false, status: 'activo' },
      complexId
    ),
    false
  );
});

test('V5 — 9 y 10: Deduplicación derived -> registered (teléfono/canónico/email) y múltiples reservas del mismo derived', async () => {
  const env = createV5MemoryEnv();
  const now = new Date('2026-11-20T15:00:00Z');
  const tz = { timeZone: 'America/Argentina/Buenos_Aires' };
  const complexId = 'comp_dedup';

  // 10) Mismo derived organiza una reserva y acompaña otra => cuenta como 1
  await syncBookingProjectionAndStats({
    complexId,
    bookingId: 'bk_org',
    afterBooking: {
      complexId,
      date: '2026-11-12',
      startTime: '18:00',
      status: 'jugado',
      createdSource: 'jogo',
      userId: 'ext_1',
      userName: 'Martín',
      userPhone: '1144445555',
    },
    adapter: env.writeAdapter,
    temporalContext: tz,
    now,
  });
  await syncBookingProjectionAndStats({
    complexId,
    bookingId: 'bk_guest',
    afterBooking: {
      complexId,
      date: '2026-11-15',
      startTime: '19:00',
      status: 'confirmado',
      userName: 'Anfitrión',
      userPhone: '1122223333',
      players: [{ name: 'Martín', phone: '+54 9 11 4444-5555' }],
    },
    adapter: env.writeAdapter,
    temporalContext: tz,
    now,
  });

  // 9) Promoción de Martín (derived -> registered con mismo teléfono) no duplica Usuarios (sigue en 2: Martín + Anfitrión)
  const martinClient = {
    id: 'cli_martin',
    complexId,
    name: 'Martín Local',
    phone: '1144445555',
    acquisitionDate: '2026-11-20',
  };
  env.seed('users', 'cli_martin', martinClient);
  await syncClientProjectionAndStats({
    complexId,
    client: martinClient,
    adapter: env.writeAdapter,
    temporalContext: tz,
    now,
  });

  // Vinculación adicional por email sin ficha previa (derived por email -> registered por email)
  await syncBookingProjectionAndStats({
    complexId,
    bookingId: 'bk_email_only',
    afterBooking: {
      complexId,
      date: '2026-11-16',
      startTime: '20:00',
      status: 'confirmado',
      userName: 'Anfitrión',
      userPhone: '1122223333',
      players: [{ name: 'Elena', email: 'elena@club.com' }],
    },
    adapter: env.writeAdapter,
    temporalContext: tz,
    now,
  });
  const elenaClient = {
    id: 'cli_elena',
    complexId,
    name: 'Elena Local',
    phone: '1166667777',
    email: 'elena@club.com',
    acquisitionDate: '2026-11-20',
  };
  env.seed('users', 'cli_elena', elenaClient);
  await syncClientProjectionAndStats({
    complexId,
    client: elenaClient,
    adapter: env.writeAdapter,
    temporalContext: tz,
    now,
  });

  const dirs = env.listCol(USERS_DIRECTORY_COLLECTION);
  assert.equal(dirs.filter((d) => d.data.normalizedPhone === '1144445555').length, 1);
  assert.equal(dirs.filter((d) => d.data.email === 'elena@club.com').length, 1);
  assert.equal(dirs.find((d) => d.data.normalizedPhone === '1144445555')?.data.kind, 'registered');
  assert.equal(dirs.find((d) => d.data.email === 'elena@club.com')?.data.kind, 'registered');

  const kpi = await fetchUsersPeriodKpis({
    complexId,
    period: 'total',
    now,
    temporalContext: tz,
    adapter: createStatsReadAdapterFromQueryAdapter(env.queryAdapter),
  });
  // Martín + Anfitrión + Elena => exactamente 3 (cero duplicaciones)
  assert.equal(kpi.snapshot.cards.find((c) => c.key === 'usuarios')?.value, 3);
});

test('V5 — 11: Colisión ambigua (mismo email compartido con teléfonos/identidades distintas) NO fusiona arbitrariamente', async () => {
  const env = createV5MemoryEnv();
  const now = new Date('2026-11-20T15:00:00Z');
  const tz = { timeZone: 'America/Argentina/Buenos_Aires' };
  const complexId = 'comp_collision';

  env.seed('users', 'cli_ana', {
    complexId,
    name: 'Ana Familia',
    phone: '1155001111',
    email: 'familia@mail.com',
    acquisitionDate: '2026-11-01',
  });
  env.seed('users', 'cli_luis', {
    complexId,
    name: 'Luis Familia',
    phone: '1155002222',
    email: 'familia@mail.com',
    acquisitionDate: '2026-11-02',
  });
  env.seed('bookings', 'bk_shared_email', {
    complexId,
    date: '2026-11-18',
    startTime: '19:00',
    status: 'confirmado',
    userName: 'Hijo Familia',
    userEmail: 'familia@mail.com', // sin teléfono propio y email compartido por 2 personas
  });

  await backfillComplexUsersDirectoryAndAggregates({
    complexId,
    sourceAdapter: env.makeSourceAdapter(),
    writeAdapter: env.writeAdapter,
    temporalContext: tz,
    now,
  });

  const dirs = env.listCol(USERS_DIRECTORY_COLLECTION);
  const anaDoc = dirs.find((d) => d.data.clientId === 'cli_ana')?.data;
  const luisDoc = dirs.find((d) => d.data.clientId === 'cli_luis')?.data;
  assert.ok(anaDoc && luisDoc, 'Ana y Luis deben mantenerse como identidades separadas');
  assert.equal(anaDoc?.normalizedPhone, '1155001111');
  assert.equal(luisDoc?.normalizedPhone, '1155002222');
  // Ninguna de las dos fichas registradas debe absorber la reserva ambigua por email compartido
  assert.equal(anaDoc?.reservasCount, 0);
  assert.equal(luisDoc?.reservasCount, 0);
});

test('V5 — 12: Procedencia real separada de kind (Jogo, complejo, neutro sin fallback falso a Jogo)', async () => {
  const env = createV5MemoryEnv();
  const now = new Date('2026-11-20T15:00:00Z');
  const tz = { timeZone: 'America/Argentina/Buenos_Aires' };
  const complexId = 'comp_prov';

  await syncBookingProjectionAndStats({
    complexId,
    bookingId: 'bk_jogo',
    afterBooking: {
      complexId,
      date: '2026-11-18',
      startTime: '18:00',
      status: 'confirmado',
      createdSource: 'jogo',
      userName: 'Desde Jogo',
      userPhone: '1155100001',
    },
    adapter: env.writeAdapter,
    temporalContext: tz,
    now,
  });

  await syncBookingProjectionAndStats({
    complexId,
    bookingId: 'bk_complejo',
    afterBooking: {
      complexId,
      date: '2026-11-18',
      startTime: '19:00',
      status: 'confirmado',
      createdSource: 'complejo',
      userName: 'Desde Complejo',
      userPhone: '1155100002',
    },
    adapter: env.writeAdapter,
    temporalContext: tz,
    now,
  });

  await syncBookingProjectionAndStats({
    complexId,
    bookingId: 'bk_unknown',
    afterBooking: {
      complexId,
      date: '2026-11-18',
      startTime: '20:00',
      status: 'confirmado',
      userName: 'Sin Origen',
      userPhone: '1155100003',
    },
    adapter: env.writeAdapter,
    temporalContext: tz,
    now,
  });

  const page = await fetchUsersDirectoryPage({
    complexId,
    now,
    temporalContext: tz,
    adapter: env.queryAdapter,
  });

  const itemJogo = page.items.find((i) => i.normalizedPhone === '1155100001')!;
  const itemComplejo = page.items.find((i) => i.normalizedPhone === '1155100002')!;
  const itemUnknown = page.items.find((i) => i.normalizedPhone === '1155100003')!;

  assert.equal(itemJogo.rawDoc.provenanceSource, 'jogo');
  assert.equal(itemJogo.userForModal.acquisitionChannel, 'Jogo');

  assert.equal(itemComplejo.rawDoc.provenanceSource, 'complejo');
  assert.equal(itemComplejo.userForModal.acquisitionChannel, '');
  assert.notEqual(itemComplejo.userForModal.acquisitionChannel, 'Jogo');

  assert.equal(itemUnknown.rawDoc.provenanceSource, 'unknown');
  assert.equal(itemUnknown.userForModal.acquisitionChannel, '');
  assert.notEqual(itemUnknown.userForModal.acquisitionChannel, 'Jogo');

  // Direct domain check on legacy doc without acquisitionChannel
  const hydrated = hydrateDirectoryDocDynamicFields(
    { ...itemUnknown.rawDoc, acquisitionChannel: '' },
    now,
    tz
  );
  assert.equal(hydrated.userForModal.acquisitionChannel, '');
});

test('V5 — 13, 14 y 15: Backfill v4->v5 detecta versión, incluye derivados elegibles, tolera fallo de marker, es idempotente y mantiene Activos/Organizadores', async () => {
  const env = createV5MemoryEnv();
  const now = new Date('2026-11-20T15:00:00Z');
  const tz = { timeZone: 'America/Argentina/Buenos_Aires' };
  const complexId = 'comp_bf_v5';

  env.seed('users', 'cli_1', {
    complexId,
    name: 'Local Uno',
    phone: '1144000001',
    acquisitionDate: '2026-11-05',
  });
  env.seed('bookings', 'bk_v5_1', {
    complexId,
    date: '2026-11-18',
    startTime: '19:00',
    status: 'jugado',
    createdSource: 'jogo',
    userId: 'ext_jogo_host',
    userName: 'Externo Jogo',
    userPhone: '1144000002',
    players: [
      { name: 'Invitado Sin Juego', phone: '1144000003' },
      { name: 'Jugador 2' }, // placeholder excluido
    ],
  });
  // Marcador v4 antiguo
  env.seed(USERS_STATS_BUCKETS_COLLECTION, `${buildBackfillMarkerDocId(complexId).replace('__backfill_v5', '__backfill_v4')}`, {
    complexId,
    projectionVersion: 4,
    status: 'completed',
    needsReconcile: false,
  });

  // Simular fallo transitorio en primer bootstrap => marker queda failed/needsReconcile y luego recupera
  const baseBoot = env.makeBootstrapAdapter();
  let failOnce = true;
  const flakyBootstrap: UsersBootstrapAdapter = {
    ...baseBoot,
    sourceAdapter: {
      ...baseBoot.sourceAdapter,
      async paginateBookings(p) {
        if (failOnce) {
          failOnce = false;
          throw new Error('transient_network_error');
        }
        return baseBoot.sourceAdapter.paginateBookings(p);
      },
    },
  };

  await assert.rejects(
    () =>
      ensureComplexUsersProjectionReady({
        complexId,
        now,
        temporalContext: tz,
        bootstrapAdapter: flakyBootstrap,
      }),
    /transient_network_error/
  );
  const failedMarker = env.getDoc(USERS_STATS_BUCKETS_COLLECTION, buildBackfillMarkerDocId(complexId));
  assert.equal(failedMarker?.status, 'failed');
  assert.equal(failedMarker?.needsReconcile, true);

  resetUsersModuleStateForTests();
  const resBoot = await ensureComplexUsersProjectionReady({
    complexId,
    now,
    temporalContext: tz,
    bootstrapAdapter: baseBoot,
  });
  assert.equal(resBoot.backfilled, true);
  const completedMarker = env.getDoc(USERS_STATS_BUCKETS_COLLECTION, buildBackfillMarkerDocId(complexId));
  assert.equal(completedMarker?.projectionVersion, USERS_PROJECTION_VERSION);
  assert.equal(completedMarker?.status, 'completed');
  assert.equal(completedMarker?.needsReconcile, false);

  // Idempotencia: segunda corrida explícita de backfill produce exactamente los mismos conteos
  await backfillComplexUsersDirectoryAndAggregates({
    complexId,
    sourceAdapter: env.makeSourceAdapter(),
    writeAdapter: env.writeAdapter,
    temporalContext: tz,
    now,
  });

  const kpis = await fetchUsersPeriodKpis({
    complexId,
    period: 'this_month',
    now,
    temporalContext: tz,
    adapter: createStatsReadAdapterFromQueryAdapter(env.queryAdapter),
  });
  // Usuarios: cli_1 + Externo Jogo + Invitado Sin Juego => 3 (excluye Jugador 2)
  assert.equal(kpis.snapshot.cards.find((c) => c.key === 'usuarios')?.value, 3);
  // Activos: jugaron Externo Jogo + Invitado Sin Juego => 2 (cli_1 no jugó)
  assert.equal(kpis.snapshot.cards.find((c) => c.key === 'activos')?.value, 2);
  // Organizadores: solo Externo Jogo => 1
  assert.equal(kpis.snapshot.cards.find((c) => c.key === 'organizadores')?.value, 1);

  const extDoc = env.listCol(USERS_DIRECTORY_COLLECTION).find((d) => d.data.normalizedPhone === '1144000002')?.data;
  assert.equal(extDoc?.kind, 'derived');
  assert.equal(extDoc?.clientId, null);
});

test('V5 — 16 y 17: Eliminación de reserva derived decrementa KPI y promoción preserva fecha histórica más antigua (y legacy sin fecha en __total__all)', async () => {
  const env = createV5MemoryEnv();
  const now = new Date('2026-11-20T15:00:00Z');
  const tz = { timeZone: 'America/Argentina/Buenos_Aires' };
  const complexId = 'comp_hist';

  // 16) Creación y eliminación de reserva única de un derived
  const bkTemp = {
    complexId,
    date: '2026-11-18',
    startTime: '18:00',
    status: 'confirmado',
    userName: 'Temporal Borrable',
    userPhone: '1177770001',
  };
  await syncBookingProjectionAndStats({
    complexId,
    bookingId: 'bk_temp',
    afterBooking: bkTemp,
    adapter: env.writeAdapter,
    temporalContext: tz,
    now,
  });
  assert.equal(
    env.getDoc(USERS_STATS_BUCKETS_COLLECTION, buildStatsBucketDocId(complexId, 'total', USERS_TOTAL_PERIOD_KEY))?.newUsersCount,
    1
  );

  await syncBookingProjectionAndStats({
    complexId,
    bookingId: 'bk_temp',
    beforeBooking: bkTemp,
    afterBooking: null,
    adapter: env.writeAdapter,
    temporalContext: tz,
    now,
  });
  assert.equal(
    env.getDoc(USERS_STATS_BUCKETS_COLLECTION, buildStatsBucketDocId(complexId, 'total', USERS_TOTAL_PERIOD_KEY))?.newUsersCount,
    0
  );
  assert.equal(
    env.getDoc(USERS_STATS_BUCKETS_COLLECTION, buildStatsBucketDocId(complexId, 'month', '2026-11'))?.newUsersCount,
    0
  );

  // 17A) Reserva histórica de octubre para usuario derived, luego promovido a /users en noviembre sin perder octubre
  await syncBookingProjectionAndStats({
    complexId,
    bookingId: 'bk_oct_hist',
    afterBooking: {
      complexId,
      date: '2026-10-05',
      startTime: '20:00',
      status: 'jugado',
      createdSource: 'jogo',
      userName: 'Histórico Octubre',
      userPhone: '1177770002',
    },
    adapter: env.writeAdapter,
    temporalContext: tz,
    now,
  });

  const promotedClient = {
    id: 'cli_oct_hist',
    complexId,
    name: 'Histórico Octubre Local',
    phone: '1177770002',
    acquisitionDate: '2026-11-20', // fecha de promoción posterior
  };
  env.seed('users', 'cli_oct_hist', promotedClient);
  await syncClientProjectionAndStats({
    complexId,
    client: promotedClient,
    adapter: env.writeAdapter,
    temporalContext: tz,
    now,
  });

  const promotedDir = env
    .listCol(USERS_DIRECTORY_COLLECTION)
    .find((d) => d.data.clientId === 'cli_oct_hist')?.data;
  assert.equal(promotedDir?.statsRegYmd, '2026-10-05');
  assert.equal(promotedDir?.acquisitionDate, '2026-10-05');
  assert.equal(
    env.getDoc(USERS_STATS_BUCKETS_COLLECTION, buildStatsBucketDocId(complexId, 'total', USERS_TOTAL_PERIOD_KEY))?.newUsersCount,
    1
  );
  assert.equal(
    env.getDoc(USERS_STATS_BUCKETS_COLLECTION, buildStatsBucketDocId(complexId, 'month', '2026-10'))?.newUsersCount,
    1
  );
  assert.equal(
    Number(env.getDoc(USERS_STATS_BUCKETS_COLLECTION, buildStatsBucketDocId(complexId, 'month', '2026-11'))?.newUsersCount || 0),
    0
  );

  // 17B) Derivado histórico SIN fecha válida cuenta en __total__all sin inventar fecha
  await syncBookingProjectionAndStats({
    complexId,
    bookingId: 'bk_nodate_derived',
    afterBooking: {
      complexId,
      date: '',
      status: 'confirmado',
      userName: 'Histórico Sin Fecha',
      userPhone: '1177770003',
    },
    adapter: env.writeAdapter,
    temporalContext: tz,
    now,
  });
  const noDateDoc = env
    .listCol(USERS_DIRECTORY_COLLECTION)
    .find((d) => d.data.normalizedPhone === '1177770003')?.data;
  assert.equal(noDateDoc?.statsRegActive, true);
  assert.equal(noDateDoc?.statsRegYmd, null);
  assert.equal(
    env.getDoc(USERS_STATS_BUCKETS_COLLECTION, buildStatsBucketDocId(complexId, 'total', USERS_TOTAL_PERIOD_KEY))?.newUsersCount,
    2
  );
  assert.equal(
    Number(env.getDoc(USERS_STATS_BUCKETS_COLLECTION, buildStatsBucketDocId(complexId, 'month', '2026-11'))?.newUsersCount || 0),
    0
  );
});
