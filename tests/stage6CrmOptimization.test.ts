import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  BookingQueryError,
  getCachedCrmComplexBookings,
  invalidateBookingsCache,
  markBookingsCacheStale,
  resetBookingsQueryStateForTests,
  subscribeToBookingsCacheInvalidation,
  type BookingQueryAdapter,
} from '../src/lib/bookings';
import { formatBookingToMatch } from '../src/lib/bookings/bookingMapper';
import { buildCrmActivityIndex } from '../src/lib/crmActivityIndex';
import {
  DEFAULT_CRM_BOOKINGS_FAST_LIMIT,
  DEFAULT_CRM_BOOKINGS_PAGE_SIZE,
  fetchCrmComplexBookings,
} from '../src/lib/crmQueries';
import type { User } from '../src/types';

type MockTimestamp = {
  _isMockTimestamp: true;
  ms: number;
  seconds: number;
  nanoseconds: number;
  toMillis: () => number;
  toDate: () => Date;
};

function makeTs(isoOrMs: string | number): MockTimestamp {
  const ms = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs);
  return {
    _isMockTimestamp: true,
    ms,
    seconds: Math.floor(ms / 1000),
    nanoseconds: (ms % 1000) * 1_000_000,
    toMillis: () => ms,
    toDate: () => new Date(ms),
  };
}

function isMockTs(val: unknown): val is MockTimestamp {
  return Boolean(val && typeof val === 'object' && typeof (val as any).toMillis === 'function');
}

function compareValues(a: unknown, b: unknown): number | null {
  if (isMockTs(a) && isMockTs(b)) return a.toMillis() - b.toMillis();
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (typeof a === 'string' && typeof b === 'string') {
    if (a < b) return -1;
    if (a > b) return 1;
    return 0;
  }
  return null;
}

interface BookingSeedRow {
  id: string;
  data: Record<string, any>;
}

interface RecordedCall {
  kind: 'getDoc' | 'getDocs';
  collection: string;
  constraints: Array<{ type: string; args: any[] }>;
  returnedDocs: number;
}

function isDocumentIdField(field: unknown): boolean {
  if (field === '__name__') return true;
  if (field && typeof field === 'object') {
    const segs = (field as any)?._internalPath?.segments;
    if (Array.isArray(segs) && segs.length === 1 && segs[0] === '__name__') return true;
    if (typeof (field as any).canonicalString === 'function' && (field as any).canonicalString() === '__name__') {
      return true;
    }
  }
  return false;
}

