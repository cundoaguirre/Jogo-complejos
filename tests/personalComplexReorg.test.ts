import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createSelfServiceComplexOnboarding,
  buildSelfServiceComplexPayloads,
  type SelfServiceOnboardingTxLike,
} from '../src/lib/complexOnboarding';
import {
  saveVenueProfileWithAdapter,
  mapComplejoDocToVenueProfile,
  type CatalogMutationAdapter,
} from '../src/lib/catalogs';
import { ensureStagingSandboxComplex } from '../src/lib/stagingSandbox';
import { mergeOwnerPrivateWithLegacyComplex } from '../src/lib/complexPrivateData';
import { sanitizeComplexDocForRole } from '../src/lib/complexPrivacy';

function makeInMemoryTxAdapter(initialDocs?: Record<string, Record<string, any>>) {
  const store = new Map<string, Record<string, any>>(
    Object.entries(initialDocs || {}).map(([k, v]) => [k, structuredClone(v)])
  );
  let seq = 0;

  const firestore = {
    createComplexDocRef: () => {
      const id = `comp-reorg-${++seq}`;
      return { id, path: `complejos/${id}` };
    },
    docRef: (...segments: string[]) => ({ path: segments.join('/') }),
    serverTimestamp: () => '__SERVER_TS__',
    timestampFromDate: (date: Date) => ({ toMillis: () => date.getTime() }),
    runTransaction: async <T>(fn: (tx: SelfServiceOnboardingTxLike) => Promise<T>): Promise<T> => {
      const staged: Array<{ kind: 'set' | 'update'; path: string; data: Record<string, any> }> = [];
      const tx: SelfServiceOnboardingTxLike = {
        get: async (ref: any) => {
          const d = store.get(ref.path);
          return { exists: () => Boolean(d), data: () => (d ? structuredClone(d) : undefined) };
        },
        set: (ref: any, data: Record<string, any>) => {
          staged.push({ kind: 'set', path: ref.path, data: { ...data } });
        },
        update: (ref: any, data: Record<string, any>) => {
          staged.push({ kind: 'update', path: ref.path, data: { ...data } });
        },
      };
      const out = await fn(tx);
      for (const w of staged) {
        if (w.kind === 'set') {
          store.set(w.path, w.data);
        } else {
          store.set(w.path, { ...(store.get(w.path) || {}), ...w.data });
        }
      }
      return out;
    },
  };

  return { store, firestore };
}

test('1. Onboarding de propietario en Producción crea complejo, member owner y perfil personal completo en collaborators sin asumir email comercial ni duplicar ownerName', async () => {
  const { store, firestore } = makeInMemoryTxAdapter();
  const user = {
    uid: 'uid-owner-prod-1',
    email: 'juan.perez@gmail.com',
    emailVerified: true,
    displayName: 'Juan Pérez',
    photoURL: null,
  };

  const result = await createSelfServiceComplexOnboarding(
    user,
    {
      name: 'Complejo Norte',
      country: 'Argentina',
      countryCode: 'AR',
      province: 'Córdoba',
      locality: 'Córdoba',
      address: 'Av. Colón 1234',
      locationSource: 'manual',
      timeZone: 'America/Argentina/Cordoba',
      phone: '351 444 5566',
      phoneCountryCode: 'AR',
      ownerName: 'Juan Pérez',
      ownerEmail: 'juan.perez@gmail.com',
      ownerPhone: '351 600 9988',
      ownerPhoneCountryCode: 'AR',
    },
    'production',
    'google',
    {
      operationId: 'op-reorg-prod-1',
      resolveServerNowMs: async () => Date.UTC(2026, 11, 25, 12, 0, 0),
      firestore,
    }
  );

  const compDoc = store.get(`complejos/${result.complexId}`)!;
  const memberDoc = store.get(`complejos/${result.complexId}/members/${user.uid}`)!;
  const colabDoc = store.get(`collaborators/${user.uid}`)!;

  assert.ok(compDoc);
  assert.ok(memberDoc);
  assert.ok(colabDoc);

  // Complejo: teléfono comercial separado, ownerUid estructural, sin ownerName ni email comercial asumido
  assert.equal(compDoc.ownerUid, user.uid);
  assert.equal(compDoc.phone, '+543514445566');
  assert.equal('email' in compDoc, false);
  assert.equal('ownerName' in compDoc, false);
  // Compatibilidad transitoria con firestore.rules desplegadas en Producción
  assert.equal(compDoc.ownerEmail, 'juan.perez@gmail.com');
  assert.equal(compDoc.ownerPhone, '+543516009988');

  // Member autoritativo
  assert.equal(memberDoc.uid, user.uid);
  assert.equal(memberDoc.role, 'owner');
  assert.equal(memberDoc.displayName, 'Juan Pérez');
  assert.equal(memberDoc.email, 'juan.perez@gmail.com');

  // Perfil personal completo en collaborators/{uid}
  assert.equal(colabDoc.uid, user.uid);
  assert.equal(colabDoc.email, 'juan.perez@gmail.com');
  assert.equal(colabDoc.name, 'Juan Pérez');
  assert.equal(colabDoc.firstName, 'Juan');
  assert.equal(colabDoc.lastName, 'Pérez');
  assert.equal(colabDoc.phone, '+543516009988');
  assert.deepEqual(colabDoc.complexIds, [result.complexId]);
  assert.equal(colabDoc.activeComplexId, result.complexId);
  assert.equal(colabDoc.memberships[0].complexId, result.complexId);
  assert.equal(colabDoc.memberships[0].role, 'owner');
});

