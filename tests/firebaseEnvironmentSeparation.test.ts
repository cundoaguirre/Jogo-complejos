import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import esbuild from 'esbuild';
import {
  buildFirebaseMessagingSwScript,
  PRODUCTION_FIREBASE_PROJECT_ID,
  PRODUCTION_FIRESTORE_DATABASE_ID,
  REQUIRED_STAGING_FIREBASE_ENV_KEYS,
  resolveFirebaseEnvironment,
  STAGING_FIREBASE_PROJECT_ID,
  STAGING_FIREBASE_PROJECT_NUMBER,
  STAGING_FIRESTORE_DATABASE_ID,
} from '../src/lib/firebaseEnvironment';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');

function loadProductionConfigFromDisk() {
  const raw = fs.readFileSync(path.join(ROOT_DIR, 'firebase-applet-config.json'), 'utf8');
  return JSON.parse(raw);
}

function makeSyntheticValidStagingEnv(overrides: Record<string, string> = {}) {
  return {
    VITE_APP_ENV: 'staging',
    VITE_FIREBASE_API_KEY: 'test-only-synthetic-staging-key-value',
    VITE_FIREBASE_AUTH_DOMAIN: `${STAGING_FIREBASE_PROJECT_ID}.firebaseapp.com`,
    VITE_FIREBASE_PROJECT_ID: STAGING_FIREBASE_PROJECT_ID,
    VITE_FIREBASE_STORAGE_BUCKET: `${STAGING_FIREBASE_PROJECT_ID}.firebasestorage.app`,
    VITE_FIREBASE_MESSAGING_SENDER_ID: STAGING_FIREBASE_PROJECT_NUMBER,
    VITE_FIREBASE_APP_ID: `1:${STAGING_FIREBASE_PROJECT_NUMBER}:web:testonlysynthetic001`,
    VITE_FIREBASE_DATABASE_ID: STAGING_FIRESTORE_DATABASE_ID,
    ...overrides,
  };
}

function collectSourceFiles(dir: string): string[] {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectSourceFiles(fullPath));
    } else if (/\.(?:ts|tsx|js|mjs)$/i.test(entry.name)) {
      files.push(fullPath);
    }
  }
  return files;
}

async function evaluateFirebaseModuleWithMetaEnv(metaEnv: Record<string, any>) {
  const entryPath = path.join(ROOT_DIR, 'src', 'lib', 'firebase.ts');
  const prodConfigPlugin: esbuild.Plugin = {
    name: 'staging-strip-prod-json-when-staging',
    setup(build) {
      if (metaEnv?.MODE === 'staging') {
        build.onResolve({ filter: /firebase-applet-config\.json$/ }, () => ({
          path: 'virtual-null-prod-config',
          namespace: 'virtual-null-prod-config',
        }));
        build.onLoad({ filter: /.*/, namespace: 'virtual-null-prod-config' }, () => ({
          contents: 'export default null;',
          loader: 'js',
        }));
      }
    },
  };

  const result = await esbuild.build({
    entryPoints: [entryPath],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    external: ['firebase/app', 'firebase/auth', 'firebase/firestore'],
    define: {
      'import.meta.env': JSON.stringify(metaEnv),
    },
    plugins: [prodConfigPlugin],
  });

  const code = result.outputFiles[0].text;
  const calls = {
    initializeApp: [] as any[],
    getFirestore: [] as Array<{ app: any; databaseId: string }>,
    getAuth: [] as any[],
  };
  let initializedApp: any = null;

  const mockFirebaseApp = {
    initializeApp(cfg: any) {
      calls.initializeApp.push(cfg);
      initializedApp = { name: '[DEFAULT]', options: cfg };
      return initializedApp;
    },
    getApps() {
      return initializedApp ? [initializedApp] : [];
    },
    getApp() {
      return initializedApp;
    },
  };

  const mockFirebaseAuth = {
    getAuth(appArg: any) {
      calls.getAuth.push(appArg);
      return { app: appArg, currentUser: null };
    },
    GoogleAuthProvider: class {
      setCustomParameters() {}
    },
    signInWithPopup: async () => {},
    signOut: async () => {},
  };

  const mockFirebaseFirestore = {
    getFirestore(appArg: any, databaseId: string) {
      calls.getFirestore.push({ app: appArg, databaseId });
      return { app: appArg, databaseId };
    },
    doc: () => ({}),
    getDocFromServer: async () => ({}),
  };

  const nodeRequire = createRequire(entryPath);
  const customRequire = (specifier: string) => {
    if (specifier === 'firebase/app') return mockFirebaseApp;
    if (specifier === 'firebase/auth') return mockFirebaseAuth;
    if (specifier === 'firebase/firestore') return mockFirebaseFirestore;
    return nodeRequire(specifier);
  };

  const mod = { exports: {} as any };
  const fn = new vm.Script(
    `(function (exports, require, module, __filename, __dirname) {\n${code}\n})`,
    { filename: entryPath }
  ).runInThisContext();
  fn(mod.exports, customRequire, mod, entryPath, path.dirname(entryPath));

  return { exports: mod.exports, calls };
}