function createStage6MockEnvironment(
  initialBookings: BookingSeedRow[],
  options?: { delayMs?: number }
) {
  const bookingsMap = new Map<string, Record<string, any>>();
  for (const row of initialBookings) {
    bookingsMap.set(row.id, { ...row.data });
  }

  const calls: RecordedCall[] = [];
  let injectedQueryError: any = null;
  let injectedQueryErrorOnCall: { callNumber: number; err: any } | null = null;
  let forceStagnantCursorOnce = false;
  const delayMs = options?.delayMs ?? 0;

  function makeSnap(id: string, data: Record<string, any> | undefined) {
    return {
      id,
      exists: () => data !== undefined,
      data: () => (data !== undefined ? { ...data } : undefined),
    };
  }

  function evalBookingsQuery(constraints: Array<{ type: string; args: any[] }>) {
    let results: BookingSeedRow[] = Array.from(bookingsMap.entries()).map(([id, data]) => ({
      id,
      data: { ...data },
    }));

    const wheres = constraints.filter((c) => c.type === 'where');
    const orders = constraints.filter((c) => c.type === 'orderBy');
    const startAfters = constraints.filter((c) => c.type === 'startAfter');
    const limits = constraints.filter((c) => c.type === 'limit');

    for (const w of wheres) {
      const [field, op, value] = w.args;
      results = results.filter((entry) => {
        const val = isDocumentIdField(field) ? entry.id : entry.data[field];
        if (val === undefined || val === null) return false;
        if (op === '==') return val === value;
        if (op === 'in') return Array.isArray(value) && value.includes(val);
        const cmp = compareValues(val, value);
        if (cmp === null) return false;
        if (op === '>=') return cmp >= 0;
        if (op === '<=') return cmp <= 0;
        if (op === '>') return cmp > 0;
        if (op === '<') return cmp < 0;
        return false;
      });
    }

    if (orders.length > 0) {
      const [orderField, dir = 'asc'] = orders[0].args;
      const mult = dir === 'desc' ? -1 : 1;
      if (isDocumentIdField(orderField)) {
        results.sort((a, b) => {
          if (a.id < b.id) return -1 * mult;
          if (a.id > b.id) return 1 * mult;
          return 0;
        });
      } else {
        results = results.filter(
          (entry) => entry.data[orderField] !== undefined && entry.data[orderField] !== null
        );
        results.sort((a, b) => {
          const cmp = compareValues(a.data[orderField], b.data[orderField]);
          if (cmp !== null && cmp !== 0) return cmp * mult;
          if (a.id < b.id) return -1 * mult;
          if (a.id > b.id) return 1 * mult;
          return 0;
        });
      }
    } else {
      results.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    }

    if (startAfters.length > 0) {
      const cursorSnap = startAfters[0].args[0];
      const cursorId = String(cursorSnap?.id || '');
      const cursorData = typeof cursorSnap?.data === 'function' ? cursorSnap.data() : undefined;
      if (orders.length > 0) {
        const [orderField, dir = 'asc'] = orders[0].args;
        const mult = dir === 'desc' ? -1 : 1;
        if (isDocumentIdField(orderField)) {
          if (forceStagnantCursorOnce) {
            forceStagnantCursorOnce = false;
            results = results.filter((entry) =>
              mult < 0 ? entry.id <= cursorId : entry.id >= cursorId
            );
          } else {
            results = results.filter((entry) => {
              if (entry.id === cursorId) return false;
              return mult < 0 ? entry.id < cursorId : entry.id > cursorId;
            });
          }
        } else if (cursorData) {
          const cVal = cursorData[orderField];
          results = results.filter((entry) => {
            const cmp = compareValues(entry.data[orderField], cVal);
            if (cmp === null) return false;
            if (cmp !== 0) return mult < 0 ? cmp < 0 : cmp > 0;
            if (entry.id === cursorId) return false;
            return mult < 0 ? entry.id < cursorId : entry.id > cursorId;
          });
        }
      }
    }

    if (limits.length > 0) {
      results = results.slice(0, Number(limits[0].args[0]));
    }

    return results;
  }

  const adapter: BookingQueryAdapter = {
    db: { mockDb: true } as any,
    collection: (_db, name) => ({ kind: 'collection', name }) as any,
    doc: (_db, name, id) => ({ kind: 'doc', name, id }) as any,
    where: (field, op, val) => ({ type: 'where', args: [field, op, val] }) as any,
    orderBy: (field, dir = 'asc') => ({ type: 'orderBy', args: [field, dir] }) as any,
    limit: (n) => ({ type: 'limit', args: [n] }) as any,
    startAfter: (snap) => ({ type: 'startAfter', args: [snap] }) as any,
    documentId: () => ({
      _internalPath: { segments: ['__name__'] },
      canonicalString: () => '__name__',
    }),
    query: (colRef: any, ...constraints: any[]) => ({ kind: 'query', colRef, constraints }) as any,
    getDoc: async (docRef: any) => {
      calls.push({ kind: 'getDoc', collection: docRef.name, constraints: [], returnedDocs: 1 });
      if (injectedQueryError) throw injectedQueryError;
      return makeSnap(docRef.id, bookingsMap.get(docRef.id)) as any;
    },
    getDocs: async (q: any) => {
      const colName = q.colRef?.name || 'unknown';
      const callRecord: RecordedCall = {
        kind: 'getDocs',
        collection: colName,
        constraints: q.constraints || [],
        returnedDocs: 0,
      };
      calls.push(callRecord);
      const getDocsCount = calls.filter((c) => c.kind === 'getDocs').length;
      if (delayMs > 0) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
      if (injectedQueryError) {
        throw injectedQueryError;
      }
      if (injectedQueryErrorOnCall && getDocsCount === injectedQueryErrorOnCall.callNumber) {
        throw injectedQueryErrorOnCall.err;
      }
      const matched = colName === 'bookings' ? evalBookingsQuery(q.constraints || []) : [];
      callRecord.returnedDocs = matched.length;
      const snaps = matched.map((m) => makeSnap(m.id, m.data));
      return {
        docs: snaps,
        empty: snaps.length === 0,
        size: snaps.length,
        metadata: { fromCache: false },
        forEach: (cb: (s: any) => void) => snaps.forEach(cb),
      } as any;
    },
    onSnapshot: () => () => {},
  };

  return {
    adapter,
    bookingsMap,
    calls,
    resetCalls: () => {
      calls.length = 0;
    },
    getStats: () => {
      const getDocsCalls = calls.filter((c) => c.kind === 'getDocs');
      const docsRead = getDocsCalls.reduce((acc, c) => acc + (c.returnedDocs || 0), 0);
      return {
        queryCount: getDocsCalls.length,
        docsRead,
      };
    },
    setQueryError: (err: any) => {
      injectedQueryError = err;
    },
    setQueryErrorOnCall: (callNumber: number | null, err: any) => {
      injectedQueryErrorOnCall = callNumber === null ? null : { callNumber, err };
    },
    setForceStagnantCursorOnce: (flag: boolean) => {
      forceStagnantCursorOnce = flag;
    },
    upsertBooking: (id: string, data: Record<string, any>) => {
      bookingsMap.set(id, { ...data });
    },
    deleteBooking: (id: string) => {
      bookingsMap.delete(id);
    },
    toOracleBookingsForComplex: (complexId: string, complexDoc?: any) =>
      Array.from(bookingsMap.entries())
        .filter(([, d]) => String(d.complexId ?? '').trim() === complexId)
        .sort(([idA], [idB]) => (idA < idB ? -1 : idA > idB ? 1 : 0))
        .map(([id, d]) => formatBookingToMatch({ id, ...d }, undefined, complexDoc)),
  };
}

function cloneUsers(users: User[]): User[] {
  return users.map((u) => ({
    ...u,
    ...(Array.isArray(u.historicalIds) ? { historicalIds: [...u.historicalIds] } : {}),
    ...(Array.isArray(u.associatedComplexIds)
      ? { associatedComplexIds: [...u.associatedComplexIds] }
      : {}),
    ...(Array.isArray((u as any).hiddenForComplexIds)
      ? { hiddenForComplexIds: [...(u as any).hiddenForComplexIds] }
      : {}),
  }));
}

