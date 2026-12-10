import {
  extractBookingParticipants,
  isGenericPlaceholderName,
  isUserHiddenForComplex,
  normalizePhoneNumber,
  type ExtractedParticipant,
} from '../../../lib/crmActivityIndex';
import { isSyntheticClientId } from '../../../lib/clients';
import { resolveExplicitClientOriginComplexId } from '../../../shared/data';
import { isSameComplex } from '../../../lib/crmActivityIndex';
import { encodeComplexScopeKey, fnv1aHex } from './userPeriods';

export interface ResolvedParticipantIdentity {
  identityKey: string;
  kind: 'registered' | 'derived';
  clientId: string | null;
  canonicalId: string | null;
  canonicalUserId: string | null;
  personId: string | null;
  erpUserId: string | null;
  historicalIds: string[];
  normalizedPhone: string;
  email: string;
  name: string;
  phone: string;
  lookupKeys: string[];
  isOrganizer: boolean;
}

export function stripAccents(value: string): string {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function normalizeEmail(raw?: string | null): string {
  const clean = String(raw || '').trim().toLowerCase();
  if (!clean || !clean.includes('@') || clean.includes('@sin-correo.com')) return '';
  return clean;
}

function normalizeNameKey(raw?: string | null): string {
  const clean = stripAccents(String(raw || '')).replace(/\s+/g, ' ');
  return clean;
}

export function buildDirectoryDocId(complexId: string, identityKey: string): string {
  return `${encodeComplexScopeKey(complexId)}__${fnv1aHex(identityKey)}`;
}

const INVALID_IDENTITY_TOKENS = new Set([
  '0',
  'nn',
  'n/n',
  'n.n.',
  'cliente',
  'invitado',
  'jugador',
  'participante',
  'anon',
  'anonimo',
  'anónimo',
  'null',
  'undefined',
  'na',
  'n/a',
  '-',
]);

function isInvalidIdentityToken(raw: unknown): boolean {
  if (isSyntheticClientId(raw)) return true;
  const clean = String(raw || '').trim().toLowerCase();
  return INVALID_IDENTITY_TOKENS.has(clean);
}

function isPlaceholderOrGenericSlotName(name?: string | null): boolean {
  if (isGenericPlaceholderName(name)) return true;
  const clean = stripAccents(String(name || '')).replace(/\s+/g, ' ');
  return /^(jugador|invitado|participante|cliente|player)\s*#?\d+$/.test(clean);
}

export function buildLookupKeys(input: {
  clientId?: string | null;
  canonicalId?: string | null;
  canonicalUserId?: string | null;
  personId?: string | null;
  erpUserId?: string | null;
  historicalIds?: string[] | null;
  normalizedPhone?: string | null;
  email?: string | null;
  nameKey?: string | null;
}): string[] {
  const keys = new Set<string>();
  const cleanClientId =
    input.clientId && !isInvalidIdentityToken(input.clientId) ? String(input.clientId).trim() : '';
  if (cleanClientId) keys.add(`id:${cleanClientId}`);

  const canonCandidates = [
    input.canonicalId,
    input.canonicalUserId,
    input.personId,
    input.erpUserId,
  ]
    .map((v) => String(v || '').trim())
    .filter((v) => v && !isInvalidIdentityToken(v));

  for (const c of canonCandidates) {
    keys.add(`canon:${c}`);
  }

  if (Array.isArray(input.historicalIds)) {
    for (const h of input.historicalIds) {
      const clean = String(h || '').trim();
      if (!clean || clean === '0') continue;
      keys.add(`hist:${clean}`);
      const normHistPhone = normalizePhoneNumber(clean);
      if (normHistPhone.length >= 7) {
        keys.add(`phone:${normHistPhone}`);
      }
    }
  }

  const normPhone = normalizePhoneNumber(input.normalizedPhone || '');
  if (normPhone.length >= 7) {
    keys.add(`phone:${normPhone}`);
  }

  const cleanEmail = normalizeEmail(input.email || '');
  if (cleanEmail) {
    keys.add(`email:${cleanEmail}`);
  }

  // Fallback solo si no existe ningún identificador fuerte (UID, canónico, teléfono ni email)
  if (keys.size === 0 && input.nameKey) {
    keys.add(`name:${input.nameKey}`);
  }

  return Array.from(keys);
}

export function buildSearchTermsForDirectory(params: {
  name?: string | null;
  canonicalName?: string | null;
  phone?: string | null;
  normalizedPhone?: string | null;
}): string[] {
  const terms = new Set<string>();
  const addPrefixTokens = (rawText: string, maxTokensPerWord = 14) => {
    const normalized = stripAccents(rawText).replace(/\s+/g, ' ');
    if (!normalized) return;

    // Full name prefixes (minimum 2 chars, plus 1-char initial for fast jump)
    terms.add(normalized.slice(0, 1));
    const maxFull = Math.min(normalized.length, 20);
    for (let len = 2; len <= maxFull; len += 1) {
      const pref = normalized.slice(0, len).trim();
      if (pref) terms.add(pref);
    }

    // Individual word prefixes and short word substrings (>= 3 chars)
    const words = normalized.split(/[\s\-_.@/]+/).filter(Boolean);
    for (const w of words) {
      if (w.length >= 1) terms.add(w[0]);
      const limitLen = Math.min(w.length, maxTokensPerWord);
      for (let len = 2; len <= limitLen; len += 1) {
        terms.add(w.slice(0, len));
      }
      if (w.length > maxTokensPerWord) {
        terms.add(w);
      }
    }
  };

  if (params.name && !isGenericPlaceholderName(params.name)) {
    addPrefixTokens(params.name);
  }
  if (params.canonicalName && !isGenericPlaceholderName(params.canonicalName)) {
    addPrefixTokens(params.canonicalName);
  }

  const phoneVariants = new Set<string>();
  const rawDigits = String(params.phone || '').replace(/\D/g, '');
  const normPhone = normalizePhoneNumber(params.normalizedPhone || params.phone || '');
  if (rawDigits.length >= 3) phoneVariants.add(rawDigits);
  if (normPhone.length >= 3) phoneVariants.add(normPhone);
  if (normPhone.length >= 8) {
    phoneVariants.add(`549${normPhone}`);
    phoneVariants.add(`54${normPhone}`);
  }

  for (const pv of phoneVariants) {
    const maxLen = pv.length;
    for (let len = 3; len <= maxLen; len += 1) {
      terms.add(pv.slice(0, len));
    }
    // Common tail substrings (last 4..8 digits) for quick phone fragment search
    for (let tail = 4; tail <= Math.min(8, maxLen); tail += 1) {
      terms.add(pv.slice(-tail));
    }
  }

  return Array.from(terms).slice(0, 160);
}

export function resolveSearchQueryToken(rawSearch: string): {
  rawLower: string;
  normalizedText: string;
  digitsOnly: string;
  normPhoneDigits: string;
  queryToken: string | null;
} {
  const rawLower = String(rawSearch || '').trim().toLowerCase();
  const normalizedText = stripAccents(rawSearch).replace(/\s+/g, ' ');
  const digitsOnly = rawLower.replace(/\D/g, '');
  const normPhoneDigits = normalizePhoneNumber(rawLower);

  if (!normalizedText && !digitsOnly) {
    return {
      rawLower: '',
      normalizedText: '',
      digitsOnly: '',
      normPhoneDigits: '',
      queryToken: null,
    };
  }

  // If user is typing digits (e.g., phone search), pick the cleanest digit token >= 3 chars
  if (digitsOnly.length >= 3 && /^[+\d\s\-()]+$/.test(rawLower)) {
    const candidateDigits = normPhoneDigits.length >= 3 ? normPhoneDigits : digitsOnly;
    return {
      rawLower,
      normalizedText,
      digitsOnly,
      normPhoneDigits,
      queryToken: candidateDigits.slice(0, 15),
    };
  }

  // Otherwise pick the first meaningful word token (or prefix up to 20 chars)
  const firstWord = normalizedText.split(/[\s\-_.@/]+/).find(Boolean) || normalizedText;
  const fullPrefix = normalizedText.slice(0, 20).trim();
  const queryToken = fullPrefix.length >= 2 ? (firstWord.length >= 2 && normalizedText.includes(' ') ? firstWord : fullPrefix) : firstWord;

  return {
    rawLower,
    normalizedText,
    digitsOnly,
    normPhoneDigits,
    queryToken: queryToken || null,
  };
}

export function resolveRegisteredClientIdentity(
  client: Record<string, any>,
  complexId: string
): ResolvedParticipantIdentity | null {
  if (!client || typeof client !== 'object') return null;
  const cleanComplexId = String(complexId || '').trim();
  if (!cleanComplexId) return null;

  const origin = resolveExplicitClientOriginComplexId(client);
  if (!origin || !isSameComplex(origin, cleanComplexId)) {
    return null;
  }

  const clientId =
    client.id && !isInvalidIdentityToken(client.id) ? String(client.id).trim() : null;
  if (!clientId) return null;

  const pickValidId = (val: unknown): string | null => {
    const clean = String(val || '').trim();
    return clean && !isInvalidIdentityToken(clean) ? clean : null;
  };

  const canonicalId =
    pickValidId(client.canonicalId) ||
    pickValidId(client.canonicalUserId) ||
    pickValidId(client.personId) ||
    pickValidId(client.erpUserId) ||
    null;
  const canonicalUserId = pickValidId(client.canonicalUserId) || canonicalId;
  const personId = pickValidId(client.personId);
  const erpUserId = pickValidId(client.erpUserId);
  const rawHist = Array.isArray(client.historicalIds)
    ? client.historicalIds.map((h: any) => String(h || '').trim()).filter((h: string) => h && !isInvalidIdentityToken(h))
    : [];
  if (client.historicalId && !isInvalidIdentityToken(client.historicalId)) {
    rawHist.push(String(client.historicalId).trim());
  }
  const historicalIds = Array.from(new Set(rawHist));

  const phone = String(client.phone || '').trim();
  const normPhone = normalizePhoneNumber(phone);
  const email = normalizeEmail(client.email || '');
  const rawName = String(client.name || '').trim();
  const name =
    rawName && !isGenericPlaceholderName(rawName)
      ? rawName
      : client.canonicalName && !isGenericPlaceholderName(client.canonicalName)
      ? String(client.canonicalName).trim()
      : phone
      ? `Cliente (${phone})`
      : 'Cliente';

  const identityKey =
    canonicalId
      ? `canon:${canonicalId}`
      : normPhone.length >= 7
      ? `phone:${normPhone}`
      : `client:${clientId}`;

  const lookupKeys = buildLookupKeys({
    clientId,
    canonicalId,
    canonicalUserId,
    personId,
    erpUserId,
    historicalIds,
    normalizedPhone: normPhone,
    email,
    nameKey: normalizeNameKey(name),
  });

  return {
    identityKey,
    kind: 'registered',
    clientId,
    canonicalId,
    canonicalUserId,
    personId,
    erpUserId,
    historicalIds,
    normalizedPhone: normPhone,
    email,
    name,
    phone,
    lookupKeys,
    isOrganizer: false,
  };
}

export function extractResolvedBookingParticipantIdentities(
  booking: Record<string, any>
): ResolvedParticipantIdentity[] {
  const extracted = extractBookingParticipants(booking);
  const byIdentity = new Map<string, ResolvedParticipantIdentity>();

  for (const p of extracted) {
    const resolved = mapExtractedParticipantToIdentity(p);
    if (!resolved) continue;
    const prev = byIdentity.get(resolved.identityKey);
    if (!prev) {
      byIdentity.set(resolved.identityKey, resolved);
    } else {
      byIdentity.set(resolved.identityKey, {
        ...prev,
        isOrganizer: prev.isOrganizer || resolved.isOrganizer,
        clientId: prev.clientId || resolved.clientId,
        canonicalId: prev.canonicalId || resolved.canonicalId,
        canonicalUserId: prev.canonicalUserId || resolved.canonicalUserId,
        personId: prev.personId || resolved.personId,
        erpUserId: prev.erpUserId || resolved.erpUserId,
        historicalIds: Array.from(new Set([...prev.historicalIds, ...resolved.historicalIds])),
        normalizedPhone: prev.normalizedPhone || resolved.normalizedPhone,
        email: prev.email || resolved.email,
        phone: prev.phone || resolved.phone,
        name:
          !isGenericPlaceholderName(prev.name)
            ? prev.name
            : resolved.name,
        lookupKeys: Array.from(new Set([...prev.lookupKeys, ...resolved.lookupKeys])),
      });
    }
  }

  return Array.from(byIdentity.values());
}

function mapExtractedParticipantToIdentity(
  p: ExtractedParticipant
): ResolvedParticipantIdentity | null {
  const cleanRawId = p.rawId && !isInvalidIdentityToken(p.rawId) ? String(p.rawId).trim() : null;
  const cleanCanon =
    p.canonicalId && !isInvalidIdentityToken(p.canonicalId) ? String(p.canonicalId).trim() : null;
  const normPhone = normalizePhoneNumber(p.normPhone || p.rawPhone || '');
  const cleanEmail = normalizeEmail(p.email || '');
  const nameKey = normalizeNameKey(p.name || '');

  const hasStrongKey = Boolean(cleanRawId || cleanCanon || normPhone.length >= 7 || cleanEmail);
  if (!hasStrongKey && (!nameKey || isPlaceholderOrGenericSlotName(p.name))) {
    return null;
  }

  const identityKey = cleanCanon
    ? `canon:${cleanCanon}`
    : normPhone.length >= 7
    ? `phone:${normPhone}`
    : cleanRawId
    ? `client:${cleanRawId}`
    : cleanEmail
    ? `email:${cleanEmail}`
    : `name:${nameKey}`;

  const displayName =
    p.name && !isGenericPlaceholderName(p.name)
      ? p.name.trim()
      : p.rawPhone
      ? `Jugador (${p.rawPhone})`
      : 'Jugador';

  const lookupKeys = buildLookupKeys({
    clientId: cleanRawId,
    canonicalId: cleanCanon,
    historicalIds: p.historicalIds,
    normalizedPhone: normPhone,
    email: cleanEmail,
    nameKey,
  });

  return {
    identityKey,
    kind: 'derived',
    clientId: cleanRawId,
    canonicalId: cleanCanon,
    canonicalUserId: cleanCanon,
    personId: null,
    erpUserId: null,
    historicalIds: p.historicalIds || [],
    normalizedPhone: normPhone,
    email: cleanEmail,
    name: displayName,
    phone: String(p.rawPhone || '').trim(),
    lookupKeys,
    isOrganizer: Boolean(p.isOrganizer),
  };
}

export function isClientSoftHiddenInComplex(
  clientData: Record<string, any> | null | undefined,
  complexId: string
): boolean {
  if (!clientData) return false;
  if (clientData.hidden === true) return true;
  if (clientData.status === 'inactivo') return true;
  return isUserHiddenForComplex(clientData as any, complexId);
}
