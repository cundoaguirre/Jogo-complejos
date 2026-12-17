import {
  findClientByPhone,
  persistClientRegistration,
} from '../../../lib/firestoreSync';
import { normalizePhoneNumber } from '../../../lib/crmActivityIndex';
import { getCachedComplejoDocSnapshot } from '../../../lib/catalogs/catalogCache';
import { resolveComplexPhoneCountryCode } from '../../../shared/phone';
import { findDirectoryUserByPhone } from './usersDirectoryRepository';
import type { UsersDirectoryQueryAdapter } from '../types/users.types';

export async function validateUniquePhoneForClient(params: {
  complexId: string;
  phone: string;
  countryCode?: string | null;
  excludeClientId?: string | null;
  excludeCanonicalId?: string | null;
  directoryAdapter?: UsersDirectoryQueryAdapter;
}): Promise<void> {
  const cleanComplexId = String(params.complexId || '').trim();
  const countryCode =
    resolveComplexPhoneCountryCode(
      params.countryCode ?? getCachedComplejoDocSnapshot(cleanComplexId)?.data
    ) ?? null;
  const normPhone = normalizePhoneNumber(params.phone || '', { countryCode });
  const rawDigits = String(params.phone || '').replace(/\D/g, '');
  if (!cleanComplexId || (normPhone.length < 7 && rawDigits.length < 7)) return;

  const excludeId = params.excludeClientId ? String(params.excludeClientId).trim() : null;
  const excludeCanon = params.excludeCanonicalId ? String(params.excludeCanonicalId).trim() : null;

  const dirMatch = await findDirectoryUserByPhone({
    complexId: cleanComplexId,
    phone: params.phone,
    countryCode,
    adapter: params.directoryAdapter,
  });

  if (dirMatch && !dirMatch.hidden && dirMatch.kind === 'registered') {
    const sameClient =
      (excludeId && (dirMatch.clientId === excludeId || dirMatch.historicalIds.includes(excludeId))) ||
      (excludeCanon && dirMatch.canonicalId === excludeCanon);
    if (!sameClient) {
      throw new Error(
        `Ya existe otro jugador registrado con este número de teléfono (${dirMatch.name || 'Ficha existente'}) en el complejo.`
      );
    }
  }

  const clientMatch = await findClientByPhone({
    complexId: cleanComplexId,
    phone: params.phone,
    countryCode,
    includeHidden: false,
  });

  if (clientMatch.found && clientMatch.client) {
    const c = clientMatch.client;
    const sameClient =
      (excludeId && (String(c.id) === excludeId || (Array.isArray(c.historicalIds) && c.historicalIds.includes(excludeId)))) ||
      (excludeCanon && c.canonicalId === excludeCanon);
    if (!sameClient) {
      throw new Error(
        `Ya existe otro jugador registrado con este número de teléfono (${c.name || 'Ficha existente'}) en el complejo.`
      );
    }
  }
}

export async function registerComplexClientWithValidation(params: {
  complexId: string;
  userData: Record<string, any>;
  countryCode?: string | null;
}): Promise<string> {
  const cleanComplexId = String(params.complexId || '').trim();
  if (!cleanComplexId) {
    throw new Error('Complejo inválido para registrar el usuario.');
  }

  await validateUniquePhoneForClient({
    complexId: cleanComplexId,
    phone: String(params.userData?.phone || ''),
    countryCode: params.countryCode,
  });

  return persistClientRegistration(cleanComplexId, params.userData);
}
