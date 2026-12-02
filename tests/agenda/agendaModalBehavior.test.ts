import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyAndSortAgendaMatches,
  getActiveMatchesForOperationalDate,
} from '../../src/modules/agenda/domain/agendaTemporalHelpers';
import { toBookingMethod } from '../../src/modules/agenda/hooks/useCreateMatchModal';
import { normalizeComplexSchedule } from '../../src/shared/temporal';
import type { FinancialPaymentMethod, Match } from '../../src/types';

/**
 * Replica exactamente las reglas de cálculo, validación de piso al editar,
 * asignación de deltas y normalización de ticket/cancelación de Agenda
 * (`useCreateMatchModal.ts` y `App.tsx` `selectedMatchOperation`) sin DOM.
 */

interface PaymentBlock {
  id: string;
  method: 'Efectivo' | 'Transferencia' | 'Crédito' | 'Pendiente';
  amount: number | '';
}

function mapMethod(m: string): FinancialPaymentMethod {
  const lower = m.toLowerCase();
  if (lower.includes('transf') || lower === 'transfer') return 'transfer';
  if (lower.includes('crédito') || lower.includes('tarjeta') || lower === 'credit')
    return 'credit';
  return 'cash';
}

function evaluatePaymentSubmission(params: {
  isEditing: boolean;
  previousDeposit: number;
  priceTotal: number;
  payments: PaymentBlock[];
  hasClient: boolean;
  isCancelled?: boolean;
}) {
  const {
    isEditing,
    previousDeposit,
    priceTotal,
    payments,
    hasClient,
    isCancelled = false,
  } = params;

  const totalAssigned = payments.reduce((sum, p) => sum + (Number(p.amount) || 0), 0);
  const diff = totalAssigned - priceTotal;
  const isSobra = priceTotal > 0 && diff > 0.01;
  const isFalta = priceTotal > 0 && diff < -0.01;
  const sobrante = Math.max(0, diff);
  const faltante = Math.max(0, -diff);

  if (!isCancelled && priceTotal > 0 && isFalta) {
    return {
      ok: false as const,
      error: `Faltan $${faltante.toLocaleString()} por asignar`,
    };
  }

  const finalPayments = [...payments];
  if (!isCancelled && priceTotal > 0 && isSobra) {
    const cashIdx = finalPayments.map((p) => p.method).lastIndexOf('Efectivo');
    const targetIdx = cashIdx >= 0 ? cashIdx : finalPayments.length - 1;
    const curAmt = Number(finalPayments[targetIdx]?.amount) || 0;
    finalPayments[targetIdx] = {
      ...finalPayments[targetIdx],
      amount: Math.max(0, curAmt - sobrante),
    };
  }

  const hasPending = finalPayments.some(
    (p) => p.method === 'Pendiente' && (Number(p.amount) || 0) > 0
  );
  if (!isCancelled && hasPending && !hasClient) {
    return {
      ok: false as const,
      error: 'Es obligatorio seleccionar o ingresar un cliente cuando hay saldo pendiente.',
    };
  }

  const paidAmount = finalPayments
    .filter((p) => p.method !== 'Pendiente')
    .reduce((s, p) => s + (Number(p.amount) || 0), 0);
  const pendingAmount = finalPayments
    .filter((p) => p.method === 'Pendiente')
    .reduce((s, p) => s + (Number(p.amount) || 0), 0);

  if (!isCancelled && isEditing && previousDeposit > 0) {
    if (priceTotal > 0 && priceTotal + 0.01 < previousDeposit) {
      return {
        ok: false as const,
        error: 'El nuevo precio no puede ser menor al importe ya cobrado.',
      };
    }
    if (paidAmount + 0.01 < previousDeposit) {
      return {
        ok: false as const,
        error: 'No podés reducir los cobros ya registrados.',
      };
    }
  }

  const paidPayments = finalPayments
    .filter((p) => p.method !== 'Pendiente' && (Number(p.amount) || 0) > 0)
    .map((p) => ({
      amount: Number(p.amount),
      paymentMethod: mapMethod(p.method),
    }));

  const deltaPaid = isEditing
    ? Math.max(0, Number((paidAmount - previousDeposit).toFixed(2)))
    : paidAmount;

  let deltaPayments = paidPayments;
  if (isEditing) {
    let remainingToSkip = previousDeposit;
    deltaPayments = [];
    for (const p of paidPayments) {
      if (remainingToSkip >= p.amount) {
        remainingToSkip -= p.amount;
      } else if (remainingToSkip > 0) {
        deltaPayments.push({
          ...p,
          amount: Number((p.amount - remainingToSkip).toFixed(2)),
        });
        remainingToSkip = 0;
      } else {
        deltaPayments.push(p);
      }
    }
  }

  const effectiveTotalPaid = isEditing ? Math.max(previousDeposit, paidAmount) : paidAmount;
  const paymentStatus = isCancelled
    ? 'cancelled'
    : effectiveTotalPaid >= priceTotal && priceTotal > 0
    ? 'pagado'
    : effectiveTotalPaid > 0
    ? 'seña'
    : 'pendiente';

  return {
    ok: true as const,
    paidAmount: effectiveTotalPaid,
    pendingAmount,
    deltaPaid,
    deltaPayments,
    paymentStatus,
    paidPayments,
  };
}

