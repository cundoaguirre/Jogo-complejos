import {
  extractBookingParticipants,
  isGenericPlaceholderName,
  isUserHiddenForComplex,
  normalizePhoneNumber,
  type ExtractedParticipant,
} from '../../../lib/crmActivityIndex';
import { isSyntheticClientId } from '../../../lib/clients';
import { resolveExplicitClientOriginComplexId } from '../../../shared/data';
import {
  buildInternationalPhoneSearchTokens,
  resolvePhoneSearchQueryCandidates,
} from '../../../shared/phone';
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
  countryCode?: string | null;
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
      const normHistPhone = normalizePhoneNumber(clean, { countryCode: input.countryCode });
      if (normHistPhone.length >= 7) {
        keys.add(`phone:${normHistPhone}`);
      }
    }
  }

  const normPhone = normalizePhoneNumber(input.normalizedPhone || '', {
    countryCode: input.countryCode,
  });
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
  countryCode?: string | null;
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

  const { phoneVariants } = buildInternationalPhoneSearchTokens({
    phone: params.phone,
    normalizedPhone: params.normalizedPhone,
    countryCode: params.countryCode,
  });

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

export function resolveSearchQueryToken(
  rawSearch: string,
  options?: { countryCode?: string | null }
): {
  rawLower: string;
  normalizedText: string;
  digitsOnly: string;
  normPhoneDigits: string;
  queryToken: string | null;
} {
  const rawLower = String(rawSearch || '').trim().toLowerCase();
  const normalizedText = stripAccents(rawSearch).replace(/\s+/g, ' ');
  const phoneResolution = resolvePhoneSearchQueryCandidates(rawSearch, options);

  if (!normalizedText && !phoneResolution.digitsOnly) {
    return {
      rawLower: '',
      normalizedText: '',
      digitsOnly: '',
      normPhoneDigits: '',
      queryToken: null,
    };
  }

  if (phoneResolution.isPhoneSearch) {
    return {
      rawLower,
      normalizedText,
      digitsOnly: phoneResolution.digitsOnly,
      normPhoneDigits: phoneResolution.normPhoneDigits,
      queryToken: phoneResolution.queryToken,
    };
  }

  // Otherwise pick the first meaningful word token (or prefix up to 20 chars)
  const firstWord = normalizedText.split(/[\s\-_.@/]+/).find(Boolean) || normalizedText;
  const fullPrefix = normalizedText.slice(0, 20).trim();
  const queryToken = fullPrefix.length >= 2 ? (firstWord.length >= 2 && normalizedText.includes(' ') ? firstWord : fullPrefix) : firstWord;

  return {
    rawLower,
    normalizedText,
    digitsOnly: phoneResolution.digitsOnly,
    normPhoneDigits: phoneResolution.normPhoneDigits,
    queryToken: queryToken || null,
  };
}

export function resolveSearchQueryCandidates(
  rawSearch: string,
  options?: { countryCode?: string | null }
): {
  rawLower: string;
  normalizedText: string;
  digitsOnly: string;
  normPhoneDigits: string;
  candidates: string[];
} {
  const parsed = resolveSearchQueryToken(rawSearch, options);
  const phoneResolution = resolvePhoneSearchQueryCandidates(rawSearch, options);

  if (phoneResolution.isPhoneSearch) {
    return {
      ...parsed,
      candidates: phoneResolution.candidates,
    };
  }

  return {
    ...parsed,
    candidates: parsed.queryToken ? [parsed.queryToken] : [],
  };
}