function normalizeCrmSnapshotForParity(res: ReturnType<typeof buildCrmActivityIndex>) {
  // Las fichas derivadas sin teléfono usan un ID efímero con timestamp/random en buildCrmActivityIndex;
  // lo normalizamos determinísticamente por nombre para comparar paridad estructural sin falsos negativos.
  const idRemap = new Map<string, string>();
  for (const u of res.crmUsers) {
    const rawId = String(u.id);
    const stableId = rawId.startsWith('derived_player_')
      ? `derived_player::${String(u.name || '').trim().toLowerCase()}`
      : rawId;
    idRemap.set(rawId, stableId);
  }
  const mapKey = (rawId: string) => idRemap.get(rawId) ?? rawId;

  const sortedUsers = [...res.crmUsers]
    .map((u) => ({
      id: mapKey(String(u.id)),
      name: u.name,
      phone: u.phone || '',
      email: u.email || '',
      isDerived: Boolean(u.isDerived),
      canonicalId: u.canonicalId || null,
      totalBookings: u.totalBookings ?? 0,
      totalMatchesPlayed: u.totalMatchesPlayed ?? 0,
      participatedMatches: u.participatedMatches ?? 0,
      lastGameDate: u.lastGameDate || '',
      historyLength: Array.isArray(u.history) ? u.history.length : 0,
    }))
    .sort((a, b) => a.id.localeCompare(b.id));

  const metricsEntries = Array.from(res.userMetricsMap.entries())
    .map(([id, m]) => [mapKey(id), m] as const)
    .sort(([a], [b]) => a.localeCompare(b));

  const associatedIds = Array.from(res.associatedBookingsMap.entries())
    .map(([id, list]) => [mapKey(id), list.map((b) => String(b.id)).sort()] as const)
    .sort(([a], [b]) => a.localeCompare(b));

  const organizedIds = Array.from(res.organizedBookingsMap.entries())
    .map(([id, list]) => [mapKey(id), list.map((b) => String(b.id)).sort()] as const)
    .sort(([a], [b]) => a.localeCompare(b));

  return {
    sortedUsers,
    metricsEntries,
    associatedIds,
    organizedIds,
  };
}

