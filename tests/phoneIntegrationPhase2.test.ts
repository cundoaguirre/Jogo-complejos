import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  buildCrmActivityIndex,
  extractBookingParticipants,
  normalizePhoneNumber,
} from '../src/lib/crmActivityIndex';
import { findClientByPhone } from '../src/lib/clients/clientQueries';
import { buildPhoneQueryVariants } from '../src/lib/clients/clientQueryValidation';
import { upsertClientInCache } from '../src/lib/clients/clientQueryCache';
import { extractPlayerBookingQueryKeys } from '../src/lib/userDetailQueries';
import { extractPlayerFinanceQueryKeys } from '../src/lib/userDetailFinanceQueries';
import { syncComplejoDocSnapshot } from '../src/lib/catalogs/catalogCache';
import {
  buildSearchTermsForDirectory,
  resolveRegisteredClientIdentity,
  resolveSearchQueryCandidates,
  resolveSearchQueryToken,
} from '../src/modules/users/domain/identityResolver';
import { findDirectoryUserByPhone } from '../src/modules/users/data/usersDirectoryRepository';
import { buildPlayerCommercialOperations } from '../src/modules/finance/domain/playerOperations';
import { formatPhoneForWhatsApp } from '../src/lib/firestoreSync';
import {
  getPaymentWhatsAppUrl,
  getTrialActivationWhatsAppUrl,
  type BillingConfig,
} from '../src/lib/weeklyBilling';
import {
  buildWhatsappUrl,
  parsePhoneInput,
  resolveComplexPhoneCountryCode,
  resolveWhatsappDigits,
} from '../src/shared/phone';
import type { Match, User } from '../src/types';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');
const SRC_DIR = path.join(ROOT_DIR, 'src');

function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectTsFiles(full));
    else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}

