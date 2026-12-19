import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import esbuild from 'esbuild';
import {
  PRODUCTION_FIREBASE_PROJECT_ID,
  PRODUCTION_FIRESTORE_DATABASE_ID,
  PRODUCTION_PUBLIC_APP_URL,
  STAGING_FIREBASE_PROJECT_ID,
  STAGING_FIREBASE_PROJECT_NUMBER,
  STAGING_FIRESTORE_DATABASE_ID,
  STAGING_PUBLIC_APP_URL,
  isAllowedPublicHostnameForEnvironment,
  resolveFirebaseEnvironment,
  resolveTargetFirebaseEnvironment,
  validatePublicAppUrlForEnvironment,
} from '../src/lib/firebaseEnvironment';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');

function loadProductionConfigFromDisk() {
  return JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'firebase-applet-config.json'), 'utf8'));
}

async function loadInvitationsModuleForBuildEnv(buildEnv: 'staging' | 'production') {
  const entryPath = path.join(ROOT_DIR, 'src', 'lib', 'invitations.ts');
  const result = await esbuild.build({
    entryPoints: [entryPath],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    treeShaking: true,
    minifySyntax: true,
    external: ['firebase/firestore', 'firebase/auth', './firebase'],
    plugins: [
      {
        name: 'stub-firebase-and-data',
        setup(build) {
          build.onResolve({ filter: /^\.\/firebase$/ }, () => ({
            path: 'stub-firebase',
            namespace: 'stub',
          }));
          build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
            contents: `module.exports = { db: {}, FIREBASE_ENVIRONMENT: ${JSON.stringify(buildEnv)} };`,
            loader: 'js',
          }));
        },
      },
    ],
    define: {
      __JOGO_FIREBASE_BUILD_ENV__: JSON.stringify(buildEnv),
      'import.meta.env': JSON.stringify({}),
    },
  });

  const code = result.outputFiles[0].text;
  const mod = { exports: {} as any };
  const mockRequire = (id: string) => {
    if (id === 'firebase/firestore' || id === 'firebase/auth') return {};
    throw new Error(`Unexpected require: ${id}`);
  };
  new Function('exports', 'require', 'module', code)(mod.exports, mockRequire, mod);
  return { exports: mod.exports, bundledCode: code };
}

test('1. getPublicAppOrigin en Staging ignora Vercel, no hace fallback a Producción y falla cerrado sin URL válida', async () => {
  const { exports, bundledCode } = await loadInvitationsModuleForBuildEnv('staging');
  assert.equal(
    bundledCode.includes('jogo-complejos.vercel.app'),
    false,
    'El bundle de Staging no debe contener el dominio de Producción/Vercel'
  );
  assert.equal(exports.DEFAULT_PUBLIC_APP_URL, '');

  // Ignora billingConfig apuntando a Vercel y usa VITE_PUBLIC_APP_URL de Staging
  assert.equal(
    exports.getPublicAppOrigin(PRODUCTION_PUBLIC_APP_URL, {
      environment: 'staging',
      envPublicAppUrl: STAGING_PUBLIC_APP_URL,
      windowOrigin: 'http://localhost:3000',
    }),
    STAGING_PUBLIC_APP_URL
  );

  // Acepta window.origin de Staging cuando no hay billingConfig ni env var
  assert.equal(
    exports.getPublicAppOrigin(null, {
      environment: 'staging',
      envPublicAppUrl: '',
      windowOrigin: STAGING_PUBLIC_APP_URL,
    }),
    STAGING_PUBLIC_APP_URL
  );

  // Sin URL válida en localhost/Preview, lanza error explícito (fail-closed)
  assert.throws(
    () =>
      exports.getPublicAppOrigin(PRODUCTION_PUBLIC_APP_URL, {
        environment: 'staging',
        envPublicAppUrl: '',
        windowOrigin: 'https://ais-dev-demo-123.run.app',
      }),
    /VITE_PUBLIC_APP_URL obligatoria para Staging/
  );

  // Si VITE_PUBLIC_APP_URL apunta a Vercel o localhost en Staging, lanza error explícito
  assert.throws(
    () =>
      exports.getPublicAppOrigin(null, {
        environment: 'staging',
        envPublicAppUrl: PRODUCTION_PUBLIC_APP_URL,
        windowOrigin: 'http://localhost:3000',
      }),
    /inválida o cruzada para entorno staging/
  );
  assert.throws(
    () =>
      exports.getPublicAppOrigin(null, {
        environment: 'staging',
        envPublicAppUrl: 'http://localhost:3000',
        windowOrigin: 'http://localhost:3000',
      }),
    /inválida o cruzada para entorno staging/
  );
});