test('1. Producción conserva exactamente su Project ID y Database ID actuales', async () => {
  const productionConfig = loadProductionConfigFromDisk();
  const resolved = resolveFirebaseEnvironment({
    mode: 'production',
    env: {},
    productionConfig,
  });

  assert.equal(resolved.environment, 'production');
  assert.equal(resolved.projectId, PRODUCTION_FIREBASE_PROJECT_ID);
  assert.equal(resolved.firestoreDatabaseId, PRODUCTION_FIRESTORE_DATABASE_ID);
  assert.equal(resolved.firebaseConfig.projectId, PRODUCTION_FIREBASE_PROJECT_ID);

  const runtime = await evaluateFirebaseModuleWithMetaEnv({ MODE: 'production' });
  assert.equal(runtime.exports.FIREBASE_ENVIRONMENT, 'production');
  assert.equal(runtime.exports.FIREBASE_PROJECT_ID, PRODUCTION_FIREBASE_PROJECT_ID);
  assert.equal(runtime.exports.FIRESTORE_DATABASE_ID, PRODUCTION_FIRESTORE_DATABASE_ID);
  assert.equal(runtime.calls.initializeApp.length, 1);
  assert.equal(runtime.calls.initializeApp[0].projectId, PRODUCTION_FIREBASE_PROJECT_ID);
  assert.equal(runtime.calls.getFirestore.length, 1);
  assert.equal(runtime.calls.getFirestore[0].databaseId, PRODUCTION_FIRESTORE_DATABASE_ID);
});

test('2 & 3. Staging utiliza "jogo-complejos-staging" y la base "(default)"', async () => {
  const stagingEnv = makeSyntheticValidStagingEnv();
  const resolved = resolveFirebaseEnvironment({
    mode: 'staging',
    env: stagingEnv,
    productionConfig: loadProductionConfigFromDisk(),
  });

  assert.equal(resolved.environment, 'staging');
  assert.equal(resolved.projectId, 'jogo-complejos-staging');
  assert.equal(resolved.firebaseConfig.projectId, 'jogo-complejos-staging');
  assert.equal(resolved.firestoreDatabaseId, '(default)');

  const runtime = await evaluateFirebaseModuleWithMetaEnv({
    MODE: 'staging',
    ...stagingEnv,
  });
  assert.equal(runtime.exports.FIREBASE_ENVIRONMENT, 'staging');
  assert.equal(runtime.exports.FIREBASE_PROJECT_ID, 'jogo-complejos-staging');
  assert.equal(runtime.exports.FIRESTORE_DATABASE_ID, '(default)');
  assert.equal(runtime.calls.initializeApp[0].projectId, 'jogo-complejos-staging');
  assert.equal(runtime.calls.getFirestore[0].databaseId, '(default)');
});