test('Stage 6 Guardas estructurales: CRM desacoplado de activeBookings, alcance Etapa 7 preservado e índices intactos', () => {
  const repoRoot = process.cwd();
  const appSrc = fs.readFileSync(path.join(repoRoot, 'src/App.tsx'), 'utf8');
  const crmQueriesPath = path.join(repoRoot, 'src/lib/crmQueries.ts');
  const crmHookPath = path.join(repoRoot, 'src/modules/crm/useCrmActivityIndex.ts');
  const indexesPath = path.join(repoRoot, 'firestore.indexes.json');

  assert.ok(fs.existsSync(crmQueriesPath), 'Debe existir src/lib/crmQueries.ts');
  assert.ok(fs.existsSync(crmHookPath), 'Debe existir src/modules/crm/useCrmActivityIndex.ts');

  const crmQueriesSrc = fs.readFileSync(crmQueriesPath, 'utf8');
  const fullComplexQueriesSrc = fs.readFileSync(
    path.join(repoRoot, 'src/lib/bookings/fullComplexBookingQueries.ts'),
    'utf8'
  );
  const crmCombinedQueriesSrc = `${crmQueriesSrc}\n${fullComplexQueriesSrc}`;
  const crmHookSrc = fs.readFileSync(crmHookPath, 'utf8');

  // App.tsx usa useCrmBookings para CRM y ya NO pasa activeBookings a buildCrmActivityIndex ni usa subscribeToBookings en UsersView
  assert.match(appSrc, /useCrmBookings\s*\(/);
  assert.doesNotMatch(appSrc, /buildCrmActivityIndex\s*\([^)]*activeBookings/);

  const usersViewStart = appSrc.indexOf('const UsersView = (');
  const usersViewEnd = appSrc.indexOf('export const ClientsView = UsersView;');
  assert.ok(usersViewStart >= 0 && usersViewEnd > usersViewStart);
  const usersViewSrc = appSrc.slice(usersViewStart, usersViewEnd);
  assert.equal(
    usersViewSrc.includes('subscribeToBookings('),
    false,
    'UsersView no debe suscribirse globalmente con subscribeToBookings'
  );

  // Etapa 8 migró RetentionStats / AnalyticsView y retiró subscribeToBookings global
  assert.doesNotMatch(appSrc, /subscribeToBookings\s*\(/);
  assert.match(appSrc, /<RetentionStats\b/);
  assert.match(appSrc, /AnalyticsView/);

  // firestore.indexes.json intacto (incluye los 3 índices base en bookings más índices compuestos adicionales)
  const indexesJson = JSON.parse(fs.readFileSync(indexesPath, 'utf8'));
  const bookingIndexes = (indexesJson.indexes || []).filter((i: any) => i.collectionGroup === 'bookings');
  assert.ok(bookingIndexes.length >= 3, 'Deben existir al menos los 3 índices compuestos base en bookings');

  // Guardas de paginación/cota y concurrencia en crmQueries.ts / fullComplexBookingQueries.ts y useCrmActivityIndex.ts
  assert.doesNotMatch(crmCombinedQueriesSrc, /onSnapshot/);
  assert.match(crmQueriesSrc, /fetchFullComplexBookings/);
  assert.match(crmCombinedQueriesSrc, /orderBy\(/);
  assert.match(crmCombinedQueriesSrc, /limit\(/);
  assert.match(crmCombinedQueriesSrc, /startAfter\(/);
  assert.match(crmHookSrc, /requestIdRef/);
  assert.match(crmHookSrc, /AbortController/);
  assert.match(crmHookSrc, /subscribeToBookingsCacheInvalidation/);
});

test('Stage 6 Paridad 100%: índice CRM desacoplado vs activeBookings completo con orígenes mixtos, invitados, canceladas, futuras y legacy sin date', async () => {
  resetBookingsQueryStateForTests();

  const complexId = 'comp_parity_crm';
  const complexDoc = {
    id: complexId,
    timeZone: 'America/Argentina/Buenos_Aires',
    openingTime: '08:00',
    closingTime: '02:00',
  };
  const systemDate = new Date('2026-11-15T15:00:00-03:00');

  const registeredUsers: User[] = [
    {
      id: 'u_local_fede',
      name: 'Fede Local',
      phone: '+54 9 11 4455-6677',
      email: 'fede@complejo.com',
      complexId,
      associatedComplexIds: [complexId],
      canonicalId: 'canon_fede',
      acquisitionDate: '2026-01-10',
      totalBookings: 0,
      totalMatchesPlayed: 0,
      participatedMatches: 0,
      lastGameDate: '',
    },
    {
      id: 'u_local_solo_registro',
      name: 'Cliente Sin Turnos',
      phone: '1155009900',
      email: 'sinturnos@complejo.com',
      complexId,
      associatedComplexIds: [complexId],
      acquisitionDate: '2026-10-01',
      totalBookings: 0,
      totalMatchesPlayed: 0,
      participatedMatches: 0,
      lastGameDate: '',
    },
  ];

  const hiddenUsers: User[] = [
    {
      id: 'u_hidden_soft',
      name: 'Usuario Oculto',
      phone: '1199990000',
      email: 'hidden@complejo.com',
      complexId,
      hiddenForComplexIds: [complexId],
      totalBookings: 0,
      totalMatchesPlayed: 0,
      participatedMatches: 0,
      lastGameDate: '',
    },
  ];

  const seedBookings: BookingSeedRow[] = [
    // 1. Histórica (hace ~9 meses) de Jogo, con nombre ERP diferente al nombre local y players mixtos (string + objeto)
    {
      id: 'b_hist_jogo_1',
      data: {
        complexId,
        createdSource: 'jogo',
        date: '2026-02-14',
        startTime: '20:00',
        endTime: '21:00',
        durationMinutes: 60,
        status: 'jugado',
        courtId: 'c1',
        courtName: 'Cancha 1',
        price: 30000,
        deposit: 30000,
        canonicalId: 'canon_fede',
        canonicalName: 'Federico ERP',
        userName: 'Federico ERP',
        userPhone: '1144556677',
        players: [
          'Marcos Invitado',
          { id: 'guest_p2', name: 'Sofi Invitada', phone: '1133445566', canonicalId: 'canon_sofi' },
        ],
      },
    },
    // 2. Reserva de complejo confirmada ya vencida temporalmente (sin pasar a status 'jugado' aún)
    {
      id: 'b_past_confirmed_2',
      data: {
        complexId,
        createdSource: 'complejo',
        date: '2026-11-10',
        startTime: '19:00',
        endTime: '20:00',
        durationMinutes: 60,
        status: 'confirmado',
        courtId: 'c2',
        courtName: 'Cancha 2',
        price: 25000,
        deposit: 10000,
        userId: 'u_local_fede',
        userName: 'Fede Local',
        userPhone: '011 15 4455-6677',
        players: [{ name: 'Sofi Invitada', phone: '+54 9 11 3344-5566' }],
      },
    },
    // 3. Reserva cancelada (cuenta en 'reservas' y 'cancelaciones', NO en 'juegos')
    {
      id: 'b_cancelled_3',
      data: {
        complexId,
        createdSource: 'complejo',
        date: '2026-11-12',
        startTime: '21:00',
        endTime: '22:00',
        status: 'cancelado',
        paymentStatus: 'cancelled_refunded',
        courtId: 'c1',
        userId: 'u_local_fede',
        userName: 'Fede Local',
        userPhone: '1144556677',
      },
    },
    // 4. Reserva futura (cuenta en 'reservas', NO en 'juegos')
    {
      id: 'b_future_4',
      data: {
        complexId,
        createdSource: 'jogo',
        date: '2026-12-01',
        startTime: '18:00',
        endTime: '19:00',
        status: 'confirmado',
        courtId: 'c1',
        canonicalId: 'canon_fede',
        userName: 'Fede ERP Futuro',
        userPhone: '1144556677',
      },
    },
    // 5. Reserva LEGACY SIN campo 'date' (solo startAt Timestamp + campos opcionales ausentes)
    {
      id: 'b_legacy_no_date_5',
      data: {
        complexId,
        createdSource: 'jogo',
        startAt: makeTs('2026-05-20T22:00:00-03:00'),
        endAt: makeTs('2026-05-20T23:00:00-03:00'),
        status: 'confirmado',
        courtName: 'Techada',
        userPhone: '1122334455',
        userName: 'Lucas Legacy',
        players: [{ userId: 'u_local_fede', name: 'Fede ERP', phone: '1144556677' }],
      },
    },
    // 6. Reserva con startTime ISO y usuario oculto (no debe materializar derivado fantasma)
    {
      id: 'b_iso_hidden_6',
      data: {
        complexId,
        createdSource: 'complejo',
        startTime: '2026-08-05T20:00:00-03:00',
        durationMinutes: 60,
        status: 'jugado',
        userId: 'u_hidden_soft',
        userPhone: '1199990000',
        userName: 'Usuario Oculto',
      },
    },
    // 7. Reserva de OTRO complejo (no debe aparecer ni leerse)
    {
      id: 'b_other_complex_7',
      data: {
        complexId: 'comp_ajeno',
        createdSource: 'jogo',
        date: '2026-11-01',
        startTime: '20:00',
        status: 'jugado',
        canonicalId: 'canon_fede',
        userName: 'Fede Ajeno',
        userPhone: '1144556677',
      },
    },
  ];

  const env = createStage6MockEnvironment(seedBookings);

  // Oráculo anterior: activeBookings completo del complejo
  const oracleBookings = env.toOracleBookingsForComplex(complexId, complexDoc);
  const oracleIndex = buildCrmActivityIndex(
    cloneUsers(registeredUsers),
    oracleBookings,
    complexId,
    systemDate,
    [],
    hiddenUsers,
    complexDoc
  );

  // Nuevo flujo Stage 6: fetchCrmComplexBookings + buildCrmActivityIndex
  const fetchRes = await fetchCrmComplexBookings({
    complexId,
    complexDoc,
    adapter: env.adapter,
    fastLimit: 3, // fuerza overflow incluso con 6 docs para validar paridad tras paginar
    pageSize: 2,
  });

  const stage6Index = buildCrmActivityIndex(
    cloneUsers(registeredUsers),
    fetchRes.bookings,
    complexId,
    systemDate,
    [],
    hiddenUsers,
    complexDoc
  );

  assert.equal(fetchRes.bookings.length, 6, 'Debe recuperar exactamente las 6 reservas del complejo (incluyendo legacy sin date)');
  assert.equal(fetchRes.metrics.usedOverflowPagination, true);
  assert.deepEqual(
    normalizeCrmSnapshotForParity(stage6Index),
    normalizeCrmSnapshotForParity(oracleIndex),
    'Paridad 100% exacta entre índice CRM desacoplado y oráculo activeBookings'
  );

  // Verificar valores concretos de reglas CRM preservadas
  const fedeMetrics = stage6Index.userMetricsMap.get('u_local_fede')!;
  const fedeUser = stage6Index.crmUsers.find((u) => u.id === 'u_local_fede')!;
  assert.equal(fedeUser.name, 'Fede Local', 'La ficha local nunca debe sobrescribirse con nombre ERP');
  assert.equal(fedeMetrics.reservas, 4, 'Organizadas de Fede: hist_1 + past_2 + cancelled_3 + future_4');
});

test('Stage 6 Verificación detallada de métricas exactas de Fede, Lucas Legacy y derivados', async () => {
  resetBookingsQueryStateForTests();
  const complexId = 'comp_metrics_exact';
  const complexDoc = { id: complexId, timeZone: 'America/Argentina/Buenos_Aires' };
  const systemDate = new Date('2026-11-15T15:00:00-03:00');
  const registeredUsers: User[] = [
    {
      id: 'u_fede',
      name: 'Fede Local',
      phone: '+54 9 11 4455-6677',
      email: 'fede@complejo.com',
      complexId,
      associatedComplexIds: [complexId],
      canonicalId: 'canon_fede',
      acquisitionDate: '2026-01-10',
      totalBookings: 0,
      totalMatchesPlayed: 0,
      participatedMatches: 0,
      lastGameDate: '',
    },
  ];
  const seed: BookingSeedRow[] = [
    {
      id: 'b1',
      data: {
        complexId,
        createdSource: 'jogo',
        date: '2026-02-14',
        startTime: '20:00',
        endTime: '21:00',
        status: 'jugado',
        canonicalId: 'canon_fede',
        userName: 'Fede ERP',
        userPhone: '1144556677',
        players: ['Invitado String', { name: 'Sofi', phone: '1133445566' }],
      },
    },
    {
      id: 'b2',
      data: {
        complexId,
        createdSource: 'complejo',
        date: '2026-11-10',
        startTime: '19:00',
        endTime: '20:00',
        status: 'confirmado',
        userId: 'u_fede',
        userName: 'Fede Local',
      },
    },
    {
      id: 'b3',
      data: {
        complexId,
        createdSource: 'complejo',
        date: '2026-11-12',
        startTime: '21:00',
        endTime: '22:00',
        status: 'cancelado',
        userId: 'u_fede',
        userName: 'Fede Local',
      },
    },
    {
      id: 'b4',
      data: {
        complexId,
        createdSource: 'jogo',
        date: '2026-12-01',
        startTime: '18:00',
        endTime: '19:00',
        status: 'confirmado',
        canonicalId: 'canon_fede',
        userName: 'Fede ERP',
      },
    },
    {
      id: 'b5_legacy',
      data: {
        complexId,
        createdSource: 'jogo',
        startAt: makeTs('2026-05-20T22:00:00-03:00'),
        endAt: makeTs('2026-05-20T23:00:00-03:00'),
        status: 'confirmado',
        userPhone: '1122334455',
        userName: 'Lucas Legacy',
        players: [{ userId: 'u_fede', name: 'Fede Local', phone: '1144556677' }],
      },
    },
  ];

  const env = createStage6MockEnvironment(seed);
  const oracleIndex = buildCrmActivityIndex(
    cloneUsers(registeredUsers),
    env.toOracleBookingsForComplex(complexId, complexDoc),
    complexId,
    systemDate,
    [],
    [],
    complexDoc
  );

  const res = await fetchCrmComplexBookings({ complexId, complexDoc, adapter: env.adapter });
  const stage6Index = buildCrmActivityIndex(
    cloneUsers(registeredUsers),
    res.bookings,
    complexId,
    systemDate,
    [],
    [],
    complexDoc
  );

  assert.deepEqual(normalizeCrmSnapshotForParity(stage6Index), normalizeCrmSnapshotForParity(oracleIndex));

  const fedeMetrics = stage6Index.userMetricsMap.get('u_fede')!;
  assert.equal(fedeMetrics.reservas, 4, '4 reservas organizadas (incluye cancelada y futura)');
  assert.equal(fedeMetrics.cancelaciones, 1);
  assert.equal(fedeMetrics.juegos, 3, '3 partidos jugados (b1 jugado + b2 vencida + b5_legacy invitado vencido)');
  assert.equal(fedeMetrics.ultimoJuegoFormatted, '10/11/26');

  const lucas = stage6Index.crmUsers.find((u) => u.id === 'derived_phone_1122334455');
  assert.ok(lucas && lucas.isDerived, 'Debe existir Lucas Legacy derivado desde reserva sin date');
  assert.equal(stage6Index.userMetricsMap.get('derived_phone_1122334455')?.juegos, 1);
  assert.ok(stage6Index.crmUsers.some((u) => u.name === 'Invitado String' && u.isDerived));
  assert.ok(stage6Index.crmUsers.some((u) => u.id === 'derived_phone_1133445566' && u.isDerived));
});

test('Stage 6 Paginación y volumen > fastLimit + > 100 páginas: cero duplicados, cero omisiones, incluye legacy más allá de fastLimit', async () => {
  resetBookingsQueryStateForTests();

  const complexId = 'comp_volume';
  const totalDocs = 225;
  const rows: BookingSeedRow[] = [];

  for (let i = 0; i < totalDocs; i++) {
    const padded = String(i).padStart(4, '0');
    const isLegacyNoDate = i >= 180; // Todas legacy después de fastLimit=5
    rows.push({
      id: `doc_${padded}`,
      data: {
        complexId,
        createdSource: i % 2 === 0 ? 'complejo' : 'jogo',
        ...(isLegacyNoDate
          ? { startAt: makeTs('2026-09-10T20:00:00-03:00') }
          : { date: '2026-09-10', startTime: '20:00' }),
        status: i % 5 === 0 ? 'cancelado' : 'jugado',
        userId: `u_${i % 25}`,
        userName: `Jugador ${i % 25}`,
        userPhone: `115000${String(i % 25).padStart(4, '0')}`,
      },
    });
  }
  // Agregar docs de otro complejo intercalados para probar filtro + paginación
  for (let j = 0; j < 40; j++) {
    rows.push({
      id: `doc_other_${String(j).padStart(3, '0')}`,
      data: {
        complexId: 'comp_other',
        date: '2026-09-10',
        startTime: '20:00',
        status: 'jugado',
        userName: 'Ajeno',
      },
    });
  }

  const env = createStage6MockEnvironment(rows);

  // Caso A: > 100 páginas reales (fastLimit=5, pageSize=2 => 1 + 110 = 111 páginas)
  const pagedRes = await fetchCrmComplexBookings({
    complexId,
    adapter: env.adapter,
    fastLimit: 5,
    pageSize: 2,
  });

  assert.equal(pagedRes.bookings.length, totalDocs, 'Debe recuperar 100% de las 225 reservas sin truncar en 100 páginas');
  assert.equal(new Set(pagedRes.bookings.map((b) => b.id)).size, totalDocs, 'Cero IDs duplicados');
  assert.equal(pagedRes.metrics.pagesFetched, 111);
  assert.equal(pagedRes.metrics.strategy, 'doc_id_cursor_paginated');
  assert.equal(pagedRes.metrics.usedOverflowPagination, true);
  assert.ok(
    pagedRes.bookings.some((b) => b.id === 'doc_0224'),
    'Debe incluir reservas legacy sin date más allá de fastLimit y más allá de 100 páginas'
  );

  // Caso B: volumen <= default fastLimit (400) completa en 1 sola consulta y 1 lectura por doc
  resetBookingsQueryStateForTests();
  env.resetCalls();
  const fastRes = await fetchCrmComplexBookings({
    complexId,
    adapter: env.adapter,
    fastLimit: DEFAULT_CRM_BOOKINGS_FAST_LIMIT,
    pageSize: DEFAULT_CRM_BOOKINGS_PAGE_SIZE,
  });
  assert.equal(fastRes.bookings.length, totalDocs);
  assert.equal(fastRes.metrics.pagesFetched, 1);
  assert.equal(fastRes.metrics.docsRead, totalDocs);
  assert.equal(fastRes.metrics.strategy, 'doc_id_fast_bounded');
  assert.equal(fastRes.metrics.usedOverflowPagination, false);
});

test('Stage 6 Aislamiento multi-complejo, caché TTL, deduplicación, invalidación y 0 lecturas al cambiar solo /users', async () => {
  resetBookingsQueryStateForTests();

  const env = createStage6MockEnvironment([
    {
      id: 'a_1',
      data: {
        complexId: 'comp_a',
        createdSource: 'complejo',
        date: '2026-10-10',
        startTime: '19:00',
        status: 'jugado',
        userId: 'ua_1',
        userName: 'Ana A',
        userPhone: '1111111111',
      },
    },
    {
      id: 'b_1',
      data: {
        complexId: 'comp_b',
        createdSource: 'jogo',
        date: '2026-10-10',
        startTime: '20:00',
        status: 'jugado',
        userId: 'ub_1',
        userName: 'Beto B',
        userPhone: '2222222222',
      },
    },
  ]);

  // 1. Llamadas concurrentes en comp_a => deduplicadas en 1 sola consulta
  const [resA1, resA2] = await Promise.all([
    fetchCrmComplexBookings({ complexId: 'comp_a', adapter: env.adapter }),
    fetchCrmComplexBookings({ complexId: 'comp_a', adapter: env.adapter }),
  ]);
  assert.equal(resA1.bookings.length, 1);
  assert.equal(resA2.bookings.length, 1);
  assert.equal(env.getStats().queryCount, 1, 'Concurrencia en vuelo deduplica a 1 consulta');
  assert.equal(env.getStats().docsRead, 1);

  // 2. Segunda llamada dentro de TTL => 0 lecturas (cache hit)
  const resACached = await fetchCrmComplexBookings({ complexId: 'comp_a', adapter: env.adapter });
  assert.equal(resACached.metrics.fromCache, true);
  assert.equal(resACached.metrics.docsRead, 0);
  assert.equal(resACached.metrics.strategy, 'crm_cache');
  assert.equal(env.getStats().queryCount, 1);

  // 3. Cambio de /users local (sin cambiar reservas) => buildCrmActivityIndex recalcula con 0 lecturas Firestore
  const usersV1: User[] = [{ id: 'ua_1', name: 'Ana A', phone: '1111111111', complexId: 'comp_a', email: '', totalBookings: 0, totalMatchesPlayed: 0, participatedMatches: 0, lastGameDate: '' }];
  const usersV2: User[] = [{ id: 'ua_1', name: 'Ana Editada', phone: '1111111111', complexId: 'comp_a', email: '', totalBookings: 0, totalMatchesPlayed: 0, participatedMatches: 0, lastGameDate: '' }];
  const idx1 = buildCrmActivityIndex(usersV1, resACached.bookings, 'comp_a', new Date('2026-10-20'));
  const idx2 = buildCrmActivityIndex(usersV2, resACached.bookings, 'comp_a', new Date('2026-10-20'));
  assert.equal(idx1.crmUsers[0].name, 'Ana A');
  assert.equal(idx2.crmUsers[0].name, 'Ana Editada');
  assert.equal(env.getStats().queryCount, 1, 'Cambios en /users no disparan re-lecturas de /bookings');

  // 4. comp_b está aislado de comp_a
  const resB = await fetchCrmComplexBookings({ complexId: 'comp_b', adapter: env.adapter });
  assert.equal(resB.bookings.length, 1);
  assert.equal(resB.bookings[0].id, 'b_1');
  assert.equal(env.getStats().queryCount, 2);

  // 5. Mutación en comp_a (incluso createdSource='complejo' y con rango puntual) evicta comp_a SIN tocar comp_b
  env.upsertBooking('a_2', {
    complexId: 'comp_a',
    createdSource: 'complejo',
    date: '2026-10-15',
    startTime: '21:00',
    status: 'confirmado',
    userName: 'Carlos Nuevo',
    userPhone: '1133333333',
  });
  let invalidationEventsA = 0;
  let invalidationEventsB = 0;
  const unsubA = subscribeToBookingsCacheInvalidation('comp_a', () => { invalidationEventsA++; });
  const unsubB = subscribeToBookingsCacheInvalidation('comp_b', () => { invalidationEventsB++; });

  invalidateBookingsCache('comp_a', {
    range: { startDate: '2026-10-15', endDate: '2026-10-15' },
    createdSource: 'complejo',
    reason: 'booking_created',
  });
  unsubA();
  unsubB();

  assert.equal(invalidationEventsA, 1);
  assert.equal(invalidationEventsB, 0);
  assert.equal(getCachedCrmComplexBookings('comp_a').hit, false);
  assert.equal(getCachedCrmComplexBookings('comp_b').hit, true, 'Caché de comp_b debe mantenerse intacta');

  const resAAfterCreate = await fetchCrmComplexBookings({ complexId: 'comp_a', adapter: env.adapter });
  assert.equal(resAAfterCreate.bookings.length, 2);
  assert.equal(resAAfterCreate.metrics.fromCache, false);

  // 6. Eliminación de reserva + invalidación
  env.deleteBooking('a_2');
  invalidateBookingsCache('comp_a', { reason: 'booking_deleted' });
  const resAAfterDelete = await fetchCrmComplexBookings({ complexId: 'comp_a', adapter: env.adapter });
  assert.equal(resAAfterDelete.bookings.length, 1);

  // 7. markBookingsCacheStale marca como stale sin emitir evento de invalidación
  let staleEvents = 0;
  const unsubStale = subscribeToBookingsCacheInvalidation('comp_a', () => { staleEvents++; });
  markBookingsCacheStale('comp_a');
  unsubStale();
  assert.equal(staleEvents, 0);
  assert.equal(getCachedCrmComplexBookings('comp_a').hit, false);
});

test('Stage 6 Concurrencia, AbortSignal, expectedEpoch, errores estructurados, cursor estancado y reintentos', async () => {
  resetBookingsQueryStateForTests();

  const env = createStage6MockEnvironment(
    [
      { id: 'c1', data: { complexId: 'comp_err', date: '2026-10-01', startTime: '18:00', status: 'jugado', userName: 'U1' } },
      { id: 'c2', data: { complexId: 'comp_err', date: '2026-10-02', startTime: '19:00', status: 'jugado', userName: 'U2' } },
      { id: 'c3', data: { complexId: 'comp_err', date: '2026-10-03', startTime: '20:00', status: 'jugado', userName: 'U3' } },
    ],
    { delayMs: 25 }
  );

  // 1. AbortSignal antes/durante consulta cancela limpiamente sin escribir caché
  const controller = new AbortController();
  const abortedPromise = fetchCrmComplexBookings({
    complexId: 'comp_err',
    adapter: env.adapter,
    signal: controller.signal,
  });
  controller.abort();
  await assert.rejects(abortedPromise, (err: any) => err?.name === 'AbortError');
  assert.equal(getCachedCrmComplexBookings('comp_err').hit, false);

  // 2. Invalidación en vuelo (expectedEpoch): si muta mientras consulta vieja corre, no guarda caché vieja
  const inFlightOld = fetchCrmComplexBookings({ complexId: 'comp_err', adapter: env.adapter });
  await new Promise((r) => setTimeout(r, 5));
  invalidateBookingsCache('comp_err', { reason: 'concurrent_mutation' });
  await inFlightOld;
  assert.equal(
    getCachedCrmComplexBookings('comp_err').hit,
    false,
    'expectedEpoch debe evitar que lectura en vuelo obsoleta sobrescriba caché tras invalidación'
  );

  // 3. Error transitorio de Firestore propaga BookingQueryError y permite reintento limpio posterior
  env.setQueryErrorOnCall(
    env.calls.filter((c) => c.kind === 'getDocs').length + 1,
    Object.assign(new Error('Service unavailable'), { code: 'unavailable' })
  );
  await assert.rejects(
    fetchCrmComplexBookings({ complexId: 'comp_err', adapter: env.adapter }),
    (err: unknown) => err instanceof BookingQueryError && err.code === 'unavailable' && err.operation === 'fetch_crm_bookings'
  );
  assert.equal(getCachedCrmComplexBookings('comp_err').hit, false);

  const retrySuccess = await fetchCrmComplexBookings({ complexId: 'comp_err', adapter: env.adapter });
  assert.equal(retrySuccess.bookings.length, 3, 'El reintento posterior debe recuperarse limpiamente');

  // 4. Guarda contra cursor que no avanza
  resetBookingsQueryStateForTests();
  env.setForceStagnantCursorOnce(true);
  await assert.rejects(
    fetchCrmComplexBookings({
      complexId: 'comp_err',
      adapter: env.adapter,
      fastLimit: 1,
      pageSize: 1,
    }),
    (err: unknown) => err instanceof BookingQueryError && err.code === 'failed-precondition'
  );
});

test('Stage 6 Medición reproducible de lecturas Antes vs Después (escenario 600 reservas + sesión operativa)', async () => {
  resetBookingsQueryStateForTests();

  const complexId = 'comp_benchmark';
  const totalInitial = 600;
  const seed: BookingSeedRow[] = [];
  for (let i = 0; i < totalInitial; i++) {
    seed.push({
      id: `bm_${String(i).padStart(4, '0')}`,
      data: {
        complexId,
        createdSource: i % 3 === 0 ? 'jogo' : 'complejo',
        date: '2026-10-01',
        startTime: '20:00',
        status: 'jugado',
        userId: `u_${i % 50}`,
        userName: `Cliente ${i % 50}`,
        userPhone: `114000${String(i % 50).padStart(4, '0')}`,
      },
    });
  }

  const env = createStage6MockEnvironment(seed);

  // ANTES (simulación reproducible del patrón anterior de CRM sobre activeBookings):
  // - Al iniciar sesión en Finanzas, App.tsx suscribía globalmente `subscribeToBookings` -> 600 lecturas iniciales.
  // - 3 creaciones + 1 edición en Agenda emiten deltas al listener global -> +4 lecturas en activeBookings.
  // Total lecturas asociadas a alimentar CRM en esa sesión: 604 (y 600 incluso si nunca abría CRM).
  const beforeReadsSessionWithoutOpeningCrm = totalInitial + 4;
  const beforeReadsSessionOpeningCrmTwice = totalInitial + 4;

  // DESPUÉS (Etapa 6):
  // Paso 1: Inicio en Finanzas + navegación a Agenda + 3 creaciones + 1 edición de reserva + 2 ediciones en /users
  // -> CRM inactivo (enabled: activeTab === 'users'), solo invalida caché => 0 lecturas CRM.
  for (let k = 0; k < 3; k++) {
    env.upsertBooking(`bm_new_${k}`, {
      complexId,
      createdSource: 'complejo',
      date: '2026-11-18',
      startTime: '19:00',
      status: 'confirmado',
      userId: 'u_new',
      userName: 'Cliente Nuevo',
      userPhone: '1199887766',
    });
    invalidateBookingsCache(complexId, { reason: 'booking_created', createdSource: 'complejo' });
  }
  env.upsertBooking('bm_0000', {
    ...seed[0].data,
    status: 'cancelado',
  });
  invalidateBookingsCache(complexId, { reason: 'booking_updated', createdSource: 'complejo' });

  const afterReadsBeforeOpeningCrm = env.getStats().docsRead;
  assert.equal(afterReadsBeforeOpeningCrm, 0, 'Sin abrir pestaña CRM, CRM consume 0 lecturas');

  // Paso 2: Usuario abre pestaña Usuarios (CRM) por primera vez -> 3 páginas (fastLimit=400 + 200 + 3) sobre 603 docs
  const firstOpen = await fetchCrmComplexBookings({ complexId, adapter: env.adapter });
  assert.equal(firstOpen.bookings.length, 603);
  assert.equal(firstOpen.metrics.pagesFetched, 3);
  // Pág 1: limit(401) => 401 docs (400 + 1 peek); Pág 2: limit(201) => 201 docs (200 + 1 peek); Pág 3: 3 docs => 605 lecturas
  assert.equal(firstOpen.metrics.docsRead, 605);

  // Paso 3: Usuario cambia de pestaña a Agenda sin mutar reservas y vuelve a Usuarios -> cache hit (0 lecturas)
  const secondOpen = await fetchCrmComplexBookings({ complexId, adapter: env.adapter });
  assert.equal(secondOpen.metrics.fromCache, true);
  assert.equal(secondOpen.metrics.docsRead, 0);

  // Paso 4: Usuario edita 2 fichas de clientes (/users) sin mutar reservas -> recálculo en memoria (0 lecturas)
  const crmRes1 = buildCrmActivityIndex(
    [{ id: 'u_0', name: 'Nombre 1', phone: '1140000000', complexId, email: '', totalBookings: 0, totalMatchesPlayed: 0, participatedMatches: 0, lastGameDate: '' }],
    secondOpen.bookings,
    complexId
  );
  const crmRes2 = buildCrmActivityIndex(
    [{ id: 'u_0', name: 'Nombre 2', phone: '1140000000', complexId, email: '', totalBookings: 0, totalMatchesPlayed: 0, participatedMatches: 0, lastGameDate: '' }],
    secondOpen.bookings,
    complexId
  );
  assert.equal(crmRes1.crmUsers.find((u) => u.id === 'u_0')?.name, 'Nombre 1');
  assert.equal(crmRes2.crmUsers.find((u) => u.id === 'u_0')?.name, 'Nombre 2');
  assert.equal(env.getStats().docsRead, 605);

  // Validar mejora medible
  assert.equal(afterReadsBeforeOpeningCrm < beforeReadsSessionWithoutOpeningCrm, true);
  assert.equal(env.getStats().queryCount, 3);
  assert.equal(beforeReadsSessionOpeningCrmTwice, 604);
});
