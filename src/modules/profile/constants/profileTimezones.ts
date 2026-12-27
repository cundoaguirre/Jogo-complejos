import { DEFAULT_COMPLEX_TIMEZONE, resolveComplexTimeZone } from '../../../shared/temporal';

export const PROFILE_TIMEZONE_OPTIONS: readonly string[] = [
  DEFAULT_COMPLEX_TIMEZONE,
  'America/Argentina/Cordoba',
  'America/Argentina/Mendoza',
  'America/Montevideo',
  'America/Santiago',
  'America/Asuncion',
  'America/Sao_Paulo',
  'America/Mexico_City',
  'America/Bogota',
  'America/Lima',
  'Europe/Madrid',
  'America/New_York',
];

export function buildProfileTimezoneOptions(currentTimeZone?: string | null): string[] {
  return Array.from(
    new Set([
      ...PROFILE_TIMEZONE_OPTIONS,
      resolveComplexTimeZone(currentTimeZone),
    ])
  );
}
