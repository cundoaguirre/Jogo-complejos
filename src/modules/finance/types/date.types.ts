/**
 * Contratos de dominio para fechas, períodos y variaciones temporales en Finanzas.
 * Capa pura independiente de React y Firestore.
 */

export type FinancePeriod =
  | 'today'
  | 'this_week'
  | 'last_week'
  | 'this_month'
  | 'last_month';

export type CustomPeriodMode = 'weekly' | 'monthly' | 'custom';

export interface DatedFinanceRecord {
  date: Date | null;
  hasValidDate?: boolean;
}

export interface FinancePeriodOption {
  id: FinancePeriod;
  label: string;
}

export interface DateRange {
  start: Date;
  end: Date;
}

export interface FinancePeriodRange {
  current: DateRange;
  previous: DateRange;
  compareLabel: string;
}

export interface FinanceTrendResult {
  pct: string;
  isUp: boolean;
  rawPct: number;
}

export interface FirestoreTimestampLike {
  toDate?: () => Date;
  seconds?: number;
  nanoseconds?: number;
}

export type RawDateValue =
  | Date
  | string
  | number
  | FirestoreTimestampLike
  | null
  | undefined;

export interface ParsedFinanceDate {
  date: Date;
  hasExplicitTime: boolean;
}

export interface ResolvedFinanceDate {
  date: Date | null;
  hasValidDate: boolean;
  hasExplicitTime: boolean;
}
