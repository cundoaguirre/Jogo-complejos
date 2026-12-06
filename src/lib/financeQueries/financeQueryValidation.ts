import { resolveTemporalTimeZone } from '../../shared/temporal';
import { BookingQueryError } from '../bookings';
import {
  FinanceQueryError,
  type FinanceHistoryCursor,
  type FinanceQueryCollection,
  type FinanceQueryOperation,
  type FinanceTimeWindow,
} from './financeQueryTypes';

export const DEFAULT_FINANCE_PAGE_SIZE = 10;
export const MAX_FINANCE_PAGE_SIZE = 200;

export function assertValidFinanceComplexId(
  complexId: unknown,
  operation: FinanceQueryOperation
): string {
  const clean = typeof complexId === 'string' ? complexId.trim() : String(complexId ?? '').trim();
  if (!clean) {
    throw new FinanceQueryError('complexId inválido: se requiere un identificador de complejo no vacío.', {
      code: 'invalid-argument',
      operation,
    });
  }
  if (clean.includes('/')) {
    throw new FinanceQueryError(`complexId inválido "${clean}": no puede contener "/".`, {
      code: 'invalid-argument',
      operation,
      complexId: clean,
    });
  }
  return clean;
}

export function assertValidFinanceDocId(
  docId: unknown,
  complexId: string,
  collection: FinanceQueryCollection,
  operation: FinanceQueryOperation = 'fetch_by_id'
): string {
  const clean = typeof docId === 'string' ? docId.trim() : String(docId ?? '').trim();
  if (!clean || clean.includes('/')) {
    throw new FinanceQueryError(
      `Identificador de documento inválido en ${collection}: se requiere un ID válido sin "/".`,
      {
        code: 'invalid-argument',
        operation,
        collection,
        complexId,
        docId: clean || undefined,
      }
    );
  }
  return clean;
}

export function assertValidFinanceTimeWindow(
  startMs: unknown,
  endMs: unknown,
  timeZoneInput: unknown,
  complexId: string,
  operation: FinanceQueryOperation = 'fetch_window'
): FinanceTimeWindow {
  if (
    typeof startMs !== 'number' ||
    !Number.isFinite(startMs) ||
    typeof endMs !== 'number' ||
    !Number.isFinite(endMs)
  ) {
    throw new FinanceQueryError('Ventana temporal financiera inválida: startMs y endMs deben ser números finitos.', {
      code: 'invalid-argument',
      operation,
      complexId,
    });
  }

  if (startMs > endMs) {
    throw new FinanceQueryError(
      `Ventana temporal financiera inválida: startMs (${startMs}) es posterior a endMs (${endMs}).`,
      {
        code: 'invalid-argument',
        operation,
        complexId,
      }
    );
  }

  const timeZone = resolveTemporalTimeZone(
    typeof timeZoneInput === 'string' ? { timeZone: timeZoneInput } : (timeZoneInput as any)
  );

  const fmtDate = (ms: number): string => {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date(ms));
    const y = parts.find((p) => p.type === 'year')?.value ?? '1970';
    const m = parts.find((p) => p.type === 'month')?.value ?? '01';
    const d = parts.find((p) => p.type === 'day')?.value ?? '01';
    return `${y}-${m}-${d}`;
  };

  return {
    startMs,
    endMs,
    startDate: fmtDate(startMs),
    endDate: fmtDate(endMs),
    timeZone,
  };
}

export function assertValidFinancePageSize(
  pageSize: unknown,
  complexId: string,
  operation: FinanceQueryOperation = 'fetch_history_page'
): number {
  if (pageSize === undefined || pageSize === null) {
    return DEFAULT_FINANCE_PAGE_SIZE;
  }
  if (
    typeof pageSize !== 'number' ||
    !Number.isInteger(pageSize) ||
    pageSize < 1 ||
    pageSize > MAX_FINANCE_PAGE_SIZE
  ) {
    throw new FinanceQueryError(
      `pageSize inválido (${String(pageSize)}): debe ser un entero entre 1 y ${MAX_FINANCE_PAGE_SIZE}.`,
      {
        code: 'invalid-argument',
        operation,
        complexId,
      }
    );
  }
  return pageSize;
}