test('4. Staging falla explícitamente cuando faltan variables obligatorias o tienen placeholders', () => {
  for (const missingKey of REQUIRED_STAGING_FIREBASE_ENV_KEYS) {
    const envWithMissing = makeSyntheticValidStagingEnv();
    delete (envWithMissing as Record<string, string>)[missingKey];

    assert.throws(
      () =>
        resolveFirebaseEnvironment({
          mode: 'staging',
          env: envWithMissing,
          productionConfig: loadProductionConfigFromDisk(),
        }),
      (err: any) => {
        assert.match(err.message, new RegExp(missingKey));
        assert.doesNotMatch(err.message, /test-only-synthetic-staging-key-value/);
        return true;
      }
    );
  }

  const placeholderEnv = makeSyntheticValidStagingEnv({
    VITE_FIREBASE_API_KEY: 'REEMPLAZAR_CON_API_KEY_WEB_STAGING',
    VITE_FIREBASE_APP_ID: 'REEMPLAZAR_CON_APP_ID_WEB_STAGING',
  });
  assert.throws(
    () =>
      resolveFirebaseEnvironment({
        mode: 'staging',
        env: placeholderEnv,
        productionConfig: loadProductionConfigFromDisk(),
      }),
    /VITE_FIREBASE_API_KEY.*VITE_FIREBASE_APP_ID/
  );
});

test('5. Staging falla cuando recibe el Project ID productivo u otros parámetros productivos', async () => {
  assert.throws(
    () =>
      resolveFirebaseEnvironment({
        mode: 'staging',
        env: makeSyntheticValidStagingEnv({
          VITE_FIREBASE_PROJECT_ID: PRODUCTION_FIREBASE_PROJECT_ID,
        }),
        productionConfig: loadProductionConfigFromDisk(),
      }),
    /conexión cruzada|crm-jogo-76af9/i
  );

  assert.throws(
    () =>
      resolveFirebaseEnvironment({
        mode: 'staging',
        env: makeSyntheticValidStagingEnv({
          VITE_FIREBASE_DATABASE_ID: PRODUCTION_FIRESTORE_DATABASE_ID,
        }),
      }),
    /Database ID inválido/i
  );

  assert.throws(
    () =>
      resolveFirebaseEnvironment({
        mode: 'staging',
        env: makeSyntheticValidStagingEnv({
          VITE_FIREBASE_AUTH_DOMAIN: `${PRODUCTION_FIREBASE_PROJECT_ID}.firebaseapp.com`,
        }),
      }),
    /conexión cruzada/i
  );

  await assert.rejects(
    evaluateFirebaseModuleWithMetaEnv({
      MODE: 'staging',
      ...makeSyntheticValidStagingEnv({
        VITE_FIREBASE_PROJECT_ID: PRODUCTION_FIREBASE_PROJECT_ID,
      }),
    }),
    /crm-jogo-76af9/
  );
});

test('6. Producción no depende de las variables ni archivos de staging', async () => {
  const viteConfigModule = await import('../vite.config.ts');
  const configFn = viteConfigModule.default as (env: { mode: string; command: string }) => any;
  const prodViteCfg = configFn({ mode: 'production', command: 'build' });
  assert.equal(prodViteCfg.build.outDir, 'dist');

  const resolved = resolveFirebaseEnvironment({
    mode: 'production',
    env: {},
    productionConfig: loadProductionConfigFromDisk(),
  });
  assert.equal(resolved.environment, 'production');
  assert.equal(resolved.projectId, PRODUCTION_FIREBASE_PROJECT_ID);
  assert.equal(resolved.firestoreDatabaseId, PRODUCTION_FIRESTORE_DATABASE_ID);

  // Contradicción explícita en build productivo si se inyectan variables staging
  assert.throws(
    () =>
      resolveFirebaseEnvironment({
        mode: 'production',
        env: { VITE_FIREBASE_PROJECT_ID: STAGING_FIREBASE_PROJECT_ID },
        productionConfig: loadProductionConfigFromDisk(),
      }),
    /Contradicción de entorno/
  );
});

