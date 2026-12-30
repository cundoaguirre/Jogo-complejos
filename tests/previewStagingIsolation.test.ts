import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { spawn, spawnSync } from 'node:child_process';
import esbuild from 'esbuild';
import {
  PRODUCTION_FIREBASE_PROJECT_ID,
  PRODUCTION_FIRESTORE_DATABASE_ID,
  REQUIRED_STAGING_FIREBASE_ENV_KEYS,
  resolveFirebaseEnvironment,
  resolveTargetFirebaseEnvironment,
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
    VITE_PUBLIC_APP_URL: 'https://jogo-complejos-staging.web.app',
    ...overrides,
  };
}

function buildCleanProcessEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const cleaned: NodeJS.ProcessEnv = {};
  for (const [key, val] of Object.entries(process.env)) {
    if (key.startsWith('VITE_') || key === 'NODE_ENV' || key === 'PORT') {
      continue;
    }
    cleaned[key] = val;
  }
  for (const [key, val] of Object.entries(extra)) {
    if (val === undefined) {
      delete cleaned[key];
    } else {
      cleaned[key] = val;
    }
  }
  return cleaned;
}

async function evaluateFirebaseModuleWithMetaEnv(metaEnv: Record<string, any>) {
  const entryPath = path.join(ROOT_DIR, 'src', 'lib', 'firebase.ts');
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
  });

  const code = result.outputFiles[0].text;
  let initializedApp: any = null;
  const mockFirebaseApp = {
    initializeApp(cfg: any) {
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
    getAuth: (appArg: any) => ({ app: appArg, currentUser: null }),
    GoogleAuthProvider: class {
      setCustomParameters() {}
    },
    signInWithPopup: async () => {},
    signOut: async () => {},
  };
  const mockFirebaseFirestore = {
    getFirestore: (appArg: any, databaseId: string) => ({ app: appArg, databaseId }),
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
  new vm.Script(
    `(function (exports, require, module, __filename, __dirname) {\n${code}\n})`,
    { filename: entryPath }
  ).runInThisContext()(mod.exports, customRequire, mod, entryPath, path.dirname(entryPath));

  return mod.exports;
}

test('Preview/desarrollo nunca cae en fallback a Producción en resolveTargetFirebaseEnvironment ni resolveFirebaseEnvironment', () => {
  const productionConfig = loadProductionConfigFromDisk();

  // development / vacío / serve siempre resuelven staging y fallan cerrados sin variables de staging
  assert.equal(resolveTargetFirebaseEnvironment('development', {}), 'staging');
  assert.equal(resolveTargetFirebaseEnvironment('', {}), 'staging');
  assert.equal(resolveTargetFirebaseEnvironment(undefined, {}), 'staging');
  assert.equal(resolveTargetFirebaseEnvironment('development', {}, 'serve'), 'staging');

  assert.throws(
    () => resolveFirebaseEnvironment({ mode: 'development', env: {}, productionConfig }),
    /Configuración incompleta de staging/
  );
  assert.throws(
    () => resolveFirebaseEnvironment({ mode: '', command: 'serve', env: {}, productionConfig }),
    /Configuración incompleta de staging/
  );
  assert.throws(
    () => resolveFirebaseEnvironment({ mode: undefined, env: {}, productionConfig }),
    /Configuración incompleta de staging/
  );

  // serve jamás permite mode=production ni VITE_APP_ENV=production
  assert.throws(
    () =>
      resolveFirebaseEnvironment({
        mode: 'production',
        command: 'serve',
        env: {},
        productionConfig,
      }),
    /no puede conectarse a Producción/i
  );
  assert.throws(
    () =>
      resolveFirebaseEnvironment({
        mode: 'development',
        command: 'serve',
        env: { VITE_APP_ENV: 'production' },
        productionConfig,
      }),
    /no puede conectarse a Producción/i
  );
  assert.throws(
    () =>
      resolveFirebaseEnvironment({
        mode: 'development',
        env: { VITE_APP_ENV: 'production' },
        productionConfig,
      }),
    /Bloqueado.*Producción/i
  );
});

test('vite.config.ts bloquea mode=production en command=serve y falla cerrado en mode=development sin staging', async () => {
  const viteConfigModule = await import('../vite.config.ts');
  const configFn = viteConfigModule.default as (env: { mode: string; command: string }) => any;

  assert.throws(
    () => configFn({ mode: 'production', command: 'serve' }),
    /no puede conectarse a Producción/i
  );

  if (!fs.existsSync(path.join(ROOT_DIR, '.env.staging'))) {
    assert.throws(
      () => configFn({ mode: 'development', command: 'serve' }),
      /Configuración incompleta de staging/
    );
  }
});

test('src/lib/firebase.ts bloquea fallback a Producción en MODE=development o vacío o DEV=true', async () => {
  await assert.rejects(
    evaluateFirebaseModuleWithMetaEnv({ MODE: 'development' }),
    /Configuración incompleta de staging/
  );
  await assert.rejects(
    evaluateFirebaseModuleWithMetaEnv({}),
    /Configuración incompleta de staging/
  );
  await assert.rejects(
    evaluateFirebaseModuleWithMetaEnv({ MODE: 'production', DEV: true }),
    /Bloqueado en cliente/i
  );
});

test('server.ts sin credenciales Staging activa bloqueo fail-closed (sin Vite, sin Firebase, sin Producción) e ignora PORT=8080 en desarrollo', async () => {
  if (fs.existsSync(path.join(ROOT_DIR, '.env.staging'))) {
    return;
  }

  const tsxBin = path.join(ROOT_DIR, 'node_modules', '.bin', 'tsx');
  const child = spawn(tsxBin, ['server.ts'], {
    cwd: ROOT_DIR,
    env: buildCleanProcessEnv({
      NODE_ENV: 'development',
      PORT: '8080',
      JOGO_TEST_PORT: '0',
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (chunk) => {
    stdout += chunk.toString();
  });
  child.stderr?.on('data', (chunk) => {
    stderr += chunk.toString();
  });

  try {
    const port = await new Promise<number>((resolve, reject) => {
      const deadline = setTimeout(() => {
        reject(new Error(`Timeout esperando bloqueo fail-closed de server.ts.\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`));
      }, 15000);

      const checkReady = () => {
        const match = stdout.match(/escuchando en http:\/\/localhost:(\d+)/);
        if (match) {
          clearTimeout(deadline);
          resolve(Number(match[1]));
        }
      };

      child.stdout?.on('data', checkReady);
      child.once('exit', (code) => {
        clearTimeout(deadline);
        reject(new Error(`server.ts terminó con código ${code}.\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`));
      });
    });

    assert.notEqual(port, 8080);
    assert.match(stderr, /Configuración incompleta de staging/);
    for (const key of REQUIRED_STAGING_FIREBASE_ENV_KEYS) {
      assert.equal(stderr.includes(key), true, `Stderr debe listar la variable faltante ${key}`);
    }
    assert.equal(stderr.includes(PRODUCTION_FIREBASE_PROJECT_ID), false);
    assert.equal(stdout.includes('Vite iniciado'), false);

    const baseUrl = `http://127.0.0.1:${port}`;

    // Pantalla de bloqueo fail-closed muestra variables faltantes y cero Producción
    const rootRes = await fetch(`${baseUrl}/`);
    assert.equal(rootRes.status, 200);
    const rootHtml = await rootRes.text();
    assert.equal(rootHtml.includes('Configuración de Firebase Staging requerida'), true);
    for (const key of REQUIRED_STAGING_FIREBASE_ENV_KEYS) {
      assert.equal(rootHtml.includes(key), true);
    }
    assert.equal(rootHtml.includes(PRODUCTION_FIREBASE_PROJECT_ID), false);
    assert.equal(rootHtml.includes('/src/main.tsx'), false);

    // Módulos cliente y rutas API quedan bloqueados con 503
    const firebaseModRes = await fetch(`${baseUrl}/src/lib/firebase.ts`);
    assert.equal(firebaseModRes.status, 503);
    const apiRes = await fetch(`${baseUrl}/api/venue`);
    assert.equal(apiRes.status, 503);
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => {
      child.once('exit', resolve);
      setTimeout(resolve, 2000);
    });
  }
});

test('server.ts (Express + SQLite + Vite mode="staging" + HMR) sirve exclusivamente Staging cuando está configurado', async () => {
  const stagingEnv = makeSyntheticValidStagingEnv();
  const productionConfig = loadProductionConfigFromDisk();
  const tsxBin = path.join(ROOT_DIR, 'node_modules', '.bin', 'tsx');

  const child = spawn(tsxBin, ['server.ts'], {
    cwd: ROOT_DIR,
    env: buildCleanProcessEnv({
      NODE_ENV: 'development',
      PORT: '8080',
      JOGO_TEST_PORT: '0',
      ...stagingEnv,
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (chunk) => {
    stdout += chunk.toString();
  });
  child.stderr?.on('data', (chunk) => {
    stderr += chunk.toString();
  });

  try {
    const port = await new Promise<number>((resolve, reject) => {
      const deadline = setTimeout(() => {
        reject(new Error(`Timeout esperando arranque de server.ts.\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`));
      }, 20000);

      const checkReady = () => {
        const match = stdout.match(/Server running on http:\/\/localhost:(\d+)/);
        if (match) {
          clearTimeout(deadline);
          resolve(Number(match[1]));
        }
      };

      child.stdout?.on('data', checkReady);
      child.once('exit', (code) => {
        clearTimeout(deadline);
        reject(new Error(`server.ts terminó prematuramente con código ${code}.\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`));
      });
    });

    assert.match(
      stdout,
      /Vite iniciado en modo "staging" aislado \(projectId=jogo-complejos-staging, databaseId=\(default\)\)/
    );

    const baseUrl = `http://127.0.0.1:${port}`;

    // 1. HTML principal transformado a Staging ("Jogo Test")
    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.equal(html.includes('<title>Jogo Test</title>'), true);
    assert.equal(html.includes('/jogo-staging-192.png'), true);
    assert.equal(html.includes('/Logo-jogo-verde.jpg'), false);
    assert.equal(html.includes(PRODUCTION_FIREBASE_PROJECT_ID), false);

    // 2. Manifest aislado de Staging
    const manifestRes = await fetch(`${baseUrl}/manifest.json`);
    assert.equal(manifestRes.status, 200);
    const manifest = (await manifestRes.json()) as {
      name?: string;
      short_name?: string;
      background_color?: string;
      theme_color?: string;
      icons?: Array<{ src: string; sizes?: string; purpose?: string }>;
    };
    assert.equal(manifest.name, 'Jogo Test');
    assert.equal(manifest.short_name, 'Jogo Test');
    assert.equal(manifest.background_color, '#000000');
    assert.equal(manifest.theme_color, '#000000');
    assert.equal(
      manifest.icons?.some(
        (i) => i.src === '/jogo-staging-splash-512-v1.png' && i.sizes === '512x512' && i.purpose === 'any'
      ),
      true
    );
    assert.equal(
      manifest.icons?.some(
        (i) => i.src === '/jogo-staging-maskable-512.png' && i.sizes === '512x512' && i.purpose === 'maskable'
      ),
      true
    );
    const splashAssetRes = await fetch(`${baseUrl}/jogo-staging-splash-512-v1.png`);
    assert.equal(splashAssetRes.status, 200);

    // 3. Service Worker FCM con proyecto Staging y cero Producción
    const swRes = await fetch(`${baseUrl}/firebase-messaging-sw.js`);
    assert.equal(swRes.status, 200);
    const swCode = await swRes.text();
    assert.equal(swCode.includes(STAGING_FIREBASE_PROJECT_ID), true);
    assert.equal(swCode.includes(STAGING_FIREBASE_PROJECT_NUMBER), true);
    assert.equal(swCode.includes(PRODUCTION_FIREBASE_PROJECT_ID), false);
    assert.equal(swCode.includes(productionConfig.apiKey), false);

    // 4. Módulo cliente src/lib/firebase.ts servido por Vite en modo staging (stub sin firebase-applet-config.json)
    const firebaseModRes = await fetch(`${baseUrl}/src/lib/firebase.ts`);
    assert.equal(firebaseModRes.status, 200);
    const firebaseModCode = await firebaseModRes.text();
    assert.equal(firebaseModCode.includes(STAGING_FIREBASE_PROJECT_ID), true);
    assert.equal(firebaseModCode.includes(STAGING_FIRESTORE_DATABASE_ID), true);
    assert.equal(firebaseModCode.includes(stagingEnv.VITE_FIREBASE_API_KEY), true);
    assert.equal(firebaseModCode.includes(stagingEnv.VITE_FIREBASE_APP_ID), true);
    assert.equal(firebaseModCode.includes(PRODUCTION_FIREBASE_PROJECT_ID), false);
    assert.equal(firebaseModCode.includes(PRODUCTION_FIRESTORE_DATABASE_ID), false);
    assert.equal(firebaseModCode.includes(productionConfig.apiKey), false);

    const prodConfigRes = await fetch(`${baseUrl}/firebase-applet-config.json`);
    assert.equal(prodConfigRes.status, 404);
    const prodConfigStub = await prodConfigRes.text();
    assert.equal(prodConfigStub.includes(PRODUCTION_FIREBASE_PROJECT_ID), false);
    assert.equal(prodConfigStub.includes(productionConfig.apiKey), false);

    // 5. Cliente Vite HMR activo en middleware mode
    const hmrClientRes = await fetch(`${baseUrl}/@vite/client`);
    assert.equal(hmrClientRes.status, 200);
    const hmrClientCode = await hmrClientRes.text();
    assert.equal(hmrClientCode.length > 0, true);

    // 6. Rutas /api/* de Express + SQLite siguen operativas
    const venueRes = await fetch(`${baseUrl}/api/venue`);
    assert.equal(venueRes.status, 200);
    const venueJson = (await venueRes.json()) as { name?: string };
    assert.equal(typeof venueJson.name, 'string');

    const usersRes = await fetch(`${baseUrl}/api/users`);
    assert.equal(usersRes.status, 200);
    const usersJson = await usersRes.json();
    assert.equal(Array.isArray(usersJson), true);
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => {
      child.once('exit', resolve);
      setTimeout(resolve, 2000);
    });
  }
});

test('npm run build:staging emite artefactos aislados para jogo-complejos-staging sin credenciales productivas', () => {
  const stagingEnv = makeSyntheticValidStagingEnv();
  const productionConfig = loadProductionConfigFromDisk();
  const distStagingDir = path.join(ROOT_DIR, 'dist-staging');

  try {
    const result = spawnSync('npm', ['run', 'build:staging'], {
      cwd: ROOT_DIR,
      env: buildCleanProcessEnv(stagingEnv),
      encoding: 'utf8',
      timeout: 60000,
    });

    assert.equal(
      result.status,
      0,
      `build:staging falló:\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`
    );
    assert.equal(fs.existsSync(path.join(distStagingDir, 'index.html')), true);
    assert.equal(fs.existsSync(path.join(distStagingDir, 'firebase-messaging-sw.js')), true);
    assert.equal(fs.existsSync(path.join(distStagingDir, 'manifest.json')), true);
    assert.equal(fs.existsSync(path.join(distStagingDir, 'jogo-staging-splash-512-v1.png')), true);
    assert.equal(fs.existsSync(path.join(distStagingDir, 'jogo-staging-maskable-512.png')), true);
    assert.equal(fs.existsSync(path.join(distStagingDir, 'jogo-staging-192.png')), true);

    const emittedManifest = JSON.parse(
      fs.readFileSync(path.join(distStagingDir, 'manifest.json'), 'utf8')
    ) as {
      background_color?: string;
      theme_color?: string;
      icons?: Array<{ src: string; sizes?: string; purpose?: string }>;
    };
    assert.equal(emittedManifest.background_color, '#000000');
    assert.equal(emittedManifest.theme_color, '#000000');
    assert.equal(
      emittedManifest.icons?.some(
        (i) => i.src === '/jogo-staging-splash-512-v1.png' && i.sizes === '512x512' && i.purpose === 'any'
      ),
      true
    );
    assert.equal(
      emittedManifest.icons?.some(
        (i) => i.src === '/jogo-staging-maskable-512.png' && i.sizes === '512x512' && i.purpose === 'maskable'
      ),
      true
    );

    const html = fs.readFileSync(path.join(distStagingDir, 'index.html'), 'utf8');
    assert.equal(html.includes('<title>Jogo Test</title>'), true);
    assert.equal(html.includes('content="#000000"'), true);
    assert.equal(html.includes('/assets/aistudio/1798604196591_5fde1a77.jpg'), true);
    assert.equal(html.includes('data-staging-pre-react-splash="true"'), true);
    assert.equal(html.includes(PRODUCTION_FIREBASE_PROJECT_ID), false);

    const sw = fs.readFileSync(path.join(distStagingDir, 'firebase-messaging-sw.js'), 'utf8');
    assert.equal(sw.includes(STAGING_FIREBASE_PROJECT_ID), true);
    assert.equal(sw.includes(PRODUCTION_FIREBASE_PROJECT_ID), false);
    assert.equal(sw.includes(productionConfig.apiKey), false);
  } finally {
    fs.rmSync(distStagingDir, { recursive: true, force: true });
  }
});