test('2. Update de collaborator existente en onboarding de Producción omite firstName/lastName/phone para no violar firestore.rules actual', async () => {
  const { store, firestore } = makeInMemoryTxAdapter({
    'collaborators/uid-existing-prod': {
      uid: 'uid-existing-prod',
      email: 'existente@club.com',
      name: 'Ana Ruiz',
      complexIds: [],
      memberships: [],
      activeComplexId: '',
    },
  });

  let updatedKeys: string[] = [];
  const wrappedFirestore = {
    ...firestore,
    runTransaction: async <T>(fn: (tx: SelfServiceOnboardingTxLike) => Promise<T>): Promise<T> => {
      return firestore.runTransaction(async (tx) => {
        const proxyTx: SelfServiceOnboardingTxLike = {
          get: (ref) => tx.get(ref),
          set: (ref, data) => tx.set(ref, data),
          update: (ref, data) => {
            if (ref.path === 'collaborators/uid-existing-prod') {
              updatedKeys = Object.keys(data);
            }
            tx.update(ref, data);
          },
        };
        return fn(proxyTx);
      });
    },
  };

  await createSelfServiceComplexOnboarding(
    {
      uid: 'uid-existing-prod',
      email: 'existente@club.com',
      emailVerified: true,
      displayName: 'Ana Ruiz',
      photoURL: null,
    },
    {
      name: 'Club Sur',
      country: 'Uruguay',
      countryCode: 'UY',
      province: 'Montevideo',
      locality: 'Montevideo',
      address: 'Av. Brasil 100',
      locationSource: 'manual',
      timeZone: 'America/Montevideo',
      phone: '2900 1122',
      phoneCountryCode: 'UY',
      ownerName: 'Ana Ruiz',
      ownerEmail: 'existente@club.com',
      ownerPhone: '099 111 222',
      ownerPhoneCountryCode: 'UY',
    },
    'production',
    'google',
    {
      operationId: 'op-existing-prod',
      resolveServerNowMs: async () => Date.UTC(2026, 11, 25, 12, 0, 0),
      firestore: wrappedFirestore,
    }
  );

  assert.equal(updatedKeys.includes('firstName'), false);
  assert.equal(updatedKeys.includes('lastName'), false);
  assert.equal(updatedKeys.includes('phone'), false);
  assert.equal(updatedKeys.includes('selfServiceOnboardingConsumed'), true);
  assert.equal(store.get('collaborators/uid-existing-prod')?.selfServiceOnboardingConsumed, true);
});