test('2. getPublicAppOrigin en Producción ignora URLs de Staging/Preview y mantiene fallback a Vercel', async () => {
  const { exports } = await loadInvitationsModuleForBuildEnv('production');
  assert.equal(exports.DEFAULT_PUBLIC_APP_URL, PRODUCTION_PUBLIC_APP_URL);

  assert.equal(
    exports.getPublicAppOrigin(STAGING_PUBLIC_APP_URL, {
      environment: 'production',
      envPublicAppUrl: '',
      windowOrigin: 'http://localhost:3000',
    }),
    PRODUCTION_PUBLIC_APP_URL
  );

  assert.equal(
    exports.getPublicAppOrigin(null, {
      environment: 'production',
      envPublicAppUrl: '',
      windowOrigin: 'https://jogo-complejos.vercel.app',
    }),
    'https://jogo-complejos.vercel.app'
  );

  assert.throws(
    () =>
      exports.getPublicAppOrigin(null, {
        environment: 'production',
        envPublicAppUrl: STAGING_PUBLIC_APP_URL,
        windowOrigin: 'https://jogo-complejos.vercel.app',
      }),
    /inválida o cruzada para entorno production/
  );
});

test('3. validatePublicAppUrlForEnvironment e isAllowedPublicHostnameForEnvironment bloquean cruces entre entornos', () => {
  assert.equal(isAllowedPublicHostnameForEnvironment('jogo-complejos-staging.web.app', 'staging'), true);
  assert.equal(isAllowedPublicHostnameForEnvironment('jogo-complejos-staging--pr-1.web.app', 'staging'), true);
  assert.equal(isAllowedPublicHostnameForEnvironment('jogo-complejos.vercel.app', 'staging'), false);
  assert.equal(isAllowedPublicHostnameForEnvironment('crm-jogo-76af9.web.app', 'staging'), false);
  assert.equal(isAllowedPublicHostnameForEnvironment('localhost', 'staging'), false);
  assert.equal(isAllowedPublicHostnameForEnvironment('ais-dev-abc.run.app', 'staging'), false);

  assert.equal(isAllowedPublicHostnameForEnvironment('jogo-complejos.vercel.app', 'production'), true);
  assert.equal(isAllowedPublicHostnameForEnvironment('jogo-complejos-staging.web.app', 'production'), false);

  assert.equal(
    validatePublicAppUrlForEnvironment({
      environment: 'staging',
      publicAppUrl: STAGING_PUBLIC_APP_URL,
      required: true,
    }),
    STAGING_PUBLIC_APP_URL
  );
  assert.throws(
    () => validatePublicAppUrlForEnvironment({ environment: 'staging', publicAppUrl: '', required: true }),
    /Falta VITE_PUBLIC_APP_URL obligatoria/
  );
  assert.throws(
    () =>
      validatePublicAppUrlForEnvironment({
        environment: 'staging',
        publicAppUrl: PRODUCTION_PUBLIC_APP_URL,
        required: true,
      }),
    /no puede usar una URL pública de Producción\/Vercel/
  );
  assert.throws(
    () =>
      validatePublicAppUrlForEnvironment({
        environment: 'staging',
        publicAppUrl: 'http://localhost:3000',
        required: true,
      }),
    /localhost ni AI Studio Preview/
  );
  assert.throws(
    () =>
      validatePublicAppUrlForEnvironment({
        environment: 'production',
        publicAppUrl: STAGING_PUBLIC_APP_URL,
        required: false,
      }),
    /no puede usar una URL pública de Staging/
  );
});

