import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import fs from 'fs';
import path from 'path';
import {fileURLToPath} from 'url';
import {defineConfig, loadEnv, type Plugin} from 'vite';
import {
  buildFirebaseMessagingSwScript,
  PRODUCTION_FIREBASE_PROJECT_ID,
  PRODUCTION_FIRESTORE_DATABASE_ID,
  PRODUCTION_MESSAGING_SENDER_ID,
  PRODUCTION_PUBLIC_APP_URL,
  resolveFirebaseEnvironment,
  STAGING_FIREBASE_PROJECT_ID,
  STAGING_FIREBASE_PROJECT_NUMBER,
  STAGING_FIRESTORE_DATABASE_ID,
  STAGING_PUBLIC_APP_URL,
  validatePublicAppUrlForEnvironment,
  type ProductionAppletConfig,
  type ResolvedFirebaseEnvironment,
} from './src/lib/firebaseEnvironment';

const CONFIG_ROOT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROD_APPLET_CONFIG_ABS_PATH = path.resolve(CONFIG_ROOT_DIR, 'firebase-applet-config.json');
const VIRTUAL_PROD_CONFIG_STUB_ID = '\0jogo-staging-no-prod-firebase-config';
const STAGING_ASSETS_DIR = path.resolve(CONFIG_ROOT_DIR, 'staging-assets');
const STAGING_ICON_FILES = [
  'jogo-staging-192.png',
  'jogo-staging-512.png',
  'jogo-staging-splash-512-v1.png',
  'jogo-staging-maskable-512.png',
  'jogo-staging-apple-touch-icon.png',
] as const;

const STAGING_THEME_COLOR = '#000000';
const STAGING_BACKGROUND_COLOR = '#000000';
const STAGING_ENTRY_LOGO_SRC = '/assets/aistudio/1798604196591_5fde1a77.jpg';
const STAGING_APP_TITLE = 'Jogo Test';
const STAGING_APP_SHORT_NAME = 'Jogo Test';
const STAGING_APP_DESCRIPTION =
  'Jogo Test - Entorno de pruebas de gestión de canchas y matchmaking deportivo';

const STAGING_MANIFEST = {
  id: '/?env=staging',
  name: STAGING_APP_TITLE,
  short_name: STAGING_APP_SHORT_NAME,
  description: STAGING_APP_DESCRIPTION,
  start_url: '/',
  scope: '/',
  display: 'standalone',
  background_color: STAGING_BACKGROUND_COLOR,
  theme_color: STAGING_THEME_COLOR,
  icons: [
    {
      src: '/jogo-staging-192.png',
      sizes: '192x192',
      type: 'image/png',
      purpose: 'any',
    },
    {
      src: '/jogo-staging-splash-512-v1.png',
      sizes: '512x512',
      type: 'image/png',
      purpose: 'any',
    },
    {
      src: '/jogo-staging-maskable-512.png',
      sizes: '512x512',
      type: 'image/png',
      purpose: 'maskable',
    },
  ],
};