test('3. Si se informa email comercial explícito, se conserva en complejos/{id}.email sin mezclar con ownerEmail', () => {
  const built = buildSelfServiceComplexPayloads({
    complexId: 'comp-explicit-email',
    environment: 'staging',
    user: {
      uid: 'u-1',
      email: 'dueno@personal.com',
      displayName: 'Dueño Personal',
      photoURL: null,
    },
    input: {
      name: 'Club Comercial',
      country: 'Argentina',
      countryCode: 'AR',
      province: 'Buenos Aires',
      locality: 'La Plata',
      address: 'Calle 50 400',
      locationSource: 'manual',
      timeZone: 'America/Argentina/Buenos_Aires',
      email: ' Reservas@ClubComercial.COM ',
      phone: '221 555 0000',
      phoneCountryCode: 'AR',
      ownerName: 'Dueño Personal',
      ownerEmail: 'dueno@personal.com',
      ownerPhone: '221 666 7777',
      ownerPhoneCountryCode: 'AR',
    },
    nowMs: Date.UTC(2026, 11, 25, 12, 0, 0),
  });

  assert.equal(built.complexPayload.email, 'reservas@clubcomercial.com');
  assert.equal(built.collaboratorBase.email, 'dueno@personal.com');
  assert.equal('ownerEmail' in built.complexPayload, false);
  assert.equal('ownerName' in built.complexPayload, false);
  assert.equal('ownerPhone' in built.complexPayload, false);
});

test('4. saveVenueProfileWithAdapter en Producción no escribe ownerName ni ownerEmail en complejos/{id} y omite write vacío en owner_identity', async () => {
  const complejoWrites: Array<Record<string, any>> = [];
  const adapter: CatalogMutationAdapter = {
    environment: 'production',
    queryAdapter: {
      fetchComplejoDoc: async () => ({ id: 'comp-p-1', name: 'Club Prod' }),
      queryProductsByComplex: async () => [],
      fetchProductById: async () => null,
      queryCategoriesByType: async () => [],
      fetchCategoryById: async () => null,
    },
    getCurrentAuthUid: () => 'u-own',
    serverTimestamp: () => '__TS__',
    deleteField: () => ({ __fieldOp: 'delete' }),
    setComplejoMerge: async (_cid, payload) => {
      complejoWrites.push(payload);
    },
    updateComplejoFields: async () => {},
    fetchProductDoc: async () => null,
    setProductDocMerge: async () => {},
    setProductDoc: async () => {},
    updateProductFields: async () => {},
    deleteProductDoc: async () => {},
    fetchCategoryDoc: async () => null,
    setCategoryDocMerge: async () => {},
    updateCategoryFields: async () => {},
    deleteCategoryDoc: async () => {},
    setComplexCounterMerge: async () => {},
    commitDefaultExpenseCategoriesBatch: async () => {},
  };

  await saveVenueProfileWithAdapter(
    'comp-p-1',
    { ownerName: 'No Escribir', ownerEmail: 'no@escribir.com' },
    adapter,
    { scope: 'owner_identity', isOwner: true }
  );
  assert.equal(complejoWrites.length, 0);

  await saveVenueProfileWithAdapter(
    'comp-p-1',
    {
      name: 'Club Prod Renombrado',
      phone: '+541155550000',
      ownerName: 'No Escribir',
      ownerEmail: 'no@escribir.com',
    },
    adapter,
    { scope: 'full', isOwner: true }
  );
  assert.equal(complejoWrites.length, 1);
  assert.equal(complejoWrites[0].phone, '+541155550000');
  assert.equal('ownerName' in complejoWrites[0], false);
  assert.equal('ownerEmail' in complejoWrites[0], false);
});

