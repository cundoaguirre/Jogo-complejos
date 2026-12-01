/**
 * Resolución por defecto de nombre y teléfono de cliente/responsable
 * para documentos heterogéneos del módulo de Finanzas.
 */

import type {
  RawBookingSource,
  RawOperationSource,
  UnifiableFinanceDoc,
  UnifiedClientResolver
} from '../../types/finance.types';

export const GENERIC_CLIENT_NAMES: ReadonlySet<string> = new Set([
  '',
  'nn',
  'cliente mostrador',
  'anonimo',
  'anónimo',
  'consumidor final'
]);

function extractNonGenericName(src: UnifiableFinanceDoc | null | undefined): string | null {
  if (!src) return null;
  const candidates: Array<unknown> = [
    'clientName' in src ? src.clientName : undefined,
    'userName' in src ? src.userName : undefined,
    'host_name' in src ? src.host_name : undefined,
    'user_name' in src ? src.user_name : undefined,
    'customerName' in src ? src.customerName : undefined,
    'responsibleName' in src ? src.responsibleName : undefined,
    'name' in src ? src.name : undefined
  ];
  for (const val of candidates) {
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (!GENERIC_CLIENT_NAMES.has(trimmed.toLowerCase())) {
        return trimmed;
      }
    }
  }
  return null;
}

function extractPhone(src: UnifiableFinanceDoc | null | undefined): string | null {
  if (!src) return null;
  const candidates: Array<unknown> = [
    'userPhone' in src ? src.userPhone : undefined,
    'clientPhone' in src ? src.clientPhone : undefined,
    'host_phone' in src ? src.host_phone : undefined,
    'phone' in src ? src.phone : undefined
  ];
  for (const val of candidates) {
    if (typeof val === 'string' && val.trim() !== '') {
      return val.trim();
    }
  }
  return null;
}

export function defaultResolveClientName(
  doc: UnifiableFinanceDoc,
  linkedDoc?: RawOperationSource | RawBookingSource | null
): string {
  return extractNonGenericName(doc) || extractNonGenericName(linkedDoc) || 'NN';
}

export function defaultResolveClientPhone(
  doc: UnifiableFinanceDoc,
  linkedDoc?: RawOperationSource | RawBookingSource | null
): string {
  return extractPhone(doc) || extractPhone(linkedDoc) || '';
}

export function buildClientResolver(custom?: UnifiedClientResolver): UnifiedClientResolver {
  if (custom) {
    return {
      resolveName: custom.resolveName,
      resolvePhone: custom.resolvePhone || defaultResolveClientPhone
    };
  }
  return {
    resolveName: defaultResolveClientName,
    resolvePhone: defaultResolveClientPhone
  };
}