test('FASE 2 — INTERNACIONALIZACIÓN EN NORMALIZACIÓN Y BÚSQUEDA', async (t) => {
  await t.test('Normaliza correctamente países soportados sin aplicar heurísticas argentinas', () => {
    // Uruguay (local con 0 e internacional)
    assert.equal(normalizePhoneNumber('+598 99 123 456'), '59899123456');
    assert.equal(normalizePhoneNumber('099 123 456', { countryCode: 'UY' }), '59899123456');
    assert.equal(normalizePhoneNumber('59899123456'), '59899123456');

    // Chile
    assert.equal(normalizePhoneNumber('+56 9 8765 4321'), '56987654321');
    assert.equal(normalizePhoneNumber('9 8765 4321', { countryCode: 'CL' }), '56987654321');

    // Brasil (incluyendo DDD 15 que antes era corrompido por regla argentina de 15)
    assert.equal(normalizePhoneNumber('+55 15 99123-4567'), '5515991234567');
    assert.equal(normalizePhoneNumber('015 99123-4567', { countryCode: 'BR' }), '5515991234567');
    assert.equal(normalizePhoneNumber('+55 11 91234-5678'), '5511912345678');

    // México
    assert.equal(normalizePhoneNumber('+52 55 1234 5678'), '525512345678');
    assert.equal(normalizePhoneNumber('55 1234 5678', { countryCode: 'MX' }), '525512345678');

    // Estados Unidos y Canadá
    assert.equal(normalizePhoneNumber('+1 415 555 2671'), '14155552671');
    assert.equal(normalizePhoneNumber('415 555 2671', { countryCode: 'US' }), '14155552671');
    assert.equal(normalizePhoneNumber('+1 416 555 0199'), '14165550199');
    assert.equal(normalizePhoneNumber('416 555 0199', { countryCode: 'CA' }), '14165550199');

    // España y Reino Unido
    assert.equal(normalizePhoneNumber('+34 612 34 56 78'), '34612345678');
    assert.equal(normalizePhoneNumber('612 34 56 78', { countryCode: 'ES' }), '34612345678');
    assert.equal(normalizePhoneNumber('+44 7400 123456'), '447400123456');
    assert.equal(normalizePhoneNumber('07400 123456', { countryCode: 'GB' }), '447400123456');

    // Otros países soportados (Colombia, Perú, Paraguay)
    assert.equal(normalizePhoneNumber('+57 300 123 4567'), '573001234567');
    assert.equal(normalizePhoneNumber('+51 987 654 321'), '51987654321');
    assert.equal(normalizePhoneNumber('+595 981 123 456'), '595981123456');
  });

  await t.test('Conserva compatibilidad histórica argentina y no inventa código de área en incompletos', () => {
    assert.equal(normalizePhoneNumber('1144556677'), '1144556677');
    assert.equal(normalizePhoneNumber('+54 9 11 4455-6677'), '1144556677');
    assert.equal(normalizePhoneNumber('11 15 4455-6677'), '1144556677');
    assert.equal(normalizePhoneNumber('011 15 4455-6677'), '1144556677');
    assert.equal(normalizePhoneNumber('0351 15 998-8776'), '3519988776');
    assert.equal(normalizePhoneNumber('+54 9 351 998-8776'), '3519988776');
    assert.equal(normalizePhoneNumber('5491138032662'), '1138032662');
    assert.equal(normalizePhoneNumber('541145551234'), '1145551234');
    assert.equal(normalizePhoneNumber('011 4555-1234'), '1145551234');

    // Histórico incompleto sin código de área: no inventa '11', pero mantiene búsqueda exacta por trimmed
    assert.equal(normalizePhoneNumber('15 5555-1234'), '');
    const incompleteVariants = buildPhoneQueryVariants('15 5555-1234');
    assert.equal(incompleteVariants.trimmed, '15 5555-1234');
    assert.equal(incompleteVariants.normalized, '');
    assert.deepEqual(incompleteVariants.variants, ['15 5555-1234']);

    // Inválidos de longitud arbitraria (7-15 dígitos) no normalizan como válidos
    assert.equal(normalizePhoneNumber('12345678'), '');
    assert.equal(normalizePhoneNumber('1234567890', { countryCode: 'US' }), '');
    assert.equal(normalizePhoneNumber('555555555', { countryCode: 'ES' }), '');
  });

  await t.test('buildPhoneQueryVariants no antepone +549/549/+54/54 a números extranjeros', () => {
    const uyVariants = buildPhoneQueryVariants('+598 99 123 456');
    assert.equal(uyVariants.normalized, '59899123456');
    assert.ok(uyVariants.variants.length <= 6);
    assert.ok(uyVariants.variants.includes('+59899123456'));
    assert.ok(uyVariants.variants.includes('59899123456'));
    for (const v of uyVariants.variants) {
      assert.equal(v.includes('549'), false, `Variante contaminada con 549: ${v}`);
      assert.equal(v.startsWith('+54'), false, `Variante contaminada con +54: ${v}`);
    }

    const brVariants = buildPhoneQueryVariants('+55 15 99123-4567');
    assert.equal(brVariants.normalized, '5515991234567');
    assert.ok(brVariants.variants.includes('+5515991234567'));
    assert.equal(brVariants.variants.some((v) => v.includes('549')), false);

    // Argentina mantiene variantes históricas para localizar registros antiguos dentro del límite de 6
    const arVariants = buildPhoneQueryVariants('011 15 4455-6677');
    assert.equal(arVariants.normalized, '1144556677');
    assert.ok(arVariants.variants.length <= 6);
    assert.ok(arVariants.variants.includes('1144556677'));
    assert.ok(arVariants.variants.includes('+5491144556677'));
    assert.ok(arVariants.variants.includes('5491144556677'));
  });
});

