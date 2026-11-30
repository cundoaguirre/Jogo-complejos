/**
 * Parser puro y determinista de fechas para el módulo de Finanzas.
 *
 * Reglas:
 * - Soporta: Date, Firestore Timestamp (toDate()), objetos { seconds },
 *   ISO strings con zona horaria o sin zona horaria, timestamps numéricos
 *   y strings "YYYY-MM-DD".
 * - Strings "YYYY-MM-DD" se interpretan estrictamente al mediodía local (12:00:00)
 *   para evitar corrimientos de día calendario por zona horaria, marcando
 *   hasExplicitTime = false.
 * - Nunca recurre automáticamente a `new Date()`. Si ningún candidato es válido,
 *   retorna { date: null, hasValidDate: false, hasExplicitTime: false }.
 * - Independiente de React y Firestore.
 */

import type {
  FirestoreTimestampLike,
  ParsedFinanceDate,
  RawDateValue,
  ResolvedFinanceDate
} from '../types/finance.types';

const YMD_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;
const EXPLICIT_TIME_REGEX = /(?:T|\s)\d{1,2}:\d{2}/;

function isTimestampWithToDate(val: unknown): val is FirestoreTimestampLike & { toDate: () => Date } {
  return (
    typeof val === 'object' &&
    val !== null &&
    typeof (val as FirestoreTimestampLike).toDate === 'function'
  );
}

function isTimestampWithSeconds(val: unknown): val is FirestoreTimestampLike & { seconds: number } {
  return (
    typeof val === 'object' &&
    val !== null &&
    typeof (val as FirestoreTimestampLike).seconds === 'number' &&
    Number.isFinite((val as FirestoreTimestampLike).seconds)
  );
}

export function parseFinanceDate(val: RawDateValue): ParsedFinanceDate | null {
  if (val === null || val === undefined || val === '') return null;

  if (val instanceof Date) {
    if (isNaN(val.getTime())) return null;
    return {
      date: new Date(val.getTime()),
      hasExplicitTime: true
    };
  }

  if (isTimestampWithToDate(val)) {
    try {
      const converted = val.toDate();
      if (converted instanceof Date && !isNaN(converted.getTime())) {
        return {
          date: new Date(converted.getTime()),
          hasExplicitTime: true
        };
      }
    } catch {
      return null;
    }
    return null;
  }

  if (isTimestampWithSeconds(val)) {
    const ms = val.seconds * 1000;
    const d = new Date(ms);
    if (isNaN(d.getTime())) return null;
    return {
      date: d,
      hasExplicitTime: true
    };
  }

  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return null;
    const d = new Date(val);
    if (isNaN(d.getTime())) return null;
    return {
      date: d,
      hasExplicitTime: true
    };
  }

  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return null;

    const ymdMatch = YMD_REGEX.exec(trimmed);
    if (ymdMatch) {
      const year = Number(ymdMatch[1]);
      const month = Number(ymdMatch[2]);
      const day = Number(ymdMatch[3]);
      if (month < 1 || month > 12 || day < 1 || day > 31) return null;

      const localNoon = new Date(year, month - 1, day, 12, 0, 0, 0);
      if (
        isNaN(localNoon.getTime()) ||
        localNoon.getFullYear() !== year ||
        localNoon.getMonth() !== month - 1 ||
        localNoon.getDate() !== day
      ) {
        return null;
      }

      return {
        date: localNoon,
        hasExplicitTime: false
      };
    }

    const parsed = new Date(trimmed);
    if (isNaN(parsed.getTime())) return null;

    return {
      date: parsed,
      hasExplicitTime: EXPLICIT_TIME_REGEX.test(trimmed)
    };
  }

  return null;
}

export function resolveFinanceDateFromCandidates(
  candidates: ReadonlyArray<RawDateValue>
): ResolvedFinanceDate {
  for (const candidate of candidates) {
    const parsed = parseFinanceDate(candidate);
    if (parsed) {
      return {
        date: parsed.date,
        hasValidDate: true,
        hasExplicitTime: parsed.hasExplicitTime
      };
    }
  }

  return {
    date: null,
    hasValidDate: false,
    hasExplicitTime: false
  };
}

export function extractYmdDatePart(val: RawDateValue): string | null {
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return null;
    if (YMD_REGEX.test(trimmed)) return trimmed;
    const tPart = trimmed.split('T')[0];
    if (tPart && YMD_REGEX.test(tPart)) return tPart;
  }
  return null;
}
