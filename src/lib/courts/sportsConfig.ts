/**
 * Fuente única de verdad de deportes, subtipos de fútbol, superficies
 * y colores asociados por deporte para el circuito de canchas de Jogo.
 *
 * Nota: No reutiliza COURT_COLOR_PALETTE de demandAnalytics.ts porque esa
 * paleta clasifica canchas por índice en gráficos de demanda, no por deporte.
 */

export interface SportDefinition {
  value: string;
  label: string;
  shortLabel: string;
  /** Color de identidad del deporte (usado solo en la opción seleccionada y en badges). */
  color: string;
  defaultDurationMinutes: 30 | 60 | 90;
  hasSubtypes?: boolean;
}

export interface SurfaceDefinition {
  value: string;
  label: string;
}

export const FOOTBALL_SUBTYPES: ReadonlyArray<{ value: string; label: string; shortLabel: string }> = [
  { value: 'fútbol 5', label: 'Fútbol 5', shortLabel: 'Fut 5' },
  { value: 'fútbol 6', label: 'Fútbol 6', shortLabel: 'Fut 6' },
  { value: 'fútbol 7', label: 'Fútbol 7', shortLabel: 'Fut 7' },
  { value: 'fútbol 8', label: 'Fútbol 8', shortLabel: 'Fut 8' },
  { value: 'fútbol 9', label: 'Fútbol 9', shortLabel: 'Fut 9' },
  { value: 'fútbol 11', label: 'Fútbol 11', shortLabel: 'Fut 11' },
];

export const COURT_SPORTS: ReadonlyArray<SportDefinition> = [
  {
    value: 'Fútbol',
    label: 'Fútbol',
    shortLabel: 'Fut 5',
    color: '#019F3A',
    defaultDurationMinutes: 60,
    hasSubtypes: true,
  },
  {
    value: 'Pádel',
    label: 'Pádel',
    shortLabel: 'Pádel',
    color: '#0044AA',
    defaultDurationMinutes: 90,
  },
  {
    value: 'Tenis',
    label: 'Tenis',
    shortLabel: 'Tenis',
    color: '#EA9732',
    defaultDurationMinutes: 60,
  },
  {
    value: 'Pickleball',
    label: 'Pickleball',
    shortLabel: 'Pickleball',
    color: '#49B0CC',
    defaultDurationMinutes: 60,
  },
  {
    value: 'Squash',
    label: 'Squash',
    shortLabel: 'Squash',
    color: '#BEB482',
    defaultDurationMinutes: 60,
  },
  {
    value: 'Vóley',
    label: 'Vóley',
    shortLabel: 'Vóley',
    color: '#E6CF3A',
    defaultDurationMinutes: 60,
  },
  {
    value: 'Básquet',
    label: 'Básquet',
    shortLabel: 'Básquet',
    color: '#A16207',
    defaultDurationMinutes: 60,
  },
  {
    value: 'Hockey',
    label: 'Hockey',
    shortLabel: 'Hockey',
    color: '#0F766E',
    defaultDurationMinutes: 60,
  },
  {
    value: 'Handball',
    label: 'Handball',
    shortLabel: 'Handball',
    color: '#DC2626',
    defaultDurationMinutes: 60,
  },
  {
    value: 'Otro',
    label: 'Otro',
    shortLabel: 'Otro',
    color: '#6B7280',
    defaultDurationMinutes: 60,
  },
];

export const COURT_SURFACES: ReadonlyArray<SurfaceDefinition> = [
  { value: 'sintético', label: 'Sintético' },
  { value: 'cemento', label: 'Cemento' },
  { value: 'césped', label: 'Césped' },
  { value: 'blindex', label: 'Blindex' },
  { value: 'tierra', label: 'Tierra' },
  { value: 'arena', label: 'Arena' },
];

function normalizeKey(raw: string): string {
  return String(raw || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();
}

export function resolveSportValue(rawSport?: string | null, rawType?: string | null): string {
  const candidates = [rawSport, rawType];
  for (const candidate of candidates) {
    const norm = normalizeKey(candidate || '');
    if (!norm) continue;
    if (norm.includes('futbol')) return 'Fútbol';
    if (norm.includes('padel')) return 'Pádel';
    if (norm.includes('tenis')) return 'Tenis';
    if (norm.includes('pickleball')) return 'Pickleball';
    if (norm.includes('squash')) return 'Squash';
    if (norm.includes('voley')) return 'Vóley';
    if (norm.includes('basquet')) return 'Básquet';
    if (norm.includes('hockey')) return 'Hockey';
    if (norm.includes('handball')) return 'Handball';
    if (norm === 'otro') return 'Otro';
  }
  return 'Fútbol';
}

export function getSportDefinition(sportOrType?: string | null): SportDefinition {
  const resolved = resolveSportValue(sportOrType, sportOrType);
  return COURT_SPORTS.find((s) => s.value === resolved) ?? COURT_SPORTS[0];
}

export function getSportColor(sportOrType?: string | null): string {
  return getSportDefinition(sportOrType).color;
}

export function normalizeFootballSubtype(rawType?: string | null): string {
  const norm = normalizeKey(rawType || '');
  const match = norm.match(/\b(5|6|7|8|9|11)\b/);
  if (match) return `fútbol ${match[1]}`;
  const matchedDef = FOOTBALL_SUBTYPES.find((s) => normalizeKey(s.value) === norm);
  return matchedDef ? matchedDef.value : 'fútbol 5';
}

export function getSurfaceLabel(surface?: string | null): string {
  const norm = normalizeKey(surface || '');
  const match = COURT_SURFACES.find((s) => normalizeKey(s.value) === norm);
  if (match) return match.label;
  if (!surface) return 'Sintético';
  return surface.charAt(0).toUpperCase() + surface.slice(1);
}

export function formatCourtSportBadge(court: { type?: string | null; sport?: string | null }): string {
  const typeStr = normalizeKey(court.type || court.sport || 'fútbol 5');
  if (typeStr.includes('futbol')) {
    const numMatch = typeStr.match(/\d+/);
    return numMatch ? `Fut ${numMatch[0]}` : 'Fut 5';
  }
  if (typeStr.includes('padel')) return 'Pádel';
  if (typeStr.includes('tenis')) return 'Tenis';
  if (typeStr.includes('voley')) return 'Vóley';
  if (typeStr.includes('basquet')) return 'Básquet';
  if (typeStr.includes('squash')) return 'Squash';
  if (typeStr.includes('pickleball')) return 'Pickleball';
  if (typeStr.includes('hockey')) return 'Hockey';
  if (typeStr.includes('handball')) return 'Handball';
  if (typeStr === 'otro') return 'Otro';
  return court.type || court.sport || 'Fut 5';
}
