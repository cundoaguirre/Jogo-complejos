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
  where,
  setLogLevel,
} from 'firebase/firestore';

const ROOT_DIR = path.resolve(import.meta.dirname, '../..');
const RULES_PATH = path.join(ROOT_DIR, 'firestore.rules');
const PROJECT_ID = 'demo-jogo-rules';
const COMPLEX_ID = 'comp_agenda_test';
const OWNER_UID = 'owner_agenda_1';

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

async function seedBaseVenue() {
  await seedDocs([
    [
      `complejos/${COMPLEX_ID}`,
      {
        id: COMPLEX_ID,
        name: 'Complejo Agenda Test',
        ownerUid: OWNER_UID,
        clientStatus: 'active',
        timeZone: 'America/Argentina/Buenos_Aires',
        openTime: '14:00',
        closeTime: '00:00',
        hours: [
          { day: 'Lunes', open: true, start: '14:00', end: '00:00' },
          { day: 'Martes', open: true, start: '14:00', end: '00:00' },
          { day: 'Miércoles', open: true, start: '14:00', end: '00:00' },
          { day: 'Jueves', open: true, start: '14:00', end: '00:00' },
          { day: 'Viernes', open: true, start: '14:00', end: '00:00' },
          { day: 'Sábado', open: true, start: '14:00', end: '00:00' },
          { day: 'Domingo', open: true, start: '14:00', end: '00:00' },
        ],
        courts: [
          {
            id: 'c1',
            name: 'Cancha 1',
            price: 20000,
            defaultDuration: 60,
            pricesByDuration: { '60': 20000, '90': 28000 },
            blockedCourts: ['c3'],
          },
          {
            id: 'c2',
            name: 'Cancha 2',
            price: 24000,
            defaultDuration: 60,
            pricesByDuration: { '60': 24000, '90': 34000 },
          },
          {
            id: 'c3',
            name: 'Cancha Unificada',
            price: 35000,
            defaultDuration: 60,
            pricesByDuration: { '60': 35000, '90': 50000 },
            blockedCourts: ['c1'],
          },
        ],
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
  await seedBaseVenue();
});

afterEach(async () => {
  await waitForBackgroundSync();
});

after(async () => {
  if (testEnv) {
    await testEnv.cleanup();
  }
});

test('AGENDA PERSISTENCE REAL (FIRESTORE EMULATOR + REGLAS REALES)', async (t) => {
  await t.test('1. Crear reserva con pago completo, pago parcial (seña) y pagos mixtos + bloqueo de solapamiento y cancha unificada', async () => {
    const ctx = testEnv.authenticatedContext(OWNER_UID, {
      email: 'owner1@test.com',
      email_verified: true,
    });
    const db = ctx.firestore();
    const fsSync = loadFirestoreSyncForDb(db);

    const clientId = await fsSync.saveClientInFirestore(COMPLEX_ID, {
      name: 'Juan Pérez',
      phone: '1155551111',
      email: 'juan@ejemplo.com',
    });
    const clientSnap = await getDoc(doc(db, 'users', clientId));
    assert.equal(clientSnap.exists(), true);
    assert.equal(clientSnap.data()?.email, 'juan@ejemplo.com');
    assert.equal(clientSnap.data()?.phone, '1155551111');

    // A) Pago completo ($20.000 cash)
    const fullBookingId = await fsSync.createBookingInFirestore({
      complexId: COMPLEX_ID,
      courtId: 'c1',
      courtName: 'Cancha 1',
      date: '2026-12-10',
      startTime: '18:00',
      endTime: '19:00',
      durationMinutes: 60,
      price: 20000,
      deposit: 20000,
      userId: clientId,
      userName: 'Juan Pérez',
      userPhone: '1155551111',
      paymentStatus: 'pagado',
      payments: [{ amount: 20000, paymentMethod: 'cash', notes: 'Cobro reserva (Efectivo)' }],
    });

    const fullBookingSnap = await getDoc(doc(db, 'bookings', fullBookingId));
    assert.equal(fullBookingSnap.data()?.paymentStatus, 'pagado');
    assert.equal(fullBookingSnap.data()?.price, 20000);
    assert.equal(fullBookingSnap.data()?.deposit, 20000);

    const fullOpSnap = await getDoc(doc(db, 'operations', `${fullBookingId}-booking`));
    assert.equal(fullOpSnap.exists(), true);
    assert.equal(fullOpSnap.data()?.contractualAmount, 20000);
    assert.equal(fullOpSnap.data()?.totalCollected, 20000);
    assert.equal(fullOpSnap.data()?.amountPending, 0);
    assert.equal(fullOpSnap.data()?.paymentStatus, 'paid');

    const fullMovs = await getDocs(
      query(
        collection(db, 'financial_movements'),
        where('complexId', '==', COMPLEX_ID),
        where('bookingId', '==', fullBookingId)
      )
    );
    assert.equal(fullMovs.size, 1);
    assert.equal(fullMovs.docs[0].data().amount, 20000);
    assert.equal(fullMovs.docs[0].data().paymentMethod, 'cash');

    // Bloqueo de doble reserva en c1 y en cancha mutuamente bloqueada c3
    await assert.rejects(
      () =>
        fsSync.createBookingInFirestore({
          complexId: COMPLEX_ID,
          courtId: 'c1',
          courtName: 'Cancha 1',
          date: '2026-12-10',
          startTime: '18:00',
          endTime: '19:00',
          durationMinutes: 60,
          price: 20000,
          deposit: 0,
          userId: clientId,
          userName: 'Juan Pérez',
        }),
      /Conflicto de turno|ya se encuentra reservada|ocupada|superpone/i
    );

    await assert.rejects(
      () =>
        fsSync.createBookingInFirestore({
          complexId: COMPLEX_ID,
          courtId: 'c3',
          courtName: 'Cancha Unificada',
          date: '2026-12-10',
          startTime: '18:00',
          endTime: '19:00',
          durationMinutes: 60,
          price: 35000,
          deposit: 0,
          userId: clientId,
          userName: 'Juan Pérez',
        }),
      /Conflicto de turno|ya se encuentra reservada|ocupada|superpone/i
    );

    // B) Pago mixto + saldo pendiente (Efectivo 8.000 + Transferencia 7.000 + Pendiente 5.000)
    const mixedBookingId = await fsSync.createBookingInFirestore({
      complexId: COMPLEX_ID,
      courtId: 'c2',
      courtName: 'Cancha 2',
      date: '2026-12-10',
      startTime: '19:00',
      endTime: '20:00',
      durationMinutes: 60,
      price: 20000,
      deposit: 15000,
      amountPending: 5000,
      userId: clientId,
      userName: 'Juan Pérez',
      userPhone: '1155551111',
      paymentStatus: 'seña',
      payments: [
        { amount: 8000, paymentMethod: 'cash', notes: 'Efectivo' },
        { amount: 7000, paymentMethod: 'transfer', notes: 'Transferencia' },
      ],
    });

    const mixedOpSnap = await getDoc(doc(db, 'operations', `${mixedBookingId}-booking`));
    assert.equal(mixedOpSnap.exists(), true);
    assert.equal(mixedOpSnap.data()?.totalCollected, 15000);
    assert.equal(mixedOpSnap.data()?.amountPending, 5000);
    assert.equal(mixedOpSnap.data()?.paymentStatus, 'partial');

    const mixedMovs = await getDocs(
      query(
        collection(db, 'financial_movements'),
        where('complexId', '==', COMPLEX_ID),
        where('bookingId', '==', mixedBookingId)
      )
    );
    assert.equal(mixedMovs.size, 1);
    const mixedMov = mixedMovs.docs[0].data();
    assert.equal(mixedMov.paymentMethod, 'mixed');
    assert.equal(mixedMov.amount, 15000);
    assert.equal(Array.isArray(mixedMov.paymentLines), true);
    assert.equal(mixedMov.paymentLines.length, 2);
    assert.equal(mixedMov.paymentLines[0].paymentMethod, 'cash');
    assert.equal(mixedMov.paymentLines[0].amount, 8000);
    assert.equal(mixedMov.paymentLines[1].paymentMethod, 'transfer');
    assert.equal(mixedMov.paymentLines[1].amount, 7000);

    await waitForBackgroundSync();
  });

  await t.test('2. Editar reserva existente: cambiar cliente, cancha, fecha, horario, duración y agregar pagos sin duplicados', async () => {
    const ctx = testEnv.authenticatedContext(OWNER_UID, {
      email: 'owner1@test.com',
      email_verified: true,
    });
    const db = ctx.firestore();
    const fsSync = loadFirestoreSyncForDb(db);

    const clientAId = await fsSync.saveClientInFirestore(COMPLEX_ID, {
      name: 'Cliente Uno',
      phone: '1144440001',
      email: 'uno@test.com',
    });
    const clientBId = await fsSync.saveClientInFirestore(COMPLEX_ID, {
      name: 'Cliente Dos',
      phone: '1144440002',
      email: 'dos@test.com',
    });

    // Otra reserva ajena de Cliente B para verificar que NO se modifica al editar la de Cliente A
    const unrelatedBookingId = await fsSync.createBookingInFirestore({
      complexId: COMPLEX_ID,
      courtId: 'c2',
      courtName: 'Cancha 2',
      date: '2026-12-12',
      startTime: '21:00',
      endTime: '22:00',
      durationMinutes: 60,
      price: 24000,
      deposit: 24000,
      userId: clientBId,
      userName: 'Cliente Dos',
      userPhone: '1144440002',
      payments: [{ amount: 24000, paymentMethod: 'cash' }],
    });

    // Reserva principal: c1 18:00-19:00 con seña de $5.000
    const bookingId = await fsSync.createBookingInFirestore({
      complexId: COMPLEX_ID,
      courtId: 'c1',
      courtName: 'Cancha 1',
      date: '2026-12-11',
      startTime: '18:00',
      endTime: '19:00',
      durationMinutes: 60,
      price: 20000,
      deposit: 5000,
      amountPending: 15000,
      userId: clientAId,
      userName: 'Cliente Uno',
      userPhone: '1144440001',
      paymentStatus: 'seña',
      payments: [{ amount: 5000, paymentMethod: 'cash', notes: 'Seña inicial' }],
    });

    // Editar: cambiar a Cliente Dos, Cancha 2, fecha 2026-12-12, 19:00 (90 min -> $34.000) y agregar $10.000 Transferencia
    await fsSync.updateBookingInFirestore(bookingId, {
      complexId: COMPLEX_ID,
      courtId: 'c2',
      court_id: 'c2',
      courtName: 'Cancha 2',
      date: '2026-12-12',
      startTime: '19:00',
      endTime: '20:30',
      durationMinutes: 90,
      price: 34000,
      price_total: 34000,
      deposit: 15000,
      amount_paid: 15000,
      amountPending: 19000,
      previousDeposit: 5000,
      deltaPaid: 10000,
      deltaPayments: [{ amount: 10000, paymentMethod: 'transfer', notes: 'Segundo pago' }],
      idempotencyKey: `edit_pay_${bookingId}_1`,
      paymentStatus: 'seña',
      userId: clientBId,
      host_id: clientBId,
      userName: 'Cliente Dos',
      clientName: 'Cliente Dos',
      host_name: 'Cliente Dos',
      userPhone: '1144440002',
      clientPhone: '1144440002',
      host_phone: '1144440002',
    });

    const updatedBooking = await getDoc(doc(db, 'bookings', bookingId));
    assert.equal(updatedBooking.data()?.courtId, 'c2');
    assert.equal(updatedBooking.data()?.date, '2026-12-12');
    assert.equal(updatedBooking.data()?.startTime, '19:00');
    assert.equal(updatedBooking.data()?.endTime, '20:30');
    assert.equal(updatedBooking.data()?.durationMinutes, 90);
    assert.equal(updatedBooking.data()?.userId, clientBId);
    assert.equal(updatedBooking.data()?.host_id, clientBId);
    assert.equal(updatedBooking.data()?.userName, 'Cliente Dos');
    assert.equal(updatedBooking.data()?.host_name, 'Cliente Dos');
    assert.equal(updatedBooking.data()?.deposit, 15000);

    // Operación única actualizada con nuevo cliente e importes
    const opsSnap = await getDocs(
      query(
        collection(db, 'operations'),
        where('complexId', '==', COMPLEX_ID),
        where('bookingId', '==', bookingId)
      )
    );
    assert.equal(opsSnap.size, 1);
    const opData = opsSnap.docs[0].data();
    assert.equal(opData.userId, clientBId);
    assert.equal(opData.clientId, clientBId);
    assert.equal(opData.userName, 'Cliente Dos');
    assert.equal(opData.userPhone, '1144440002');
    assert.equal(opData.contractualAmount, 34000);
    assert.equal(opData.totalCollected, 15000);
    assert.equal(opData.amountPending, 19000);

    // Exactamente 2 movimientos acumulados ($5.000 cash + $10.000 transfer)
    const movsSnap = await getDocs(
      query(
        collection(db, 'financial_movements'),
        where('complexId', '==', COMPLEX_ID),
        where('bookingId', '==', bookingId)
      )
    );
    assert.equal(movsSnap.size, 2);

    // El slot viejo (c1 2026-12-11 18:00) quedó liberado y se puede volver a reservar
    const rebookedOldSlotId = await fsSync.createBookingInFirestore({
      complexId: COMPLEX_ID,
      courtId: 'c1',
      courtName: 'Cancha 1',
      date: '2026-12-11',
      startTime: '18:00',
      endTime: '19:00',
      durationMinutes: 60,
      price: 20000,
      deposit: 0,
      userId: clientAId,
      userName: 'Cliente Uno',
    });
    assert.ok(rebookedOldSlotId);

    // Editar datos de Cliente Uno no modifica a Cliente Dos ni su reserva ajena
    await fsSync.saveClientInFirestore(COMPLEX_ID, {
      id: clientAId,
      name: 'Cliente Uno Editado',
      phone: '1144449999',
      email: 'uno.editado@test.com',
    });
    const clientBAfterEdit = await getDoc(doc(db, 'users', clientBId));
    assert.equal(clientBAfterEdit.data()?.name, 'Cliente Dos');
    assert.equal(clientBAfterEdit.data()?.phone, '1144440002');

    // La reserva ajena de Cliente B permanece intacta
    const unrelatedSnap = await getDoc(doc(db, 'bookings', unrelatedBookingId));
    assert.equal(unrelatedSnap.data()?.price, 24000);
    assert.equal(unrelatedSnap.data()?.startTime, '21:00');
    assert.equal(unrelatedSnap.data()?.paymentStatus, 'pagado');

    // Cobrar el saldo restante ($19.000 con tarjeta) vía registerBookingPaymentInFirestore
    const payRes = await fsSync.registerBookingPaymentInFirestore({
      bookingId,
      complexId: COMPLEX_ID,
      amount: 19000,
      paymentMethod: 'credit',
      idempotencyKey: `settle_${bookingId}`,
      notes: 'Saldo final tarjeta',
    });
    assert.equal(payRes.success, true);

    // Repetición idempotente NO duplica movimiento ni altera totales
    await fsSync.registerBookingPaymentInFirestore({
      bookingId,
      complexId: COMPLEX_ID,
      amount: 19000,
      paymentMethod: 'credit',
      idempotencyKey: `settle_${bookingId}`,
      notes: 'Saldo final tarjeta',
    });

    const settledOpSnap = await getDoc(doc(db, 'operations', `${bookingId}-booking`));
    assert.equal(settledOpSnap.data()?.paymentStatus, 'paid');
    assert.equal(settledOpSnap.data()?.totalCollected, 34000);
    assert.equal(settledOpSnap.data()?.amountPending, 0);

    const movsAfterSettle = await getDocs(
      query(
        collection(db, 'financial_movements'),
        where('complexId', '==', COMPLEX_ID),
        where('bookingId', '==', bookingId)
      )
    );
    assert.equal(movsAfterSettle.size, 3);

    await waitForBackgroundSync();
  });

  await t.test('3. Cancelación de reserva con devolución parcial y cancelación sin cobro (libera slot y extingue deuda)', async () => {
    const ctx = testEnv.authenticatedContext(OWNER_UID, {
      email: 'owner1@test.com',
      email_verified: true,
    });
    const db = ctx.firestore();
    const fsSync = loadFirestoreSyncForDb(db);

    const clientId = await fsSync.saveClientInFirestore(COMPLEX_ID, {
      name: 'Sofía Cancelación',
      phone: '1133330003',
    });

    // A) Reserva con seña $10.000 y saldo $10.000 pendiente
    const b1Id = await fsSync.createBookingInFirestore({
      complexId: COMPLEX_ID,
      courtId: 'c1',
      courtName: 'Cancha 1',
      date: '2026-12-14',
      startTime: '20:00',
      endTime: '21:00',
      durationMinutes: 60,
      price: 20000,
      deposit: 10000,
      amountPending: 10000,
      userId: clientId,
      userName: 'Sofía Cancelación',
      payments: [{ amount: 10000, paymentMethod: 'transfer' }],
    });

    const cancelRes = await fsSync.cancelBookingWithPolicy({
      complexId: COMPLEX_ID,
      bookingId: b1Id,
      operatorId: OWNER_UID,
      refundChoice: 'partial',
      partialRefundAmount: 4000,
      refundPaymentMethod: 'transfer',
      idempotencyKey: `cancel_${b1Id}`,
      reason: 'Lluvia',
    });

    assert.equal(cancelRes.success, true);
    assert.equal(cancelRes.refundAmount, 4000);
    assert.equal(cancelRes.retainedAmount, 6000);

    const cancelledBooking = await getDoc(doc(db, 'bookings', b1Id));
    assert.equal(cancelledBooking.data()?.status, 'cancelado');
    assert.equal(cancelledBooking.data()?.amountPending, 0);
    assert.equal(cancelledBooking.data()?.totalRefunded, 4000);
    assert.equal(cancelledBooking.data()?.retainedAmount, 6000);

    const cancelledOp = await getDoc(doc(db, 'operations', `${b1Id}-booking`));
    assert.equal(cancelledOp.data()?.status, 'cancelado');
    assert.equal(cancelledOp.data()?.amountPending, 0);
    assert.equal(cancelledOp.data()?.currentAccountDebtAmount, 0);
    assert.equal(cancelledOp.data()?.netCollected, 6000);

    const movsAfterCancel = await getDocs(
      query(
        collection(db, 'financial_movements'),
        where('complexId', '==', COMPLEX_ID),
        where('bookingId', '==', b1Id)
      )
    );
    const refundMovs = movsAfterCancel.docs.filter((d) => d.data().flow === 'expense');
    assert.equal(refundMovs.length, 1);
    assert.equal(refundMovs[0].data().category, 'refund');
    assert.equal(refundMovs[0].data().amount, 4000);

    // El cliente tiene deuda extinguida (0)
    const clientAfterCancel = await getDoc(doc(db, 'users', clientId));
    assert.equal(clientAfterCancel.data()?.debt || 0, 0);

    // El horario cancelado queda liberado y puede volver a reservarse (fiado $20.000)
    const rebookId = await fsSync.createBookingInFirestore({
      complexId: COMPLEX_ID,
      courtId: 'c1',
      courtName: 'Cancha 1',
      date: '2026-12-14',
      startTime: '20:00',
      endTime: '21:00',
      durationMinutes: 60,
      price: 20000,
      deposit: 0,
      amountPending: 20000,
      userId: clientId,
      userName: 'Sofía Cancelación',
    });
    assert.ok(rebookId);
    const unpaidOpBeforeCancel = await getDoc(doc(db, 'operations', `${rebookId}-booking`));
    assert.equal(unpaidOpBeforeCancel.data()?.amountPending, 20000);

    // B) Cancelar la reserva pendiente sin cobro ('none') extingue el pendiente sin crear movimiento de egreso
    const cancelUnpaid = await fsSync.cancelBookingWithPolicy({
      complexId: COMPLEX_ID,
      bookingId: rebookId,
      operatorId: OWNER_UID,
      refundChoice: 'none',
      idempotencyKey: `cancel_${rebookId}`,
      reason: 'Cliente no asiste',
    });
    assert.equal(cancelUnpaid.success, true);
    assert.equal(cancelUnpaid.refundAmount, 0);
    const clientNoDebt = await getDoc(doc(db, 'users', clientId));
    assert.equal(clientNoDebt.data()?.debt || 0, 0);
    const unpaidOp = await getDoc(doc(db, 'operations', `${rebookId}-booking`));
    assert.equal(unpaidOp.data()?.status, 'cancelado');
    assert.equal(unpaidOp.data()?.amountPending, 0);
    assert.equal(unpaidOp.data()?.currentAccountDebtAmount, 0);
    const unpaidMovs = await getDocs(
      query(
        collection(db, 'financial_movements'),
        where('complexId', '==', COMPLEX_ID),
        where('bookingId', '==', rebookId)
      )
    );
    assert.equal(unpaidMovs.size, 0);

    await waitForBackgroundSync();
  });

  await t.test('4. Eliminación permanente de reserva limpia reserva, operación, movimientos y lock sin borrar el cliente', async () => {
    const ctx = testEnv.authenticatedContext(OWNER_UID, {
      email: 'owner1@test.com',
      email_verified: true,
    });
    const db = ctx.firestore();
    const fsSync = loadFirestoreSyncForDb(db);

    const clientId = await fsSync.saveClientInFirestore(COMPLEX_ID, {
      name: 'Carlos Permanente',
      phone: '1122220004',
      email: 'carlos@test.com',
    });

    const bookingId = await fsSync.createBookingInFirestore({
      complexId: COMPLEX_ID,
      courtId: 'c1',
      courtName: 'Cancha 1',
      date: '2026-12-15',
      startTime: '19:00',
      endTime: '20:00',
      durationMinutes: 60,
      price: 20000,
      deposit: 20000,
      userId: clientId,
      userName: 'Carlos Permanente',
      payments: [{ amount: 20000, paymentMethod: 'cash' }],
    });

    await fsSync.deleteBookingInFirestore(bookingId);

    const bAfter = await getDoc(doc(db, 'bookings', bookingId));
    const opAfter = await getDoc(doc(db, 'operations', `${bookingId}-booking`));
    const movsAfter = await getDocs(
      query(
        collection(db, 'financial_movements'),
        where('complexId', '==', COMPLEX_ID),
        where('bookingId', '==', bookingId)
      )
    );
    assert.equal(bAfter.exists(), false);
    assert.equal(opAfter.exists(), false);
    assert.equal(movsAfter.size, 0);

    // Cliente permanente preservado
    const clientAfter = await getDoc(doc(db, 'users', clientId));
    assert.equal(clientAfter.exists(), true);
    assert.equal(clientAfter.data()?.name, 'Carlos Permanente');

    // El horario eliminado queda liberado para una nueva reserva
    const freshBookingId = await fsSync.createBookingInFirestore({
      complexId: COMPLEX_ID,
      courtId: 'c1',
      courtName: 'Cancha 1',
      date: '2026-12-15',
      startTime: '19:00',
      endTime: '20:00',
      durationMinutes: 60,
      price: 20000,
      deposit: 0,
      userId: clientId,
      userName: 'Carlos Permanente',
    });
    assert.ok(freshBookingId);

    await waitForBackgroundSync();
  });
});
