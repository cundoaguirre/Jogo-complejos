import {
  BookingQueryError,
  type BookingPageCursor,
  type BookingQueryDateRange,
  type BookingQueryOperation,
} from './bookingQueryTypes';

export const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
export const DEFAULT_BOOKING_PAGE_SIZE = 10;
export const MAX_BOOKING_PAGE_SIZE = 500;
export const LEGACY_DATE_LIMITATION_REASON =
  'Queries filter/order by canonical field "date" (YYYY-MM-DD). Legacy bookings lacking "date" are excluded from date-indexed queries.';

export function assertValidComplexId(
  complexId: unknown,
  operation: BookingQueryOperation
): string {
  const clean = typeof complexId === 'string' ? complexId.trim() : String(complexId ?? '').trim();
  if (!clean) {
    throw new BookingQueryError(
      'complexId inválido: se requiere un identificador de complejo no vacío.',
      {
        code: 'invalid-argument',
        operation,
      }
    );
  }
  if (clean.includes('/')) {
    throw new BookingQueryError(
      `complexId inválido "${clean}": no puede contener "/".`,
      {
        code: 'invalid-argument',
        operation,
        complexId: clean,
      }
    );
  }
  return clean;
}

export function assertValidBookingId(
  bookingId: unknown,
  complexId?: string,
  operation: BookingQueryOperation = 'fetch_by_id'
): string {
  const clean = typeof bookingId === 'string' ? bookingId.trim() : String(bookingId ?? '').trim();
  if (!clean || clean.includes('/')) {
    throw new BookingQueryError(
      'bookingId inválido: se requiere un ID de documento válido sin "/".',
      {
        code: 'invalid-argument',
        operation,
        complexId,
        bookingId: clean || undefined,
      }
    );
  }
  return clean;
}

export function isValidIsoDate(dateStr: unknown): dateStr is string {
  if (typeof dateStr !== 'string') return false;
  const trimmed = dateStr.trim();
  if (!ISO_DATE_REGEX.test(trimmed)) return false;

  const [yStr, mStr, dStr] = trimmed.split('-');
  const year = Number(yStr);
  const month = Number(mStr);
  const day = Number(dStr);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return false;
  }
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }

  const utc = new Date(Date.UTC(year, month - 1, day));
  return (
    utc.getUTCFullYear() === year &&
    utc.getUTCMonth() === month - 1 &&
    utc.getUTCDate() === day
  );
}

export function assertValidIsoDate(
  value: unknown,
  fieldName: 'startDate' | 'endDate',
  operation: BookingQueryOperation,
  complexId?: string
): string {
  const clean = typeof value === 'string' ? value.trim() : '';
  if (!isValidIsoDate(clean)) {
    throw new BookingQueryError(
      `Fecha ${fieldName} inválida ("${String(value ?? '')}"): se esperaba YYYY-MM-DD válido.`,
      {
        code: 'invalid-argument',
        operation,
        complexId,
      }
    );
  }
  return clean;
}

export function assertValidDateRange(
  startDate: unknown,
  endDate: unknown,
  operation: BookingQueryOperation,
  complexId?: string
): BookingQueryDateRange {
  const cleanStart = assertValidIsoDate(startDate, 'startDate', operation, complexId);
  const cleanEnd = assertValidIsoDate(endDate, 'endDate', operation, complexId);
  if (cleanStart > cleanEnd) {
    throw new BookingQueryError(
      `Rango de fechas inválido: startDate (${cleanStart}) no puede ser posterior a endDate (${cleanEnd}).`,
      {
        code: 'invalid-argument',
        operation,
        complexId,
        range: { startDate: cleanStart, endDate: cleanEnd },
      }
    );
  }
  return { startDate: cleanStart, endDate: cleanEnd };
}

export function assertValidOptionalDateBounds(
  startDate: unknown,
  endDate: unknown,
  operation: BookingQueryOperation,
  complexId?: string
): Partial<BookingQueryDateRange> {
  const hasStart = startDate !== undefined && startDate !== null && String(startDate).trim() !== '';
  const hasEnd = endDate !== undefined && endDate !== null && String(endDate).trim() !== '';

  const cleanStart = hasStart
    ? assertValidIsoDate(startDate, 'startDate', operation, complexId)
    : undefined;
  const cleanEnd = hasEnd
    ? assertValidIsoDate(endDate, 'endDate', operation, complexId)
    : undefined;

  if (cleanStart && cleanEnd && cleanStart > cleanEnd) {
    throw new BookingQueryError(
      `Rango de fechas inválido: startDate (${cleanStart}) no puede ser posterior a endDate (${cleanEnd}).`,
      {
        code: 'invalid-argument',
        operation,
        complexId,
        range: { startDate: cleanStart, endDate: cleanEnd },
      }
    );
  }

  return {
    ...(cleanStart ? { startDate: cleanStart } : {}),
    ...(cleanEnd ? { endDate: cleanEnd } : {}),
  };
}