test('4. Producción rechaza parámetros individuales de Staging en resolveTargetFirebaseEnvironment y resolveFirebaseEnvironment', () => {
  const prodConfig = loadProductionConfigFromDisk();
  const baseProdEnv = {
    VITE_APP_ENV: 'production',
    VITE_FIREBASE_PROJECT_ID: PRODUCTION_FIREBASE_PROJECT_ID,
    VITE_FIREBASE_DATABASE_ID: PRODUCTION_FIRESTORE_DATABASE_ID,
  };

  assert.equal(resolveTargetFirebaseEnvironment('production', baseProdEnv, 'build'), 'production');

  for (const [label, override] of [
    ['databaseId (default)', { VITE_FIREBASE_DATABASE_ID: STAGING_FIRESTORE_DATABASE_ID }],
    ['senderId staging', { VITE_FIREBASE_MESSAGING_SENDER_ID: STAGING_FIREBASE_PROJECT_NUMBER }],
    ['authDomain staging', { VITE_FIREBASE_AUTH_DOMAIN: `${STAGING_FIREBASE_PROJECT_ID}.firebaseapp.com` }],
    ['storageBucket staging', { VITE_FIREBASE_STORAGE_BUCKET: `${STAGING_FIREBASE_PROJECT_ID}.firebasestorage.app` }],
    ['appId staging', { VITE_FIREBASE_APP_ID: `1:${STAGING_FIREBASE_PROJECT_NUMBER}:web:abcdef` }],
  ] as const) {
    assert.throws(
      () => resolveTargetFirebaseEnvironment('production', { ...baseProdEnv, ...override }, 'build'),
      /parámetros de staging detectados durante compilación de producción/,
      `Producción debe rechazar ${label}`
    );
  }

  assert.throws(
    () =>
      resolveFirebaseEnvironment({
        mode: 'production',
        command: 'build',
        env: { ...baseProdEnv, VITE_PUBLIC_APP_URL: STAGING_PUBLIC_APP_URL },
        productionConfig: prodConfig,
      }),
    /no puede usar una URL pública de Staging/
  );
});

test('5. vercel.json, notifications.ts, .env.staging.example y workflows de GitHub Actions cumplen el contrato', () => {
  const vercel = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'vercel.json'), 'utf8'));
  assert.equal(vercel.buildCommand, 'npm run build:production');
  assert.equal(vercel.outputDirectory, 'dist');
  const headerMap = new Map<string, string>(
    vercel.headers.map((h: any) => [h.source, h.headers?.[0]?.value])
  );
  for (const noCachePath of ['/', '/index.html', '/firebase-messaging-sw.js', '/manifest.json']) {
    assert.equal(headerMap.get(noCachePath), 'no-cache, no-store, must-revalidate');
  }
  assert.equal(headerMap.get('/assets/(.*)'), 'public, max-age=31536000, immutable');

  const notificationsSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/lib/notifications.ts'), 'utf8');
  assert.equal(notificationsSrc.includes("updateViaCache: 'none'"), true);
  assert.equal(notificationsSrc.includes('registration.update()'), true);

  const stagingExample = fs.readFileSync(path.join(ROOT_DIR, '.env.staging.example'), 'utf8');
  assert.equal(stagingExample.includes(`VITE_PUBLIC_APP_URL=${STAGING_PUBLIC_APP_URL}`), true);

  const deployStagingYml = fs.readFileSync(
    path.join(ROOT_DIR, '.github/workflows/deploy-staging.yml'),
    'utf8'
  );
  assert.equal(deployStagingYml.includes('branches:\n      - staging'), true);
  assert.equal(
    deployStagingYml.includes(
      'npx firebase-tools@15 deploy --project jogo-complejos-staging --only hosting:staging --non-interactive'
    ),
    true
  );
  assert.equal(deployStagingYml.includes('FIREBASE_SERVICE_ACCOUNT_PRODUCTION'), false);
  assert.equal(deployStagingYml.includes('--project crm-jogo-76af9'), false);
  assert.equal(deployStagingYml.includes('npm run build:staging'), true);

  const deployRulesYml = fs.readFileSync(
    path.join(ROOT_DIR, '.github/workflows/deploy-firestore-rules.yml'),
    'utf8'
  );
  assert.equal(deployRulesYml.includes('workflow_dispatch:'), true);
  assert.equal(deployRulesYml.includes('push:'), false);
  assert.equal(deployRulesYml.includes('DEPLOY-STAGING'), true);
  assert.equal(deployRulesYml.includes('DEPLOY-PRODUCTION'), true);
  assert.equal(deployRulesYml.includes('CONFIRM_PHRASE: ${{ inputs.confirm }}'), true);
});
