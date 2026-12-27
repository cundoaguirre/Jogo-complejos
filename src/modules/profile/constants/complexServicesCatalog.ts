/**
 * Catálogo canónico centralizado de características (servicios) del complejo en Jogo.
 * Define las 11 características acordadas y sus alias históricos conocidos para
 * preservar compatibilidad con documentos existentes en Firestore sin duplicar claves.
 */

export interface ComplexServiceCatalogItem {
  readonly key: string;
  readonly label: string;
  readonly aliases: readonly string[];
}

export const COMPLEX_SERVICES_CATALOG: ReadonlyArray<ComplexServiceCatalogItem> = [
  {
    key: 'buffet',
    label: 'Buffet',
    aliases: ['buffet', 'bar', 'cantina', 'comida'],
  },
  {
    key: 'estacionamiento',
    label: 'Estacionamiento',
    aliases: ['estacionamiento', 'parking', 'cochera', 'estacionamiento propio'],
  },
  {
    key: 'wifi',
    label: 'Wi-Fi',
    aliases: ['wifi', 'wi-fi', 'wi_fi', 'wi fi', 'internet'],
  },
  {
    key: 'parrilla',
    label: 'Parrilla',
    aliases: ['parrilla', 'parrillas', 'asador', 'quincho'],
  },
  {
    key: 'iluminacion',
    label: 'Iluminación',
    aliases: ['iluminacion', 'luz', 'luces', 'iluminación'],
  },
  {
    key: 'tribuna',
    label: 'Tribuna',
    aliases: ['tribuna', 'tribunas', 'grada', 'gradas'],
  },
  {
    key: 'vestuario',
    label: 'Vestuario',
    aliases: ['vestuario', 'vestuarios'],
  },
  {
    key: 'primeros_auxilios',
    label: 'Primeros auxilios',
    aliases: ['primeros_auxilios', 'primeros auxilios', 'primeros-auxilios', 'botiquin', 'medico'],
  },
  {
    key: 'lockers',
    label: 'Lockers',
    aliases: ['lockers', 'locker', 'casilleros', 'casillero'],
  },
  {
    key: 'ducha',
    label: 'Ducha',
    aliases: ['ducha', 'duchas'],
  },
  {
    key: 'camaras_seguridad',
    label: 'Cámaras de seguridad',
    aliases: [
      'camaras_seguridad',
      'camaras de seguridad',
      'camaras_de_seguridad',
      'camaras-de-seguridad',
      'camaras de seg',
      'camaras',
      'seguridad',
    ],
  },
] as const;

export function normalizeServiceKeyToken(raw: string): string {
  return String(raw || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isServiceValueEnabled(rawValue: unknown): boolean {
  if (typeof rawValue === 'boolean') return rawValue;
  if (typeof rawValue === 'number') return rawValue > 0;
  if (typeof rawValue === 'string') {
    const clean = rawValue.trim().toLowerCase();
    return clean === 'true' || clean === '1' || clean === 'si' || clean === 'sí' || clean === 'activo';
  }
  return Boolean(rawValue);
}

/**
 * Busca si existe la clave canónica o algún alias histórico de la característica
 * dentro del mapa `services` actual. Si existe, devuelve la clave real almacenada
 * y su estado booleano para evitar duplicar claves al persistir cambios.
 */
export function resolveServiceEntryState(
  services: Record<string, any> | null | undefined,
  item: ComplexServiceCatalogItem
): { targetKey: string; enabled: boolean; matchedHistoricalKey: string | null } {
  const safeMap = services && typeof services === 'object' && !Array.isArray(services)
    ? services
    : {};

  if (Object.prototype.hasOwnProperty.call(safeMap, item.key)) {
    return {
      targetKey: item.key,
      enabled: isServiceValueEnabled(safeMap[item.key]),
      matchedHistoricalKey: null,
    };
  }

  const normalizedAliases = new Set(item.aliases.map(normalizeServiceKeyToken));
  normalizedAliases.add(normalizeServiceKeyToken(item.key));
  normalizedAliases.add(normalizeServiceKeyToken(item.label));

  let matchedKey: string | null = null;
  let anyEnabled = false;

  for (const [rawKey, rawVal] of Object.entries(safeMap)) {
    if (normalizedAliases.has(normalizeServiceKeyToken(rawKey))) {
      if (matchedKey === null) matchedKey = rawKey;
      if (isServiceValueEnabled(rawVal)) {
        anyEnabled = true;
        matchedKey = rawKey;
      }
    }
  }

  if (matchedKey !== null) {
    return {
      targetKey: matchedKey,
      enabled: anyEnabled,
      matchedHistoricalKey: matchedKey,
    };
  }

  return {
    targetKey: item.key,
    enabled: false,
    matchedHistoricalKey: null,
  };
}