test('5. ensureStagingSandboxComplex preserva nombre/email existentes en collaborators y completa firstName/lastName faltantes', async () => {
  const { store, firestore } = makeInMemoryTxAdapter({
    'collaborators/uid-sb-preserve': {
      uid: 'uid-sb-preserve',
      email: 'custom@club.com',
      name: 'Nombre Personalizado Real',
      complexIds: [],
      memberships: [],
      activeComplexId: '',
    },
  });

  await ensureStagingSandboxComplex(
    {
      uid: 'uid-sb-preserve',
      email: 'auth@gmail.com',
      displayName: 'Nombre Auth Distinto',
      photoURL: null,
    },
    {
      pathname: '/',
      search: '',
      firestore: {
        docRef: firestore.docRef,
        serverTimestamp: firestore.serverTimestamp,
        runTransaction: firestore.runTransaction,
      },
    }
  );

  const colab = store.get('collaborators/uid-sb-preserve')!;
  assert.equal(colab.name, 'Nombre Personalizado Real');
  assert.equal(colab.email, 'custom@club.com');
  assert.equal(colab.firstName, 'Nombre');
  assert.equal(colab.lastName, 'Personalizado Real');
});

test('6. Compatibilidad de lectura durante la transición con complejos históricos y nuevos', () => {
  const legacyProfile = mapComplejoDocToVenueProfile('comp-legacy', {
    name: 'Club Viejo',
    phone: '+59829001122',
    ownerUid: 'u-leg',
    ownerName: 'Dueño Viejo',
    ownerEmail: 'viejo@club.com',
    ownerPhone: '+59899111222',
  });
  assert.equal(legacyProfile.ownerUid, 'u-leg');
  assert.equal(legacyProfile.phone, '+59829001122');
  assert.equal(legacyProfile.ownerEmail, 'viejo@club.com');
  assert.equal(legacyProfile.ownerName, 'Dueño Viejo');
  assert.equal(legacyProfile.ownerPhone, '+59899111222');

  const merged = mergeOwnerPrivateWithLegacyComplex(null, {
    id: 'comp-legacy',
    ownerUid: 'u-leg',
    ownerEmail: 'viejo@club.com',
    ownerPhone: '+59899111222',
  });
  assert.equal(merged.ownerEmail, 'viejo@club.com');
  assert.equal(merged.ownerPhone, '+59899111222');

  const sanitizedForStaff = sanitizeComplexDocForRole(legacyProfile, 'staff')!;
  assert.equal(sanitizedForStaff.phone, '+59829001122');
  assert.equal('ownerEmail' in sanitizedForStaff, false);
  assert.equal('ownerName' in sanitizedForStaff, false);
  assert.equal('ownerPhone' in sanitizedForStaff, false);
});

