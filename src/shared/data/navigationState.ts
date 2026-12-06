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

const DEFAULT_AGENDA_NAV_STATE: AgendaNavState = {
  viewMode: 'calendar',
  collapsedSections: { cancelados: true },
};

const DEFAULT_FINANCE_NAV_STATE: FinanceNavState = {
  activeSection: 'movements',
  movementFilter: 'all',
  operationFilter: 'all',
  searchQuery: '',
};

const agendaNavByComplex = new Map<string, AgendaNavState>();
const financeNavByComplex = new Map<string, FinanceNavState>();

function normalizeComplexScope(complexId: string): string {
  return String(complexId || '').trim();
}

export function hasSavedAgendaNavState(complexId: string): boolean {
  const scope = normalizeComplexScope(complexId);
  return scope ? agendaNavByComplex.has(scope) : false;
}

export function getAgendaNavState(complexId: string): AgendaNavState {
  const scope = normalizeComplexScope(complexId);
  const existing = scope ? agendaNavByComplex.get(scope) : undefined;
  if (!existing) {
    return {
      viewMode: DEFAULT_AGENDA_NAV_STATE.viewMode,
      collapsedSections: { ...DEFAULT_AGENDA_NAV_STATE.collapsedSections },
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
  const scope = normalizeComplexScope(complexId);
  const current = getAgendaNavState(scope);
  const next: AgendaNavState = {
    viewMode: patch.viewMode ?? current.viewMode,
    collapsedSections: patch.collapsedSections
      ? { ...patch.collapsedSections }
      : { ...current.collapsedSections },
  };
  if (scope) {
    agendaNavByComplex.set(scope, next);
  }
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

export function clearNavigationStateForTests(complexId?: string): void {
  if (!complexId) {
    agendaNavByComplex.clear();
    financeNavByComplex.clear();
    return;
  }
  const scope = normalizeComplexScope(complexId);
  if (!scope) return;
  agendaNavByComplex.delete(scope);
  financeNavByComplex.delete(scope);
}
