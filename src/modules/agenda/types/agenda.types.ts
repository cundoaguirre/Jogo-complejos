/**
 * Contratos de tipos e interfaces exclusivos del módulo de Agenda.
 * Los modelos de dominio compartidos (Match, Court, User, OperationDocument, etc.)
 * permanecen en `src/types.ts` para evitar duplicación entre módulos.
 */

import type React from 'react';
import type {
  BookingQueryAdapter,
  BookingQueryError,
} from '../../../lib/bookings';
import type {
  NormalizedComplexSchedule,
  OperationalWindow,
  ResolvedBookingTemporal,
} from '../../../shared/temporal';
import type { Court, Match, User } from '../../../types';
import type { AvailableDurationOption } from '../domain/bookingAvailability';
import type { UsersDirectoryQueryAdapter } from '../../users/types/users.types';
import type { UsersBootstrapAdapter } from '../../users/data/usersBootstrap';

// --- Vistas y estado visual de Agenda ---

export type ScheduleViewMode = 'calendar' | 'list';

export type AgendaMatchCategory = 'en_juego' | 'proximos' | 'jugados' | 'cancelados';

export type AgendaSectionCollapseState = Record<string, boolean>;

export interface AgendaWeekDayItem {
  dateStr: string;
  dayLabel: string;
  dayNumber: string;
  isToday: boolean;
  isSelected: boolean;
}

export interface AgendaGridHourRow {
  slotStartMs: number;
  label: string;
  isBookable: boolean;
}

export interface AgendaBookingWindow {
  startMin: number;
  endMin: number;
  durationMin: number;
  startTimeStr: string;
}

export interface AgendaHalfHourMarker {
  min: number;
  label: string;
  topPx: number;
}

export interface AgendaSlotPrefill {
  court_id: string | number;
  courtId: string | number;
  courtName: string;
  date: string;
  startTime: string;
  time: string;
  endTime: string;
  durationMinutes: number;
  isPrefilledFromSlot: boolean;
}

// --- Flujo de reserva y pagos en modal de Agenda ---

export type BookingPaymentMethod = 'Efectivo' | 'Transferencia' | 'Crédito' | 'Pendiente';

export interface BookingPaymentRow {
  id: string;
  method: BookingPaymentMethod;
  amount: number | '';
}

export interface StartTimePickerCoords {
  top: number;
  left: number;
  width: number;
}

// --- Contratos de props de componentes y modales propios de Agenda ---

export interface ScheduleViewProps {
  onMatchClick: (match: Match) => void;
  onNewBooking: (prefillData?: any) => void;
  onUpdateStatus?: (id: number | string, status: string) => void;
  complexId?: string;
  onNavigate?: (tab: string) => void;
  users?: User[];
  onDayBookingsCountChange?: (count: number) => void;
  initialCourts?: Court[];
  /** Solo para pruebas controladas; App.tsx ya no pasa activeBookings a Agenda. */
  controlledBookings?: Match[];
  /** @deprecated Alias legacy para pruebas controladas; no usar en producción. */
  initialBookings?: Match[];
  bookingQueryAdapter?: BookingQueryAdapter;
  initialViewMode?: ScheduleViewMode;
}

export interface MatchListCardProps {
  match: Match;
  category: AgendaMatchCategory;
  courtsCount: number;
  onClick: () => void;
  displayClientName?: string;
  resolvedTemporal?: ResolvedBookingTemporal;
  timeZone?: string;
  nowMs?: number;
}

export interface MatchListCardDisplay {
  clientName: string;
  courtName: string;
  showCourt: boolean;
  deposit: number;
  totalPrice: number;
  isFullyPaid: boolean;
  matchDate: string;
  matchTime: string;
  matchEndTime: string;
  formattedDateTime: string;
}

export interface AgendaMatchStatusBadgeProps {
  category: AgendaMatchCategory;
}

export interface AgendaListEmptyStateProps {
  message: string;
}

export interface AgendaListSectionItem {
  match: Match;
  temporal: ResolvedBookingTemporal;
}

export interface AgendaListSectionConfig {
  key: string;
  category: AgendaMatchCategory;
  title: string;
  emptyText: string;
  items: AgendaListSectionItem[];
  isMutedTitle?: boolean;
  hasMore?: boolean;
  isLoadingMore?: boolean;
  error?: BookingQueryError | null;
  onLoadMore?: () => void;
  onRetry?: () => void;
  loadMoreLabel?: string;
}

export interface AgendaListSectionPaginationControl {
  hasMore?: boolean;
  isLoadingMore?: boolean;
  error?: BookingQueryError | null;
  onLoadMore?: () => void;
  onRetry?: () => void;
  loadMoreLabel?: string;
}

