/**
 * Capa pura de dominio para la unificación de movimientos reales de caja.
 *
 * Fuentes integradas (única fuente de verdad para FinanceView y PDF):
 * 1. /financial_movements (movimientos explícitos de caja, con agrupación `_pay_\d+`).
 * 2. _mov_auto desde /operations con `totalCollected > 0` sin movimiento equivalente.
 * 3. /transactions (registro histórico/legado, expandiendo `payments[]` o neto tras fiado).
 * 4. _deposit_legacy desde /bookings activos pagados sin operación ni movimiento previo.
 *
 * Reglas documentadas:
 * - Aislamiento por complejo (compatibilidad histórica): `!complexId || targetIds.includes(complexId)`.
 *   Tolerancia heredada documentada; NO garantiza aislamiento multi-tenant ni amplía excepciones.
 * - Fechas: precedencia determinista sin fallback implícito a `new Date()`.
 *   - Movimientos reales y _mov_auto: `paidAt -> effectiveDate -> createdAt -> updatedAt`.
 *   - Transacciones legado: `paidAt -> createdAt -> date`.
 *   - Cobros heredados de reservas: `paidAt -> createdAt -> created_at -> updatedAt -> date -> startTime -> start_time`.
 * - Métodos de pago: conserva el método estructurado y `paymentLines` individuales;
 *   nunca produce strings compuestos de UI (ej. "Efectivo + Transferencia") como entrada contable.
 * - Inmutabilidad: ningún documento de entrada es mutado; `originalDoc` se copia.
 * - Sin dependencias de React ni Firestore.
 */

import type {
  RawBookingSource,
  RawLegacyTransactionSource,
  RawMovementSource,
  RawOperationSource,
  RawPaymentLine,
  ResolvedFinanceDate,
  StructuredPaymentLine,
  UnifiableFinanceDoc,
  UnifiedClientResolver,
  UnifiedMovementRecord,
  UnifyMovementsParams
} from '../types/finance.types';
import { resolveFinanceDateFromCandidates } from './dateParsing';

const SPLIT_IDEMPOTENCY_SUFFIX_REGEX = /_pay_\d+$/;

const GENERIC_CLIENT_NAMES = new Set([
  '',
  'nn',
  'cliente mostrador',
  'anonimo',
  'anónimo',
  'consumidor final'
]);

function matchesComplexScope(
  doc: { complexId?: string | null; complejoId?: string | null },
  targetIds: ReadonlyArray<string>
): boolean {
  const c = doc.complexId || doc.complejoId;
  // Compatibilidad histórica documentada: !complexId || targetIds.includes(complexId).
  // No constituye una garantía de aislamiento multi-tenant ni debe ampliarse.
  if (!c) return true;
  return targetIds.includes(String(c));
}

function defaultResolveClientName(
  doc: UnifiableFinanceDoc,
  linkedDoc?: RawOperationSource | RawBookingSource | null
): string {
  const tryFields = (src: UnifiableFinanceDoc | null | undefined): string | null => {
    if (!src) return null;
    const candidates: Array<unknown> = [
      'clientName' in src ? src.clientName : undefined,
      'userName' in src ? src.userName : undefined,
      'host_name' in src ? src.host_name : undefined,
      'user_name' in src ? src.user_name : undefined,
      'customerName' in src ? src.customerName : undefined,
      'responsibleName' in src ? src.responsibleName : undefined,
      'name' in src ? src.name : undefined
    ];
    for (const val of candidates) {
      if (typeof val === 'string') {
        const trimmed = val.trim();
        if (!GENERIC_CLIENT_NAMES.has(trimmed.toLowerCase())) {
          return trimmed;
        }
      }
    }
    return null;
  };

  return tryFields(doc) || tryFields(linkedDoc) || 'NN';
}

function clonePaymentLines(lines: RawPaymentLine[] | undefined): StructuredPaymentLine[] | undefined {
  if (!Array.isArray(lines)) return undefined;
  return lines.map(l => ({
    method: String(l.method || l.paymentMethod || 'cash'),
    ...(l.paymentMethod !== undefined ? { paymentMethod: l.paymentMethod } : {}),
    amount: Number(l.amount || 0)
  }));
}