function buildSelectedMatchOperationPreview(m: any) {
  const tot = Number(m.price_total || m.price || 0);
  const paid = Number(m.amount_paid || m.deposit || 0);
  const isCancelledBooking =
    m.status === 'cancelado' ||
    m.status === 'cancelled' ||
    m.status === 'canceled' ||
    String(m.paymentStatus || m.payment_status || '')
      .toLowerCase()
      .startsWith('cancelled');
  const pending = isCancelledBooking ? 0 : Math.max(0, tot - paid);
  return {
    id: `${m.id}-booking`,
    contractualAmount: tot,
    totalCollected: paid,
    amountPending: pending,
    status: m.status,
    paymentStatus: isCancelledBooking
      ? m.paymentStatus || m.payment_status || 'cancelled'
      : pending === 0 && tot > 0
      ? 'paid'
      : paid > 0
      ? 'partial'
      : 'pending',
    currentAccountAssigned: !isCancelledBooking && pending > 0,
    currentAccountDebtAmount: pending,
  };
}

test('agendaModalBehavior - pagos, edición, cliente rápido, cancelaciones y ticket', async (t) => {
  await t.test('1. Pago completo, seña parcial, mixto y bloqueo de saldo pendiente sin cliente', () => {
    // Pago completo
    const full = evaluatePaymentSubmission({
      isEditing: false,
      previousDeposit: 0,
      priceTotal: 20000,
      payments: [{ id: '1', method: 'Efectivo', amount: 20000 }],
      hasClient: false,
    });
    assert.equal(full.ok, true);
    if (full.ok) {
      assert.equal(full.paymentStatus, 'pagado');
      assert.equal(full.paidAmount, 20000);
      assert.equal(full.pendingAmount, 0);
    }

    // Saldo pendiente sin cliente -> bloqueado
    const missingClient = evaluatePaymentSubmission({
      isEditing: false,
      previousDeposit: 0,
      priceTotal: 20000,
      payments: [
        { id: '1', method: 'Efectivo', amount: 5000 },
        { id: '2', method: 'Pendiente', amount: 15000 },
      ],
      hasClient: false,
    });
    assert.equal(missingClient.ok, false);

    // Pago mixto válido con cliente
    const mixed = evaluatePaymentSubmission({
      isEditing: false,
      previousDeposit: 0,
      priceTotal: 20000,
      payments: [
        { id: '1', method: 'Efectivo', amount: 7000 },
        { id: '2', method: 'Transferencia', amount: 8000 },
        { id: '3', method: 'Pendiente', amount: 5000 },
      ],
      hasClient: true,
    });
    assert.equal(mixed.ok, true);
    if (mixed.ok) {
      assert.equal(mixed.paymentStatus, 'seña');
      assert.equal(mixed.paidAmount, 15000);
      assert.equal(mixed.pendingAmount, 5000);
      assert.deepEqual(mixed.paidPayments, [
        { amount: 7000, paymentMethod: 'cash' },
        { amount: 8000, paymentMethod: 'transfer' },
      ]);
    }
  });

  await t.test('2. Edición de pagos: cálculo de deltaPayments y protección contra reducción debajo de lo ya cobrado', () => {
    // Bloquea reducir lo ya cobrado ($10.000 -> $6.000)
    const lowerPaid = evaluatePaymentSubmission({
      isEditing: true,
      previousDeposit: 10000,
      priceTotal: 20000,
      payments: [
        { id: '1', method: 'Efectivo', amount: 6000 },
        { id: '2', method: 'Pendiente', amount: 14000 },
      ],
      hasClient: true,
    });
    assert.equal(lowerPaid.ok, false);

    // Bloquea bajar precio debajo de lo ya cobrado ($10.000 -> precio $8.000)
    const lowerPrice = evaluatePaymentSubmission({
      isEditing: true,
      previousDeposit: 10000,
      priceTotal: 8000,
      payments: [{ id: '1', method: 'Efectivo', amount: 8000 }],
      hasClient: true,
    });
    assert.equal(lowerPrice.ok, false);

    // Permite agregar cobro parcial en edición sin duplicar el importe previo
    const addedPayment = evaluatePaymentSubmission({
      isEditing: true,
      previousDeposit: 10000,
      priceTotal: 20000,
      payments: [
        { id: '1', method: 'Efectivo', amount: 10000 },
        { id: '2', method: 'Crédito', amount: 10000 },
      ],
      hasClient: true,
    });
    assert.equal(addedPayment.ok, true);
    if (addedPayment.ok) {
      assert.equal(addedPayment.paymentStatus, 'pagado');
      assert.equal(addedPayment.deltaPaid, 10000);
      assert.deepEqual(addedPayment.deltaPayments, [{ amount: 10000, paymentMethod: 'credit' }]);
    }
  });

  await t.test('3. Mapeo de métodos de pago en Agenda (Tarjeta -> Crédito, Fiado -> Pendiente)', () => {
    assert.equal(toBookingMethod('Tarjeta'), 'Crédito');
    assert.equal(toBookingMethod('Credito'), 'Crédito');
    assert.equal(toBookingMethod('Transferencia'), 'Transferencia');
    assert.equal(toBookingMethod('Fiado'), 'Pendiente');
    assert.equal(toBookingMethod('Pendiente'), 'Pendiente');
    assert.equal(toBookingMethod(undefined), 'Efectivo');
  });

  await t.test('4. Reservas canceladas desaparecen de la grilla activa, aparecen en pestaña Cancelados y muestran saldo $0 en Ticket', () => {
    const schedule = normalizeComplexSchedule({
      hours: [{ day: 'Martes', open: true, start: '14:00', end: '00:00' }],
    });

    const baseActive: Match = {
      id: 'm_act',
      court_id: 'c1',
      courtId: 'c1',
      court_name: 'Cancha 1',
      host_id: 'u1',
      host_name: 'Activo',
      host_phone: '111',
      date: '2026-12-01',
      startTime: '18:00',
      endTime: '19:00',
      start_time: '2026-12-01T18:00:00',
      end_time: '2026-12-01T19:00:00',
      durationMinutes: 60,
      is_open: false,
      max_players: 4,
      price_total: 20000,
      price: 20000,
      status: 'confirmado',
      payment_status: 'paid',
      amount_paid: 20000,
      player_count: 4,
      players: [],
    };

    const cancelledMatch: Match = {
      ...baseActive,
      id: 'm_canc',
      host_name: 'Cancelado',
      status: 'cancelado',
      payment_status: 'cancelled_partial_refund' as any,
      amount_paid: 6000,
    };

    const activeForGrid = getActiveMatchesForOperationalDate(
      [baseActive, cancelledMatch],
      '2026-12-01',
      schedule
    );
    assert.deepEqual(
      activeForGrid.map((item) => item.match.id),
      ['m_act']
    );

    const classified = classifyAndSortAgendaMatches(
      [baseActive, cancelledMatch],
      schedule,
      Date.UTC(2026, 11, 1, 12, 0)
    );
    assert.deepEqual(
      classified.cancelados.map((item) => item.match.id),
      ['m_canc']
    );
    assert.deepEqual(
      classified.proximos.map((item) => item.match.id),
      ['m_act']
    );

    const ticketOp = buildSelectedMatchOperationPreview(cancelledMatch);
    assert.equal(ticketOp.amountPending, 0);
    assert.equal(ticketOp.currentAccountAssigned, false);
    assert.equal(ticketOp.currentAccountDebtAmount, 0);
    assert.equal(ticketOp.status, 'cancelado');
  });
});