function transformStagingHtml(html: string): string {
  const preReactSplashHtml = [
    '<div id="root">',
    '      <div data-staging-pre-react-splash="true" style="position:fixed;inset:0;z-index:9999;background-color:#000000;display:flex;align-items:center;justify-content:center;margin:0;padding:0;pointer-events:none;">',
    `        <img src="${STAGING_ENTRY_LOGO_SRC}" alt="Jogo" width="192" height="192" decoding="sync" fetchpriority="high" draggable="false" style="width:192px;height:192px;max-width:60vw;max-height:60vw;object-fit:contain;display:block;user-select:none;" />`,
    '      </div>',
    '    </div>',
  ].join('\n');

  const transformed = html
    .replace(/<html(\s+[^>]*)?>/i, (match) =>
      match.includes('data-jogo-env=')
        ? match
        : match.replace('<html', '<html data-jogo-env="staging"')
    )
    .replace(/<title>[\s\S]*?<\/title>/i, `<title>${STAGING_APP_TITLE}</title>`)
    .replace(
      /<meta\s+name="viewport"\s+content="[^"]*"\s*\/?>/i,
      '<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />'
    )
    .replace(
      /<meta\s+name="description"\s+content="[^"]*"\s*\/?>/i,
      `<meta name="description" content="${STAGING_APP_DESCRIPTION}" />`
    )
    .replace(
      /<meta\s+property="og:title"\s+content="[^"]*"\s*\/?>/i,
      `<meta property="og:title" content="${STAGING_APP_TITLE}" />`
    )
    .replace(
      /<meta\s+property="og:description"\s+content="[^"]*"\s*\/?>/i,
      `<meta property="og:description" content="${STAGING_APP_DESCRIPTION}" />`
    )
    .replace(
      /<link\s+rel="icon"[^>]*\/?>/i,
      '<link rel="icon" type="image/png" href="/jogo-staging-192.png" />'
    )
    .replace(
      /<link\s+rel="apple-touch-icon"[^>]*\/?>/i,
      '<link rel="apple-touch-icon" href="/jogo-staging-apple-touch-icon.png" />'
    )
    .replace(
      /<meta\s+name="theme-color"\s+content="[^"]*"\s*\/?>/i,
      [
        `<meta name="theme-color" content="${STAGING_THEME_COLOR}" />`,
        `    <meta name="application-name" content="${STAGING_APP_TITLE}" />`,
        '    <meta name="apple-mobile-web-app-capable" content="yes" />',
        '    <meta name="apple-mobile-web-app-status-bar-style" content="black" />',
        `    <meta name="apple-mobile-web-app-title" content="${STAGING_APP_SHORT_NAME}" />`,
        `    <link rel="preload" as="image" href="${STAGING_ENTRY_LOGO_SRC}" fetchpriority="high" />`,
        '    <style>@layer base{html[data-jogo-env="staging"],html[data-jogo-env="staging"] body{background-color:#000000;margin:0;min-height:100%;}}</style>',
      ].join('\n')
    )
    .replace(/<div\s+id="root"><\/div>/i, preReactSplashHtml);

  if (
    !transformed.includes(`<title>${STAGING_APP_TITLE}</title>`) ||
    !transformed.includes(`content="${STAGING_APP_SHORT_NAME}"`) ||
    !transformed.includes('/jogo-staging-192.png') ||
    !transformed.includes('/jogo-staging-apple-touch-icon.png') ||
    !transformed.includes(`content="${STAGING_THEME_COLOR}"`) ||
    !transformed.includes(STAGING_ENTRY_LOGO_SRC) ||
    !transformed.includes('data-staging-pre-react-splash="true"') ||
    transformed.includes('/Logo-jogo-verde.jpg')
  ) {
    throw new Error(
      '[FirebaseIsolation] Falló la diferenciación visual de index.html para staging.'
    );
  }

  return transformed;
}

const PROD_THEME_COLOR = '#019F38';
const PROD_ENTRY_LOGO_SRC = '/assets/aistudio/1798672253604_c12a3399.jpg';

function transformProductionHtml(html: string): string {
  const preReactSplashHtml = [
    '<div id="root">',
    `      <div data-prod-pre-react-splash="true" style="position:fixed;inset:0;z-index:9999;background-color:${PROD_THEME_COLOR};display:flex;align-items:center;justify-content:center;margin:0;padding:0;pointer-events:none;">`,
    `        <img src="${PROD_ENTRY_LOGO_SRC}" alt="Jogo" width="192" height="192" decoding="sync" fetchpriority="high" draggable="false" style="width:192px;height:192px;max-width:60vw;max-height:60vw;object-fit:contain;display:block;user-select:none;" />`,
    '      </div>',
    '    </div>',
  ].join('\n');

  return html
    .replace(/<html(\s+[^>]*)?>/i, (match) =>
      match.includes('data-jogo-env=')
        ? match
        : match.replace('<html', '<html data-jogo-env="production"')
    )
    .replace(
      /<meta\s+name="theme-color"\s+content="[^"]*"\s*\/?>/i,
      [
        `<meta name="theme-color" content="${PROD_THEME_COLOR}" />`,
        '    <meta name="apple-mobile-web-app-capable" content="yes" />',
        '    <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />',
        `    <link rel="preload" as="image" href="${PROD_ENTRY_LOGO_SRC}" fetchpriority="high" />`,
        `    <style>@layer base{html[data-jogo-env="production"],html[data-jogo-env="production"] body{background-color:${PROD_THEME_COLOR};margin:0;min-height:100%;}}</style>`,
      ].join('\n')
    )
    .replace(/<div\s+id="root"><\/div>/i, preReactSplashHtml);
}

function collectCodeFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectCodeFiles(fullPath));
    } else if (/\.(?:js|mjs|html)$/i.test(entry.name)) {
      results.push(fullPath);
    }
  }
  return results;
}

