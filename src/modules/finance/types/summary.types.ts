/**
 * Contratos puros de dominio para resúmenes financieros (FinanceView)
 * y métricas operativas/físicas de reservas (Reportes PDF).
 * Independiente de React y Firestore, sin `any`.
 */

import type {
  CajaBreakdownResult,
  ComplexFinancialSummary
} from '../../../lib/financialMath';
import type { TemporalContext } from '../../../shared/temporal';
import type {
  CustomPeriodMode,
  FinancePeriodRange,
  FinanceTrendResult,
  RawDateValue
} from './date.types';
import type { UnifiedMovementRecord } from './movement.types';
import type { UnifiedOperationRecord } from './operation.types';
import type { RawBookingSource, RawMovementSource } from './source.types';

export interface FinanceSnapshotParams {
  targetIds: ReadonlyArray<string>;
  operations: ReadonlyArray<UnifiedOperationRecord>;
  movements: ReadonlyArray<UnifiedMovementRecord>;
  rawFinancialMovements?: ReadonlyArray<RawMovementSource>;
  range: FinancePeriodRange;
}

export interface FinanceViewSnapshot {
  targetIds: string[];
  range: FinancePeriodRange;
  currentOperations: UnifiedOperationRecord[];
  previousOperations: UnifiedOperationRecord[];
  currentMovements: UnifiedMovementRecord[];
  previousMovements: UnifiedMovementRecord[];
  currentSummary: ComplexFinancialSummary;
  previousSummary: ComplexFinancialSummary;
  incomeTrend: FinanceTrendResult;
  cashTrend: FinanceTrendResult;
  porCobrarPct: number;
  porPagarPct: number;
  cajaBreakdown: CajaBreakdownResult;
  mostradorCount: number;
  agendaBookingsCount: number;
}

export interface VenueHoursEntry {
  day?: string;
  name?: string;
  open?: boolean | string;
  isClosed?: boolean;
  start?: string;
  end?: string;
  openTime?: string;
  closeTime?: string;
}

export interface WeeklyScheduleDayConfig {
  open?: string;
  close?: string;
  start?: string;
  end?: string;
  isClosed?: boolean;
  crossesMidnight?: boolean;
}

export interface CourtRateSource {
  id?: string | number;
  name?: string;
  price?: number | string;
  price_per_hour?: number | string;
  pricePerHour?: number | string;
  hourlyRate?: number | string;
  rate?: number | string;
}

export interface VenueScheduleProfile {
  timeZone?: string | null;
  weeklySchedule?: Record<string, WeeklyScheduleDayConfig>;
  hours?: ReadonlyArray<VenueHoursEntry>;
  openTime?: string;
  openingTime?: string;
  closeTime?: string;
  closingTime?: string;
  courts?: ReadonlyArray<CourtRateSource>;
}

export interface BookingMetricSource extends Omit<RawBookingSource, 'id'> {
  id?: string | number;
  durationMinutes?: number | string;
  duration?: number | string;
  createdSource?: string;
  source?: string;
  isExternalBooking?: boolean;
  totalCollected?: number | string;
  start?: RawDateValue;
  end?: RawDateValue;
}

export interface ReportChartPoint {
  key: string;
  label: string;
  count: number;
}

export interface ReportChartSeries {
  mode: CustomPeriodMode;
  points: ReportChartPoint[];
  labels: string[];
  counts: number[];
  totalInChart: number;
}

export interface OperationalReportMetrics {
  periodStartStr: string;
  periodEndStr: string;
  periodBookingsCount: number;
  activeBookingsCount: number;
  cancelledBookingsCount: number;
  totalPlayedHours: number;
  courtsCount: number;
  totalCapacityHours: number;
  emptyAvailableHours: number;
  occupancyRate: number;
  avgCourtPrice: number;
  lostIncome: number;
  cancelCount: number;
  cancelRate: number;
  complejoCount: number;
  jogoCount: number;
  pctComplejo: number;
  pctJogo: number;
  chartSeries: ReportChartSeries;
}

export interface ComputeOperationalReportMetricsParams {
  targetIds?: ReadonlyArray<string>;
  bookings: ReadonlyArray<BookingMetricSource>;
  courts?: ReadonlyArray<CourtRateSource>;
  venueProfile?: VenueScheduleProfile | null;
  temporalContext?: TemporalContext;
  startDateStr: string;
  endDateStr: string;
  periodType?: CustomPeriodMode;
  defaultCourtPrice?: number;
}