export function assertValidPageSize(
  pageSize: unknown,
  operation: BookingQueryOperation = 'fetch_page',
  complexId?: string
): number {
  if (pageSize === undefined || pageSize === null) {
    return DEFAULT_BOOKING_PAGE_SIZE;
  }
  if (
    typeof pageSize !== 'number' ||
    !Number.isInteger(pageSize) ||
    pageSize < 1 ||
    pageSize > MAX_BOOKING_PAGE_SIZE
  ) {
    throw new BookingQueryError(
      `pageSize inválido (${String(pageSize)}): debe ser un entero entre 1 y ${MAX_BOOKING_PAGE_SIZE}.`,
      {
        code: 'invalid-argument',
        operation,
        complexId,
      }
    );
  }
  return pageSize;
}

export function assertValidPageCursor(
  cursor: unknown,
  complexId: string,
  bounds: Partial<BookingQueryDateRange>,
  operation: BookingQueryOperation = 'fetch_page'
): BookingPageCursor | null {
  if (cursor === undefined || cursor === null) {
    return null;
  }

  const candidate = cursor as Record<string, any>;
  const hasId = typeof candidate?.id === 'string' && candidate.id.trim().length > 0;
  const hasDataFn = typeof candidate?.data === 'function';
  const existsFlag = typeof candidate?.exists === 'function' ? candidate.exists() : true;

  if (!hasId || !hasDataFn || !existsFlag) {
    throw new BookingQueryError(
      'Cursor de paginación inválido: se requiere un DocumentSnapshot existente emitido por Firestore.',
      {
        code: 'invalid-argument',
        operation,
        complexId,
        range: bounds,
      }
    );
  }

  const cursorData = candidate.data();
  if (!cursorData || typeof cursorData !== 'object') {
    throw new BookingQueryError(
      'Cursor de paginación inválido: el DocumentSnapshot no contiene datos.',
      {
        code: 'invalid-argument',
        operation,
        complexId,
        range: bounds,
      }
    );
  }

  const cursorComplexId = String(cursorData.complexId ?? '').trim();
  if (cursorComplexId && cursorComplexId !== complexId) {
    throw new BookingQueryError(
      `Cursor de paginación inválido: pertenece al complejo "${cursorComplexId}" y no a "${complexId}".`,
      {
        code: 'complex-mismatch',
        operation,
        complexId,
        range: bounds,
      }
    );
  }

  const cursorDate = extractCanonicalBookingDate(cursorData);
  if (!cursorDate) {
    throw new BookingQueryError(
      'Cursor de paginación inválido: el documento cursor no tiene campo canónico "date" (YYYY-MM-DD).',
      {
        code: 'invalid-argument',
        operation,
        complexId,
        range: bounds,
      }
    );
  }

  if (bounds.startDate && cursorDate < bounds.startDate) {
    throw new BookingQueryError(
      `Cursor de paginación fuera de rango: su fecha (${cursorDate}) es anterior a startDate (${bounds.startDate}).`,
      {
        code: 'invalid-argument',
        operation,
        complexId,
        range: bounds,
      }
    );
  }
  if (bounds.endDate && cursorDate > bounds.endDate) {
    throw new BookingQueryError(
      `Cursor de paginación fuera de rango: su fecha (${cursorDate}) es posterior a endDate (${bounds.endDate}).`,
      {
        code: 'invalid-argument',
        operation,
        complexId,
        range: bounds,
      }
    );
  }

  return candidate as BookingPageCursor;
}

export function buildBookingRangeKey(complexId: string, startDate: string, endDate: string): string {
  return `${complexId}::${startDate}::${endDate}`;
}

export function extractCanonicalBookingDate(raw: Record<string, any> | null | undefined): string | null {
  const rawDate = raw?.date;
  if (isValidIsoDate(rawDate)) {
    return rawDate.trim();
  }
  return null;
}

