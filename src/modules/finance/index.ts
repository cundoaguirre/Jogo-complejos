/**
 * Punto de entrada público del módulo de Finanzas.
 * Expone vistas, modales, hooks, formatters y dominio unificado.
 */

export { FinanceView, type FinanceViewProps } from './components/FinanceView';
export { ReportsModal, type ReportsModalProps } from './components/ReportsModal';
export { FinanceChartModal, type FinanceChartModalProps } from './components/FinanceChartModal';
export { FinancePeriodSelector, type FinancePeriodSelectorProps } from './components/FinancePeriodSelector';
export { FinanceSummaryCard, type FinanceSummaryCardProps } from './components/FinanceSummaryCard';
export { FinanceTimelineSection, type FinanceTimelineSectionProps } from './components/FinanceTimelineSection';
export { ManualTransactionModal, type ManualTransactionModalProps } from './components/ManualTransactionModal';
export {
  DeleteFinanceRecordModal,
  FinanceDeleteToast,
  type DeleteFinanceRecordModalProps,
  type DeleteFinanceRecordTarget
} from './components/DeleteFinanceRecordModal';

export {
  useFinanceData,
  findAssociatedMovementsForOperation,
  buildPendingSettleTargetFromOperation,
  type FinanceSectionTab,
  type FinanceTimelineGroup,
  type FinanceTimelineItem,
  type MovementFilterValue,
  type OperationFilterValue,
  type UseFinanceDataParams
} from './hooks/useFinanceData';
export {
  useFinanceSubscriptions,
  type PurgeLocalFinanceRecordParams,
  type UseFinanceSubscriptionsOptions
} from './hooks/useFinanceSubscriptions';
export {
  useFinanceQueries,
  type UseFinanceQueriesParams,
  type UseFinanceQueriesResult
} from './hooks/useFinanceQueries';
export {
  useFinanceChartData,
  type FinanceChartDataState,
  type UseFinanceChartDataParams,
  type UseFinanceChartDataResult,
  type VenueTimeZoneResolver
} from './hooks/useFinanceChartData';
export {
  useReportsModalData,
  type ReportPeriodRequestSpec,
  type UseReportsModalDataParams,
  type UseReportsModalDataResult
} from './hooks/useReportsModalData';

export {
  cleanFinanceText,
  formatMovementCategoryLabel,
  formatMovementPaymentLabel,
  formatPaymentMethodName,
  formatTimelineGroupDate,
  isGenericExpenseCategory,
  resolveFinanceCourtName,
  resolveFinanceRowDisplay,
  resolveCajaNetBreakdown,
  resolveTrendBadgeState,
  type CajaNetBreakdownResult,
  type CajaNetBreakdownRow,
  type FinanceRowDisplay,
  type FinanceTrendBadgeState,
  type FinanceTrendIndicator,
  type ResolveTrendBadgeParams
} from './formatters/financeDisplayFormatters';

export { FINANCE_PERIOD_OPTIONS, getPeriodRange, computeTrend, filterByDateRange } from './domain/period';
export { unifyOperations } from './domain/operations';
export { unifyMovements } from './domain/movements';
export { buildFinanceViewSnapshot } from './domain/summary';
export { buildPlayerCommercialOperations } from './domain/playerOperations';
export { computeOperationalReportMetrics } from './domain/reportMetrics';
export {
  MONTHS_SHORT_CAP,
  computeFinanceIncomeChartData,
  resolveFinanceChartPeriodRange,
  type ComputeFinanceIncomeChartParams,
  type ComputeFinanceIncomeChartResult,
  type FinanceChartDateBounds,
  type FinanceChartPeriod,
  type FinanceChartPoint
} from './domain/incomeChart';
export {
  FINANCE_AMOUNTS_HIDDEN_STORAGE_KEY,
  loadFinanceAmountsHidden,
  saveFinanceAmountsHidden,
  type FinancePreferenceStorage
} from './domain/visibilityPreference';
export type * from './types/finance.types';