test('FASE 2 — BÚSQUEDA DEL DIRECTORIO, IDENTIDAD POR COMPLEJO Y COMPATIBILIDAD CRM/FINANZAS', async (t) => {
  await t.test('buildSearchTermsForDirectory y resolveSearchQueryCandidates respetan números extranjeros', () => {
    const esTerms = buildSearchTermsForDirectory({
      name: 'Carlos Ruiz',
      phone: '+34 612 34 56 78',
    });
    assert.ok(esTerms.includes('34612345678'));
    assert.ok(esTerms.includes('612345678'));
    assert.equal(esTerms.some((t) => t.startsWith('54934')), false);
    assert.equal(esTerms.some((t) => t.startsWith('5434')), false);

    const brSearch = resolveSearchQueryCandidates('+55 15 99123-4567');
    assert.equal(brSearch.normPhoneDigits, '5515991234567');
    assert.ok(brSearch.candidates.includes('5515991234567'));
    assert.ok(brSearch.candidates.includes('15991234567'));

    const arToken = resolveSearchQueryToken('+54 9 11 5500-1122');
    assert.equal(arToken.queryToken, '1155001122');

    const ar15Candidates = resolveSearchQueryCandidates('0351 15 998-8776');
    assert.ok(ar15Candidates.candidates.includes('3519988776'));
  });

  await t.test('Coincidencia entre formatos equivalentes y ausencia de colisiones falsas', () => {
    const complexUsers: User[] = [
      {
        id: 'u_ar',
        complexId: 'comp_a',
        name: 'Martín AR',
        phone: '+54 9 11 4455-6677',
        email: '',
      } as User,
      {
        id: 'u_uy',
        complexId: 'comp_a',
        name: 'Diego UY',
        phone: '+598 99 123 456',
        email: '',
      } as User,
    ];

    const bookings: Match[] = [
      {
        id: 'b_ar',
        complexId: 'comp_a',
        court_id: 'c1',
        court_name: 'Cancha 1',
        date: '2026-11-10',
        start_time: '19:00',
        end_time: '20:00',
        max_players: 4,
        price_total: 10000,
        amount_paid: 10000,
        payment_status: 'paid',
        status: 'jugado',
        host_id: '',
        host_name: 'Martín',
        host_phone: '011 15 4455-6677',
        userPhone: '011 15 4455-6677',
        is_open: false,
        player_count: 1,
        players: [],
      } as Match,
      {
        id: 'b_uy',
        complexId: 'comp_a',
        court_id: 'c1',
        court_name: 'Cancha 1',
        date: '2026-11-11',
        start_time: '20:00',
        end_time: '21:00',
        max_players: 4,
        price_total: 10000,
        amount_paid: 10000,
        payment_status: 'paid',
        status: 'jugado',
        host_id: '',
        host_name: 'Diego',
        host_phone: '59899123456',
        userPhone: '59899123456',
        is_open: false,
        player_count: 1,
        players: [],
      } as Match,
    ];

    const idx = buildCrmActivityIndex(complexUsers, bookings, 'comp_a');
    assert.equal(idx.crmUsers.length, 2);
    const ar = idx.crmUsers.find((u) => u.id === 'u_ar');
    const uy = idx.crmUsers.find((u) => u.id === 'u_uy');
    assert.equal(ar?.totalBookings, 1);
    assert.equal(uy?.totalBookings, 1);

    // Finanzas de jugador mantiene matching por teléfono con variantes internacionales
    const ops = buildPlayerCommercialOperations({
      user: { id: 'u_uy', name: 'Otro', phone: '+598 99 123 456' },
      complexId: 'comp_a',
      operations: [],
      legacyTransactions: [],
      bookings: [
        {
          id: 'b_uy_fin',
          complexId: 'comp_a',
          date: '2026-11-11',
          startTime: '20:00',
          endTime: '21:00',
          courtName: 'Cancha 1',
          price: 10000,
          deposit: 10000,
          status: 'jugado',
          paymentStatus: 'pagado',
          userName: 'Diego',
          userPhone: '59899123456',
        },
      ],
    });
    assert.equal(ops.length, 1);
    assert.equal(ops[0]?.id, 'b_uy_fin-booking');
  });

  await t.test('Mismo teléfono permitido en complejos diferentes sin identidad global', () => {
    const sharedForeignPhone = '+56 9 8765 4321';
    const docA = resolveRegisteredClientIdentity(
      { id: 'cli_a', complexId: 'comp_a', name: 'Ana A', phone: sharedForeignPhone },
      'comp_a'
    );
    const docB = resolveRegisteredClientIdentity(
      { id: 'cli_b', complexId: 'comp_b', name: 'Ana B', phone: '56987654321' },
      'comp_b'
    );
    assert.ok(docA && docB);
    assert.equal(docA.normalizedPhone, '56987654321');
    assert.equal(docB.normalizedPhone, '56987654321');

    // El rechazo por aislamiento de complejo bloquea lectura cruzada de otro complexId
    assert.equal(
      resolveRegisteredClientIdentity(
        { id: 'cli_a', complexId: 'comp_a', name: 'Ana A', phone: sharedForeignPhone },
        'comp_b'
      ),
      null
    );
  });
});

