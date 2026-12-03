import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import esbuild from 'esbuild';
import * as firestoreSdk from 'firebase/firestore';
import {
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import {
  collection,
  doc,
  getDoc,
  getDocs,
  query,
  setDoc,
  setLogLevel,
  where,
} from 'firebase/firestore';
import { buildBookingLockDocId } from '../../src/lib/bookingLockProtocol';
import { zonedDateTimeToUtcMs } from '../../src/shared/temporal';

const ROOT_DIR = path.resolve(import.meta.dirname, '../..');
const RULES_PATH = path.join(ROOT_DIR, 'firestore.rules');
const PROJECT_ID = 'demo-jogo-rules';
const COMPLEX_ID = 'comp_agenda_temporal_test';
const OWNER_UID = 'owner_temporal_1';

let testEnv: RulesTestEnvironment;
let bundledSyncCode = '';

function parseEmulatorHostPort(): { host: string; port: number } {
  const envVal = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
  const [host, portStr] = envVal.split(':');
  return {
    host: host || '127.0.0.1',
    port: Number(portStr || 8080),
  };
}

async function buildFirestoreSyncCjsBundle(): Promise<string> {
  const entryPath = path.join(ROOT_DIR, 'src', 'lib', 'firestoreSync.ts');
  const firebaseStubPlugin: esbuild.Plugin = {
    name: 'jogo-test-firebase-stub',
    setup(build) {
      build.onResolve({ filter: /^\.\/firebase$|^.*\/lib\/firebase(\.ts)?$/ }, () => ({
        path: 'virtual-firebase-stub',
        namespace: 'virtual-firebase',
      }));
      build.onLoad({ filter: /.*/, namespace: 'virtual-firebase' }, () => ({
        contents: `
          export const FIRESTORE_DATABASE_ID = '(default)';
          export const OperationType = {
            CREATE: 'create',
            UPDATE: 'update',
            DELETE: 'delete',
            LIST: 'list',
            GET: 'get',
            WRITE: 'write',
          };
          const fb = globalThis.__JOGO_TEST_FIREBASE__;
          export const db = fb.db;
          export const auth = fb.auth;
          export const app = {};
          export function handleFirestoreError(error, operationType, pathStr) {
            const wrapped = new Error(JSON.stringify({
              error: error instanceof Error ? error.message : String(error),
              operationType,
              path: pathStr
            }));
            throw wrapped;
          }
        `,
        loader: 'js',
      }));
    },
  };

  const result = await esbuild.build({
    entryPoints: [entryPath],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    external: ['firebase/firestore', 'firebase/auth', 'firebase/app'],
    define: {
      'import.meta.env': '{}',
      'import.meta': '{}',
    },
    plugins: [firebaseStubPlugin],
  });

  return result.outputFiles[0].text;
}

function loadFirestoreSyncForDb(emulatorDb: any) {
  (globalThis as any).__JOGO_TEST_FIREBASE__ = {
    db: emulatorDb,
    auth: {
      currentUser: {
        uid: OWNER_UID,
        email: 'owner1@test.com',
        emailVerified: true,
      },
    },
  };

  const mod = { exports: {} as any };
  const entryPath = path.join(ROOT_DIR, 'src', 'lib', 'firestoreSync.ts');
  const nodeRequire = createRequire(entryPath);
  const customRequire = (specifier: string) => {
    if (specifier === 'firebase/firestore') return firestoreSdk;
    return nodeRequire(specifier);
  };

  const fn = new vm.Script(
    `(function (exports, require, module, __filename, __dirname) {\n${bundledSyncCode}\n})`,
    { filename: entryPath }
  ).runInThisContext();
  fn(mod.exports, customRequire, mod, entryPath, path.dirname(entryPath));
  return mod.exports as typeof import('../../src/lib/firestoreSync');
}

async function seedDocs(entries: Array<[string, Record<string, any>]>) {
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    for (const [docPath, data] of entries) {
      await setDoc(doc(db, docPath), data);
    }
  });
}

