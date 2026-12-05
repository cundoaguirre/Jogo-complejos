/**
 * Punto público de exportación de tipos del módulo de Finanzas.
 * Reexporta contratos modulares por responsabilidad manteniendo compatibilidad total.
 */

export type {
  CustomPeriodMode,
  DateRange,
  DatedFinanceRecord,
  FinancePeriod,
  FinancePeriodOption,
  FinancePeriodRange,
  FinanceTrendResult,
  FirestoreTimestampLike,
  ParsedFinanceDate,
  RawDateValue,
  ResolvedFinanceDate
} from './date.types';

export type {
  RawBookingSource,
  RawLegacyTransactionSource,
  RawMovementSource,
  RawOperationItem,
  RawOperationMetadata,
  RawOperationSource,
  RawPaymentLine,
  StructuredPaymentLine,
  UnifiableFinanceDoc,
  UnifiedClientResolver,
  UnifiedSourceKind
} from './source.types';

export type {
  UnifiedOperationRecord,
  UnifyOperationsParams
} from './operation.types';

export type {
  FinanceCoverageContext,
  UnifiedMovementRecord,
  UnifyMovementsParams
} from './movement.types';

export type {
  BookingMetricSource,
  ComputeOperationalReportMetricsParams,
  CourtRateSource,
  FinanceSnapshotParams,
  FinanceViewSnapshot,
  OperationalReportMetrics,
  ReportChartPoint,
  ReportChartSeries,
  VenueHoursEntry,
  VenueScheduleProfile,
  WeeklyScheduleDayConfig
} from './summary.types';