function cloneMovementSource(m: RawMovementSource): RawMovementSource {
  return {
    ...m,
    ...(Array.isArray(m.paymentLines) ? { paymentLines: clonePaymentLines(m.paymentLines) } : {})
  };
}

function cloneOperationSource(op: RawOperationSource): RawOperationSource {
  return {
    ...op,
    ...(Array.isArray(op.paymentLines) ? { paymentLines: clonePaymentLines(op.paymentLines) } : {}),
    ...(op.metadata ? { metadata: { ...op.metadata } } : {})
  };
}

function extractPaymentLinesFromItems(items: ReadonlyArray<RawMovementSource>): StructuredPaymentLine[] {
  const lines: StructuredPaymentLine[] = [];
  for (const item of items) {
    if (item.paymentMethod === 'mixed' && Array.isArray(item.paymentLines) && item.paymentLines.length > 0) {
      const nonZero = item.paymentLines.filter(l => Number(l.amount || 0) > 0);
      const effectiveLines = nonZero.length > 0 ? nonZero : item.paymentLines;
      for (const l of effectiveLines) {
        const rawMethod = String(l.method || l.paymentMethod || 'cash');
        lines.push({
          method: rawMethod,
          paymentMethod: String(l.paymentMethod || l.method || 'cash'),
          amount: Number(l.amount || 0)
        });
      }
    } else {
      const rawMethod = String(item.paymentMethod || 'cash');
      lines.push({
        method: rawMethod,
        paymentMethod: rawMethod,
        amount: Number(item.amount || 0)
      });
    }
  }
  return lines;
}

function resolveStructuredPaymentMethod(
  rawMethod: string | undefined,
  lines: ReadonlyArray<StructuredPaymentLine>,
  groupSize: number
): string {
  if (rawMethod === 'mixed') return 'mixed';
  if (groupSize > 1) {
    const distinctMethods = new Set(
      lines.map(l => String(l.paymentMethod || l.method || '').toLowerCase().trim()).filter(Boolean)
    );
    if (distinctMethods.size > 1) return 'mixed';
  }
  if (lines.length > 1) {
    const distinctMethods = new Set(
      lines.map(l => String(l.paymentMethod || l.method || '').toLowerCase().trim()).filter(Boolean)
    );
    if (distinctMethods.size > 1) return 'mixed';
  }
  return rawMethod || (lines[0] ? String(lines[0].paymentMethod || lines[0].method) : 'cash');
}

function buildOperationsLookupMap(
  operations: ReadonlyArray<RawOperationSource>
): Map<string, RawOperationSource> {
  const map = new Map<string, RawOperationSource>();
  for (const op of operations) {
    if (!op || op.id === undefined || op.id === null) continue;
    const opId = String(op.id);
    map.set(opId, op);
    if (op.ticketCode) map.set(String(op.ticketCode), op);
    if (op.bookingId !== undefined && op.bookingId !== null) {
      const bId = String(op.bookingId);
      map.set(bId, op);
      map.set(`${bId}-booking`, op);
    }
    if (op.legacySaleId) map.set(String(op.legacySaleId), op);
  }
  return map;
}

function buildBookingsLookupMap(
  bookings: ReadonlyArray<RawBookingSource>
): Map<string, RawBookingSource> {
  const map = new Map<string, RawBookingSource>();
  for (const b of bookings) {
    if (!b || b.id === undefined || b.id === null) continue;
    const bId = String(b.id);
    map.set(bId, b);
    map.set(`${bId}-booking`, b);
  }
  return map;
}

function normalizeFlow(rawFlow: string | undefined): 'income' | 'expense' {
  return String(rawFlow || 'income').toLowerCase() === 'expense' ? 'expense' : 'income';
}