test('7. Una compilación staging no puede resolver la configuración productiva por fallback', async () => {
  assert.throws(
    () =>
      resolveFirebaseEnvironment({
        mode: 'staging',
        env: {},
        productionConfig: loadProductionConfigFromDisk(),
      }),
    /Configuración incompleta de staging/
  );

  await assert.rejects(
    evaluateFirebaseModuleWithMetaEnv({ MODE: 'staging' }),
    /Configuración incompleta de staging/
  );

  const swScript = buildFirebaseMessagingSwScript(
    resolveFirebaseEnvironment({
      mode: 'staging',
      env: makeSyntheticValidStagingEnv(),
    }).firebaseConfig
  );
  assert.equal(swScript.includes(STAGING_FIREBASE_PROJECT_ID), true);
  assert.equal(swScript.includes(PRODUCTION_FIREBASE_PROJECT_ID), false);
});

test('8 & 9. Sin inicializaciones Firebase paralelas en src/ y consumidores alineados al entorno', () => {
  const srcFiles = collectSourceFiles(path.join(ROOT_DIR, 'src'));
  const firebaseTsPath = path.join(ROOT_DIR, 'src', 'lib', 'firebase.ts');
  const firebaseEnvPath = path.join(ROOT_DIR, 'src', 'lib', 'firebaseEnvironment.ts');

  const firebaseEnvSrc = fs.readFileSync(firebaseEnvPath, 'utf8');
  assert.equal(/from\s+['"]firebase\//.test(firebaseEnvSrc), false);

  for (const filePath of srcFiles) {
    const content = fs.readFileSync(filePath, 'utf8');
    if (filePath !== firebaseTsPath && filePath !== firebaseEnvPath) {
      assert.equal(
        /\binitializeApp\s*\(|\bgetFirestore\s*\(|\bgetAuth\s*\(|\bgetStorage\s*\(|from\s+['"]firebase\/app['"]/.test(
          content
        ),
        false,
        `Inicialización paralela prohibida encontrada en ${path.relative(ROOT_DIR, filePath)}`
      );
      assert.equal(
        content.includes('firebase-applet-config.json'),
        false,
        `Import directo a firebase-applet-config.json encontrado en ${path.relative(ROOT_DIR, filePath)}`
      );
      assert.equal(
        content.includes(PRODUCTION_FIREBASE_PROJECT_ID) ||
          content.includes(PRODUCTION_FIRESTORE_DATABASE_ID),
        false,
        `Constante productiva hardcodeada encontrada en ${path.relative(ROOT_DIR, filePath)}`
      );
    }
  }

  // Verificar que notifications.ts usa el VAPID del entorno activo y valida projectId
  const notificationsSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'lib', 'notifications.ts'), 'utf8');
  assert.equal(notificationsSrc.includes('FIREBASE_VAPID_KEY'), true);
  assert.equal(notificationsSrc.includes('FIREBASE_PROJECT_ID'), true);
  assert.equal(notificationsSrc.includes("from './firebase'"), true);

  // Verificar que vite.config.ts aísla firebase-messaging-sw.js y elimina firebase-applet-config.json en staging
  const viteConfigSrc = fs.readFileSync(path.join(ROOT_DIR, 'vite.config.ts'), 'utf8');
  assert.equal(viteConfigSrc.includes("outDirName = resolvedFirebase.environment === 'staging' ? 'dist-staging' : 'dist'"), true);
  assert.equal(viteConfigSrc.includes('buildFirebaseMessagingSwScript'), true);
  assert.equal(viteConfigSrc.includes('VIRTUAL_PROD_CONFIG_STUB_ID'), true);
});

test('10. Scripts de build, .gitignore, .env.staging.example, .firebaserc y firebase.json están correctamente configurados', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));
  assert.equal(typeof pkg.scripts.build, 'string');
  assert.equal(pkg.scripts.build.includes('vite build'), true);
  assert.equal(pkg.scripts.build.includes('esbuild server.ts'), true);
  assert.equal(pkg.scripts.build.includes('dist/server.cjs'), false);
  assert.equal(pkg.scripts.build.includes('dist-server/server.cjs'), true);
  assert.equal(pkg.scripts['build:web'], 'rm -rf dist && vite build');
  assert.equal(pkg.scripts.start, 'node dist-server/server.cjs');
  assert.equal(pkg.scripts['build:staging'], 'rm -rf dist-staging && vite build --mode staging');
  assert.equal(typeof pkg.scripts['test:rules'], 'string');

  assert.equal(pkg.scripts['build:production'], 'vite build --mode production');
  const vercelJson = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'vercel.json'), 'utf8'));
  assert.equal(vercelJson.buildCommand, 'npm run build:production');
  assert.equal(vercelJson.outputDirectory, 'dist');
  assert.equal(Array.isArray(vercelJson.headers), true);

  const gitignore = fs.readFileSync(path.join(ROOT_DIR, '.gitignore'), 'utf8');
  assert.equal(gitignore.includes('.env*'), true);
  assert.equal(gitignore.includes('!.env.staging.example'), true);
  assert.equal(gitignore.includes('dist-staging/'), true);
  assert.equal(gitignore.includes('dist-server/'), true);

  const stagingExample = fs.readFileSync(path.join(ROOT_DIR, '.env.staging.example'), 'utf8');
  for (const key of REQUIRED_STAGING_FIREBASE_ENV_KEYS) {
    assert.equal(stagingExample.includes(`${key}=`), true, `Falta ${key} en .env.staging.example`);
  }
  assert.equal(stagingExample.includes(PRODUCTION_FIREBASE_PROJECT_ID), false);

  const firebaserc = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, '.firebaserc'), 'utf8'));
  assert.equal(firebaserc.projects.staging, STAGING_FIREBASE_PROJECT_ID);
  assert.equal(firebaserc.projects.production, PRODUCTION_FIREBASE_PROJECT_ID);
  assert.deepEqual(
    firebaserc.targets[STAGING_FIREBASE_PROJECT_ID]?.firestore?.staging,
    [STAGING_FIRESTORE_DATABASE_ID]
  );
  assert.deepEqual(
    firebaserc.targets[PRODUCTION_FIREBASE_PROJECT_ID]?.firestore?.production,
    [PRODUCTION_FIRESTORE_DATABASE_ID]
  );

  const firebaseJson = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'firebase.json'), 'utf8'));
  assert.equal(Array.isArray(firebaseJson.firestore), true);
  assert.deepEqual(
    firebaseJson.firestore.map((entry: any) => entry.target),
    ['staging', 'production']
  );
});

