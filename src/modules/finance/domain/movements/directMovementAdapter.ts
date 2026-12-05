/**
 * Adaptadores puros para fuentes directas y derivadas en tiempo real de caja:
 * - `/financial_movements` (con agrupación de pagos divididos `_pay_\d+` por flow e idempotencyKey).
 * - `_mov_auto` desde `/operations` con cobro/pago real sin movimiento explícito.
 */

import {
  DEFAULT_COMPLEX_TIMEZONE,
  resolveTemporalTimeZone,
  type TemporalContext
} from '../../../../shared/temporal';
import type {
  FinanceCoverageContext,
  RawBookingSource,
  RawMovementSource,
  RawOperationSource,
  RawPaymentLine,
  ResolvedFinanceDate,
  StructuredPaymentLine,
  UnifiedClientResolver,
  UnifiedMovementRecord
} from '../../types/finance.types';
import { resolveFinanceDateFromCandidates } from '../dateParsing';
import { matchesComplexScope } from '../shared/complexScope';
import { isOperationExpense } from '../shared/legacyClassification';

const SPLIT_IDEMPOTENCY_SUFFIX_REGEX = /_pay_\d+$/;

function toCoverageIdSet(
  input: ReadonlySet<string> | ReadonlyArray<string> | undefined
): ReadonlySet<string> | null {
  if (!input) return null;
  if (input instanceof Set) return input;
  return new Set(Array.from(input, (id) => String(id)));
}

export function normalizeFlow(rawFlow: string | undefined): 'income' | 'expense' {
  return String(rawFlow || 'income').trim().toLowerCase() === 'expense' ? 'expense' : 'income';
}

export function clonePaymentLines(
  lines: RawPaymentLine[] | undefined
): StructuredPaymentLine[] | undefined {
  if (!Array.isArray(lines)) return undefined;
  return lines.map(l => ({
    method: String(l.method || l.paymentMethod || 'cash'),
    ...(l.paymentMethod !== undefined ? { paymentMethod: l.paymentMethod } : {}),
    amount: Number(l.amount || 0)
  }));
}

export function cloneMovementSource(m: RawMovementSource): RawMovementSource {
  return {
    ...m,
    ...(Array.isArray(m.paymentLines) ? { paymentLines: clonePaymentLines(m.paymentLines) } : {})
  };
}

export function cloneOperationSource(op: RawOperationSource): RawOperationSource {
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
  if (groupSize > 1 || lines.length > 1) {
    const distinctMethods = new Set(
      lines.map(l => String(l.paymentMethod || l.method || '').toLowerCase().trim()).filter(Boolean)
    );
    if (distinctMethods.size > 1) return 'mixed';
  }
  return rawMethod || (lines[0] ? String(lines[0].paymentMethod || lines[0].method) : 'cash');
}

interface ParsedMovEntry {
  raw: RawMovementSource;
  flow: 'income' | 'expense';
  resolvedDate: ResolvedFinanceDate;
  baseIdem: string | null;
}

interface MovGroup {
  entries: ParsedMovEntry[];
  flow: 'income' | 'expense';
  baseIdem: string | null;
}

export interface DirectMovementsAdapterResult {
  records: UnifiedMovementRecord[];
  processedMovOperationIds: Set<string>;
}