export function unifyMovements(params: UnifyMovementsParams): UnifiedMovementRecord[] {
  const {
    targetId,
    targetIds,
    financialMovements,
    operations = [],
    legacyTransactions = [],
    bookings = []
  } = params;

  const resolver: UnifiedClientResolver = params.clientResolver || {
    resolveName: defaultResolveClientName
  };

  const operationsMap = buildOperationsLookupMap(operations);
  const bookingsMap = buildBookingsLookupMap(bookings);
  const list: UnifiedMovementRecord[] = [];
  const processedMovOperationIds = new Set<string>();

  // 1.1 Movimientos reales de /financial_movements
  const filteredMovs = financialMovements.filter(m => m && m.id !== undefined && m.id !== null && matchesComplexScope(m, targetIds));

  interface ParsedMovEntry {
    raw: RawMovementSource;
    flow: 'income' | 'expense';
    resolvedDate: ResolvedFinanceDate;
    baseIdem: string | null;
  }

  const parsedMovs: ParsedMovEntry[] = filteredMovs.map(m => {
    // Precedencia única documentada: paidAt -> effectiveDate -> createdAt -> updatedAt
    const resolvedDate = resolveFinanceDateFromCandidates([
      m.paidAt,
      m.effectiveDate,
      m.createdAt,
      m.updatedAt
    ]);
    const rawIdem = m.idempotencyKey ? String(m.idempotencyKey).trim() : '';
    const baseIdem = rawIdem ? rawIdem.replace(SPLIT_IDEMPOTENCY_SUFFIX_REGEX, '') : null;

    return {
      raw: m,
      flow: normalizeFlow(m.flow),
      resolvedDate,
      baseIdem: baseIdem && baseIdem !== '' ? baseIdem : null
    };
  });

  interface MovGroup {
    entries: ParsedMovEntry[];
    flow: 'income' | 'expense';
    baseIdem: string | null;
  }

  const movGroups: MovGroup[] = [];

  for (const entry of parsedMovs) {
    let matchedGroup: MovGroup | undefined;
    if (entry.baseIdem) {
      matchedGroup = movGroups.find(
        g => g.flow === entry.flow && g.baseIdem !== null && g.baseIdem === entry.baseIdem
      );
    }

    if (matchedGroup) {
      matchedGroup.entries.push(entry);
    } else {
      movGroups.push({
        entries: [entry],
        flow: entry.flow,
        baseIdem: entry.baseIdem
      });
    }
  }

  for (const g of movGroups) {
    const firstEntry = g.entries[0];
    const firstM = firstEntry.raw;

    for (const entry of g.entries) {
      if (entry.raw.operationId) processedMovOperationIds.add(String(entry.raw.operationId));
      if (entry.raw.ticketCode) processedMovOperationIds.add(String(entry.raw.ticketCode));
    }

    const totalAmount = g.entries.reduce((sum, e) => sum + Number(e.raw.amount || 0), 0);
    const structuredLines = extractPaymentLinesFromItems(g.entries.map(e => e.raw));
    const structuredMethod = resolveStructuredPaymentMethod(
      firstM.paymentMethod ? String(firstM.paymentMethod) : undefined,
      structuredLines,
      g.entries.length
    );

    const linkedDoc: RawOperationSource | RawBookingSource | null =
      (firstM.operationId ? operationsMap.get(String(firstM.operationId)) : undefined) ||
      (firstM.bookingId !== undefined && firstM.bookingId !== null
        ? bookingsMap.get(String(firstM.bookingId))
        : undefined) ||
      (firstM.operationId ? bookingsMap.get(String(firstM.operationId)) : undefined) ||
      null;

    const resolvedName = resolver.resolveName(firstM, linkedDoc);

    list.push({
      id: String(firstM.id),
      complexId: targetId,
      complejoId: targetId,
      date: firstEntry.resolvedDate.date,
      hasValidDate: firstEntry.resolvedDate.hasValidDate,
      hasExplicitTime: firstEntry.resolvedDate.hasExplicitTime,
      flow: g.flow,
      category: String(firstM.category || ''),
      amount: totalAmount,
      paymentMethod: structuredMethod,
      paymentLines: structuredLines,
      responsibleName: resolvedName,
      operationId: firstM.operationId ?? null,
      bookingId:
        firstM.bookingId !== undefined && firstM.bookingId !== null
          ? String(firstM.bookingId)
          : null,
      status: firstM.status || 'completed',
      ticketCode: firstM.ticketCode,
      notes: firstM.notes,
      sourceKind: 'financial_movement',
      originalDoc: cloneMovementSource(firstM)
    });
  }

  // 1.2 Movimientos sintetizados (_mov_auto) desde /operations con cobro/pago real sin movimiento explícito
  for (const op of operations) {
    if (!op || op.id === undefined || op.id === null) continue;
    if (!matchesComplexScope(op, targetIds)) continue;

    const collected = Number(op.totalCollected ?? op.amount_paid ?? op.collected ?? op.paid ?? 0);
    if (collected <= 0) continue;

    const opId = String(op.id);
    if (
      processedMovOperationIds.has(opId) ||
      (op.ticketCode && processedMovOperationIds.has(String(op.ticketCode)))
    ) {
      continue;
    }

    processedMovOperationIds.add(opId);
    if (op.ticketCode) processedMovOperationIds.add(String(op.ticketCode));

    const isExp = Boolean(
      op.isExpense ||
      op.operationType === 'expense' ||
      op.operationType === 'purchase' ||
      op.metadata?.isExpense
    );

    // Precedencia única documentada: paidAt -> effectiveDate -> createdAt -> updatedAt
    const resolvedDate = resolveFinanceDateFromCandidates([
      op.paidAt,
      op.effectiveDate,
      op.createdAt,
      op.updatedAt
    ]);

    const linkedDoc =
      (op.bookingId !== undefined && op.bookingId !== null
        ? bookingsMap.get(String(op.bookingId))
        : undefined) ||
      bookingsMap.get(opId.replace(/-booking$/, '')) ||
      null;

    const resolvedName = resolver.resolveName(op, linkedDoc);

    const opLines: StructuredPaymentLine[] =
      op.paymentMethod === 'mixed' && Array.isArray(op.paymentLines) && op.paymentLines.length > 0
        ? (op.paymentLines
            .filter(l => Number(l.amount || 0) > 0)
            .length > 0
            ? op.paymentLines.filter(l => Number(l.amount || 0) > 0)
            : op.paymentLines
          ).map(l => ({
            method: String(l.method || l.paymentMethod || 'cash'),
            paymentMethod: String(l.paymentMethod || l.method || 'cash'),
            amount: Number(l.amount || 0)
          }))
        : [
            {
              method: String(op.paymentMethod || 'cash'),
              paymentMethod: String(op.paymentMethod || 'cash'),
              amount: collected
            }
          ];

    const structuredMethod = resolveStructuredPaymentMethod(
      op.paymentMethod ? String(op.paymentMethod) : undefined,
      opLines,
      1
    );

    const autoCategory = isExp
      ? 'expense_payment'
      : op.operationType === 'court_booking' || op.operationType === 'booking'
        ? 'booking_auto'
        : 'sale_collection';

    list.push({
      id: `${opId}_mov_auto`,
      complexId: targetId,
      complejoId: targetId,
      date: resolvedDate.date,
      hasValidDate: resolvedDate.hasValidDate,
      hasExplicitTime: resolvedDate.hasExplicitTime,
      flow: isExp ? 'expense' : 'income',
      category: autoCategory,
      amount: collected,
      paymentMethod: structuredMethod,
      paymentLines: opLines,
      responsibleName: resolvedName,
      operationId: opId,
      bookingId:
        op.bookingId !== undefined && op.bookingId !== null ? String(op.bookingId) : null,
      status: 'completed',
      ticketCode: op.ticketCode || opId.slice(0, 8).toUpperCase(),
      notes: op.notes || 'Cobro registrado',
      sourceKind: 'auto_from_operation',
      originalDoc: cloneOperationSource(op)
    });
  }

  // 1.3 Movimientos históricos de /transactions no duplicados
  const modernOpIds = new Set(operations.filter(o => o?.id !== undefined && o?.id !== null).map(o => String(o.id)));
  const modernLegacyIds = new Set(
    operations.filter(o => o?.legacySaleId).map(o => String(o.legacySaleId))
  );
  const directMovRefIds = new Set<string>();
  for (const m of financialMovements) {
    if (!m) continue;
    if (m.id !== undefined && m.id !== null) directMovRefIds.add(String(m.id));
    if (m.operationId) directMovRefIds.add(String(m.operationId));
  }

  for (const t of legacyTransactions) {
    if (!t || t.id === undefined || t.id === null) continue;
    if (!matchesComplexScope(t, targetIds)) continue;

    const txId = String(t.id);
    if (
      modernOpIds.has(txId) ||
      modernLegacyIds.has(txId) ||
      processedMovOperationIds.has(txId) ||
      directMovRefIds.has(txId)
    ) {
      continue;
    }

    // Precedencia única documentada: paidAt -> createdAt -> date
    const resolvedDate = resolveFinanceDateFromCandidates([
      t.paidAt,
      t.createdAt,
      t.date
    ]);

    const txTypeLower = String(t.type || '').toLowerCase();
    const isVenta = txTypeLower === 'venta' || txTypeLower === 'income';
    const isGasto =
      txTypeLower === 'expense' ||
      txTypeLower === 'gasto' ||
      txTypeLower === 'egreso' ||
      txTypeLower === 'purchase' ||
      txTypeLower === 'compra';
    const flow: 'income' | 'expense' = isGasto ? 'expense' : 'income';
    const resolvedName = resolver.resolveName(t, null);
    const defaultCategory = t.category || (isVenta ? 'Venta Mostrador' : 'Gasto');

    if (Array.isArray(t.payments) && t.payments.length > 0) {
      t.payments.forEach((p, pIdx) => {
        const pAmt = Number(p.amount || 0);
        const pMethodRaw = String(p.method || p.paymentMethod || 'Efectivo');
        if (pAmt > 0 && pMethodRaw !== 'fiado' && pMethodRaw !== 'pending') {
          list.push({
            id: `${txId}_pay_${pIdx}`,
            complexId: targetId,
            complejoId: targetId,
            date: resolvedDate.date,
            hasValidDate: resolvedDate.hasValidDate,
            hasExplicitTime: resolvedDate.hasExplicitTime,
            flow,
            category: defaultCategory,
            amount: pAmt,
            paymentMethod: pMethodRaw,
            paymentLines: [
              {
                method: pMethodRaw,
                paymentMethod: pMethodRaw,
                amount: pAmt
              }
            ],
            responsibleName: resolvedName,
            operationId: txId,
            bookingId:
              t.bookingId !== undefined && t.bookingId !== null ? String(t.bookingId) : null,
            status: 'completed',
            ticketCode: t.ticketCode || txId.slice(0, 8),
            notes: t.description,
            isLegacy: true,
            sourceKind: 'legacy_transaction'
          });
        }
      });
    } else {
      const tot = Number(t.total ?? t.amount ?? 0);
      let collected = tot;
      if (
        t.paymentStatus === 'fiado' ||
        t.paymentStatus === 'partial' ||
        t.paymentStatus === 'pending' ||
        t.paymentStatus === 'unpaid'
      ) {
        const fiadoAmt = Number(
          t.pendingAmount ?? t.debtAmount ?? (t.paymentStatus === 'unpaid' ? tot : 0)
        );
        collected = Math.max(0, tot - fiadoAmt);
      }

      if (collected > 0) {
        const singleMethod = String(t.paymentMethod || 'Efectivo');
        const lines: StructuredPaymentLine[] =
          singleMethod === 'mixed' && Array.isArray(t.paymentLines) && t.paymentLines.length > 0
            ? t.paymentLines.map(l => ({
                method: String(l.method || l.paymentMethod || 'Efectivo'),
                paymentMethod: String(l.paymentMethod || l.method || 'Efectivo'),
                amount: Number(l.amount || 0)
              }))
            : [
                {
                  method: singleMethod,
                  paymentMethod: singleMethod,
                  amount: collected
                }
              ];

        list.push({
          id: txId,
          complexId: targetId,
          complejoId: targetId,
          date: resolvedDate.date,
          hasValidDate: resolvedDate.hasValidDate,
          hasExplicitTime: resolvedDate.hasExplicitTime,
          flow,
          category: defaultCategory,
          amount: collected,
          paymentMethod: singleMethod,
          paymentLines: lines,
          responsibleName: resolvedName,
          operationId: txId,
          bookingId:
            t.bookingId !== undefined && t.bookingId !== null ? String(t.bookingId) : null,
          status: 'completed',
          ticketCode: t.ticketCode || txId.slice(0, 8),
          notes: t.description,
          isLegacy: true,
          sourceKind: 'legacy_transaction'
        });
      }
    }
  }

  // 1.4 Cobros heredados (_deposit_legacy) de /bookings sin movimiento ni operación previa
  const seenBookingMovs = new Set<string>();
  for (const m of financialMovements) {
    if (!m) continue;
    const opIdStr = m.operationId ? String(m.operationId) : '';
    if (m.bookingId !== undefined && m.bookingId !== null && String(m.bookingId) !== '') {
      seenBookingMovs.add(String(m.bookingId));
    } else if (opIdStr.endsWith('-booking')) {
      seenBookingMovs.add(opIdStr.replace(/-booking$/, ''));
    }
  }
  for (const o of operations) {
    if (!o) continue;
    const opIdStr = String(o.id || '');
    if (o.bookingId !== undefined && o.bookingId !== null && String(o.bookingId) !== '') {
      seenBookingMovs.add(String(o.bookingId));
    } else if (opIdStr.endsWith('-booking')) {
      seenBookingMovs.add(opIdStr.replace(/-booking$/, ''));
    }
  }

  for (const b of bookings) {
    if (!b || b.id === undefined || b.id === null) continue;
    if (!matchesComplexScope(b, targetIds)) continue;

    const bId = String(b.id);
    const bStatus = String(b.status || '').toLowerCase();
    if (bStatus === 'cancelado' || bStatus === 'cancelled') continue;
    if (seenBookingMovs.has(bId)) continue;

    const tot = Number(b.price || b.price_total || 0);
    const isPaid =
      b.payment_status === 'paid' ||
      b.paymentStatus === 'paid' ||
      b.payment_status === 'pagado';
    const rawPaid = Number(b.amount_paid ?? b.deposit ?? 0);
    const effectivePaid = isPaid ? (rawPaid > 0 ? Math.max(rawPaid, tot) : tot) : rawPaid;

    if (effectivePaid > 0) {
      // Precedencia única normalizada:
      // paidAt -> createdAt -> created_at -> updatedAt -> date -> startTime -> start_time
      const resolvedDate = resolveFinanceDateFromCandidates([
        b.paidAt,
        b.createdAt,
        b.created_at,
        b.updatedAt,
        b.date,
        b.startTime,
        b.start_time
      ]);

      const resolvedName = resolver.resolveName(b, null);
      const isFullSettlement = effectivePaid >= tot && tot > 0;
      const courtLabel = b.courtName || b.court_name || 'Cancha';

      list.push({
        id: `${bId}_deposit_legacy`,
        complexId: targetId,
        complejoId: targetId,
        date: resolvedDate.date,
        hasValidDate: resolvedDate.hasValidDate,
        hasExplicitTime: resolvedDate.hasExplicitTime,
        flow: 'income',
        category: isFullSettlement ? 'booking_settlement' : 'booking_deposit',
        amount: effectivePaid,
        paymentMethod: 'Efectivo',
        paymentLines: [
          {
            method: 'Efectivo',
            paymentMethod: 'Efectivo',
            amount: effectivePaid
          }
        ],
        responsibleName: resolvedName,
        operationId: `${bId}-booking`,
        bookingId: bId,
        status: 'completed',
        ticketCode: `B-${bId.slice(0, 6).toUpperCase()}`,
        notes: `Cobro reserva ${courtLabel}`,
        isLegacy: true,
        sourceKind: 'legacy_booking'
      });
    }
  }

  // Deduplicación final por id conservando primera ocurrencia y orden descendente determinista.
  const uniqueMap = new Map<string, UnifiedMovementRecord>();
  for (const item of list) {
    if (!uniqueMap.has(item.id)) {
      uniqueMap.set(item.id, item);
    }
  }

  return Array.from(uniqueMap.values()).sort((a, b) => {
    if (a.date && b.date) {
      return b.date.getTime() - a.date.getTime();
    }
    if (a.date && !b.date) return -1;
    if (!a.date && b.date) return 1;
    return 0;
  });
}