test('7. Contratos de reglas locales (Producción y Staging) aceptan el nuevo modelo sin debilitar seguridad', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const rootDir = path.resolve(import.meta.dirname, '..');
  const prodRules = fs.readFileSync(path.join(rootDir, 'firestore.rules'), 'utf8');
  const stagingRules = fs.readFileSync(path.join(rootDir, 'firestore.staging.rules'), 'utf8');

  // Extraer bloques de funciones clave en Producción
  const extractFn = (src: string, name: string) => {
    const start = src.indexOf(`function ${name}(`);
    assert.ok(start >= 0, `Debe existir function ${name}`);
    const end = src.indexOf('\n    }', start);
    assert.ok(end > start, `Debe cerrar function ${name}`);
    return src.slice(start, end + 6);
  };

  const selfCreateFn = extractFn(prodRules, 'isValidSelfServiceComplexCreate');
  assert.equal(selfCreateFn.includes("!('ownerEmail' in request.resource.data)"), true);
  assert.equal(selfCreateFn.includes("!('ownerPhone' in request.resource.data)"), true);
  assert.equal(selfCreateFn.includes('request.resource.data.ownerEmail.lower() == request.auth.token.email.lower()'), true);
  assert.equal(selfCreateFn.includes('request.auth.token.email_verified == true'), true);
  assert.equal(selfCreateFn.includes('existsAfter(memAfter)'), true);
  assert.equal(selfCreateFn.includes('existsAfter(colabAfter)'), true);

  const colabUpdateFn = extractFn(prodRules, 'isLegitimateSelfServiceOnboardingCollaboratorUpdateData');
  assert.equal(colabUpdateFn.includes("'firstName'"), true);
  assert.equal(colabUpdateFn.includes("'lastName'"), true);
  assert.equal(colabUpdateFn.includes("'phone'"), true);
  assert.equal(colabUpdateFn.includes('request.resource.data.phone.size() >= 7'), true);
  assert.equal(colabUpdateFn.includes('request.resource.data.phone.size() <= 40'), true);

  const colabCreateFn = extractFn(prodRules, 'isLegitimateSelfServiceOnboardingCollaboratorCreateData');
  assert.equal(colabCreateFn.includes('request.resource.data.phone.size() >= 7'), true);
  assert.equal(colabCreateFn.includes('request.resource.data.phone.size() <= 40'), true);

  // Confirmar que Staging mantiene intacto el aislamiento estricto de PII
  assert.equal(stagingRules.includes("'ownerEmail'"), true);
  assert.equal(stagingRules.includes('match /private/{docId}'), true);
  assert.equal(stagingRules.includes('match /member_invite_tokens/{inviteToken}'), true);
  assert.equal(stagingRules.includes('request.resource.data.phone.size() >= 7'), true);
  assert.equal(stagingRules.includes("'firstName'"), true);
  assert.equal(stagingRules.includes("'lastName'"), true);

  // Confirmar aislamiento de acceso a collaborators/{userId} en Producción
  assert.equal(
    prodRules.includes('allow read: if isSignedIn() && (request.auth.uid == userId || isSuperAdmin());'),
    true
  );

  // Etapa 1: restricción de allow list en complejos sin alterar allow get
  assert.equal(
    prodRules.includes('allow list: if isSuperAdmin() || isActiveComplexMember(complexId);'),
    true
  );
  assert.equal(prodRules.includes('allow get: if true;'), true);

  // Etapa 1: endurecimiento de isCollaboratorSelfUpdate()
  const selfUpdateFn = extractFn(prodRules, 'isCollaboratorSelfUpdate');
  assert.equal(selfUpdateFn.includes('affected.hasOnly(['), true);
  for (const allowedKey of [
    "'uid'",
    "'firstName'",
    "'lastName'",
    "'name'",
    "'phone'",
    "'activeComplexId'",
    "'complexIds'",
    "'memberships'",
    "'updatedAt'",
  ]) {
    assert.equal(selfUpdateFn.includes(allowedKey), true, `Falta clave permitida ${allowedKey}`);
  }
  assert.equal(selfUpdateFn.includes("'email'"), false, 'No debe permitir modificar email en self-update');
  assert.equal(selfUpdateFn.includes('!affected.hasAny(['), true);
  assert.equal(selfUpdateFn.includes('isCollaboratorSelfUpdateMembershipsValid()'), true);
  assert.equal(selfUpdateFn.includes('request.resource.data.uid == resource.data.uid'), true);
  assert.equal(selfUpdateFn.includes('request.resource.data.firstName.size() >= 1'), true);
  assert.equal(selfUpdateFn.includes('request.resource.data.firstName.size() <= 120'), true);
  assert.equal(selfUpdateFn.includes('request.resource.data.lastName.size() <= 120'), true);
  assert.equal(selfUpdateFn.includes('request.resource.data.name.size() <= 160'), true);
  assert.equal(selfUpdateFn.includes('request.resource.data.phone.size() >= 7'), true);
  assert.equal(selfUpdateFn.includes('request.resource.data.phone.size() <= 40'), true);
  assert.equal(selfUpdateFn.includes('request.resource.data.activeComplexId.size() <= 128'), true);

  // Etapa 1: coherencia e inmutabilidad de email en onboarding self-service
  assert.equal(
    colabCreateFn.includes('request.resource.data.email.lower() == request.auth.token.email.lower()'),
    true
  );
  assert.equal(
    colabUpdateFn.includes("!request.resource.data.diff(resource.data).affectedKeys().hasAny(['email'])"),
    true
  );
  assert.equal(
    colabUpdateFn.includes('request.resource.data.email.lower() == request.auth.token.email.lower()'),
    true
  );

  // Etapa 1: invitaciones conservan sus permisos actuales en Producción
  assert.equal(prodRules.includes('match /saasInvitations/{token}'), true);
  assert.equal(prodRules.includes('compData.memberInviteEnabled == true'), true);
  assert.equal(prodRules.includes('compData.memberInviteToken == inviteToken'), true);
});