test('11. vite.config.ts y firebase-tools resuelven correctamente staging y producción sin fugas', async () => {
  const viteConfigModule = await import('../vite.config.ts');
  const configFn = viteConfigModule.default as (env: { mode: string; command: string }) => any;

  // A) Producción sin variables staging -> outDir dist
  const prodViteCfg = configFn({ mode: 'production', command: 'build' });
  assert.equal(prodViteCfg.build.outDir, 'dist');
  assert.equal(prodViteCfg.build.emptyOutDir, true);

  // B) Staging con variables sintéticas en memoria -> outDir dist-staging + SW aislado + stub prod JSON
  const stagingEnv = makeSyntheticValidStagingEnv();
  const prevEnv: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(stagingEnv)) {
    prevEnv[k] = process.env[k];
    process.env[k] = v;
  }

  try {
    const stagingViteCfg = configFn({ mode: 'staging', command: 'serve' });
    assert.equal(stagingViteCfg.build.outDir, 'dist-staging');

    const isolationPlugin = stagingViteCfg.plugins.find(
      (p: any) => p && p.name === 'jogo-firebase-environment-isolation'
    );
    assert.ok(isolationPlugin, 'Debe existir el plugin jogo-firebase-environment-isolation');
    assert.equal(isolationPlugin.enforce, 'pre');
    const resolvedStub = isolationPlugin.resolveId('../../firebase-applet-config.json');
    assert.ok(resolvedStub, 'Staging debe interceptar ../../firebase-applet-config.json');
    assert.equal(isolationPlugin.load(resolvedStub), 'export default null;');
  } finally {
    for (const [k, prev] of Object.entries(prevEnv)) {
      if (prev === undefined) delete process.env[k];
      else process.env[k] = prev;
    }
  }

  // C) Staging sin variables debe fallar, y con .env.staging presente debe resolver dist-staging aislado
  assert.throws(
    () =>
      resolveFirebaseEnvironment({
        mode: 'staging',
        env: {},
        productionConfig: loadProductionConfigFromDisk(),
      }),
    /Configuración incompleta de staging/
  );
  if (!fs.existsSync(path.join(ROOT_DIR, '.env.staging'))) {
    assert.throws(
      () => configFn({ mode: 'staging', command: 'build' }),
      /Configuración incompleta de staging/
    );
  } else {
    const stagingBuildCfg = configFn({ mode: 'staging', command: 'build' });
    assert.equal(stagingBuildCfg.build.outDir, 'dist-staging');
  }

  // D) Compatibilidad real con firebase-tools fsConfig (si está instalado en el sistema)
  const fsConfigPath = '/usr/local/lib/node_modules/firebase-tools/lib/firestore/fsConfig.js';
  const rcModulePath = '/usr/local/lib/node_modules/firebase-tools/lib/rc.js';
  if (fs.existsSync(fsConfigPath) && fs.existsSync(rcModulePath)) {
    const nodeRequire = createRequire(import.meta.url);
    const { getFirestoreConfig } = nodeRequire(fsConfigPath);
    const { RC } = nodeRequire(rcModulePath);
    const firebaseJson = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'firebase.json'), 'utf8'));
    const firebaserc = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, '.firebaserc'), 'utf8'));
    const rc = new RC(path.join(ROOT_DIR, '.firebaserc'), firebaserc);

    const stagingConfigs = getFirestoreConfig(STAGING_FIREBASE_PROJECT_ID, {
      only: 'firestore:staging:indexes',
      rc,
      config: { src: firebaseJson },
    });
    assert.equal(stagingConfigs.length, 1);
    assert.equal(stagingConfigs[0].database, STAGING_FIRESTORE_DATABASE_ID);
    assert.equal(stagingConfigs[0].indexes, 'firestore.indexes.json');
    assert.equal(stagingConfigs[0].rules, undefined);

    const prodConfigs = getFirestoreConfig(PRODUCTION_FIREBASE_PROJECT_ID, {
      only: 'firestore:production',
      rc,
      config: { src: firebaseJson },
    });
    assert.equal(prodConfigs.length, 1);
    assert.equal(prodConfigs[0].database, PRODUCTION_FIRESTORE_DATABASE_ID);
    assert.equal(prodConfigs[0].indexes, 'firestore.indexes.json');
    assert.equal(prodConfigs[0].rules, 'firestore.rules');

    // Intento cruzado (target staging contra proyecto productivo) debe fallar
    assert.throws(
      () =>
        getFirestoreConfig(PRODUCTION_FIREBASE_PROJECT_ID, {
          only: 'firestore:staging:indexes',
          rc,
          config: { src: firebaseJson },
        }),
      /staging/i
    );
  }
});