export function assertValidFinanceHistoryCursor(
  cursor: unknown,
  complexId: string,
  target: 'movements' | 'operations'
): FinanceHistoryCursor | null {
  if (cursor === undefined || cursor === null) return null;
  const candidate = cursor as Partial<FinanceHistoryCursor>;
  const hasInvalidAfterMs =
    candidate?.afterMs !== undefined &&
    candidate?.afterMs !== null &&
    (typeof candidate.afterMs !== 'number' || !Number.isFinite(candidate.afterMs));
  if (
    !candidate ||
    typeof candidate !== 'object' ||
    candidate.complexId !== complexId ||
    candidate.target !== target ||
    typeof candidate.beforeMs !== 'number' ||
    !Number.isFinite(candidate.beforeMs) ||
    hasInvalidAfterMs
  ) {
    throw new FinanceQueryError(
      `Cursor de historial financiero inválido para "${target}" en complejo "${complexId}".`,
      {
        code: candidate?.complexId && candidate.complexId !== complexId ? 'complex-mismatch' : 'invalid-argument',
        operation: 'fetch_history_page',
        collection: target === 'movements' ? 'financial_movements' : 'operations',
        complexId,
      }
    );
  }
  return candidate as FinanceHistoryCursor;
}

export function toFinanceQueryError(
  error: unknown,
  context: {
    operation: FinanceQueryOperation;
    collection?: FinanceQueryCollection;
    complexId?: string;
    docId?: string;
  }
): FinanceQueryError {
  if (error instanceof FinanceQueryError) {
    return error;
  }
  if (error instanceof BookingQueryError) {
    return new FinanceQueryError(error.message, {
      code: error.code,
      firestoreCode: error.firestoreCode,
      operation: context.operation,
      collection: context.collection ?? 'bookings',
      complexId: error.complexId ?? context.complexId,
      docId: error.bookingId ?? context.docId,
      isMissingIndex: error.isMissingIndex,
      indexUrl: error.indexUrl,
      cause: error,
    });
  }

  const rawErr = error as Record<string, any> | null | undefined;
  const firestoreCode = typeof rawErr?.code === 'string' ? rawErr.code : undefined;
  const message =
    error instanceof Error
      ? error.message
      : typeof rawErr?.message === 'string'
        ? rawErr.message
        : String(error ?? 'Error desconocido en consulta financiera');

  const urlMatch = message.match(/https:\/\/[^\s)]+/i);
  const indexUrl = urlMatch ? urlMatch[0] : undefined;
  const mentionsIndex = /requires an index|create_composite|missing.*index|\bindex\b/i.test(message);

  let code: FinanceQueryError['code'] = 'unknown';
  if (firestoreCode === 'failed-precondition') {
    code = 'failed-precondition';
  } else if (firestoreCode === 'missing-index') {
    code = 'missing-index';
  } else if (firestoreCode === 'permission-denied') {
    code = 'permission-denied';
  } else if (firestoreCode === 'unavailable' || firestoreCode === 'deadline-exceeded') {
    code = 'unavailable';
  } else if (firestoreCode === 'invalid-argument') {
    code = 'invalid-argument';
  } else if (firestoreCode === 'not-found') {
    code = 'not-found';
  } else if (mentionsIndex) {
    code = 'missing-index';
  }

  return new FinanceQueryError(message, {
    code,
    firestoreCode,
    operation: context.operation,
    collection: context.collection,
    complexId: context.complexId,
    docId: context.docId,
    isMissingIndex: code === 'failed-precondition' || code === 'missing-index' || mentionsIndex,
    indexUrl,
    cause: error,
  });
}