function isProductionConfigImport(source: string, importer?: string): boolean {
  const cleanSource = source.split('?')[0];
  if (
    cleanSource === '../../firebase-applet-config.json' ||
    cleanSource === 'firebase-applet-config.json' ||
    cleanSource.endsWith('/firebase-applet-config.json') ||
    cleanSource.endsWith('\\firebase-applet-config.json')
  ) {
    return true;
  }
  if (importer && (cleanSource.startsWith('.') || path.isAbsolute(cleanSource))) {
    const cleanImporter = importer.split('?')[0];
    const resolvedPath = path.isAbsolute(cleanSource)
      ? path.resolve(cleanSource)
      : path.resolve(path.dirname(cleanImporter), cleanSource);
    return resolvedPath === PROD_APPLET_CONFIG_ABS_PATH;
  }
  return false;
}

function collectAllEmittedFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectAllEmittedFiles(fullPath));
    } else {
      results.push(fullPath);
    }
  }
  return results;
}

function assertPublicOutputSanitized(outDirAbsolute: string): void {
  const emittedFiles = collectAllEmittedFiles(outDirAbsolute);
  for (const filePath of emittedFiles) {
    const relPath = path.relative(outDirAbsolute, filePath).replace(/\\/g, '/');
    const baseName = path.basename(filePath);
    if (
      /^server\.cjs(?:\.map)?$/i.test(baseName) ||
      /\.md$/i.test(baseName) ||
      /^Screenshot_/i.test(baseName) ||
      /\.(?:db|sqlite|sqlite3|sql)$/i.test(baseName) ||
      /^\.env(?:\.|$)/i.test(baseName) ||
      /^erp-jogo/i.test(baseName)
    ) {
      throw new Error(
        `[PublicArtifactSanitization] Archivo interno o sensible prohibido en artefacto público (${relPath}).`
      );
    }
  }
}