async function seedOvernightVenue(overrides: Record<string, any> = {}) {
  await seedDocs([
    [
      `complejos/${COMPLEX_ID}`,
      {
        id: COMPLEX_ID,
        name: 'Complejo Temporal Test',
        ownerUid: OWNER_UID,
        clientStatus: 'active',
        timeZone: 'America/Argentina/Buenos_Aires',
        openTime: '18:00',
        closeTime: '02:00',
        hours: [
          { day: 'Lunes', open: true, start: '14:00', end: '00:00' },
          { day: 'Martes', open: false, start: '14:00', end: '00:00' },
          { day: 'Miércoles', open: true, start: '14:00', end: '00:00' },
          { day: 'Jueves', open: true, start: '18:00', end: '02:00', crossesMidnight: true },
          { day: 'Viernes', open: true, start: '18:00', end: '02:00', crossesMidnight: true },
          { day: 'Sábado', open: true, start: '18:00', end: '02:00', crossesMidnight: true },
          { day: 'Domingo', open: true, start: '00:00', end: '22:00' },
        ],
        courts: [
          {
            id: 'c1',
            name: 'Cancha 1',
            price: 20000,
            defaultDuration: 60,
            pricesByDuration: { '30': 12000, '60': 20000, '90': 28000 },
            blockedCourts: ['c3'],
          },
          {
            id: 'c2',
            name: 'Cancha 2',
            price: 24000,
            defaultDuration: 60,
            pricesByDuration: { '30': 14000, '60': 24000, '90': 34000 },
          },
          {
            id: 'c3',
            name: 'Cancha Unificada',
            price: 35000,
            defaultDuration: 60,
            pricesByDuration: { '30': 20000, '60': 35000, '90': 50000 },
            blockedCourts: ['c1'],
          },
        ],
        ...overrides,
      },
    ],
    [
      `complejos/${COMPLEX_ID}/members/${OWNER_UID}`,
      {
        uid: OWNER_UID,
        role: 'owner',
        complexId: COMPLEX_ID,
        email: 'owner1@test.com',
      },
    ],
    [
      `collaborators/${OWNER_UID}`,
      {
        uid: OWNER_UID,
        email: 'owner1@test.com',
        complexIds: [COMPLEX_ID],
        role: 'owner',
      },
    ],
  ]);
}

async function waitForBackgroundSync() {
  await new Promise((resolve) => setTimeout(resolve, 120));
}

before(async () => {
  setLogLevel('error');
  bundledSyncCode = await buildFirestoreSyncCjsBundle();
  const { host, port } = parseEmulatorHostPort();
  testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      rules: fs.readFileSync(RULES_PATH, 'utf8'),
      host,
      port,
    },
  });
});

beforeEach(async () => {
  await testEnv.clearFirestore();
  await seedOvernightVenue();
});

afterEach(async () => {
  await waitForBackgroundSync();
});

after(async () => {
  if (testEnv) {
    await testEnv.cleanup();
  }
});

