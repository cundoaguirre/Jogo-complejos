/**
 * Punto de entrada público del módulo de Agenda.
 * Expone componentes, formatters, dominio temporal/disponibilidad y contratos de tipos propios del módulo.
 */

export { ScheduleView } from './components/ScheduleView';
export { MatchListCard } from './components/MatchListCard';
export { AgendaGrid } from './components/AgendaGrid';
export { AgendaBookingCard } from './components/AgendaBookingCard';
export { AgendaViewSelector } from './components/AgendaViewSelector';
export { AgendaWeekSelectorCard } from './components/AgendaWeekSelectorCard';
export { AgendaCourtSelectorCard } from './components/AgendaCourtSelectorCard';
export { AgendaListSection } from './components/AgendaListSection';
export { AgendaListGroupCard } from './components/AgendaListGroupCard';
export { AgendaListEmptyState } from './components/AgendaListEmptyState';
export { AgendaMatchStatusBadge } from './components/AgendaMatchStatusBadge';
export { AgendaFloatingCreateButton } from './components/AgendaFloatingCreateButton';
export {
  AgendaUserSolidIcon,
  AgendaCalendarSolidIcon,
  AgendaClockSolidIcon,
  AgendaPitchSolidIcon,
  AgendaCaretSolidIcon,
} from './components/AgendaIcons';
export { CreateMatchModal } from './components/CreateMatchModal';
export { BookingStepOneForm } from './components/BookingStepOneForm';
export { BookingStepTwoPayment } from './components/BookingStepTwoPayment';
export { DurationSelector } from './components/DurationSelector';
export { StartTimeStaggeredPicker } from './components/StartTimeStaggeredPicker';
export {
  useCreateMatchModal,
  subscribeToModalAvailability,
} from './hooks/useCreateMatchModal';
export {
  useAgendaBookings,
  executeAgendaPagedStep,
  createEmptyAgendaPagedSlice,
  type AgendaPagedSliceState,
  type ExecuteAgendaPagedStepParams,
  type UseAgendaBookingsParams,
  type UseAgendaBookingsResult,
} from './hooks/useAgendaBookings';

export {
  AGENDA_LIST_PAST_DAYS,
  AGENDA_LIST_FUTURE_DAYS,
  AGENDA_LIST_PAGE_SIZE,
  resolveAgendaCalendarWeekRange,
  resolveModalAvailabilityRange,
  resolveAgendaListLiveWindow,
  isAgendaRangeCoveredBy,
  filterMatchesToDateRange,
  appendDeduplicatedBookings,
  mergeAgendaBookingSources,
  type AgendaListWindowBounds,
} from './domain/agendaQueryRanges';

export {
  getTodayLocalYMD,
  shiftDateYMD,
  getWeekDaysArray,
  formatMonthYearHeading,
  formatListCardCalendarDateLabel,
  formatListCardDateTime,
  resolveAgendaBookingPaymentDisplay,
  resolveMatchListCardDisplay,
  type FormatListCardDateTimeOptions,
} from './formatters/agendaDisplayFormatters';

export {
  getVenueScheduleWindow,
  getVenueHalfHourSlots,
  normalizeTimeToOperationalDay,
  resolveBookingInterval,
  resolveBookingTemporalForAgenda,
  resolveSlotClockInstants,
  resolveSlotWindowMs,
  getAvailableBookingHours,
  isCourtOccupiedAtBookingTime,
  getAvailableDurationsForSlot,
  type VenueHourConfig,
  type VenueScheduleInput,
  type VenueScheduleWindow,
  type AvailableBookingHoursParams,
  type CourtOccupancyParams,
  type BookingTimeInterval,
  type AvailableDurationOption,
  type AvailableDurationsParams,
  type DurationUnavailabilityReason,
  type ResolvedSlotRange,
} from './domain/bookingAvailability';

export {
  resolveBookingGridOperationalDate,
  getActiveMatchesForOperationalDate,
  resolveAgendaGridTimeline,
  resolveGridEmptyCellPrefill,
  classifyAndSortAgendaMatches,
  type AgendaBookingMatchWithTemporal,
  type AgendaGridTimeline,
  type ClassifiedAgendaMatches,
} from './domain/agendaTemporalHelpers';

export type * from './types/agenda.types';