test('FASE 2 — WHATSAPP INTERNACIONAL Y COMPATIBILIDAD HISTÓRICA', async (t) => {
  await t.test('formatPhoneForWhatsApp y buildWhatsappUrl manejan internacionales, AR histórico e inválidos', () => {
    // Internacionales
    assert.equal(formatPhoneForWhatsApp('+598 99 123 456'), '59899123456');
    assert.equal(formatPhoneForWhatsApp('099 123 456', 'UY'), '59899123456');
    assert.equal(formatPhoneForWhatsApp('+56 9 8765 4321'), '56987654321');
    assert.equal(formatPhoneForWhatsApp('+55 15 99123-4567'), '5515991234567');
    assert.equal(formatPhoneForWhatsApp('+52 55 1234 5678'), '525512345678');
    assert.equal(formatPhoneForWhatsApp('+1 415 555 2671'), '14155552671');
    assert.equal(formatPhoneForWhatsApp('+1 416 555 0199'), '14165550199');
    assert.equal(formatPhoneForWhatsApp('+34 612 34 56 78'), '34612345678');
    assert.equal(formatPhoneForWhatsApp('+44 7400 123456'), '447400123456');

    // Argentina y formatos históricos (incluye caso AMBA sin '15' y Córdoba con '15')
    assert.equal(formatPhoneForWhatsApp('11 3803 2662'), '5491138032662');
    assert.equal(formatPhoneForWhatsApp('011 15 4455-6677'), '5491144556677');
    assert.equal(formatPhoneForWhatsApp('0351 15 998-8776'), '5493519988776');
    assert.equal(formatPhoneForWhatsApp('+54 9 11 4455-6677'), '5491144556677');

    // Rechazo seguro de números inválidos o incompletos
    assert.equal(formatPhoneForWhatsApp(''), '');
    assert.equal(formatPhoneForWhatsApp('12345'), '');
    assert.equal(formatPhoneForWhatsApp('15 5555-1234'), '');
    assert.equal(formatPhoneForWhatsApp('no es telefono'), '');
    assert.equal(buildWhatsappUrl('12345'), null);
    assert.equal(buildWhatsappUrl('15 5555-1234'), null);
    assert.equal(resolveWhatsappDigits('07700 900077', { countryCode: 'GB' }), null);

    // Billing WhatsApp URLs respetan números internacionales y caen al texto sin teléfono si es inválido
    const cfgUy: BillingConfig = {
      accountHolder: 'Jogo',
      alias: 'jogo.uy',
      cvu: '000',
      whatsappNumber: '+598 99 123 456',
    };
    const payUrlUy = getPaymentWhatsAppUrl(cfgUy, null, 'Complejo Sur');
    assert.match(payUrlUy, /^https:\/\/wa\.me\/59899123456\?text=/);

    const cfgInvalid: BillingConfig = { ...cfgUy, whatsappNumber: '1234' };
    const trialUrlFallback = getTrialActivationWhatsAppUrl(cfgInvalid, 'Complejo Sur');
    assert.match(trialUrlFallback, /^https:\/\/wa\.me\/\?text=/);
  });
});