test('12. Identidad PWA de Staging diferenciada (título, íconos y SW) sin alterar Producción', async () => {
  const viteConfigModule = await import('../vite.config.ts');
  const configFn = viteConfigModule.default as (env: { mode: string; command: string }) => any;
  const prodHtml = fs.readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf8');

  // Producción usa identidad verde institucional oficial con íconos y splash propios
  const prodViteCfg = configFn({ mode: 'production', command: 'build' });
  const prodPlugin = prodViteCfg.plugins.find(
    (p: any) => p && p.name === 'jogo-firebase-environment-isolation'
  );
  assert.ok(prodPlugin);
  const prodTransformed = prodPlugin.transformIndexHtml(prodHtml);
  assert.equal(
    prodTransformed.includes('<title>Jogo - Plataforma de gestión de canchas y matchmaking deportivo</title>'),
    true
  );
  assert.equal(prodTransformed.includes('/jogo-prod-192.png'), true);
  assert.equal(prodTransformed.includes('/assets/aistudio/1798672253604_c12a3399.jpg'), true);
  assert.equal(prodTransformed.includes('data-prod-pre-react-splash="true"'), true);
  assert.equal(prodTransformed.includes('#019F38'), true);
  assert.equal(prodTransformed.includes('Jogo Staging'), false);
  assert.equal(prodTransformed.includes('data-staging-pre-react-splash'), false);

  const prodSw = buildFirebaseMessagingSwScript(
    resolveFirebaseEnvironment({
      mode: 'production',
      env: {},
      productionConfig: loadProductionConfigFromDisk(),
    }).firebaseConfig
  );
  assert.equal(prodSw.includes('|| "Jogo"'), true);
  assert.equal(prodSw.includes('"/Logo-jogo-verde.jpg"'), true);
  assert.equal(prodSw.includes('/jogo-prod-192.png'), false);

  // Staging transforma index.html y SW hacia identidad "Jogo Staging" / "Jogo Test"
  const stagingEnv = makeSyntheticValidStagingEnv();
  const prevEnv: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(stagingEnv)) {
    prevEnv[k] = process.env[k];
    process.env[k] = v;
  }
  try {
    const stagingViteCfg = configFn({ mode: 'staging', command: 'serve' });
    const stagingPlugin = stagingViteCfg.plugins.find(
      (p: any) => p && p.name === 'jogo-firebase-environment-isolation'
    );
    assert.ok(stagingPlugin);
    const stagingTransformed = stagingPlugin.transformIndexHtml(prodHtml);
    assert.equal(stagingTransformed.includes('<title>Jogo Test</title>'), true);
    assert.equal(stagingTransformed.includes('content="Jogo Test"'), true);
    assert.equal(stagingTransformed.includes('content="#FFFFFF"'), true);
    assert.equal(stagingTransformed.includes('/jogo-staging-192.png'), true);
    assert.equal(stagingTransformed.includes('/jogo-staging-apple-touch-icon.png'), true);
    assert.equal(stagingTransformed.includes('/Logo-jogo-verde.jpg'), false);
  } finally {
    for (const [k, prev] of Object.entries(prevEnv)) {
      if (prev === undefined) delete process.env[k];
      else process.env[k] = prev;
    }
  }

  const stagingSw = buildFirebaseMessagingSwScript(
    resolveFirebaseEnvironment({
      mode: 'staging',
      env: stagingEnv,
    }).firebaseConfig,
    {
      defaultTitle: 'Jogo Test',
      iconPath: '/jogo-staging-192.png',
      badgePath: '/jogo-staging-192.png',
    }
  );
  assert.equal(stagingSw.includes('Jogo Test'), true);
  assert.equal(stagingSw.includes('/jogo-staging-192.png'), true);
  assert.equal(stagingSw.includes('/Logo-jogo-verde.jpg'), false);
});