export function adaptDirectMovements(params: {
  targetId: string;
  targetIds: ReadonlyArray<string>;
  financialMovements: ReadonlyArray<RawMovementSource>;
  operationsMap: ReadonlyMap<string, RawOperationSource>;
  bookingsMap: ReadonlyMap<string, RawBookingSource>;
  resolver: UnifiedClientResolver;
  temporalContext?: TemporalContext;
}): DirectMovementsAdapterResult {
  const {
    targetId,
    targetIds,
    financialMovements,
    operationsMap,
    bookingsMap,
    resolver,
    temporalContext = DEFAULT_COMPLEX_TIMEZONE
  } = params;
  const tz = resolveTemporalTimeZone(temporalContext);

  const records: UnifiedMovementRecord[] = [];
  const processedMovOperationIds = new Set<string>();

  const filteredMovs = financialMovements.filter(
    m => m && m.id !== undefined && m.id !== null && matchesComplexScope(m, targetIds)
  );

  const parsedMovs: ParsedMovEntry[] = filteredMovs.map(m => {
    // Precedencia única documentada: paidAt -> effectiveDate -> createdAt -> updatedAt
    const resolvedDate = resolveFinanceDateFromCandidates([
      m.paidAt,
      m.effectiveDate,
      m.createdAt,
      m.updatedAt
    ], tz);
    const rawIdem = m.idempotencyKey ? String(m.idempotencyKey).trim() : '';
    const baseIdem = rawIdem ? rawIdem.replace(SPLIT_IDEMPOTENCY_SUFFIX_REGEX, '') : null;

    return {
      raw: m,
      flow: normalizeFlow(m.flow),
      resolvedDate,
      baseIdem: baseIdem && baseIdem !== '' ? baseIdem : null
    };
  });

  const movGroups: MovGroup[] = [];
  for (const entry of parsedMovs) {
    const matchedGroup = entry.baseIdem
      ? movGroups.find(
          g => g.flow === entry.flow && g.baseIdem !== null && g.baseIdem === entry.baseIdem
        )
      : undefined;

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

    records.push({
      id: String(firstM.id),
      complexId: targetId,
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

  return {
    records,
    processedMovOperationIds
  };
}

export function adaptAutoMovementsFromOperations(params: {
  targetId: string;
  targetIds: ReadonlyArray<string>;
  operations: ReadonlyArray<RawOperationSource>;
  bookingsMap: ReadonlyMap<string, RawBookingSource>;
  processedMovOperationIds: Set<string>;
  resolver: UnifiedClientResolver;
  temporalContext?: TemporalContext;
  coverageContext?: FinanceCoverageContext;
}): UnifiedMovementRecord[] {
  const {
    targetId,
    targetIds,
    operations,
    bookingsMap,
    processedMovOperationIds,
    resolver,
    temporalContext = DEFAULT_COMPLEX_TIMEZONE,
    coverageContext
  } = params;
  const tz = resolveTemporalTimeZone(temporalContext);

  const partiallyCoveredOpSet = toCoverageIdSet(coverageContext?.partiallyCoveredOperationIds);
  const verifiedMovOpSet = toCoverageIdSet(coverageContext?.verifiedMovementOperationIds);
  const enforceVerifiedOp = Boolean(coverageContext?.hasUnloadedMovements);

  const records: UnifiedMovementRecord[] = [];

  for (const op of operations) {
    if (!op || op.id === undefined || op.id === null) continue;
    if (!matchesComplexScope(op, targetIds)) continue;

    const collected = Number(op.totalCollected ?? op.amount_paid ?? op.collected ?? op.paid ?? 0);
    if (collected <= 0) continue;

    const opId = String(op.id);
    if (
      partiallyCoveredOpSet &&
      (partiallyCoveredOpSet.has(opId) ||
        (op.ticketCode && partiallyCoveredOpSet.has(String(op.ticketCode))))
    ) {
      continue;
    }

    if (
      enforceVerifiedOp &&
      !(
        verifiedMovOpSet &&
        (verifiedMovOpSet.has(opId) ||
          (op.ticketCode && verifiedMovOpSet.has(String(op.ticketCode))))
      )
    ) {
      continue;
    }

    if (
      processedMovOperationIds.has(opId) ||
      (op.ticketCode && processedMovOperationIds.has(String(op.ticketCode)))
    ) {
      continue;
    }

    processedMovOperationIds.add(opId);
    if (op.ticketCode) processedMovOperationIds.add(String(op.ticketCode));

    const isExp = isOperationExpense(op);

    // Precedencia única documentada: paidAt -> effectiveDate -> createdAt -> updatedAt
    const resolvedDate = resolveFinanceDateFromCandidates([
      op.paidAt,
      op.effectiveDate,
      op.createdAt,
      op.updatedAt
    ], tz);

    const linkedDoc =
      (op.bookingId !== undefined && op.bookingId !== null
        ? bookingsMap.get(String(op.bookingId))
        : undefined) ||
      bookingsMap.get(opId.replace(/-booking$/, '')) ||
      null;

    const resolvedName = resolver.resolveName(op, linkedDoc);

    const opLines: StructuredPaymentLine[] =
      op.paymentMethod === 'mixed' && Array.isArray(op.paymentLines) && op.paymentLines.length > 0
        ? (op.paymentLines.filter(l => Number(l.amount || 0) > 0).length > 0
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

    records.push({
      id: `${opId}_mov_auto`,
      complexId: targetId,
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

  return records;
}
