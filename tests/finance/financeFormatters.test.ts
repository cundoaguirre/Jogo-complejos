import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  cleanFinanceText,
  formatMovementCategoryLabel,
  formatMovementPaymentLabel,
  formatPaymentMethodName,
  formatTimelineGroupDate,
  isGenericExpenseCategory,
  resolveFinanceCourtName,
  resolveFinanceRowDisplay,
  resolveCajaNetBreakdown,
  resolveTrendBadgeState
} from '../../src/modules/finance/formatters/financeDisplayFormatters';
import type { Court } from '../../src/types';

test('JOGO SAAS — FINANZAS HITO 2: financeDisplayFormatters', async (t) => {
  const sampleCourts: Court[] = [
    { id: 'c1', name: 'El Maracaná', sport: 'Fútbol 5', surface: 'Sintético', price: 20000 } as Court,
    { id: 'c2', name: 'Central', sport: 'Pádel', surface: 'Cristal', price: 15000 } as Court
  ];

  await t.test('resolveFinanceCourtName prioriza reserva vinculada, id de cancha y patrones textuales', () => {
    assert.equal(
      resolveFinanceCourtName({}, { courtName: 'El Maracaná' }, undefined, sampleCourts),
      'El Maracaná'
    );
    assert.equal(
      resolveFinanceCourtName({ courtId: 'c2' }, undefined, undefined, sampleCourts),
      'Central'
    );
    assert.equal(
      resolveFinanceCourtName({ notes: 'Alquiler Cancha (El Maracaná) - Turno 20:00' }, undefined, undefined, sampleCourts),
      'El Maracaná'
    );
    assert.equal(resolveFinanceCourtName({}, undefined, undefined, sampleCourts), 'Cancha');
  });

  await t.test('cleanFinanceText y isGenericExpenseCategory limpian etiquetas redundantes', () => {
    assert.equal(cleanFinanceText('Efectivo - Luz y Gas (cash)'), 'Luz y Gas');
    assert.equal(cleanFinanceText('Pago de gasto - Mantenimiento - Transferencia'), 'Mantenimiento');
    assert.equal(isGenericExpenseCategory('Pago de Gastos'), true);
    assert.equal(isGenericExpenseCategory('Servicios'), false);
  });

  await t.test('resolveFinanceRowDisplay clasifica reserva, compra, gasto, mostrador y estado cancelado', () => {
    const bookingRow = resolveFinanceRowDisplay(
      { id: 'b1-booking', operationType: 'court_booking', clientName: 'Lucas', status: 'cancelled' },
      undefined,
      { courtId: 'c1', status: 'cancelado', clientName: 'Lucas Pérez' },
      sampleCourts
    );
    assert.deepEqual(bookingRow, {
      kind: 'booking',
      title: 'Reserva (El Maracaná)',
      subtitle: 'Lucas Pérez',
      isCancelled: true
    });

    const purchaseRow = resolveFinanceRowDisplay(
      { id: 'p1', operationType: 'purchase', entityName: 'Distribuidora Sur' },
      undefined,
      undefined,
      sampleCourts
    );
    assert.deepEqual(purchaseRow, {
      kind: 'purchase',
      title: 'Compra de mercadería',
      subtitle: 'Distribuidora Sur',
      isCancelled: false
    });

    const expenseRow = resolveFinanceRowDisplay(
      { id: 'e1', flow: 'expense', category: 'Servicios', concept: 'Pago de gasto - Edesur (Efectivo)' },
      undefined,
      undefined,
      sampleCourts
    );
    assert.deepEqual(expenseRow, {
      kind: 'expense',
      title: 'Servicios',
      subtitle: 'Edesur',
      isCancelled: false
    });

    const posRow = resolveFinanceRowDisplay(
      { id: 's1', clientName: 'Cliente Mostrador' },
      undefined,
      undefined,
      sampleCourts
    );
    assert.deepEqual(posRow, {
      kind: 'pos',
      title: 'Mostrador',
      subtitle: 'NN',
      isCancelled: false
    });
  });

  await t.test('formatPaymentMethodName, formatMovementCategoryLabel y formatMovementPaymentLabel', () => {
    assert.equal(formatPaymentMethodName('mercado_pago'), 'Mercado Pago');
    assert.equal(formatPaymentMethodName('transfer'), 'Transferencia');
    assert.equal(formatMovementCategoryLabel('booking_deposit'), 'Seña Alquiler Cancha');
    assert.equal(formatMovementCategoryLabel('booking_auto', 'court_booking'), 'Cobro Alquiler Cancha');
    assert.equal(
      formatMovementPaymentLabel('mixed', [
        { method: 'cash', amount: 5000 },
        { method: 'transfer', amount: 10000 }
      ]),
      'Efectivo + Transferencia'
    );
  });

  await t.test('formatTimelineGroupDate formatea Hoy, Ayer y fechas pasadas', () => {
    const now = new Date();
    assert.deepEqual(formatTimelineGroupDate(now), { key: 'hoy', label: 'Hoy' });
    const yesterday = new Date(now.getTime() - 24 * 3600 * 1000);
    assert.deepEqual(formatTimelineGroupDate(yesterday), { key: 'ayer', label: 'Ayer' });
    const fixed = new Date(2026, 3, 15, 12, 0, 0);
    assert.equal(formatTimelineGroupDate(fixed).key, '2026-04-15');
    assert.equal(formatTimelineGroupDate(fixed).label, '15 Abril');
  });

  await t.test('resolveTrendBadgeState oculta variaciones 0%, respeta semántica económica y casos borde', () => {
    // Variación igual a cero -> no renderizar badge (ni visible ni oculto)
    assert.equal(
      resolveTrendBadgeState({ indicator: 'income', currentValue: 0, previousValue: 0 }),
      null
    );
    assert.equal(
      resolveTrendBadgeState({ indicator: 'expense', currentValue: 10000, previousValue: 10000 }),
      null
    );
    assert.equal(
      resolveTrendBadgeState({ indicator: 'net', currentValue: 1000, previousValue: 1002 }),
      null
    );
    assert.equal(
      resolveTrendBadgeState({
        indicator: 'cash',
        currentValue: 500,
        previousValue: 500,
        isAmountsHidden: true
      }),
      null
    );

    // Ingresos, Neto, Caja: aumento = favorable (azul), caída = desfavorable (rojo)
    assert.deepEqual(
      resolveTrendBadgeState({ indicator: 'income', currentValue: 15000, previousValue: 10000 }),
      { pct: '+50%', text: '+50%', rawPct: 50, isFavorable: true }
    );
    assert.deepEqual(
      resolveTrendBadgeState({ indicator: 'income', currentValue: 7500, previousValue: 10000 }),
      { pct: '-25%', text: '-25%', rawPct: -25, isFavorable: false }
    );
    assert.deepEqual(
      resolveTrendBadgeState({ indicator: 'net', currentValue: 20000, previousValue: 10000 }),
      { pct: '+100%', text: '+100%', rawPct: 100, isFavorable: true }
    );
    assert.deepEqual(
      resolveTrendBadgeState({ indicator: 'net', currentValue: 5000, previousValue: 10000 }),
      { pct: '-50%', text: '-50%', rawPct: -50, isFavorable: false }
    );
    assert.deepEqual(
      resolveTrendBadgeState({ indicator: 'cash', currentValue: 30000, previousValue: 20000 }),
      { pct: '+50%', text: '+50%', rawPct: 50, isFavorable: true }
    );
    assert.deepEqual(
      resolveTrendBadgeState({ indicator: 'cash', currentValue: 10000, previousValue: 20000 }),
      { pct: '-50%', text: '-50%', rawPct: -50, isFavorable: false }
    );

    // Egresos: aumento = desfavorable (rojo), disminución = favorable (azul)
    assert.deepEqual(
      resolveTrendBadgeState({ indicator: 'expense', currentValue: 15000, previousValue: 10000 }),
      { pct: '+50%', text: '+50%', rawPct: 50, isFavorable: false }
    );
    assert.deepEqual(
      resolveTrendBadgeState({ indicator: 'expense', currentValue: 7500, previousValue: 10000 }),
      { pct: '-25%', text: '-25%', rawPct: -25, isFavorable: true }
    );
    assert.deepEqual(
      resolveTrendBadgeState({ indicator: 'expense', currentValue: 5000, previousValue: 0 }),
      { pct: '+100%', text: '+100%', rawPct: 100, isFavorable: false }
    );

    // Valores negativos (ej. Neto / Caja): mejora de -$1000 a -$500 = favorable (azul); empeora de -$1000 a -$2000 = desfavorable (rojo)
    assert.deepEqual(
      resolveTrendBadgeState({ indicator: 'net', currentValue: -500, previousValue: -1000 }),
      { pct: '-50%', text: '-50%', rawPct: -50, isFavorable: true }
    );
    assert.deepEqual(
      resolveTrendBadgeState({ indicator: 'net', currentValue: -2000, previousValue: -1000 }),
      { pct: '+100%', text: '+100%', rawPct: 100, isFavorable: false }
    );
    assert.equal(
      resolveTrendBadgeState({ indicator: 'net', currentValue: -5000, previousValue: 0 }),
      null
    );

    // Ausencia de período anterior / datos inválidos: nunca inventar 0%
    assert.equal(
      resolveTrendBadgeState({
        indicator: 'income',
        currentValue: 10000,
        previousValue: 0,
        hasPreviousPeriod: false
      }),
      null
    );
    assert.equal(
      resolveTrendBadgeState({
        indicator: 'income',
        currentValue: Number.NaN,
        previousValue: 1000
      }),
      null
    );

    // Modo oculto (ojo activo) mantiene color económico y enmascara texto si variación != 0
    assert.deepEqual(
      resolveTrendBadgeState({
        indicator: 'expense',
        currentValue: 15000,
        previousValue: 10000,
        isAmountsHidden: true
      }),
      { pct: '+50%', text: '••%', rawPct: 50, isFavorable: false }
    );
  });

  await t.test('resolveCajaNetBreakdown calcula saldo neto por medio de pago (Etapa 4.1)', () => {
    // Caso A — Solo entradas
    const caseA = resolveCajaNetBreakdown({
      incomes: [
        { key: 'cash', label: 'Efectivo', amount: 100000 },
        { key: 'transfer', label: 'Transferencia', amount: 50000 }
      ],
      expenses: [],
      expensesTotal: 0,
      hasMovements: true
    });
    assert.equal(caseA.hasMovements, true);
    assert.equal(caseA.netTotal, 150000);
    assert.deepEqual(
      caseA.rows.map((r) => ({ key: r.key, label: r.label, amount: r.amount })),
      [
        { key: 'cash', label: 'Efectivo', amount: 100000 },
        { key: 'transfer', label: 'Transferencia', amount: 50000 }
      ]
    );

    // Caso B — Entradas y salidas (incluye medio con neto $0 cuando tuvo entradas y salidas iguales)
    const caseB = resolveCajaNetBreakdown({
      incomes: [
        { key: 'cash', label: 'Efectivo', amount: 100000 },
        { key: 'transfer', label: 'Transferencia', amount: 50000 },
        { key: 'card', label: 'Tarjeta', amount: 30000 }
      ],
      expenses: [
        { key: 'cash', label: 'Efectivo', amount: 70000 },
        { key: 'card', label: 'Tarjeta', amount: 30000 }
      ],
      expensesTotal: 100000,
      hasMovements: true
    });
    assert.equal(caseB.hasMovements, true);
    assert.equal(caseB.netTotal, 80000);
    assert.deepEqual(
      caseB.rows.map((r) => ({ key: r.key, label: r.label, amount: r.amount })),
      [
        { key: 'cash', label: 'Efectivo', amount: 30000 },
        { key: 'transfer', label: 'Transferencia', amount: 50000 },
        { key: 'card', label: 'Tarjeta', amount: 0 }
      ]
    );

    // Medio únicamente con salidas en el período -> neto negativo
    const onlyOut = resolveCajaNetBreakdown({
      incomes: [{ key: 'cash', label: 'Efectivo', amount: 20000 }],
      expenses: [{ key: 'transfer', label: 'Transferencia', amount: 60000 }],
      expensesTotal: 60000,
      hasMovements: true
    });
    assert.equal(onlyOut.netTotal, -40000);
    assert.deepEqual(
      onlyOut.rows.map((r) => ({ key: r.key, label: r.label, amount: r.amount })),
      [
        { key: 'cash', label: 'Efectivo', amount: 20000 },
        { key: 'transfer', label: 'Transferencia', amount: -60000 }
      ]
    );

    // Sin movimientos
    const empty = resolveCajaNetBreakdown({
      incomes: [],
      expenses: [],
      expensesTotal: 0,
      hasMovements: false
    });
    assert.deepEqual(empty, { rows: [], netTotal: 0, hasMovements: false });
  });
});