export function resolveRegisteredClientIdentity(
  client: Record<string, any>,
  complexId: string,
  options?: { countryCode?: string | null }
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
  const normPhone = normalizePhoneNumber(phone, { countryCode: options?.countryCode });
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
    countryCode: options?.countryCode,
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
  booking: Record<string, any>,
  options?: { countryCode?: string | null }
): ResolvedParticipantIdentity[] {
  const extracted = extractBookingParticipants(booking, { countryCode: options?.countryCode });
  const byIdentity = new Map<string, ResolvedParticipantIdentity>();

  for (const p of extracted) {
    const resolved = mapExtractedParticipantToIdentity(p, options);
    if (!resolved) continue;
    const prev = byIdentity.get(resolved.identityKey);
    if (!prev) {
      byIdentity.set(resolved.identityKey, resolved);
    } else {
      const mergedKind: 'registered' | 'derived' =
        prev.kind === 'registered' || resolved.kind === 'registered' ? 'registered' : 'derived';
      byIdentity.set(resolved.identityKey, {
        ...prev,
        kind: mergedKind,
        isOrganizer: prev.isOrganizer || resolved.isOrganizer,
        clientId: mergedKind === 'registered' ? prev.clientId || resolved.clientId : null,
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
  p: ExtractedParticipant,
  options?: { countryCode?: string | null }
): ResolvedParticipantIdentity | null {
  const cleanRawId = p.rawId && !isInvalidIdentityToken(p.rawId) ? String(p.rawId).trim() : null;
  const cleanCanon =
    p.canonicalId && !isInvalidIdentityToken(p.canonicalId) ? String(p.canonicalId).trim() : null;
  const normPhone = normalizePhoneNumber(p.normPhone || p.rawPhone || '', {
    countryCode: options?.countryCode,
  });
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
    p.name && !isPlaceholderOrGenericSlotName(p.name)
      ? p.name.trim()
      : p.rawPhone
      ? `Jugador (${p.rawPhone})`
      : 'Jugador';

  const historicalIds = Array.from(
    new Set([
      ...(Array.isArray(p.historicalIds)
        ? p.historicalIds.map((h) => String(h || '').trim()).filter((h) => h && !isInvalidIdentityToken(h))
        : []),
      ...(cleanRawId ? [cleanRawId] : []),
    ])
  );

  const lookupKeys = buildLookupKeys({
    clientId: null,
    canonicalId: cleanCanon,
    historicalIds,
    normalizedPhone: normPhone,
    email: cleanEmail,
    nameKey,
    countryCode: options?.countryCode,
  });

  return {
    identityKey,
    kind: 'derived',
    clientId: null,
    canonicalId: cleanCanon,
    canonicalUserId: cleanCanon,
    personId: null,
    erpUserId: null,
    historicalIds,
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

export type UserProvenanceSource = 'complejo' | 'jogo' | 'erp' | 'booking' | 'unknown';

export function resolveBookingProvenance(booking?: Record<string, any> | null): {
  provenanceSource: UserProvenanceSource;
  acquisitionChannel: string;
} {
  const createdSource = String(
    booking?.createdSource || booking?.originSource || booking?.source || ''
  )
    .trim()
    .toLowerCase();
  const explicitChannel = String(booking?.acquisitionChannel || '').trim();

  if (
    createdSource === 'jogo' ||
    createdSource === 'player_app' ||
    createdSource === 'app_jugadores'
  ) {
    return {
      provenanceSource: 'jogo',
      acquisitionChannel: explicitChannel || 'Jogo',
    };
  }
  if (createdSource === 'erp') {
    return {
      provenanceSource: 'erp',
      acquisitionChannel: explicitChannel || '',
    };
  }
  if (
    createdSource === 'complejo' ||
    createdSource === 'saas' ||
    createdSource === 'panel' ||
    createdSource === 'admin'
  ) {
    return {
      provenanceSource: 'complejo',
      acquisitionChannel: explicitChannel || '',
    };
  }
  if (explicitChannel) {
    return {
      provenanceSource: explicitChannel.toLowerCase() === 'jogo' ? 'jogo' : 'unknown',
      acquisitionChannel: explicitChannel,
    };
  }
  return {
    provenanceSource: 'unknown',
    acquisitionChannel: '',
  };
}

export function resolveClientProvenance(client?: Record<string, any> | null): {
  provenanceSource: UserProvenanceSource;
  acquisitionChannel: string;
} {
  const explicitChannel = String(client?.acquisitionChannel || '').trim();
  const createdSource = String(client?.createdSource || client?.originSource || '')
    .trim()
    .toLowerCase();

  if (createdSource === 'jogo' || explicitChannel.toLowerCase() === 'jogo') {
    return {
      provenanceSource: 'jogo',
      acquisitionChannel: explicitChannel || 'Jogo',
    };
  }
  if (createdSource === 'erp') {
    return {
      provenanceSource: 'erp',
      acquisitionChannel: explicitChannel || '',
    };
  }
  if (
    createdSource === 'complejo' ||
    createdSource === 'saas' ||
    createdSource === 'panel' ||
    createdSource === 'admin'
  ) {
    return {
      provenanceSource: 'complejo',
      acquisitionChannel: explicitChannel || '',
    };
  }
  if (explicitChannel) {
    return {
      provenanceSource: 'complejo',
      acquisitionChannel: explicitChannel,
    };
  }
  return {
    provenanceSource: 'unknown',
    acquisitionChannel: '',
  };
}

export function hasStrongMemberIdentity(input: {
  canonicalId?: string | null;
  canonicalUserId?: string | null;
  personId?: string | null;
  erpUserId?: string | null;
  normalizedPhone?: string | null;
  phone?: string | null;
  email?: string | null;
  countryCode?: string | null;
}): boolean {
  const pickValid = (v: unknown) => {
    const s = String(v || '').trim();
    return Boolean(s && !isInvalidIdentityToken(s));
  };
  if (
    pickValid(input.canonicalId) ||
    pickValid(input.canonicalUserId) ||
    pickValid(input.personId) ||
    pickValid(input.erpUserId)
  ) {
    return true;
  }
  const normPhone = normalizePhoneNumber(input.normalizedPhone || input.phone || '', {
    countryCode: input.countryCode,
  });
  if (normPhone.length >= 7) {
    return true;
  }
  if (normalizeEmail(input.email || '')) {
    return true;
  }
  return false;
}

export function isDirectoryDocEligibleForUsersKpi(
  doc:
    | {
        complexId?: string | null;
        kind?: 'registered' | 'derived' | string | null;
        clientId?: string | null;
        identityKey?: string | null;
        canonicalId?: string | null;
        canonicalUserId?: string | null;
        personId?: string | null;
        erpUserId?: string | null;
        normalizedPhone?: string | null;
        phone?: string | null;
        email?: string | null;
        name?: string | null;
        hidden?: boolean | null;
        status?: string | null;
      }
    | null
    | undefined,
  expectedComplexId?: string,
  options?: { countryCode?: string | null }
): boolean {
  if (!doc || typeof doc !== 'object') return false;
  if (expectedComplexId && (!doc.complexId || !isSameComplex(doc.complexId, expectedComplexId))) {
    return false;
  }
  if (doc.hidden === true || doc.status === 'inactivo') {
    return false;
  }
  if (doc.kind === 'registered') {
    const cid = String(doc.clientId || '').trim();
    return Boolean(cid && !isInvalidIdentityToken(cid));
  }
  if (String(doc.identityKey || '').startsWith('name:')) {
    return false;
  }
  if (!hasStrongMemberIdentity({ ...doc, countryCode: options?.countryCode })) {
    return false;
  }
  return true;
}

export function areIdentityRecordsConflicting(
  a: {
    kind?: string | null;
    clientId?: string | null;
    canonicalId?: string | null;
    canonicalUserId?: string | null;
    personId?: string | null;
    erpUserId?: string | null;
    normalizedPhone?: string | null;
  },
  b: {
    kind?: string | null;
    clientId?: string | null;
    canonicalId?: string | null;
    canonicalUserId?: string | null;
    personId?: string | null;
    erpUserId?: string | null;
    normalizedPhone?: string | null;
  },
  options?: { countryCode?: string | null }
): boolean {
  const aClientId =
    a.kind === 'registered' && a.clientId && !isInvalidIdentityToken(a.clientId)
      ? String(a.clientId).trim()
      : null;
  const bClientId =
    b.kind === 'registered' && b.clientId && !isInvalidIdentityToken(b.clientId)
      ? String(b.clientId).trim()
      : null;
  if (aClientId && bClientId && aClientId !== bClientId) {
    return true;
  }

  const pickCanon = (r: typeof a) =>
    [r.canonicalId, r.canonicalUserId, r.personId, r.erpUserId]
      .map((v) => String(v || '').trim())
      .find((v) => v && !isInvalidIdentityToken(v)) || null;
  const aCanon = pickCanon(a);
  const bCanon = pickCanon(b);
  if (aCanon && bCanon && aCanon !== bCanon) {
    return true;
  }

  const aPhone = normalizePhoneNumber(a.normalizedPhone || '', {
    countryCode: options?.countryCode,
  });
  const bPhone = normalizePhoneNumber(b.normalizedPhone || '', {
    countryCode: options?.countryCode,
  });
  if (
    aPhone.length >= 7 &&
    bPhone.length >= 7 &&
    aPhone !== bPhone &&
    !(aCanon && bCanon && aCanon === bCanon) &&
    !(aClientId && bClientId && aClientId === bClientId)
  ) {
    return true;
  }

  return false;
}