export interface AgendaListGroupCardProps {
  section: AgendaListSectionConfig;
  isCollapsed: boolean;
  onToggle: () => void;
  courtsCount: number;
  getMatchHostDisplayName: (match: Match) => string;
  onMatchClick: (match: Match) => void;
  timeZone?: string;
  nowMs?: number;
}

export interface AgendaListSectionProps {
  enJuego: AgendaListSectionItem[];
  proximos: AgendaListSectionItem[];
  jugados: AgendaListSectionItem[];
  cancelados: AgendaListSectionItem[];
  collapsedSections?: AgendaSectionCollapseState;
  onToggleSection?: (sectionKey: string) => void;
  courtsCount: number;
  getMatchHostDisplayName: (match: Match) => string;
  onMatchClick: (match: Match) => void;
  timeZone?: string;
  nowMs?: number;
  isLoading?: boolean;
  error?: BookingQueryError | null;
  onRetry?: () => void;
  hasMorePast?: boolean;
  hasMoreFuture?: boolean;
  isLoadingMorePast?: boolean;
  isLoadingMoreFuture?: boolean;
  onLoadMorePast?: () => void;
  onLoadMoreFuture?: () => void;
  sectionsPagination?: Partial<Record<AgendaMatchCategory, AgendaListSectionPaginationControl>>;
}

export interface CreateMatchModalProps {
  isOpen: boolean;
  onClose: () => void;
  courts: Court[];
  users?: User[];
  clientSourceMode?: 'directory' | 'provided';
  directoryQueryAdapter?: UsersDirectoryQueryAdapter;
  bootstrapAdapter?: UsersBootstrapAdapter;
  onHydrateClientById?: (params: { complexId: string; clientId: string }) => Promise<User | null>;
  onValidateUniquePhone?: (params: { complexId: string; phone: string; countryCode?: string }) => Promise<void>;
  isLoadingClients?: boolean;
  clientsError?: { message?: string } | Error | null;
  onRetryClients?: () => void;
  onCreate: (data: any) => void;
  onQuickAddUser?: (user: any) => Promise<string | undefined> | any;
  initialData?: any;
  complexId?: string;
  onNavigate?: (tab: string) => void;
  onCancelBooking?: (booking: any) => void;
  onDeleteBooking?: (booking: any) => void;
  bookingQueryAdapter?: BookingQueryAdapter;
}

export interface AgendaGridProps {
  hourRows: AgendaGridHourRow[];
  rangeStartMs: number;
  rangeEndMs: number;
  closingLabel: string;
  slotHeight: number;
  displayedCourts: any[];
  courts: any[];
  dayActiveMatches: Array<{ match: Match; temporal: ResolvedBookingTemporal }>;
  complexSchedule: NormalizedComplexSchedule;
  operationalWindow: OperationalWindow | null;
  currentTimePos: number | null;
  currentTimeLabel: string;
  getMatchHostDisplayName: (match: Match) => string;
  onMatchClick: (match: Match) => void;
  onNewBooking: (prefill: AgendaSlotPrefill | any) => void;
}

export interface BookingStepOneFormProps {
  data: any;
  setData: React.Dispatch<React.SetStateAction<any>>;
  courts: any[];
  selectedCourt: any;
  priceTotal: number;
  selectedDuration: number;
  durationOptions?: AvailableDurationOption[];
  selectedUserName: string;
  isSelectUserOpen: boolean;
  setIsSelectUserOpen: React.Dispatch<React.SetStateAction<boolean>>;
  userSearch: string;
  setUserSearch: (val: string) => void;
  userSearchInputRef: React.RefObject<HTMLInputElement | null>;
  filteredUsers: any[];
  isLoadingClients?: boolean;
  clientsError?: { message?: string } | Error | null;
  onRetryClients?: () => void;
  hasMoreClients?: boolean;
  isLoadingMoreClients?: boolean;
  onLoadMoreClients?: () => void;
  onOpenNewUser: () => void;
  allHalfHourSlots: string[];
  displayHours: string[];
  isCourtOccupiedForTime: (courtId: string | number) => boolean;
  isCourtSwitchDisabled?: (courtId: string | number) => boolean;
  onCourtChange: (newCourtId: string) => void;
  errorMessage: string | null;
  isClosedDay?: boolean;
  isLoadingAvailability?: boolean;
  availabilityError?: BookingQueryError | null;
  onRetryAvailability?: () => void;
}

export interface DurationSelectorProps {
  durationMinutes: number;
  onChange: (duration: number) => void;
  durationOptions?: AvailableDurationOption[];
}

export interface StartTimeStaggeredPickerProps {
  value: string;
  allSlots: string[];
  availableSlots: string[];
  disabled?: boolean;
  placeholder?: string;
  onChange: (time: string) => void;
}