function createFirebaseEnvironmentIsolationPlugin(
  resolved: ResolvedFirebaseEnvironment,
  outDirAbsolute: string,
  productionConfig: ProductionAppletConfig | null,
  envVars: Record<string, string>
): Plugin {
  const isStaging = resolved.environment === 'staging';
  const stagingSwBranding = {
    defaultTitle: STAGING_APP_TITLE,
    iconPath: '/jogo-staging-192.png',
    badgePath: '/jogo-staging-192.png',
  };

  return {
    name: 'jogo-firebase-environment-isolation',
    enforce: 'pre',
    resolveId(source, importer) {
      if (!isStaging) return null;
      if (isProductionConfigImport(source, importer)) {
        return VIRTUAL_PROD_CONFIG_STUB_ID;
      }
      return null;
    },
    load(id) {
      if (!isStaging) return null;
      if (id === VIRTUAL_PROD_CONFIG_STUB_ID || isProductionConfigImport(id)) {
        return 'export default null;';
      }
      return null;
    },
    transformIndexHtml(html) {
      if (!isStaging) return transformProductionHtml(html);
      return transformStagingHtml(html);
    },
    configureServer(server) {
      if (!isStaging) return;
      const swContent = buildFirebaseMessagingSwScript(resolved.firebaseConfig, stagingSwBranding);
      const stagingManifestJson = JSON.stringify(STAGING_MANIFEST, null, 2) + '\n';

      server.middlewares.use('/firebase-applet-config.json', (_req, res) => {
        res.statusCode = 404;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.end('null');
      });

      server.middlewares.use('/firebase-messaging-sw.js', (_req, res) => {
        res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.end(swContent);
      });

      server.middlewares.use('/manifest.json', (_req, res) => {
        res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.end(stagingManifestJson);
      });

      for (const iconFile of STAGING_ICON_FILES) {
        server.middlewares.use(`/${iconFile}`, (_req, res, next) => {
          const iconPath = path.join(STAGING_ASSETS_DIR, iconFile);
          if (!fs.existsSync(iconPath)) {
            next();
            return;
          }
          res.setHeader('Content-Type', 'image/png');
          res.setHeader('Cache-Control', 'no-store');
          res.end(fs.readFileSync(iconPath));
        });
      }
    },
    closeBundle() {
      assertPublicOutputSanitized(outDirAbsolute);
      if (!isStaging) {
        const emittedIndexHtml = fs.readFileSync(path.join(outDirAbsolute, 'index.html'), 'utf8');
        const emittedManifestRaw = fs.readFileSync(path.join(outDirAbsolute, 'manifest.json'), 'utf8');
        const emittedManifest = JSON.parse(emittedManifestRaw) as { name?: string; short_name?: string };
        const emittedSw = fs.readFileSync(path.join(outDirAbsolute, 'firebase-messaging-sw.js'), 'utf8');

        for (const [label, content] of [
          ['dist/index.html', emittedIndexHtml],
          ['dist/manifest.json', emittedManifestRaw],
          ['dist/firebase-messaging-sw.js', emittedSw],
        ] as const) {
          for (const forbidden of [
            STAGING_FIREBASE_PROJECT_ID,
            STAGING_FIREBASE_PROJECT_NUMBER,
            STAGING_APP_TITLE,
            '/jogo-staging-',
            STAGING_PUBLIC_APP_URL,
          ]) {
            if (content.includes(forbidden)) {
              throw new Error(
                `[FirebaseIsolation] Fuga staging detectada en artefacto productivo (${label}): contiene "${forbidden}".`
              );
            }
          }
        }

        if (
          !emittedIndexHtml.includes('<title>Jogo -') ||
          !emittedIndexHtml.includes('/jogo-prod-192.png') ||
          emittedManifest.name !== 'Jogo' ||
          emittedManifest.short_name !== 'Jogo' ||
          !emittedSw.includes(PRODUCTION_FIREBASE_PROJECT_ID) ||
          !productionConfig ||
          !emittedSw.includes(productionConfig.appId) ||
          !emittedSw.includes(productionConfig.apiKey)
        ) {
          throw new Error(
            '[FirebaseIsolation] Validación positiva fallida: dist/ no contiene la identidad o Service Worker productivos esperados.'
          );
        }

        const emittedCodeFiles = collectCodeFiles(outDirAbsolute);
        const stagingAppIdHint = envVars.VITE_FIREBASE_APP_ID?.startsWith(`1:${STAGING_FIREBASE_PROJECT_NUMBER}:`)
          ? envVars.VITE_FIREBASE_APP_ID
          : null;
        const forbiddenInProdCode = [
          '/jogo-staging-',
          STAGING_PUBLIC_APP_URL,
          `${STAGING_FIREBASE_PROJECT_ID}.web.app`,
          `${STAGING_FIREBASE_PROJECT_ID}.firebaseapp.com`,
          `${STAGING_FIREBASE_PROJECT_ID}.firebasestorage.app`,
          ...(stagingAppIdHint ? [stagingAppIdHint] : []),
        ];
        let foundProdAppBundle = false;
        for (const filePath of emittedCodeFiles) {
          const content = fs.readFileSync(filePath, 'utf8');
          for (const forbidden of forbiddenInProdCode) {
            if (content.includes(forbidden)) {
              throw new Error(
                `[FirebaseIsolation] Fuga staging detectada en artefacto productivo (${path.relative(
                  process.cwd(),
                  filePath
                )}): contiene "${forbidden}".`
              );
            }
          }
          const isAppJsAsset =
            filePath.startsWith(path.join(outDirAbsolute, 'assets') + path.sep) &&
            /\.m?js$/i.test(filePath);
          if (
            isAppJsAsset &&
            content.includes(PRODUCTION_FIREBASE_PROJECT_ID) &&
            content.includes(PRODUCTION_FIRESTORE_DATABASE_ID) &&
            content.includes(productionConfig.appId) &&
            content.includes(productionConfig.apiKey)
          ) {
            foundProdAppBundle = true;
          }
        }
        if (!foundProdAppBundle) {
          throw new Error(
            '[FirebaseIsolation] Validación positiva fallida: el bundle principal de producción no contiene la configuración completa de crm-jogo-76af9.'
          );
        }
        return;
      }

      // Copiar íconos diferenciados exclusivos de Staging hacia dist-staging
      for (const iconFile of STAGING_ICON_FILES) {
        const sourceIconPath = path.join(STAGING_ASSETS_DIR, iconFile);
        if (!fs.existsSync(sourceIconPath)) {
          throw new Error(
            `[FirebaseIsolation] Falta el ícono PWA de staging requerido: ${path.relative(
              CONFIG_ROOT_DIR,
              sourceIconPath
            )}`
          );
        }
        fs.copyFileSync(sourceIconPath, path.join(outDirAbsolute, iconFile));
      }

      // Sobrescribir la copia de public/manifest.json con identidad visual exclusiva de Staging
      const manifestPath = path.join(outDirAbsolute, 'manifest.json');
      const stagingManifestJson = JSON.stringify(STAGING_MANIFEST, null, 2) + '\n';
      fs.writeFileSync(manifestPath, stagingManifestJson, 'utf8');

      // Sobrescribir la copia de public/firebase-messaging-sw.js con la configuración e ícono de staging
      const swPath = path.join(outDirAbsolute, 'firebase-messaging-sw.js');
      const swContent = buildFirebaseMessagingSwScript(resolved.firebaseConfig, stagingSwBranding);
      fs.writeFileSync(swPath, swContent, 'utf8');

      // Condición negativa: prohibido cualquier identificador o credencial productiva en archivos emitidos
      const forbiddenProdValues = Array.from(
        new Set(
          [
            PRODUCTION_FIREBASE_PROJECT_ID,
            PRODUCTION_FIRESTORE_DATABASE_ID,
            PRODUCTION_MESSAGING_SENDER_ID,
            productionConfig?.projectId,
            productionConfig?.firestoreDatabaseId,
            productionConfig?.apiKey,
            productionConfig?.appId,
            productionConfig?.authDomain,
            productionConfig?.storageBucket,
            productionConfig?.messagingSenderId,
            productionConfig?.oAuthClientId,
            productionConfig?.measurementId,
            productionConfig?.recaptchaSiteKey,
            PRODUCTION_PUBLIC_APP_URL,
            'jogo-complejos.vercel.app',
          ].filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        )
      );

      const emittedCodeFiles = collectCodeFiles(outDirAbsolute);
      let foundStagingAppBundle = false;

      for (const filePath of emittedCodeFiles) {
        const content = fs.readFileSync(filePath, 'utf8');
        for (const forbidden of forbiddenProdValues) {
          if (content.includes(forbidden)) {
            throw new Error(
              `[FirebaseIsolation] Fuga detectada en artefacto staging (${path.relative(
                process.cwd(),
                filePath
              )}): contiene configuración o credenciales productivas.`
            );
          }
        }

        const isAppJsAsset =
          filePath.startsWith(path.join(outDirAbsolute, 'assets') + path.sep) &&
          /\.m?js$/i.test(filePath);
        if (
          isAppJsAsset &&
          content.includes(STAGING_FIREBASE_PROJECT_ID) &&
          content.includes(resolved.firebaseConfig.appId) &&
          content.includes(resolved.firebaseConfig.apiKey) &&
          content.includes(resolved.firebaseConfig.authDomain) &&
          content.includes(resolved.firebaseConfig.messagingSenderId) &&
          content.includes(STAGING_FIRESTORE_DATABASE_ID)
        ) {
          foundStagingAppBundle = true;
        }
      }

      // Condición positiva: el bundle principal, SW, HTML y manifest deben corresponder exclusivamente a Staging
      if (
        !swContent.includes(STAGING_FIREBASE_PROJECT_ID) ||
        !swContent.includes(resolved.firebaseConfig.appId) ||
        !swContent.includes(resolved.firebaseConfig.apiKey) ||
        !swContent.includes(resolved.firebaseConfig.authDomain) ||
        !swContent.includes(resolved.firebaseConfig.messagingSenderId) ||
        !swContent.includes(STAGING_APP_TITLE) ||
        !swContent.includes('/jogo-staging-192.png')
      ) {
        throw new Error(
          '[FirebaseIsolation] Validación positiva fallida: firebase-messaging-sw.js no contiene la configuración o identidad visual staging esperada.'
        );
      }

      const emittedIndexHtml = fs.readFileSync(path.join(outDirAbsolute, 'index.html'), 'utf8');
      if (
        !emittedIndexHtml.includes(`<title>${STAGING_APP_TITLE}</title>`) ||
        !emittedIndexHtml.includes('/jogo-staging-192.png') ||
        !emittedIndexHtml.includes('/jogo-staging-apple-touch-icon.png') ||
        emittedIndexHtml.includes('/Logo-jogo-verde.jpg')
      ) {
        throw new Error(
          '[FirebaseIsolation] Validación positiva fallida: dist-staging/index.html no posee la identidad diferenciada de Staging.'
        );
      }

      const emittedManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
        name?: string;
        short_name?: string;
        background_color?: string;
        theme_color?: string;
        icons?: Array<{src: string; sizes?: string; purpose?: string}>;
      };
      if (
        emittedManifest.name !== STAGING_APP_TITLE ||
        emittedManifest.short_name !== STAGING_APP_SHORT_NAME ||
        emittedManifest.background_color !== STAGING_BACKGROUND_COLOR ||
        emittedManifest.theme_color !== STAGING_THEME_COLOR ||
        !Array.isArray(emittedManifest.icons) ||
        !emittedManifest.icons.some(
          (icon) =>
            icon.src === '/jogo-staging-splash-512-v1.png' &&
            icon.sizes === '512x512' &&
            icon.purpose === 'any'
        ) ||
        emittedManifest.icons.some((icon) => !fs.existsSync(path.join(outDirAbsolute, icon.src.replace(/^\//, ''))))
      ) {
        throw new Error(
          '[FirebaseIsolation] Validación positiva fallida: dist-staging/manifest.json no posee la identidad o íconos esperados para Staging.'
        );
      }

      if (!foundStagingAppBundle) {
        throw new Error(
          '[FirebaseIsolation] Validación positiva fallida: el bundle principal de staging no contiene la configuración completa de jogo-complejos-staging.'
        );
      }
    },
  };
}

export default defineConfig(({mode, command}) => {
  const effectiveEnvMode = command === 'serve' && mode !== 'production' ? 'staging' : mode;
  const env = loadEnv(effectiveEnvMode, CONFIG_ROOT_DIR, '');
  const hydratedStagingDefines: Record<string, string> = {};
  if (effectiveEnvMode === 'staging') {
    const stagingEnvPath = path.resolve(CONFIG_ROOT_DIR, '.env.staging');
    if (fs.existsSync(stagingEnvPath)) {
      const placeholderRe = /^(?:<.*>|)$|reemplazar|replace[_-]?me|placeholder|^tu_|^your[-_]|^xxx+$|changeme/i;
      for (const rawLine of fs.readFileSync(stagingEnvPath, 'utf8').split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const eqIdx = line.indexOf('=');
        if (eqIdx <= 0) continue;
        const key = line.slice(0, eqIdx).trim();
        const val = line.slice(eqIdx + 1).trim();
        if (!key.startsWith('VITE_') || !val || placeholderRe.test(val)) continue;
        const existing = (env[key] || '').trim();
        if (!existing || placeholderRe.test(existing)) {
          env[key] = val;
          hydratedStagingDefines[`import.meta.env.${key}`] = JSON.stringify(val);
        }
      }
    }
  }
  const prodConfigPath = path.resolve(CONFIG_ROOT_DIR, 'firebase-applet-config.json');
  const productionConfig = fs.existsSync(prodConfigPath)
    ? (JSON.parse(fs.readFileSync(prodConfigPath, 'utf8')) as ProductionAppletConfig)
    : null;

  const resolvedFirebase = resolveFirebaseEnvironment({
    mode,
    command,
    env,
    productionConfig,
  });

  if (command === 'build' && resolvedFirebase.environment === 'staging') {
    validatePublicAppUrlForEnvironment({
      environment: 'staging',
      publicAppUrl: env.VITE_PUBLIC_APP_URL,
      required: true,
    });
  } else if (resolvedFirebase.environment === 'staging') {
    validatePublicAppUrlForEnvironment({
      environment: 'staging',
      publicAppUrl: env.VITE_PUBLIC_APP_URL,
      required: false,
    });
  }

  const outDirName = resolvedFirebase.environment === 'staging' ? 'dist-staging' : 'dist';
  const outDirAbsolute = path.resolve(CONFIG_ROOT_DIR, outDirName);

  if (command === 'build' && resolvedFirebase.environment === 'staging') {
    fs.rmSync(outDirAbsolute, {recursive: true, force: true});
  }

  return {
    plugins: [
      react(),
      tailwindcss(),
      createFirebaseEnvironmentIsolationPlugin(resolvedFirebase, outDirAbsolute, productionConfig, env),
    ],
    build: {
      outDir: outDirName,
      emptyOutDir: true,
    },
    define: {
      'process.env.GEMINI_API_KEY': JSON.stringify(env.GEMINI_API_KEY),
      __JOGO_FIREBASE_BUILD_ENV__: JSON.stringify(resolvedFirebase.environment),
      ...hydratedStagingDefines,
    },
    resolve: {
      alias: {
        '@': path.resolve(CONFIG_ROOT_DIR, './src'),
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
    },
  };
});
