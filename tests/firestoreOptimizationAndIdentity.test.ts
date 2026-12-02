import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  planComplexRecordMigration,
  planDocumentComplexIdentityMigration,
  buildComplexIdentityAuditReport,
} from '../src/lib/complexIdentityMigration';
import {
  createSharedSubscription,
  shouldRunClientCascade,
} from '../src/lib/firestoreSync';
import {
  computeComplexFinancialSummary,
  computeCajaPaymentBreakdown,
} from '../src/lib/financialMath';
import { unifyOperations } from '../src/modules/finance/domain/operations';
import { unifyMovements } from '../src/modules/finance/domain/movements';
import { resolveCajaNetBreakdown } from '../src/modules/finance/formatters/financeDisplayFormatters';
import { calculateWeeklyObligations } from '../src/lib/weeklyBilling';
import type { Match } from '../src/types';

function applyPlanInMemory(
  doc: Record<string, any>,
  plan: { setFields: Record<string, any>; unsetKeys: string[] }
): Record<string, any> {
  const next = { ...doc, ...plan.setFields };
  for (const key of plan.unsetKeys) {
    delete next[key];
  }
  return next;
}

test('JOGO SAAS — OPTIMIZACIÓN FIRESTORE Y NORMALIZACIÓN CANÓNICA DE COMPLEJOS', async (t) => {
  await t.test('1. planComplexRecordMigration: complexes -> complejos (create, update, noop, conflict)', () => {
    const legacyComplex = {
      name: 'Complejo Norte',
      ownerUid: 'owner_1',
      openTime: '09:00',
      closeTime: '23:00',
    };

    // Caso A: No existe en complejos -> create
    const createPlan = planComplexRecordMigration('comp_norte', legacyComplex, null);
    assert.equal(createPlan.action, 'create');
    assert.equal(createPlan.collectionName, 'complejos');
    assert.equal(createPlan.docId, 'comp_norte');
    assert.equal(createPlan.setFields.id, 'comp_norte');
    assert.equal(createPlan.setFields.ownerUid, 'owner_1');

    // Caso B: Ya existe completo -> noop (idempotencia)
    const noopPlan = planComplexRecordMigration('comp_norte', legacyComplex, {
      id: 'comp_norte',
      name: 'Complejo Norte',
      ownerUid: 'owner_1',
      openTime: '09:00',
      closeTime: '23:00',
    });
    assert.equal(noopPlan.action, 'noop');

    // Caso C: Existe parcial en complejos -> completa solo faltantes sin pisar canónico
    const updatePlan = planComplexRecordMigration('comp_norte', legacyComplex, {
      id: 'comp_norte',
      name: 'Complejo Norte Editado',
      ownerUid: 'owner_1',
    });
    assert.equal(updatePlan.action, 'update');
    assert.deepEqual(updatePlan.setFields, {
      openTime: '09:00',
      closeTime: '23:00',
    });

    // Caso D: ownerUid incompatible -> conflict
    const conflictPlan = planComplexRecordMigration('comp_norte', legacyComplex, {
      id: 'comp_norte',
      ownerUid: 'owner_otro',
    });
    assert.equal(conflictPlan.action, 'conflict');
  });

  await t.test('2. planDocumentComplexIdentityMigration: colecciones operativas, users, idempotencia y errores', () => {
    const known = new Set(['comp_a', 'comp_b']);

    // A. Documento operativo con complejoId + complejoName legacy -> normaliza y limpia
    const rawBooking = {
      complejoId: 'comp_a',
      complejoName: 'Complejo A',
      date: '2026-10-15',
      startTime: '20:00',
    };
    const planBooking = planDocumentComplexIdentityMigration('bookings', 'bk_1', rawBooking, known);
    assert.equal(planBooking.action, 'update');
    assert.deepEqual(planBooking.setFields, {
      complexId: 'comp_a',
      complexName: 'Complejo A',
    });
    assert.deepEqual(planBooking.unsetKeys, ['complejoId', 'complejoName']);

    // Idempotencia estricta al re-ejecutar sobre el resultado migrado
    const migratedBooking = applyPlanInMemory(rawBooking, planBooking);
    const secondPassBooking = planDocumentComplexIdentityMigration('bookings', 'bk_1', migratedBooking, known);
    assert.equal(secondPassBooking.action, 'noop');

    // B. Usuario CRM con originComplejoId y originComplejoName -> complexId y complexName
    const rawUser = {
      name: 'Jugador Uno',
      phone: '1122334455',
      originComplejoId: 'comp_b',
      originComplejoName: 'Complejo B',
    };
    const planUser = planDocumentComplexIdentityMigration('users', 'usr_1', rawUser, known);
    assert.equal(planUser.action, 'update');
    assert.deepEqual(planUser.setFields, {
      complexId: 'comp_b',
      complexName: 'Complejo B',
    });
    assert.deepEqual(planUser.unsetKeys, ['originComplejoId', 'originComplejoName']);
    const migratedUser = applyPlanInMemory(rawUser, planUser);
    assert.equal(
      planDocumentComplexIdentityMigration('users', 'usr_1', migratedUser, known).action,
      'noop'
    );

    // C. Conflicto entre complexId y complejoId distintos
    const conflictDoc = planDocumentComplexIdentityMigration(
      'operations',
      'op_conflict',
      { complexId: 'comp_a', complejoId: 'comp_b' },
      known
    );
    assert.equal(conflictDoc.action, 'conflict');

    // D. Huérfano: complexId no existe en complejos conocidos
    const orphanDoc = planDocumentComplexIdentityMigration(
      'financial_movements',
      'mov_orphan',
      { complexId: 'comp_inexistente' },
      known
    );
    assert.equal(orphanDoc.action, 'orphan');

    // E. Sin identificador resoluble -> unresolvable (excepto support_tickets globales sin legacy keys)
    const unresolvableDoc = planDocumentComplexIdentityMigration(
      'products',
      'prod_bad',
      { name: 'Agua 500ml' },
      known
    );
    assert.equal(unresolvableDoc.action, 'unresolvable');

    const globalTicket = planDocumentComplexIdentityMigration(
      'support_tickets',
      'tk_global',
      { subject: 'Consulta general' },
      known
    );
    assert.equal(globalTicket.action, 'noop');
  });

  await t.test('3. planDocumentComplexIdentityMigration: collaborators y memberships preservan roles + idempotencia', () => {
    const known = new Set(['comp_a', 'comp_b']);
    const rawCollaborator = {
      uid: 'uid_colab_1',
      email: 'colab@jogo.com',
      activeComplejoId: 'comp_a',
      memberships: [
        {
          complejoId: 'comp_a',
          complejoName: 'Complejo A',
          role: 'admin',
          status: 'active',
        },
        {
          complexId: 'comp_b',
          complejoName: 'Complejo B',
          role: 'staff',
          status: 'active',
        },
      ],
    };

    const plan = planDocumentComplexIdentityMigration('collaborators', 'uid_colab_1', rawCollaborator, known);
    assert.equal(plan.action, 'update');
    assert.equal(plan.setFields.activeComplexId, 'comp_a');
    assert.deepEqual(plan.unsetKeys, ['activeComplejoId']);
    assert.deepEqual(plan.setFields.complexIds, ['comp_a', 'comp_b']);
    assert.equal(plan.setFields.memberships[0].complexId, 'comp_a');
    assert.equal(plan.setFields.memberships[0].complexName, 'Complejo A');
    assert.equal(plan.setFields.memberships[0].role, 'admin');
    assert.equal('complejoId' in plan.setFields.memberships[0], false);
    assert.equal('complejoName' in plan.setFields.memberships[0], false);

    // Re-ejecución idempotente
    const migratedColab = applyPlanInMemory(rawCollaborator, plan);
    const secondPass = planDocumentComplexIdentityMigration('collaborators', 'uid_colab_1', migratedColab, known);
    assert.equal(secondPass.action, 'noop');

    // Conflicto en activeComplexId vs activeComplejoId
    const activeConflict = planDocumentComplexIdentityMigration(
      'collaborators',
      'uid_bad',
      { activeComplexId: 'comp_a', activeComplejoId: 'comp_b' },
      known
    );
    assert.equal(activeConflict.action, 'conflict');

    // Conflicto dentro de membership
    const memConflict = planDocumentComplexIdentityMigration(
      'collaborators',
      'uid_bad_mem',
      {
        activeComplexId: 'comp_a',
        memberships: [{ complexId: 'comp_a', complejoId: 'comp_b', role: 'admin' }],
      },
      known
    );
    assert.equal(memConflict.action, 'conflict');
  });

  await t.test('4. buildComplexIdentityAuditReport agrega conteos y buckets por colección', () => {
    const known = new Set(['comp_a']);
    const plans = [
      planComplexRecordMigration('comp_a', { name: 'A' }, null),
      planDocumentComplexIdentityMigration('bookings', 'b1', { complejoId: 'comp_a' }, known),
      planDocumentComplexIdentityMigration('bookings', 'b2', { complexId: 'comp_a' }, known),
      planDocumentComplexIdentityMigration('users', 'u1', { complexId: 'missing' }, known),
      planDocumentComplexIdentityMigration('operations', 'o1', { complexId: 'comp_a', complejoId: 'comp_x' }, known),
      planDocumentComplexIdentityMigration('products', 'p1', { name: 'Sin complejo' }, known),
    ];

    const report = buildComplexIdentityAuditReport(plans);
    assert.equal(report.totalScanned, 6);
    assert.equal(report.createCount, 1);
    assert.equal(report.updateCount, 1);
    assert.equal(report.noopCount, 1);
    assert.equal(report.orphanCount, 1);
    assert.equal(report.conflictCount, 1);
    assert.equal(report.unresolvableCount, 1);
    assert.equal(report.actionablePlans.length, 2);
    assert.equal(report.issues.length, 3);
    assert.equal(report.byCollection.bookings.scanned, 2);
    assert.equal(report.byCollection.bookings.updates, 1);
  });

  await t.test('5. createSharedSubscription deduplica listeners, reproduce caché y libera al último unsub', () => {
    let upstreamSubCount = 0;
    let upstreamUnsubCount = 0;
    let currentEmit: ((val: string[]) => void) | null = null;

    const shared = createSharedSubscription<string[]>((key, emit) => {
      upstreamSubCount += 1;
      currentEmit = (val) => emit([`${key}:${val.join(',')}`]);
      return () => {
        upstreamUnsubCount += 1;
        currentEmit = null;
      };
    });

    assert.equal(shared.getCached('comp_1'), undefined);

    const received1: string[][] = [];
    const received2: string[][] = [];
    const receivedLate: string[][] = [];

    const unsub1 = shared('comp_1', (v) => received1.push(v));
    const unsub2 = shared('comp_1', (v) => received2.push(v));

    assert.equal(upstreamSubCount, 1, 'Dos suscriptores simultáneos comparten 1 listener upstream');
    assert.equal(upstreamUnsubCount, 0);

    currentEmit!(['bk1']);
    assert.deepEqual(received1, [['comp_1:bk1']]);
    assert.deepEqual(received2, [['comp_1:bk1']]);
    assert.deepEqual(shared.getCached('comp_1'), ['comp_1:bk1']);

    // Suscriptor tardío recibe replay inmediato sin abrir nuevo listener upstream
    const unsub3 = shared('comp_1', (v) => receivedLate.push(v));
    assert.equal(upstreamSubCount, 1);
    assert.deepEqual(receivedLate, [['comp_1:bk1']]);

    // Al desuscribir parcialmente, upstream sigue vivo
    unsub1();
    unsub2();
    assert.equal(upstreamUnsubCount, 0);
    assert.deepEqual(shared.getCached('comp_1'), ['comp_1:bk1']);

    // Último unsubscribe cierra upstream y limpia caché del canal
    unsub3();
    assert.equal(upstreamUnsubCount, 1);
    assert.equal(shared.getCached('comp_1'), undefined);

    // Nueva suscripción posterior vuelve a suscribir limpiamente
    const received4: string[][] = [];
    const unsub4 = shared('comp_1', (v) => received4.push(v));
    assert.equal(upstreamSubCount, 2);
    unsub4();
    assert.equal(upstreamUnsubCount, 2);
  });

  await t.test('6. shouldRunClientCascade evita cascadas getDocs innecesarias cuando no cambian identidad/nombre/teléfono', () => {
    // Sin cambios de nombre ni teléfono ni ID previo -> no dispara cascada
    assert.equal(
      shouldRunClientCascade({
        finalClientId: 'u_1',
        oldId: 'u_1',
        oldPhone: '1122334455',
        existingName: 'Juan Pérez',
        existingPhone: '1122334455',
        newName: 'Juan Pérez',
        newPhone: '1122334455',
        isNewOrUnmatched: false,
      }),
      false
    );

    // Cliente nuevo sin referencia previa -> no dispara cascada
    assert.equal(
      shouldRunClientCascade({
        finalClientId: 'u_new',
        newName: 'Nuevo Jugador',
        newPhone: '1144556677',
        isNewOrUnmatched: true,
      }),
      false
    );

    // Cambio de nombre -> dispara cascada
    assert.equal(
      shouldRunClientCascade({
        finalClientId: 'u_1',
        oldId: 'u_1',
        oldPhone: '1122334455',
        existingName: 'Juan Pérez',
        existingPhone: '1122334455',
        newName: 'Juan Ignacio Pérez',
        newPhone: '1122334455',
        isNewOrUnmatched: false,
      }),
      true
    );

    // Cambio de teléfono -> dispara cascada
    assert.equal(
      shouldRunClientCascade({
        finalClientId: 'u_1',
        oldId: 'u_1',
        oldPhone: '1122334455',
        existingName: 'Juan Pérez',
        existingPhone: '1122334455',
        newName: 'Juan Pérez',
        newPhone: '1199887766',
        isNewOrUnmatched: false,
      }),
      true
    );

    // Reemplazo de ID temporal previo -> dispara cascada
    assert.equal(
      shouldRunClientCascade({
        finalClientId: 'u_real',
        oldId: 'derived_phone_1122334455',
        existingName: 'Invitado',
        newName: 'Invitado',
        newPhone: '1122334455',
        isNewOrUnmatched: true,
      }),
      true
    );
  });

  await t.test('7. Finanzas y WeeklyBilling operan estrictamente sobre complexId canónico sin compatibilidad dual', () => {
    const ops = unifyOperations({
      targetId: 'comp_a',
      targetIds: ['comp_a'],
      operations: [
        {
          id: 'op_a',
          complexId: 'comp_a',
          operationType: 'pos_sale',
          contractualAmount: 10000,
          totalCollected: 10000,
          createdAt: '2026-10-15T12:00:00',
        },
        {
          id: 'op_b_canon',
          complexId: 'comp_b',
          operationType: 'pos_sale',
          contractualAmount: 50000,
          totalCollected: 50000,
          createdAt: '2026-10-15T12:00:00',
        },
      ],
      bookings: [],
    });

    assert.deepEqual(ops.map((o) => o.id), ['op_a']);

    const movs = unifyMovements({
      targetId: 'comp_a',
      targetIds: ['comp_a'],
      financialMovements: [
        { id: 'm1', complexId: 'comp_a', flow: 'income', category: 'sale_collection', amount: 10000, paymentMethod: 'cash', createdAt: '2026-10-15T12:00:00' },
        { id: 'm2', complexId: 'comp_b', flow: 'income', category: 'sale_collection', amount: 99999, paymentMethod: 'cash', createdAt: '2026-10-15T12:00:00' },
      ],
    });
    assert.deepEqual(movs.map((m) => m.id), ['m1']);

    const summary = computeComplexFinancialSummary({
      targetComplexIds: ['comp_a'],
      operations: [
        { id: 'op_1', complexId: 'comp_a', contractualAmount: 10000, totalCollected: 10000, amountPending: 0, paymentStatus: 'paid' },
        { id: 'op_2', complexId: 'comp_b', contractualAmount: 99999, totalCollected: 99999, amountPending: 0, paymentStatus: 'paid' },
      ],
      movements: [
        { id: 'm1', complexId: 'comp_a', flow: 'income', amount: 10000, paymentMethod: 'cash' },
        { id: 'm2', complexId: 'comp_b', flow: 'income', amount: 99999, paymentMethod: 'cash' },
      ],
    });
    assert.equal(summary.economicIncome, 10000);
    assert.equal(summary.cashAvailable, 10000);

    const caja = computeCajaPaymentBreakdown({
      targetComplexIds: ['comp_a'],
      periodMovements: movs,
      rawFinancialMovements: [
        { id: 'm1', complexId: 'comp_a', flow: 'income', amount: 10000, paymentMethod: 'cash' },
        { id: 'm2', complexId: 'comp_b', flow: 'income', amount: 99999, paymentMethod: 'cash' },
      ],
    });
    const cajaNet = resolveCajaNetBreakdown(caja);
    assert.equal(cajaNet.netTotal, 10000);

    // WeeklyBilling usa exclusivamente complexId en bookings
    const obligations = calculateWeeklyObligations(
      'comp_a',
      { id: 'comp_a', name: 'Complejo A', clientStatus: 'active', activatedAt: '2026-10-01T12:00:00Z' },
      [
        {
          id: 'bk_a',
          complexId: 'comp_a',
          createdSource: 'jogo',
          date: '2026-10-10',
          status: 'jugado',
          price: 100000,
        } as unknown as Match,
        {
          id: 'bk_b',
          complexId: 'comp_b',
          createdSource: 'jogo',
          date: '2026-10-10',
          status: 'jugado',
          price: 500000,
        } as unknown as Match,
      ],
      new Date('2026-10-15T12:00:00-03:00')
    );

    assert.equal(obligations.length, 1);
    assert.equal(obligations[0].gmv, 100000);
    assert.equal(obligations[0].originalAmountDue, 10000);
  });
});