test('FASE 2 — INVARIANTES ARQUITECTÓNICAS', () => {
  const allSrcFiles = collectTsFiles(SRC_DIR);
  for (const filePath of allSrcFiles) {
    const normalized = filePath.replace(/\\/g, '/');
    if (normalized.includes('/src/shared/phone/')) continue;
    const content = fs.readFileSync(filePath, 'utf8');
    assert.doesNotMatch(
      content,
      /from\s+['"]libphonenumber-js/,
      `Importación directa prohibida en ${normalized}`
    );
  }

  // Verificar que los consumidores integrados ya no contienen expansiones locales de +549/549
  for (const relPath of [
    'src/lib/crmActivityIndex.ts',
    'src/lib/clients/clientQueryValidation.ts',
    'src/lib/firestoreSync.ts',
    'src/lib/weeklyBilling.ts',
    'src/modules/users/domain/identityResolver.ts',
    'src/modules/users/components/UserDirectoryRow.tsx',
    'src/modules/agenda/components/BookingStepTwoPayment.tsx',
    'src/components/MostradorBottomSheet.tsx',
    'src/components/OperationTicketCardModal.tsx',
    'src/components/UserFormModal.tsx',
    'src/components/NewUserModal.tsx',
  ]) {
    const content = fs.readFileSync(path.join(ROOT_DIR, relPath), 'utf8');
    assert.doesNotMatch(
      content,
      /`\+549\$\{|`549\$\{/,
      `Heurística local +549/549 remanente en ${relPath}`
    );
  }
});

test('FASE 2.1 — DESAMBIGUACIÓN, METADATOS REALES Y GUARDAS CONTRA HEURÍSTICAS AR', async (t) => {
  await t.test('Números ambiguos sin countryCode explícito no se absorben silenciosamente a AR', () => {
    // 6591234567 es válido tanto como +65 9123 4567 (SG) y como 659 123 4567 (AR)
    assert.equal(normalizePhoneNumber('6591234567'), '');
    assert.equal(normalizePhoneNumber('6591234567', { countryCode: 'SG' }), '6591234567');
    assert.equal(normalizePhoneNumber('6591234567', { countryCode: 'AR' }), '6591234567');

    // 2615551234 es válido como +261... (MG) y como 261 555 1234 (AR Mendoza)
    assert.equal(normalizePhoneNumber('2615551234'), '');
    assert.equal(normalizePhoneNumber('2615551234', { countryCode: 'AR' }), '2615551234');
    assert.equal(resolveWhatsappDigits('2615551234'), null);
    assert.equal(resolveWhatsappDigits('2615551234', { countryCode: 'AR' }), '5492615551234');
  });

  await t.test('Números de 11 dígitos que empiezan por 9 de países extranjeros no se absorben en AR', () => {
    // Sin '+' son ambiguos entre E.164 sin '+' (AF/LK/MM) y móvil AR con '9' -> nunca se absorben en AR
    assert.equal(normalizePhoneNumber('93701234567'), '');
    assert.equal(normalizePhoneNumber('93701234567', { countryCode: 'AR' }), '');
    assert.equal(normalizePhoneNumber('+93 70 123 4567'), '93701234567');
    assert.equal(normalizePhoneNumber('+93 70 123 4567', { countryCode: 'AR' }), '93701234567');
    assert.equal(parsePhoneInput('+93 70 123 4567', 'AR').countryCode, 'AF');

    assert.equal(normalizePhoneNumber('94711234567'), '');
    assert.equal(normalizePhoneNumber('+94 71 123 4567', { countryCode: 'AR' }), '94711234567');
    assert.equal(parsePhoneInput('+94 71 123 4567', 'AR').countryCode, 'LK');

    assert.equal(normalizePhoneNumber('95912345678'), '');
    assert.equal(normalizePhoneNumber('+95 9 1234 5678', { countryCode: 'AR' }), '95912345678');
    assert.equal(parsePhoneInput('+95 9 1234 5678', 'AR').countryCode, 'MM');
  });

  await t.test('Dinamarca y Noruega validan rangos reales desde libphonenumber-js/min y zona horaria', () => {
    // 4512345678 y 4712345678 son inválidos según metadatos reales
    assert.equal(normalizePhoneNumber('4512345678'), '');
    assert.equal(normalizePhoneNumber('4712345678'), '');

    // Válidos DK/NO con prefijo internacional y con resolución de país vía timeZone
    assert.equal(normalizePhoneNumber('+45 20 12 34 56'), '4520123456');
    assert.equal(normalizePhoneNumber('20 12 34 56', { countryCode: 'DK' }), '4520123456');
    assert.equal(normalizePhoneNumber('+47 912 34 567'), '4791234567');
    assert.equal(normalizePhoneNumber('912 34 567', { countryCode: 'NO' }), '4791234567');

    assert.equal(resolveComplexPhoneCountryCode({ timeZone: 'Europe/Copenhagen' }), 'DK');
    assert.equal(resolveComplexPhoneCountryCode({ timeZone: 'Europe/Oslo' }), 'NO');
    assert.equal(resolveComplexPhoneCountryCode({ timeZone: 'Asia/Singapore' }), 'SG');
    assert.equal(resolveComplexPhoneCountryCode({ country: 'Uruguay' }), 'UY');
    assert.equal(resolveComplexPhoneCountryCode({ country: 'Denmark' }), 'DK');
    assert.equal(resolveComplexPhoneCountryCode(null), null);
  });

  await t.test('extractPlayerBookingQueryKeys y extractPlayerFinanceQueryKeys no agregan variante 0... a extranjeros', () => {
    const uyKeys = extractPlayerBookingQueryKeys(
      { id: 'u_uy', phone: '+598 99 123 456' },
      { countryCode: 'UY' }
    );
    assert.equal(uyKeys.normalizedPhone, '59899123456');
    // No se aplica la regla argentina `0${normalized}` (`059899123456`), pero sí se respeta el formato nacional real (`099 123 456`)
    assert.equal(uyKeys.candidatePhoneVariants.includes(`0${uyKeys.normalizedPhone}`), false);
    assert.ok(uyKeys.candidatePhoneVariants.includes('099 123 456'));

    const brKeys = extractPlayerBookingQueryKeys({ id: 'u_br', phone: '+55 15 99123-4567' });
    assert.equal(brKeys.normalizedPhone, '5515991234567');
    assert.equal(brKeys.candidatePhoneVariants.includes(`0${brKeys.normalizedPhone}`), false);
    assert.equal(
      brKeys.candidatePhoneVariants.some((v) => v.startsWith('0')),
      false
    );

    // Argentina conserva '0...' para compatibilidad histórica
    const arKeys = extractPlayerBookingQueryKeys(
      { id: 'u_ar', phone: '+54 9 11 4455-6677' },
      { countryCode: 'AR' }
    );
    assert.equal(arKeys.normalizedPhone, '1144556677');
    assert.ok(arKeys.candidatePhoneVariants.includes('01144556677'));

    const uyFinKeys = extractPlayerFinanceQueryKeys(
      { id: 'u_uy', phone: '+598 99 123 456' },
      [],
      { countryCode: 'UY' }
    );
    assert.equal(
      uyFinKeys.candidatePhones.includes(`0${uyKeys.normalizedPhone}`),
      false
    );
    assert.ok(uyFinKeys.candidatePhones.includes('099 123 456'));
  });

  await t.test('findDirectoryUserByPhone mantiene lookupKeys simétricos sin clave extra en números válidos', async () => {
    let capturedLookupKeys: string[] = [];
    const mockAdapter = {
      db: {},
      collection: (_db: unknown, name: string) => ({ name }),
      where: (field: string, _op: string, val: unknown) => {
        if (field === 'lookupKeys' && Array.isArray(val)) {
          capturedLookupKeys = val.map(String);
        }
        return { field, val };
      },
      limit: (n: number) => ({ n }),
      query: (...args: unknown[]) => ({ args }),
      getDocs: async () => ({ docs: [] }),
    } as any;

    await findDirectoryUserByPhone({
      complexId: 'comp_uy_sym',
      phone: '+598 99 123 456',
      countryCode: 'UY',
      adapter: mockAdapter,
    });
    assert.deepEqual(capturedLookupKeys, ['phone:59899123456']);

    // Número incompleto histórico (sin normalización válida) conserva lookup exacto por dígitos crudos
    capturedLookupKeys = [];
    await findDirectoryUserByPhone({
      complexId: 'comp_ar_sym',
      phone: '115000105',
      countryCode: 'AR',
      adapter: mockAdapter,
    });
    assert.deepEqual(capturedLookupKeys, ['phone:115000105']);
  });

  await t.test('Propagación de countryCode desde complejo en memoria (0 lecturas extra)', async () => {
    const complexId = 'comp_uy_cached_phone_p21';
    syncComplejoDocSnapshot(complexId, {
      exists: true,
      id: complexId,
      data: {
        id: complexId,
        name: 'Complejo Montevideo',
        countryCode: 'UY',
        timeZone: 'America/Montevideo',
      },
    });

    upsertClientInCache(complexId, {
      id: 'cli_uy_local',
      complexId,
      name: 'Lucas Montevideo',
      phone: '099 123 456',
      email: '',
    });

    // findClientByPhone resuelve cliente UY local en caché (0 lecturas Firestore) usando countryCode del complejo
    const clientRes = await findClientByPhone({
      complexId,
      phone: '+598 99 123 456',
    });
    assert.equal(clientRes.found, true);
    assert.equal(clientRes.fromCache, true);
    assert.equal(clientRes.docsRead, 0);
    assert.equal(clientRes.client?.id, 'cli_uy_local');

    // extractBookingParticipants y buildCrmActivityIndex usan countryCode del complejo cacheado
    const participants = extractBookingParticipants(
      {
        id: 'bk_uy_1',
        complexId,
        host_name: 'Lucas',
        host_phone: '099 123 456',
        players: [],
      } as any
    );
    assert.equal(participants[0]?.normPhone, '59899123456');

    const idx = buildCrmActivityIndex(
      [{ id: 'cli_uy_local', complexId, name: 'Lucas Montevideo', phone: '099 123 456' } as User],
      [
        {
          id: 'bk_uy_1',
          complexId,
          court_id: 'c1',
          court_name: 'Cancha 1',
          date: '2026-11-12',
          start_time: '19:00',
          end_time: '20:00',
          max_players: 4,
          price_total: 1000,
          amount_paid: 1000,
          payment_status: 'paid',
          status: 'jugado',
          host_name: 'Lucas',
          host_phone: '099 123 456',
          userPhone: '099 123 456',
          players: [],
        } as Match,
      ],
      complexId
    );
    assert.equal(idx.crmUsers.length, 1);
    assert.equal(idx.crmUsers[0]?.totalBookings, 1);

    // buildPlayerCommercialOperations y buildWhatsappUrl usan countryCode del complejo cacheado
    const ops = buildPlayerCommercialOperations({
      user: { id: 'cli_uy_local', name: 'Lucas', phone: '099 123 456' },
      complexId,
      operations: [],
      legacyTransactions: [],
      bookings: [
        {
          id: 'bk_uy_1',
          complexId,
          date: '2026-11-12',
          startTime: '19:00',
          endTime: '20:00',
          courtName: 'Cancha 1',
          price: 1000,
          deposit: 1000,
          status: 'jugado',
          paymentStatus: 'pagado',
          userPhone: '+598 99 123 456',
        },
      ],
    });
    assert.equal(ops.length, 1);
    assert.equal(buildWhatsappUrl('099 123 456', { countryCode: 'UY' }), 'https://wa.me/59899123456');
  });
});

