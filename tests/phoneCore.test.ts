import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  FALLBACK_PHONE_COUNTRY,
  arePhonesEquivalent,
  buildPhoneIdentityDescriptor,
  buildWhatsappLink,
  cleanRawPhoneInput,
  comparePhonesInDomain,
  countryCodeToFlagEmoji,
  detectPhoneCountry,
  formatPartialPhoneInput,
  formatPhoneForDisplay,
  getPhoneCountryCatalog,
  getPhoneCountryOption,
  getPhoneDomainIsolationPolicy,
  isSupportedPhoneCountry,
  isValidInternationalPhone,
  isWhatsappCallablePhone,
  parsePhoneInput,
  resolveCollaboratorPhoneDomain,
  resolveDefaultPhoneCountry,
  searchPhoneCountryCatalog,
  toE164Phone,
  toNationalPhone,
} from '../src/shared/phone';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');
const SRC_DIR = path.join(ROOT_DIR, 'src');
const PHONE_DIR = path.join(SRC_DIR, 'shared', 'phone');

function collectTsFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTsFiles(fullPath));
    } else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name)) {
      results.push(fullPath);
    }
  }
  return results;
}

test('ARQUITECTURA Y ENCAPSULAMIENTO DEL MÓDULO TELEFÓNICO', async (t) => {
  await t.test('Todos los archivos esperados existen en src/shared/phone y no importan Firestore ni App', () => {
    const expectedFiles = [
      'types.ts',
      'countryCatalog.ts',
      'phoneEngine.ts',
      'phoneWhatsapp.ts',
      'phoneIdentity.ts',
      'index.ts',
    ];
    for (const file of expectedFiles) {
      const fullPath = path.join(PHONE_DIR, file);
      assert.equal(fs.existsSync(fullPath), true, `Falta ${file}`);
      const content = fs.readFileSync(fullPath, 'utf8');
      assert.doesNotMatch(content, /firebase\/firestore|firebase\/auth|\.\.\/lib\/firebase/);
      assert.doesNotMatch(content, /window\.open/);
    }
  });

  await t.test('Ningún archivo fuera de src/shared/phone importa libphonenumber-js ni App.tsx aloja lógica telefónica', () => {
    const allSrcFiles = collectTsFiles(SRC_DIR);
    for (const filePath of allSrcFiles) {
      const normalized = filePath.replace(/\\/g, '/');
      if (normalized.includes('/src/shared/phone/')) continue;
      const content = fs.readFileSync(filePath, 'utf8');
      assert.doesNotMatch(
        content,
        /from\s+['"]libphonenumber-js/,
        `Importación directa prohibida de libphonenumber-js en ${normalized}`
      );
    }
    const appContent = fs.readFileSync(path.join(SRC_DIR, 'App.tsx'), 'utf8');
    assert.doesNotMatch(appContent, /libphonenumber-js/);
    assert.doesNotMatch(appContent, /549\$\{digits/);
  });

  await t.test('Dependencias internas unidireccionales dentro de src/shared/phone (sin ciclos)', () => {
    const deps: Record<string, string[]> = {
      'types.ts': [],
      'countryCatalog.ts': ['types'],
      'phoneEngine.ts': ['countryCatalog', 'types'],
      'phoneWhatsapp.ts': ['phoneEngine', 'types'],
      'phoneIdentity.ts': ['phoneEngine', 'types'],
      'index.ts': ['types', 'countryCatalog', 'phoneEngine', 'phoneWhatsapp', 'phoneIdentity'],
    };
    for (const [file, allowedInternalImports] of Object.entries(deps)) {
      const content = fs.readFileSync(path.join(PHONE_DIR, file), 'utf8');
      const matches = [...content.matchAll(/from\s+['"]\.\/([^'"]+)['"]/g)].map((m) => m[1]);
      for (const imp of matches) {
        assert.equal(
          allowedInternalImports.includes(imp),
          true,
          `Dependencia inesperada "${imp}" en ${file}`
        );
      }
    }
  });
});

test('CATÁLOGO INTERNACIONAL ESTÁTICO', async (t) => {
  await t.test('Incluye todos los territorios soportados con código ISO, nombre en español, prefijo, bandera y prioridad', () => {
    const catalog = getPhoneCountryCatalog();
    assert.ok(catalog.length >= 240, `Catálogo demasiado pequeño: ${catalog.length}`);

    const seenCodes = new Set<string>();
    for (const item of catalog) {
      assert.match(item.countryCode, /^[A-Z]{2}$/);
      assert.equal(seenCodes.has(item.countryCode), false, `ISO duplicado: ${item.countryCode}`);
      seenCodes.add(item.countryCode);
      assert.ok(item.nameEs.trim().length > 0);
      assert.match(item.callingCode, /^\d+$/);
      assert.equal(item.dialPrefix, `+${item.callingCode}`);
      assert.ok(item.flagEmoji.length > 0);
      assert.equal(typeof item.priority, 'number');
    }

    const ar = getPhoneCountryOption('ar');
    assert.ok(ar);
    assert.equal(ar.countryCode, 'AR');
    assert.equal(ar.nameEs, 'Argentina');
    assert.equal(ar.dialPrefix, '+54');
    assert.equal(ar.flagEmoji, countryCodeToFlagEmoji('AR'));
    assert.equal(ar.priority, 1);
  });

  await t.test('Permite buscar por nombre (sin tildes), código ISO y prefijo telefónico', () => {
    const byName = searchPhoneCountryCatalog('espana');
    assert.ok(byName.some((c) => c.countryCode === 'ES'));

    const byNameMx = searchPhoneCountryCatalog('mexico');
    assert.ok(byNameMx.some((c) => c.countryCode === 'MX'));

    const byIso = searchPhoneCountryCatalog('uy');
    assert.equal(byIso[0]?.countryCode, 'UY');

    const byDial = searchPhoneCountryCatalog('+598');
    assert.ok(byDial.some((c) => c.countryCode === 'UY'));

    const byDigits = searchPhoneCountryCatalog('55');
    assert.ok(byDigits.some((c) => c.countryCode === 'BR'));

    assert.equal(isSupportedPhoneCountry('GB'), true);
    assert.equal(isSupportedPhoneCountry('ZZ'), false);
  });
});

test('PAÍS PREDETERMINADO AUTOMÁTICO CON PRIORIDAD ESTRICTA', async (t) => {
  await t.test('1. Respeta país explícitamente seleccionado por el usuario por encima de todo', () => {
    const res = resolveDefaultPhoneCountry({
      explicitCountryCode: 'ES',
      existingPhone: '+598 99 123 456',
      complexCountryCode: 'CL',
      timeZone: 'America/Argentina/Buenos_Aires',
      browserLanguage: 'pt-BR',
    });
    assert.deepEqual(res, { countryCode: 'ES', source: 'explicit_selection' });
  });

  await t.test('2. Detecta país del teléfono existente cuando es inequívoco', () => {
    const uy = resolveDefaultPhoneCountry({
      existingPhone: '+598 99 123 456',
      complexCountryCode: 'AR',
      timeZone: 'America/Argentina/Buenos_Aires',
      browserLanguage: 'es-AR',
    });
    assert.deepEqual(uy, { countryCode: 'UY', source: 'existing_phone' });

    const ca = resolveDefaultPhoneCountry({
      existingPhone: '+1 416 555 0199',
      complexCountryCode: 'US',
      timeZone: 'America/New_York',
    });
    assert.deepEqual(ca, { countryCode: 'CA', source: 'existing_phone' });
  });

  await t.test('3. Usa countryCode del complejo en memoria cuando no hay selección explícita ni teléfono inequívoco', () => {
    const res = resolveDefaultPhoneCountry({
      existingPhone: '123456',
      complexCountryCode: 'CL',
      timeZone: 'America/Argentina/Buenos_Aires',
      browserLanguage: 'es-AR',
    });
    assert.deepEqual(res, { countryCode: 'CL', source: 'complex_country_code' });
  });

  await t.test('4. Usa correspondencia conocida de timeZone si no hay countryCode del complejo', () => {
    assert.deepEqual(
      resolveDefaultPhoneCountry({
        timeZone: 'America/Montevideo',
        browserLanguage: 'es-AR',
      }),
      { countryCode: 'UY', source: 'time_zone' }
    );
    assert.deepEqual(
      resolveDefaultPhoneCountry({
        timeZone: 'America/Sao_Paulo',
        browserLanguage: 'es-AR',
      }),
      { countryCode: 'BR', source: 'time_zone' }
    );
    assert.deepEqual(
      resolveDefaultPhoneCountry({
        timeZone: 'Europe/Madrid',
        browserLanguage: 'es-AR',
      }),
      { countryCode: 'ES', source: 'time_zone' }
    );
    assert.deepEqual(
      resolveDefaultPhoneCountry({
        timeZone: 'Europe/London',
        browserLanguage: 'es-AR',
      }),
      { countryCode: 'GB', source: 'time_zone' }
    );
  });

  await t.test('5. Usa navigator.language / browserLanguage y 6. Cae a Argentina (AR) como último fallback', () => {
    assert.deepEqual(
      resolveDefaultPhoneCountry({
        timeZone: 'UTC',
        browserLanguage: 'pt-BR',
      }),
      { countryCode: 'BR', source: 'browser_language' }
    );

    assert.deepEqual(
      resolveDefaultPhoneCountry({
        timeZone: 'UTC',
        browserLanguage: 'es',
      }),
      { countryCode: FALLBACK_PHONE_COUNTRY, source: 'fallback_ar' }
    );
  });
});

test('MOTOR TELEFÓNICO INTERNACIONAL — PAÍSES REPRESENTATIVOS Y CASOS BORDE', async (t) => {
  await t.test('Argentina: móviles, fijos, prefijo troncal 0, históricos con 15 y E.164', () => {
    const cases = [
      { input: '+54 9 11 5555-1234', expectedE164: '+5491155551234', historical: false },
      { input: '011 15 5555-1234', expectedE164: '+5491155551234', historical: true },
      { input: '11 15 5555-1234', expectedE164: '+5491155551234', historical: true },
      { input: '+54 11 15 5555-1234', expectedE164: '+5491155551234', historical: true },
      { input: '0351 15 555-1234', expectedE164: '+5493515551234', historical: true },
      { input: '351 15 555-1234', expectedE164: '+5493515551234', historical: true },
      { input: '011 4555-1234', expectedE164: '+541145551234', historical: false },
      { input: '351 555-1234', expectedE164: '+543515551234', historical: false },
    ];
    for (const c of cases) {
      const parsed = parsePhoneInput(c.input, 'AR');
      assert.equal(parsed.isValid, true, `Debe ser válido: ${c.input}`);
      assert.equal(parsed.countryCode, 'AR');
      assert.equal(parsed.e164, c.expectedE164);
      assert.equal(parsed.isHistoricalInput, c.historical, `Flag histórico para ${c.input}`);
      assert.ok(parsed.nationalFormat);
      assert.ok(parsed.internationalFormat);
    }

    // Número histórico AMBA sin código de área (15 xxxx-xxxx): no lanza y no inventa código de área
    const bare15 = parsePhoneInput('15 5555-1234', 'AR');
    assert.equal(bare15.isValid, false);
    assert.equal(bare15.status, 'incomplete');
    assert.equal(bare15.errorReason, 'missing_area_code');
    assert.equal(bare15.isHistoricalInput, true);
    assert.equal(bare15.e164, null);
  });

  await t.test('Uruguay, Chile, Brasil y México: internacionales, locales, troncales, móviles y fijos', () => {
    const samples = [
      // Uruguay
      { raw: '+598 99 123 456', cc: 'UY', e164: '+59899123456' },
      { raw: '099 123 456', cc: 'UY', e164: '+59899123456' },
      { raw: '2400 1234', cc: 'UY', e164: '+59824001234' },
      // Chile
      { raw: '+56 9 8765 4321', cc: 'CL', e164: '+56987654321' },
      { raw: '9 8765 4321', cc: 'CL', e164: '+56987654321' },
      { raw: '2 2345 6789', cc: 'CL', e164: '+56223456789' },
      // Brasil (incluye troncal 011 sin confundir con AMBA Argentina)
      { raw: '+55 11 91234-5678', cc: 'BR', e164: '+5511912345678' },
      { raw: '11 91234-5678', cc: 'BR', e164: '+5511912345678' },
      { raw: '011 91234-5678', cc: 'BR', e164: '+5511912345678' },
      { raw: '11 3123-4567', cc: 'BR', e164: '+551131234567' },
      // México
      { raw: '+52 55 1234 5678', cc: 'MX', e164: '+525512345678' },
      { raw: '55 1234 5678', cc: 'MX', e164: '+525512345678' },
      { raw: '81 1234 5678', cc: 'MX', e164: '+528112345678' },
    ];
    for (const s of samples) {
      const parsed = parsePhoneInput(s.raw, s.cc);
      assert.equal(parsed.isValid, true, `Debe ser válido ${s.cc}: ${s.raw}`);
      assert.equal(parsed.countryCode, s.cc);
      assert.equal(parsed.e164, s.e164);
      assert.equal(toE164Phone(s.raw, s.cc), s.e164);
    }
  });

  await t.test('Estados Unidos, Canadá, España, Reino Unido y otros países representativos', () => {
    const samples = [
      { raw: '+1 415 555 2671', cc: 'US', expectedCountry: 'US', e164: '+14155552671' },
      { raw: '415 555 2671', cc: 'US', expectedCountry: 'US', e164: '+14155552671' },
      { raw: '+1 416 555 0199', cc: 'CA', expectedCountry: 'CA', e164: '+14165550199' },
      { raw: '416 555 0199', cc: 'CA', expectedCountry: 'CA', e164: '+14165550199' },
      { raw: '+34 612 34 56 78', cc: 'ES', expectedCountry: 'ES', e164: '+34612345678' },
      { raw: '612 34 56 78', cc: 'ES', expectedCountry: 'ES', e164: '+34612345678' },
      { raw: '911 23 45 67', cc: 'ES', expectedCountry: 'ES', e164: '+34911234567' },
      { raw: '00 34 612 34 56 78', cc: 'AR', expectedCountry: 'ES', e164: '+34612345678' },
      { raw: '+44 7400 123456', cc: 'GB', expectedCountry: 'GB', e164: '+447400123456' },
      { raw: '07400 123456', cc: 'GB', expectedCountry: 'GB', e164: '+447400123456' },
      { raw: '020 7946 0958', cc: 'GB', expectedCountry: 'GB', e164: '+442079460958' },
      { raw: '+57 300 123 4567', cc: 'CO', expectedCountry: 'CO', e164: '+573001234567' },
      { raw: '+51 987 654 321', cc: 'PE', expectedCountry: 'PE', e164: '+51987654321' },
      { raw: '+595 981 123 456', cc: 'PY', expectedCountry: 'PY', e164: '+595981123456' },
      { raw: '+33 6 12 34 56 78', cc: 'FR', expectedCountry: 'FR', e164: '+33612345678' },
      { raw: '+49 151 23456789', cc: 'DE', expectedCountry: 'DE', e164: '+4915123456789' },
    ];
    for (const s of samples) {
      const parsed = parsePhoneInput(s.raw, s.cc);
      assert.equal(parsed.isValid, true, `Debe ser válido ${s.raw} (${s.cc})`);
      assert.equal(parsed.countryCode, s.expectedCountry);
      assert.equal(parsed.e164, s.e164);
      assert.equal(detectPhoneCountry(s.raw, s.cc), s.expectedCountry);
    }
  });

  await t.test('No acepta cualquier número solo por tener entre 7 y 15 dígitos', () => {
    const fakeDigits = [
      { raw: '1234567', cc: 'AR' },
      { raw: '12345678', cc: 'AR' },
      { raw: '1234567890', cc: 'US' },
      { raw: '0000000000', cc: 'MX' },
      { raw: '555555555', cc: 'ES' },
      { raw: '07700 900077', cc: 'GB' }, // rango reservado Ofcom
    ];
    for (const item of fakeDigits) {
      assert.equal(
        isValidInternationalPhone(item.raw, item.cc),
        false,
        `No debería aceptar ${item.raw} en ${item.cc} por simple longitud`
      );
      assert.equal(toE164Phone(item.raw, item.cc), null);
    }
  });

  await t.test('Números extranjeros no se confunden por heurísticas argentinas', () => {
    // 011 en Brasil (São Paulo + troncal 0) no se convierte en +54911 ni +5411
    const br = parsePhoneInput('011 91234-5678', 'BR');
    assert.equal(br.e164, '+5511912345678');
    assert.equal(br.countryCode, 'BR');
    assert.equal(br.isHistoricalInput, false);

    // 099 en Uruguay no recibe prefijo 549
    const uyWa = buildWhatsappLink({ phone: '099 123 456', countryCode: 'UY' });
    assert.equal(uyWa.ok, true);
    assert.equal(uyWa.url, 'https://wa.me/59899123456');

    // España local no se interpreta como Argentina
    const esWa = buildWhatsappLink({ phone: '612 34 56 78', countryCode: 'ES' });
    assert.equal(esWa.ok, true);
    assert.equal(esWa.url, 'https://wa.me/34612345678');

    // Chile móvil con 9 inicial no se interpreta como prefijo 9 argentino
    const cl = parsePhoneInput('9 8765 4321', 'CL');
    assert.equal(cl.e164, '+56987654321');
    assert.equal(cl.countryCode, 'CL');
  });

  await t.test('Maneja formatos incompletos, representaciones visuales y entradas no interpretables sin excepciones', () => {
    const empty = parsePhoneInput('', 'AR');
    assert.equal(empty.status, 'empty');
    assert.equal(empty.isValid, false);
    assert.equal(empty.displayValue, '');

    const incomplete = parsePhoneInput('+54 9 11 55', 'AR');
    assert.equal(incomplete.status, 'incomplete');
    assert.equal(incomplete.isValid, false);
    assert.equal(incomplete.e164, null);

    const garbageInputs: unknown[] = [
      null,
      undefined,
      '   ',
      'sin telefono',
      '---+++',
      '☎️⚽️',
      '9'.repeat(120),
      NaN,
      {},
    ];
    for (const input of garbageInputs) {
      assert.doesNotThrow(() => {
        const res = parsePhoneInput(input, 'AR');
        assert.equal(res.isValid, false);
        assert.equal(res.e164, null);
        formatPartialPhoneInput(input, 'AR');
        formatPhoneForDisplay(input, { countryCode: 'AR', fallback: '-' });
        detectPhoneCountry(input, 'AR');
      });
    }

    assert.equal(cleanRawPhoneInput('\u200E +54\u00A09 11 5555-1234 \u200F'), '+54 9 11 5555-1234');
    assert.equal(toNationalPhone('+5491155551234', 'AR'), '011 15-5555-1234');
    assert.equal(
      formatPhoneForDisplay('+5491155551234', {
        countryCode: 'AR',
        viewerCountryCode: 'AR',
        preferNationalForSameCountry: true,
      }),
      '011 15-5555-1234'
    );
    assert.equal(
      formatPhoneForDisplay('+59899123456', {
        countryCode: 'UY',
        viewerCountryCode: 'AR',
        preferNationalForSameCountry: true,
      }),
      '+598 99 123 456'
    );
  });
});

test('SEPARACIÓN DE DOMINIOS E IDENTIDAD PURA + INTERFAZ WHATSAPP', async (t) => {
  await t.test('Owner, Manager y Staff comparten el dominio personal', () => {
    assert.equal(resolveCollaboratorPhoneDomain('owner'), 'personal');
    assert.equal(resolveCollaboratorPhoneDomain('manager'), 'personal');
    assert.equal(resolveCollaboratorPhoneDomain('staff'), 'personal');

    const ownerDesc = buildPhoneIdentityDescriptor('+54 9 11 5555-1234', {
      domain: 'personal',
      collaboratorUid: 'u_owner',
      role: 'owner',
    });
    const staffDesc = buildPhoneIdentityDescriptor('011 15 5555-1234', {
      domain: 'personal',
      collaboratorUid: 'u_staff',
      role: 'staff',
    }, 'AR');

    assert.equal(ownerDesc.domain, 'personal');
    assert.equal(staffDesc.domain, 'personal');
    assert.equal(ownerDesc.e164, '+5491155551234');
    assert.equal(staffDesc.e164, '+5491155551234');
    assert.equal(ownerDesc.isolatedByComplexId, false);
    assert.equal(ownerDesc.allowsGlobalDeduplication, false);
  });

  await t.test('Jugadores permanecen aislados por complexId sin deduplicación global', () => {
    const policy = getPhoneDomainIsolationPolicy('player');
    assert.equal(policy.isolatedByComplexId, true);
    assert.equal(policy.allowsGlobalDeduplication, false);

    const playerComplexA = buildPhoneIdentityDescriptor('+54 9 11 5555-1234', {
      domain: 'player',
      complexId: 'comp_a',
      playerId: 'p1',
    });
    const playerComplexB = buildPhoneIdentityDescriptor('011 15 5555-1234', {
      domain: 'player',
      complexId: 'comp_b',
      playerId: 'p2',
    }, 'AR');

    assert.equal(playerComplexA.scopedIdentityKey, 'player:comp_a:+5491155551234');
    assert.equal(playerComplexB.scopedIdentityKey, 'player:comp_b:+5491155551234');
    assert.notEqual(playerComplexA.scopedIdentityKey, playerComplexB.scopedIdentityKey);

    const crossComplexCmp = comparePhonesInDomain(
      { phone: '+54 9 11 5555-1234', context: { domain: 'player', complexId: 'comp_a' } },
      { phone: '011 15 5555-1234', context: { domain: 'player', complexId: 'comp_b' }, countryCode: 'AR' }
    );
    assert.equal(crossComplexCmp.sameNormalizedNumber, true);
    assert.equal(crossComplexCmp.sameDomain, true);
    assert.equal(crossComplexCmp.sameComplexScope, false);
    assert.equal(crossComplexCmp.equivalentInScope, false);

    const sameComplexCmp = comparePhonesInDomain(
      { phone: '+54 9 11 5555-1234', context: { domain: 'player', complexId: 'comp_a' } },
      { phone: '011 15 5555-1234', context: { domain: 'player', complexId: 'comp_a' }, countryCode: 'AR' }
    );
    assert.equal(sameComplexCmp.equivalentInScope, true);
  });

  await t.test('Dominios distintos (personal vs player vs commercial) no mezclan identidad', () => {
    const cmp = comparePhonesInDomain(
      { phone: '+54 9 11 5555-1234', context: { domain: 'commercial', complexId: 'comp_a' } },
      { phone: '+54 9 11 5555-1234', context: { domain: 'player', complexId: 'comp_a' } }
    );
    assert.equal(cmp.sameNormalizedNumber, true);
    assert.equal(cmp.sameDomain, false);
    assert.equal(cmp.equivalentInScope, false);

    assert.equal(
      arePhonesEquivalent('+54 9 11 5555-1234', '011 15 5555-1234', { countryCodeB: 'AR' }),
      true
    );
    assert.equal(
      arePhonesEquivalent('+598 99 123 456', '+54 9 11 5555-1234'),
      false
    );
  });

  await t.test('Interfaz centralizada de WhatsApp construye enlaces válidos sin efectos secundarios', () => {
    const okLink = buildWhatsappLink({
      phone: '011 15 5555-1234',
      countryCode: 'AR',
      message: 'Hola complejo!',
    });
    assert.deepEqual(okLink, {
      ok: true,
      url: 'https://wa.me/5491155551234?text=Hola%20complejo!',
      e164: '+5491155551234',
      whatsappDigits: '5491155551234',
      countryCode: 'AR',
    });

    const invalidLink = buildWhatsappLink({ phone: '12345', countryCode: 'AR' });
    assert.equal(invalidLink.ok, false);
    assert.equal(invalidLink.url, null);
    assert.equal(invalidLink.reason, 'invalid_phone');

    assert.equal(isWhatsappCallablePhone('+34 612 34 56 78', 'ES'), true);
    assert.equal(isWhatsappCallablePhone('texto invalido', 'ES'), false);
  });
});