test('AGENDA TEMPORAL PERSISTENCE REAL (FIRESTORE EMULATOR)', async (t) => {
  await t.test('1. Concurrencia real Promise.all en mismo horario y en cruce de medianoche', async () => {
    const ctx = testEnv.authenticatedContext(OWNER_UID, {
      email: 'owner1@test.com',
      email_verified: true,
    });
    const db = ctx.firestore();
    const fsSync = loadFirestoreSyncForDb(db);

    const clientId = await fsSync.saveClientInFirestore(COMPLEX_ID, {
      name: 'Carrera Concurrente',
      phone: '1155551001',
    });

    // A) Dos creaciones simultáneas sobre exactamente 2026-05-09 22:00-23:00 en c2
    const sameSlotResults = await Promise.allSettled([
      fsSync.createBookingInFirestore({
        complexId: COMPLEX_ID,
        courtId: 'c2',
        courtName: 'Cancha 2',
        date: '2026-05-09',
        startTime: '22:00',
        endTime: '23:00',
        durationMinutes: 60,
        price: 24000,
        deposit: 0,
        userId: clientId,
        userName: 'Carrera Concurrente',
      }),
      fsSync.createBookingInFirestore({
        complexId: COMPLEX_ID,
        courtId: 'c2',
        courtName: 'Cancha 2',
        date: '2026-05-09',
        startTime: '22:00',
        endTime: '23:00',
        durationMinutes: 60,
        price: 24000,
        deposit: 0,
        userId: clientId,
        userName: 'Carrera Concurrente',
      }),
    ]);

    const sameFulfilled = sameSlotResults.filter((r) => r.status === 'fulfilled');
    const sameRejected = sameSlotResults.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    assert.equal(sameFulfilled.length, 1);
    assert.equal(sameRejected.length, 1);
    assert.match(String(sameRejected[0].reason?.message || sameRejected[0].reason), /Conflicto de turno|ocupada|superpone/i);

    // B) Carrera cruzando medianoche en c1 <-> c3 (23:30-00:30 en c1 vs 00:00-01:00 del 05-10 en c3 mutuamente bloqueada)
    const crossRaceResults = await Promise.allSettled([
      fsSync.createBookingInFirestore({
        complexId: COMPLEX_ID,
        courtId: 'c1',
        courtName: 'Cancha 1',
        date: '2026-05-09',
        startTime: '23:30',
        endTime: '00:30',
        durationMinutes: 60,
        price: 20000,
        deposit: 0,
        userId: clientId,
        userName: 'Carrera Concurrente',
      }),
      fsSync.createBookingInFirestore({
        complexId: COMPLEX_ID,
        courtId: 'c3',
        courtName: 'Cancha Unificada',
        date: '2026-05-09',
        startTime: '00:00',
        endTime: '01:00',
        durationMinutes: 60,
        price: 35000,
        deposit: 0,
        userId: clientId,
        userName: 'Carrera Concurrente',
      }),
    ]);

    const crossFulfilled = crossRaceResults.filter((r) => r.status === 'fulfilled');
    const crossRejected = crossRaceResults.filter((r) => r.status === 'rejected');
    assert.equal(crossFulfilled.length, 1);
    assert.equal(crossRejected.length, 1);

    // Turno contiguo en c1/c3 (00:30 si ganó 23:30-00:30, o 23:00 si ganó 00:00-01:00) se calcula según ganador:
    const winnerId = (crossFulfilled[0] as PromiseFulfilledResult<string>).value;
    const winnerSnap = await getDoc(doc(db, 'bookings', winnerId));
    assert.equal(winnerSnap.exists(), true);
    assert.ok(winnerSnap.data()?.startAt);
    assert.ok(winnerSnap.data()?.endAt);

    if (winnerSnap.data()?.startTime === '23:30') {
      // Verifica locks multi-día escritos en c1 y c3 para 05-09 y 05-10
      const c1D = await getDoc(doc(db, 'booking_locks', buildBookingLockDocId(COMPLEX_ID, 'c1', '2026-05-09')));
      const c1D1 = await getDoc(doc(db, 'booking_locks', buildBookingLockDocId(COMPLEX_ID, 'c1', '2026-05-10')));
      const c3D1 = await getDoc(doc(db, 'booking_locks', buildBookingLockDocId(COMPLEX_ID, 'c3', '2026-05-10')));
      assert.equal(c1D.data()?.lockProtocolVersion, 2);
      assert.ok(c1D.data()?.bookings[winnerId]);
      assert.ok(c1D1.data()?.bookings[winnerId]);
      assert.ok(c3D1.data()?.bookings[winnerId]);

      // Contiguo exacto 00:30-01:30 en c1 debe ser permitido
      const contiguousId = await fsSync.createBookingInFirestore({
        complexId: COMPLEX_ID,
        courtId: 'c1',
        courtName: 'Cancha 1',
        date: '2026-05-09',
        startTime: '00:30',
        endTime: '01:30',
        durationMinutes: 60,
        price: 20000,
        deposit: 0,
        userId: clientId,
        userName: 'Contiguo',
      });
      assert.ok(contiguousId);
    }

    await waitForBackgroundSync();
  });

  await t.test('2. Edición expande lock a D+1, achica liberando D+1, y cancelación/eliminación limpia D y D+1', async () => {
    const ctx = testEnv.authenticatedContext(OWNER_UID, {
      email: 'owner1@test.com',
      email_verified: true,
    });
    const db = ctx.firestore();
    const fsSync = loadFirestoreSyncForDb(db);

    const clientId = await fsSync.saveClientInFirestore(COMPLEX_ID, {
      name: 'Nocturno Lock',
      phone: '1155552002',
    });

    // Crear 23:00-00:00 (solo toca D = 2026-05-09)
    const bookingId = await fsSync.createBookingInFirestore({
      complexId: COMPLEX_ID,
      courtId: 'c2',
      courtName: 'Cancha 2',
      date: '2026-05-09',
      startTime: '23:00',
      endTime: '00:00',
      durationMinutes: 60,
      price: 24000,
      deposit: 0,
      userId: clientId,
      userName: 'Nocturno Lock',
    });

    const lockD0 = await getDoc(doc(db, 'booking_locks', buildBookingLockDocId(COMPLEX_ID, 'c2', '2026-05-09')));
    const lockD1Initial = await getDoc(doc(db, 'booking_locks', buildBookingLockDocId(COMPLEX_ID, 'c2', '2026-05-10')));
    assert.ok(lockD0.data()?.bookings[bookingId]);
    assert.equal(lockD1Initial.exists(), false);

    // Expandir a 90m (23:00-00:30) -> debe adquirir D+1 sin autocolisión
    await fsSync.updateBookingInFirestore(bookingId, {
      durationMinutes: 90,
      endTime: '00:30',
      price: 34000,
    });
    const lockD1Expanded = await getDoc(doc(db, 'booking_locks', buildBookingLockDocId(COMPLEX_ID, 'c2', '2026-05-10')));
    assert.ok(lockD1Expanded.data()?.bookings[bookingId]);

    // Otro turno 00:00-01:00 debe colisionar contra D+1
    await assert.rejects(
      () =>
        fsSync.createBookingInFirestore({
          complexId: COMPLEX_ID,
          courtId: 'c2',
          courtName: 'Cancha 2',
          date: '2026-05-09',
          startTime: '00:00',
          endTime: '01:00',
          durationMinutes: 60,
          price: 24000,
          deposit: 0,
          userId: clientId,
          userName: 'Colision',
        }),
      /Conflicto de turno/i
    );

    // Achicar a 60m (23:00-00:00) -> libera entrada en D+1
    await fsSync.updateBookingInFirestore(bookingId, {
      durationMinutes: 60,
      endTime: '00:00',
      price: 24000,
    });
    const lockD1Shrunk = await getDoc(doc(db, 'booking_locks', buildBookingLockDocId(COMPLEX_ID, 'c2', '2026-05-10')));
    assert.equal(lockD1Shrunk.data()?.bookings?.[bookingId], undefined);

    // Volver a expandir a 90m y luego cancelar -> libera D y D+1
    await fsSync.updateBookingInFirestore(bookingId, {
      durationMinutes: 90,
      endTime: '00:30',
      price: 34000,
    });
    await fsSync.cancelBookingWithPolicy({
      complexId: COMPLEX_ID,
      bookingId,
      operatorId: OWNER_UID,
      refundChoice: 'none',
      idempotencyKey: `cancel_${bookingId}`,
      reason: 'Test nocturno',
    });

    const lockDAfterCancel = await getDoc(doc(db, 'booking_locks', buildBookingLockDocId(COMPLEX_ID, 'c2', '2026-05-09')));
    const lockD1AfterCancel = await getDoc(doc(db, 'booking_locks', buildBookingLockDocId(COMPLEX_ID, 'c2', '2026-05-10')));
    assert.equal(lockDAfterCancel.data()?.bookings?.[bookingId], undefined);
    assert.equal(lockD1AfterCancel.data()?.bookings?.[bookingId], undefined);

    // Crear otro 23:30-00:30 y eliminarlo definitivamente -> también limpia D y D+1
    const delId = await fsSync.createBookingInFirestore({
      complexId: COMPLEX_ID,
      courtId: 'c2',
      courtName: 'Cancha 2',
      date: '2026-05-09',
      startTime: '23:30',
      endTime: '00:30',
      durationMinutes: 60,
      price: 24000,
      deposit: 0,
      userId: clientId,
      userName: 'Delete Overnight',
    });
    await fsSync.deleteBookingInFirestore(delId);
    const lockDAfterDel = await getDoc(doc(db, 'booking_locks', buildBookingLockDocId(COMPLEX_ID, 'c2', '2026-05-09')));
    const lockD1AfterDel = await getDoc(doc(db, 'booking_locks', buildBookingLockDocId(COMPLEX_ID, 'c2', '2026-05-10')));
    assert.equal(lockDAfterDel.data()?.bookings?.[delId], undefined);
    assert.equal(lockD1AfterDel.data()?.bookings?.[delId], undefined);

    await waitForBackgroundSync();
  });

  await t.test('3. Zona horaria no-AR (Europe/Madrid) + DST Spring-Forward y Fall-Back en persistencia y lectura', async () => {
    await seedOvernightVenue({
      timeZone: 'Europe/Madrid',
      hours: [
        { day: 'Lunes', open: true, start: '00:00', end: '22:00' },
        { day: 'Martes', open: true, start: '00:00', end: '22:00' },
        { day: 'Miércoles', open: true, start: '00:00', end: '22:00' },
        { day: 'Jueves', open: true, start: '00:00', end: '22:00' },
        { day: 'Viernes', open: true, start: '00:00', end: '22:00' },
        { day: 'Sábado', open: true, start: '00:00', end: '22:00' },
        { day: 'Domingo', open: true, start: '00:00', end: '06:00' },
      ],
    });

    const ctx = testEnv.authenticatedContext(OWNER_UID, {
      email: 'owner1@test.com',
      email_verified: true,
    });
    const db = ctx.firestore();
    const fsSync = loadFirestoreSyncForDb(db);

    // Calentar caché del perfil del complejo para formatBookingToMatch igual que ScheduleView/App
    let venueReadyResolve: (() => void) | null = null;
    const venueReady = new Promise<void>((res) => {
      venueReadyResolve = res;
    });
    const unsubVenue = fsSync.subscribeToVenueProfile(COMPLEX_ID, (profile) => {
      if (profile?.timeZone === 'Europe/Madrid' && venueReadyResolve) {
        venueReadyResolve();
        venueReadyResolve = null;
      }
    });
    await venueReady;

    const clientId = await fsSync.saveClientInFirestore(COMPLEX_ID, {
      name: 'Madrid DST',
      phone: '34600111222',
    });

    // A) Spring-Forward (2026-03-29): 01:00 + 90m -> 03:30 local Madrid (exactos 90 min reales)
    const springId = await fsSync.createBookingInFirestore({
      complexId: COMPLEX_ID,
      courtId: 'c2',
      courtName: 'Cancha 2',
      date: '2026-03-29',
      startTime: '01:00',
      endTime: '03:30',
      durationMinutes: 90,
      price: 34000,
      deposit: 0,
      userId: clientId,
      userName: 'Madrid DST',
    });
    const springSnap = await getDoc(doc(db, 'bookings', springId));
    const springData = springSnap.data()!;
    assert.equal(
      springData.endAt.toMillis() - springData.startAt.toMillis(),
      90 * 60_000
    );
    assert.equal(
      springData.startAt.toMillis(),
      zonedDateTimeToUtcMs('2026-03-29', '01:00', 'Europe/Madrid').utcMs
    );
    assert.equal(springData.endTime, '03:30');

    const formattedSpring = fsSync.formatBookingToMatch({ id: springId, ...springData });
    assert.equal(formattedSpring.date, '2026-03-29');
    assert.equal(formattedSpring.startTime, '01:00');
    assert.equal(formattedSpring.endTime, '03:30');
    assert.equal(formattedSpring.durationMinutes, 90);

    // Hora inexistente (02:30) rechazada en persistencia sin crear documento
    await assert.rejects(
      () =>
        fsSync.createBookingInFirestore({
          complexId: COMPLEX_ID,
          courtId: 'c2',
          courtName: 'Cancha 2',
          date: '2026-03-29',
          startTime: '02:30',
          endTime: '03:30',
          durationMinutes: 60,
          price: 24000,
          deposit: 0,
          userId: clientId,
          userName: 'Inexistente',
        }),
      /DST|inexistente|no existe|inválid/i
    );

    // B) Fall-Back (2026-10-25): 01:30 + 90m -> 02:00 (+01:00), exactos 90 min reales
    const fallId = await fsSync.createBookingInFirestore({
      complexId: COMPLEX_ID,
      courtId: 'c2',
      courtName: 'Cancha 2',
      date: '2026-10-25',
      startTime: '01:30',
      endTime: '02:00',
      durationMinutes: 90,
      price: 34000,
      deposit: 0,
      userId: clientId,
      userName: 'Madrid Fall',
    });
    const fallSnap = await getDoc(doc(db, 'bookings', fallId));
    const fallData = fallSnap.data()!;
    assert.equal(fallData.endAt.toMillis() - fallData.startAt.toMillis(), 90 * 60_000);
    assert.equal(fallData.endTime, '02:00');

    const formattedFall = fsSync.formatBookingToMatch({ id: fallId, ...fallData });
    assert.equal(formattedFall.date, '2026-10-25');
    assert.equal(formattedFall.startTime, '01:30');
    assert.equal(formattedFall.endTime, '02:00');
    assert.equal(formattedFall.durationMinutes, 90);

    unsubVenue();
    await waitForBackgroundSync();
  });

  await t.test('4. Reservas legacy sin startAt/endAt (post-medianoche y día histórico hoy cerrado)', async () => {
    const ctx = testEnv.authenticatedContext(OWNER_UID, {
      email: 'owner1@test.com',
      email_verified: true,
    });
    const db = ctx.firestore();
    const fsSync = loadFirestoreSyncForDb(db);

    const clientId = await fsSync.saveClientInFirestore(COMPLEX_ID, {
      name: 'Legacy User',
      phone: '1155553003',
    });

    // Seedear reserva legacy SIN startAt/endAt y SIN documento booking_locks previo:
    // 1) Turno post-medianoche legacy (date=2026-05-09, startTime='00:30', endTime='01:30')
    // 2) Turno histórico en día martes (2026-05-05) que hoy figura cerrado en hours
    await seedDocs([
      [
        'bookings/leg_post_night',
        {
          id: 'leg_post_night',
          complexId: COMPLEX_ID,
          courtId: 'c2',
          courtName: 'Cancha 2',
          date: '2026-05-09',
          startTime: '00:30',
          endTime: '01:30',
          durationMinutes: 60,
          status: 'confirmado',
          price: 24000,
          deposit: 0,
          userId: clientId,
          userName: 'Legacy Post Midnight',
        },
      ],
      [
        'bookings/leg_closed_tuesday',
        {
          id: 'leg_closed_tuesday',
          complexId: COMPLEX_ID,
          courtId: 'c2',
          courtName: 'Cancha 2',
          date: '2026-05-05', // Martes -> open: false en complejo actual
          startTime: '15:00',
          endTime: '16:30',
          durationMinutes: 90,
          status: 'confirmado',
          paymentStatus: 'seña',
          price: 34000,
          deposit: 10000,
          userId: clientId,
          userName: 'Legacy Histórico',
          notes: 'Original',
        },
      ],
    ]);

    // Intentar crear reserva en c2 2026-05-10 00:30-01:30 (operational 2026-05-09 00:30):
    // debe activar LegacyBookingSeedRequiredError, reconstruir leg_post_night en memoria dentro de la transacción,
    // detectar el conflicto y abortar la transacción sin dejar escrituras parciales en Firestore.
    await assert.rejects(
      () =>
        fsSync.createBookingInFirestore({
          complexId: COMPLEX_ID,
          courtId: 'c2',
          courtName: 'Cancha 2',
          date: '2026-05-09',
          startTime: '00:30',
          endTime: '01:30',
          durationMinutes: 60,
          price: 24000,
          deposit: 0,
          userId: clientId,
          userName: 'Intento Doble Reserva',
        }),
      /Conflicto de turno/i
    );

    const lockDocRef = doc(db, 'booking_locks', buildBookingLockDocId(COMPLEX_ID, 'c2', '2026-05-10'));
    const abortedLock = await getDoc(lockDocRef);
    assert.equal(abortedLock.exists(), false);

    const rejectedBookings = await getDocs(
      query(
        collection(db, 'bookings'),
        where('complexId', '==', COMPLEX_ID),
        where('userName', '==', 'Intento Doble Reserva')
      )
    );
    assert.equal(rejectedBookings.size, 0);

    // Una reserva contigua válida post-medianoche (01:30-02:00 del Sábado 2026-05-09 -> 2026-05-10)
    // sí debe confirmar su transacción y persistir el lock v2 hidratado con leg_post_night y la nueva reserva.
    const contiguousBookingId = await fsSync.createBookingInFirestore({
      complexId: COMPLEX_ID,
      courtId: 'c2',
      courtName: 'Cancha 2',
      date: '2026-05-09',
      startTime: '01:30',
      endTime: '02:00',
      durationMinutes: 30,
      price: 14000,
      deposit: 0,
      userId: clientId,
      userName: 'Reserva Post Medianoche Válida',
    });

    const seededLock = await getDoc(lockDocRef);
    assert.equal(seededLock.exists(), true);
    assert.equal(seededLock.data()?.lockProtocolVersion, 2);
    assert.ok(seededLock.data()?.bookings['leg_post_night']);
    assert.ok(seededLock.data()?.bookings[contiguousBookingId]);

    // Con el lock v2 ya persistido, un nuevo intento en 00:30-01:30 sigue rechazándose por conflicto.
    await assert.rejects(
      () =>
        fsSync.createBookingInFirestore({
          complexId: COMPLEX_ID,
          courtId: 'c2',
          courtName: 'Cancha 2',
          date: '2026-05-09',
          startTime: '00:30',
          endTime: '01:30',
          durationMinutes: 60,
          price: 24000,
          deposit: 0,
          userId: clientId,
          userName: 'Segundo Intento Doble Reserva',
        }),
      /Conflicto de turno/i
    );

    // Mientras tanto, editar notas / cobro sobre la reserva histórica de un martes hoy cerrado debe PERMITIRSE
    await fsSync.updateBookingInFirestore('leg_closed_tuesday', {
      notes: 'Actualizada sin cambiar horario',
      price: 34000,
      deposit: 34000,
      amount_paid: 34000,
      previousDeposit: 10000,
      deltaPaid: 24000,
      deltaPayments: [{ amount: 24000, paymentMethod: 'cash', notes: 'Saldo histórico' }],
      paymentStatus: 'pagado',
    });
    const histAfter = await getDoc(doc(db, 'bookings', 'leg_closed_tuesday'));
    assert.equal(histAfter.data()?.notes, 'Actualizada sin cambiar horario');
    assert.equal(histAfter.data()?.paymentStatus, 'pagado');
    assert.equal(histAfter.data()?.date, '2026-05-05');
    assert.equal(histAfter.data()?.startTime, '15:00');

    await waitForBackgroundSync();
  });
});