export function isoDateToDayNumber(dateStr: string): number {
  const [yStr, mStr, dStr] = dateStr.split('-');
  return Math.floor(Date.UTC(Number(yStr), Number(mStr) - 1, Number(dStr)) / 86_400_000);
}

export function dayNumberToIsoDate(dayNumber: number): string {
  const d = new Date(dayNumber * 86_400_000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function doRangesOverlap(a: BookingQueryDateRange, b: BookingQueryDateRange): boolean {
  return a.startDate <= b.endDate && b.startDate <= a.endDate;
}

export function doesRangeCover(outer: BookingQueryDateRange, inner: BookingQueryDateRange): boolean {
  return outer.startDate <= inner.startDate && outer.endDate >= inner.endDate;
}

export function mergeDateRanges(ranges: BookingQueryDateRange[]): BookingQueryDateRange[] {
  if (ranges.length === 0) return [];
  const sorted = ranges
    .map((r) => ({
      startDay: isoDateToDayNumber(r.startDate),
      endDay: isoDateToDayNumber(r.endDate),
    }))
    .sort((a, b) => a.startDay - b.startDay || a.endDay - b.endDay);

  const merged: Array<{ startDay: number; endDay: number }> = [];
  for (const current of sorted) {
    const last = merged[merged.length - 1];
    if (!last || current.startDay > last.endDay + 1) {
      merged.push({ ...current });
    } else if (current.endDay > last.endDay) {
      last.endDay = current.endDay;
    }
  }

  return merged.map((seg) => ({
    startDate: dayNumberToIsoDate(seg.startDay),
    endDate: dayNumberToIsoDate(seg.endDay),
  }));
}

export function computeMissingDateRanges(
  requested: BookingQueryDateRange,
  covered: BookingQueryDateRange[]
): BookingQueryDateRange[] {
  const reqStart = isoDateToDayNumber(requested.startDate);
  const reqEnd = isoDateToDayNumber(requested.endDate);

  const clipped = covered
    .map((r) => ({
      startDay: Math.max(reqStart, isoDateToDayNumber(r.startDate)),
      endDay: Math.min(reqEnd, isoDateToDayNumber(r.endDate)),
    }))
    .filter((r) => r.startDay <= r.endDay)
    .sort((a, b) => a.startDay - b.startDay);

  if (clipped.length === 0) {
    return [{ ...requested }];
  }

  const missing: BookingQueryDateRange[] = [];
  let cursor = reqStart;

  for (const seg of clipped) {
    if (seg.startDay > cursor) {
      missing.push({
        startDate: dayNumberToIsoDate(cursor),
        endDate: dayNumberToIsoDate(seg.startDay - 1),
      });
    }
    if (seg.endDay + 1 > cursor) {
      cursor = seg.endDay + 1;
    }
  }

  if (cursor <= reqEnd) {
    missing.push({
      startDate: dayNumberToIsoDate(cursor),
      endDate: dayNumberToIsoDate(reqEnd),
    });
  }

  return missing;
}

export function toBookingQueryError(
  error: unknown,
  context: {
    operation: BookingQueryOperation;
    complexId?: string;
    range?: Partial<BookingQueryDateRange>;
    bookingId?: string;
  }
): BookingQueryError {
  if (error instanceof BookingQueryError) {
    return error;
  }

  const rawErr = error as Record<string, any> | null | undefined;
  const firestoreCode = typeof rawErr?.code === 'string' ? rawErr.code : undefined;
  const message =
    error instanceof Error
      ? error.message
      : typeof rawErr?.message === 'string'
        ? rawErr.message
        : String(error ?? 'Error desconocido en consulta de bookings');

  const urlMatch = message.match(/https:\/\/[^\s)]+/i);
  const indexUrl = urlMatch ? urlMatch[0] : undefined;
  const mentionsIndex = /requires an index|create_composite|missing.*index|\bindex\b/i.test(message);

  let code: BookingQueryError['code'] = 'unknown';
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

  return new BookingQueryError(message, {
    code,
    firestoreCode,
    operation: context.operation,
    complexId: context.complexId,
    range: context.range,
    bookingId: context.bookingId,
    isMissingIndex: code === 'failed-precondition' || code === 'missing-index' || mentionsIndex,
    indexUrl,
    cause: error,
  });
}
