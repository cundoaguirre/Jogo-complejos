export type AgendaNavViewMode = 'calendar' | 'list';

export interface AgendaNavState {
  viewMode: AgendaNavViewMode;
  collapsedSections: Record<string, boolean>;
}

export type FinanceNavSection = 'movements' | 'operations';

export interface FinanceNavState {
  activeSection: FinanceNavSection;
  movementFilter: 'all' | 'reservas' | 'mostrador' | 'income' | 'expense';
  operationFilter: 'all' | 'pending' | 'mostrador' | 'reservas' | 'income' | 'expense';
  searchQuery: string;
}

export type UsersNavPeriod = 'today' | 'this_week' | 'last_week' | 'this_month' | 'last_month' | 'total';
export type UsersNavCountFilter = 'total' | '0-5' | '6-10' | '11-20' | '21-50' | '50+';
export type UsersNavDaysFilter = 'total' | '0-15' | '16-30' | '31-60' | '60+';

export interface UsersNavState {
  period: UsersNavPeriod;
  search: string;
  reservasFilter: UsersNavCountFilter;
  juegosFilter: UsersNavCountFilter;
  diasFilter: UsersNavDaysFilter;
}

export const DEFAULT_AGENDA_COLLAPSED_SECTIONS: Record<string, boolean> = {
  en_juego: true,
  proximos: true,
  jugados: true,
  cancelados: true,
};

const DEFAULT_AGENDA_NAV_STATE: AgendaNavState = {
  viewMode: 'calendar',
  collapsedSections: { ...DEFAULT_AGENDA_COLLAPSED_SECTIONS },
};

const DEFAULT_FINANCE_NAV_STATE: FinanceNavState = {
  activeSection: 'movements',
  movementFilter: 'all',
  operationFilter: 'all',
  searchQuery: '',
};

const DEFAULT_USERS_NAV_STATE: UsersNavState = {
  period: 'today',
  search: '',
  reservasFilter: 'total',
  juegosFilter: 'total',
  diasFilter: 'total',
};

const agendaNavByComplex = new Map<string, AgendaNavState>();
const financeNavByComplex = new Map<string, FinanceNavState>();
const usersNavByComplex = new Map<string, UsersNavState>();

function normalizeComplexScope(complexId: string): string {
  return String(complexId || '').trim();
}

function resolveAgendaNavMapKey(complexId: string): string {
  return normalizeComplexScope(complexId) || '__default__';
}

export function hasSavedAgendaNavState(complexId: string): boolean {
  const scope = normalizeComplexScope(complexId);
  return scope ? agendaNavByComplex.has(scope) : false;
}

export function getAgendaNavState(complexId: string): AgendaNavState {
  const key = resolveAgendaNavMapKey(complexId);
  const existing = agendaNavByComplex.get(key);
  if (!existing) {
    return {
      viewMode: DEFAULT_AGENDA_NAV_STATE.viewMode,
      collapsedSections: { ...DEFAULT_AGENDA_COLLAPSED_SECTIONS },
    };
  }
  return {
    viewMode: existing.viewMode,
    collapsedSections: { ...existing.collapsedSections },
  };
}

export function setAgendaNavState(
  complexId: string,
  patch: Partial<AgendaNavState>
): AgendaNavState {
  const key = resolveAgendaNavMapKey(complexId);
  const current = getAgendaNavState(complexId);
  const next: AgendaNavState = {
    viewMode: patch.viewMode ?? current.viewMode,
    collapsedSections: patch.collapsedSections
      ? { ...patch.collapsedSections }
      : { ...current.collapsedSections },
  };
  agendaNavByComplex.set(key, next);
  return {
    viewMode: next.viewMode,
    collapsedSections: { ...next.collapsedSections },
  };
}

export function getFinanceNavState(complexId: string): FinanceNavState {
  const scope = normalizeComplexScope(complexId);
  const existing = scope ? financeNavByComplex.get(scope) : undefined;
  if (!existing) {
    return { ...DEFAULT_FINANCE_NAV_STATE };
  }
  return { ...existing };
}

export function setFinanceNavState(
  complexId: string,
  patch: Partial<FinanceNavState>
): FinanceNavState {
  const scope = normalizeComplexScope(complexId);
  const current = getFinanceNavState(scope);
  const next: FinanceNavState = {
    activeSection: patch.activeSection ?? current.activeSection,
    movementFilter: patch.movementFilter ?? current.movementFilter,
    operationFilter: patch.operationFilter ?? current.operationFilter,
    searchQuery: patch.searchQuery ?? current.searchQuery,
  };
  if (scope) {
    financeNavByComplex.set(scope, next);
  }
  return { ...next };
}

export function getUsersNavState(complexId: string): UsersNavState {
  const scope = normalizeComplexScope(complexId);
  const existing = scope ? usersNavByComplex.get(scope) : undefined;
  if (!existing) {
    return { ...DEFAULT_USERS_NAV_STATE };
  }
  return { ...existing };
}

export function setUsersNavState(
  complexId: string,
  patch: Partial<UsersNavState>
): UsersNavState {
  const scope = normalizeComplexScope(complexId);
  const current = getUsersNavState(scope);
  const next: UsersNavState = {
    period: patch.period ?? current.period,
    search: patch.search ?? current.search,
    reservasFilter: patch.reservasFilter ?? current.reservasFilter,
    juegosFilter: patch.juegosFilter ?? current.juegosFilter,
    diasFilter: patch.diasFilter ?? current.diasFilter,
  };
  if (scope) {
    usersNavByComplex.set(scope, next);
  }
  return { ...next };
}

export function clearSessionNavigationState(complexId?: string): void {
  if (!complexId) {
    agendaNavByComplex.clear();
    financeNavByComplex.clear();
    usersNavByComplex.clear();
    return;
  }
  const scope = normalizeComplexScope(complexId);
  if (!scope) return;
  agendaNavByComplex.delete(scope);
  financeNavByComplex.delete(scope);
  usersNavByComplex.delete(scope);
}

export function clearNavigationStateForTests(complexId?: string): void {
  clearSessionNavigationState(complexId);
}
