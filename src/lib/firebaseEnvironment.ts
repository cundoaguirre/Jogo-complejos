import {
  isAiStudioOrLocalHostname,
  isAllowedPublicHostnameForEnvironment,
  isStagingHostingHostname,
  normalizeOriginUrl,
} from './publicOrigin';

export {
  isAiStudioOrLocalHostname,
  isAllowedPublicHostnameForEnvironment,
  isStagingHostingHostname,
  normalizeOriginUrl,
};

export const PRODUCTION_FIREBASE_PROJECT_ID = 'crm-jogo-76af9' as const;
export const PRODUCTION_FIRESTORE_DATABASE_ID =
  'ai-studio-apidegestindecli-29cae824-e5de-47b3-b428-1f598e3f8424' as const;
export const PRODUCTION_MESSAGING_SENDER_ID = '942487451950' as const;

export const STAGING_FIREBASE_PROJECT_ID = 'jogo-complejos-staging' as const;
export const STAGING_FIREBASE_PROJECT_NUMBER = '143294753141' as const;
export const STAGING_FIRESTORE_DATABASE_ID = '(default)' as const;

export const STAGING_PUBLIC_APP_URL = 'https://jogo-complejos-staging.web.app' as const;
export const PRODUCTION_PUBLIC_APP_URL = 'https://jogo-complejos.vercel.app' as const;

export const REQUIRED_STAGING_FIREBASE_ENV_KEYS = [
  'VITE_FIREBASE_API_KEY',
  'VITE_FIREBASE_AUTH_DOMAIN',
  'VITE_FIREBASE_PROJECT_ID',
  'VITE_FIREBASE_STORAGE_BUCKET',
  'VITE_FIREBASE_MESSAGING_SENDER_ID',
  'VITE_FIREBASE_APP_ID',
  'VITE_FIREBASE_DATABASE_ID',
] as const;

export type FirebaseAppEnvironment = 'production' | 'staging';

export interface FirebaseWebConfig {
  apiKey: string;
  authDomain: string;
  projectId: string;
  storageBucket: string;
  messagingSenderId: string;
  appId: string;
  measurementId?: string;
}

export interface ProductionAppletConfig extends FirebaseWebConfig {
  firestoreDatabaseId?: string;
  oAuthClientId?: string;
  recaptchaSiteKey?: string;
}

export interface ResolvedFirebaseEnvironment {
  environment: FirebaseAppEnvironment;
  projectId: string;
  firestoreDatabaseId: string;
  firebaseConfig: FirebaseWebConfig;
  vapidKey?: string;
}

export interface ResolveFirebaseEnvironmentInput {
  mode?: string;
  command?: string;
  env?: Record<string, string | boolean | undefined>;
  productionConfig?: ProductionAppletConfig | null;
}

const PLACEHOLDER_PATTERNS = [
  /^<.*>$/,
  /reemplazar/i,
  /replace[_-]?me/i,
  /placeholder/i,
  /^tu_/i,
  /^your[-_]/i,
  /^xxx+$/i,
  /changeme/i,
];

function readTrimmedEnv(
  env: Record<string, string | boolean | undefined> | undefined,
  key: string
): string {
  const raw = env?.[key];
  if (typeof raw !== 'string') return '';
  return raw.trim();
}

function isPlaceholderValue(value: string): boolean {
  const clean = value.trim();
  if (!clean) return true;
  return PLACEHOLDER_PATTERNS.some((pattern) => pattern.test(clean));
}

export function isProductionHostingHostname(hostname?: string): boolean {
  const host = (hostname || '').toLowerCase().trim();
  if (!host) return false;
  return (
    host === 'jogo-complejos.vercel.app' ||
    host.endsWith('.vercel.app') ||
    host === `${PRODUCTION_FIREBASE_PROJECT_ID}.web.app` ||
    host === `${PRODUCTION_FIREBASE_PROJECT_ID}.firebaseapp.com` ||
    host.includes(PRODUCTION_FIREBASE_PROJECT_ID)
  );
}

function validateProductionPublicAppUrl(publicAppUrl?: string | null): string | null {
  const raw = typeof publicAppUrl === 'string' ? publicAppUrl.trim() : '';
  if (!raw || isPlaceholderValue(raw)) {
    return null;
  }

  const normalized = normalizeOriginUrl(raw);
  if (!normalized) {
    throw new Error(`[PublicUrl] VITE_PUBLIC_APP_URL inválida para production ("${raw}").`);
  }

  const hostname = new URL(normalized).hostname;
  if (isAiStudioOrLocalHostname(hostname)) {
    throw new Error(
      `[PublicUrl] VITE_PUBLIC_APP_URL no puede apuntar a localhost ni AI Studio Preview ("${normalized}").`
    );
  }

  if (isStagingHostingHostname(hostname)) {
    throw new Error(
      `[PublicUrl] Protección contra conexión cruzada: Producción no puede usar una URL pública de Staging ("${normalized}").`
    );
  }

  return normalized;
}

export function validatePublicAppUrlForEnvironment(input: {
  environment: FirebaseAppEnvironment;
  publicAppUrl?: string | null;
  required?: boolean;
}): string | null {
  if (input.environment === 'production' && !input.required) {
    return validateProductionPublicAppUrl(input.publicAppUrl);
  }

  const raw = typeof input.publicAppUrl === 'string' ? input.publicAppUrl.trim() : '';
  if (!raw || isPlaceholderValue(raw)) {
    if (input.required) {
      const hint =
        input.environment === 'staging'
          ? STAGING_PUBLIC_APP_URL
          : PRODUCTION_PUBLIC_APP_URL;
      throw new Error(
        `[PublicUrl] Falta VITE_PUBLIC_APP_URL obligatoria para ${input.environment} (ejemplo: ${hint}).`
      );
    }
    return null;
  }

  const normalized = normalizeOriginUrl(raw);
  if (!normalized) {
    throw new Error(
      `[PublicUrl] VITE_PUBLIC_APP_URL inválida para ${input.environment} ("${raw}").`
    );
  }

  const hostname = new URL(normalized).hostname;
  if (isAiStudioOrLocalHostname(hostname)) {
    throw new Error(
      `[PublicUrl] VITE_PUBLIC_APP_URL no puede apuntar a localhost ni AI Studio Preview ("${normalized}").`
    );
  }

  if (input.environment === 'staging') {
    if (isProductionHostingHostname(hostname)) {
      throw new Error(
        `[PublicUrl] Protección contra conexión cruzada: Staging no puede usar una URL pública de Producción/Vercel ("${normalized}").`
      );
    }
    if (!isStagingHostingHostname(hostname)) {
      throw new Error(
        `[PublicUrl] URL pública inválida para Staging ("${normalized}"). Se requiere el dominio de "${STAGING_FIREBASE_PROJECT_ID}" (ej: ${STAGING_PUBLIC_APP_URL}).`
      );
    }
  } else if (isStagingHostingHostname(hostname)) {
    throw new Error(
      `[PublicUrl] Protección contra conexión cruzada: Producción no puede usar una URL pública de Staging ("${normalized}").`
    );
  }

  return normalized;
}

export function resolveTargetFirebaseEnvironment(
  mode?: string,
  env?: Record<string, string | boolean | undefined>,
  command?: string
): FirebaseAppEnvironment {
  const normalizedMode = String(mode || '').trim().toLowerCase();
  const normalizedCommand = String(command || '').trim().toLowerCase();
  const explicitAppEnv = readTrimmedEnv(env, 'VITE_APP_ENV').toLowerCase();
  const envProjectId = readTrimmedEnv(env, 'VITE_FIREBASE_PROJECT_ID');

  if (normalizedCommand === 'serve') {
    if (normalizedMode === 'production' || explicitAppEnv === 'production') {
      throw new Error(
        '[FirebaseEnv] Bloqueado: el servidor de desarrollo / Preview (command="serve") no puede conectarse a Producción; debe usar Staging ("jogo-complejos-staging").'
      );
    }
    if (explicitAppEnv && explicitAppEnv !== 'staging') {
      throw new Error(
        `[FirebaseEnv] Contradicción de entorno en Preview/desarrollo: VITE_APP_ENV="${explicitAppEnv}" no es válido; se requiere "staging".`
      );
    }
    return 'staging';
  }

  if (normalizedMode === 'staging') {
    if (explicitAppEnv && explicitAppEnv !== 'staging') {
      throw new Error(
        `[FirebaseEnv] Contradicción de entorno: mode="staging" pero VITE_APP_ENV="${explicitAppEnv}".`
      );
    }
    return 'staging';
  }

  if (explicitAppEnv === 'staging') {
    if (normalizedMode === 'production') {
      throw new Error(
        '[FirebaseEnv] Contradicción de entorno: no se permite VITE_APP_ENV="staging" durante compilación de producción.'
      );
    }
    return 'staging';
  }

  if (normalizedMode === 'production') {
    if (explicitAppEnv && explicitAppEnv !== 'production') {
      throw new Error(
        `[FirebaseEnv] Contradicción de entorno: mode="production" pero VITE_APP_ENV="${explicitAppEnv}".`
      );
    }
    const envDatabaseId = readTrimmedEnv(env, 'VITE_FIREBASE_DATABASE_ID');
    const envAuthDomain = readTrimmedEnv(env, 'VITE_FIREBASE_AUTH_DOMAIN');
    const envStorageBucket = readTrimmedEnv(env, 'VITE_FIREBASE_STORAGE_BUCKET');
    const envSenderId = readTrimmedEnv(env, 'VITE_FIREBASE_MESSAGING_SENDER_ID');
    const envAppId = readTrimmedEnv(env, 'VITE_FIREBASE_APP_ID');
    if (
      envProjectId === STAGING_FIREBASE_PROJECT_ID ||
      envDatabaseId === STAGING_FIRESTORE_DATABASE_ID ||
      envSenderId === STAGING_FIREBASE_PROJECT_NUMBER ||
      envAuthDomain.includes(STAGING_FIREBASE_PROJECT_ID) ||
      envStorageBucket.includes(STAGING_FIREBASE_PROJECT_ID) ||
      envAppId.startsWith(`1:${STAGING_FIREBASE_PROJECT_NUMBER}:`)
    ) {
      throw new Error(
        '[FirebaseEnv] Contradicción de entorno: parámetros de staging detectados durante compilación de producción.'
      );
    }
    return 'production';
  }

  if (explicitAppEnv === 'production') {
    throw new Error(
      '[FirebaseEnv] Bloqueado: Producción solo puede activarse explícitamente en compilación (mode="production"); desarrollo y Preview requieren Staging obligatorio.'
    );
  }

  // Fail-closed: cualquier modo de desarrollo o ambiguo (ej. "development" o vacío) resuelve a Staging, nunca a Producción.
  return 'staging';
}

export function resolveFirebaseEnvironment(
  input: ResolveFirebaseEnvironmentInput
): ResolvedFirebaseEnvironment {
  const targetEnv = resolveTargetFirebaseEnvironment(input.mode, input.env, input.command);

  if (targetEnv === 'staging') {
    const missingOrPlaceholderKeys: string[] = [];
    for (const key of REQUIRED_STAGING_FIREBASE_ENV_KEYS) {
      const value = readTrimmedEnv(input.env, key);
      if (!value || isPlaceholderValue(value)) {
        missingOrPlaceholderKeys.push(key);
      }
    }

    if (missingOrPlaceholderKeys.length > 0) {
      throw new Error(
        `[FirebaseEnv] Configuración incompleta de staging. Faltan o tienen placeholders las variables obligatorias: ${missingOrPlaceholderKeys.join(', ')}. Configuralas en .env.staging o en las variables de entorno del Preview (ver .env.staging.example).`
      );
    }

    const apiKey = readTrimmedEnv(input.env, 'VITE_FIREBASE_API_KEY');
    const authDomain = readTrimmedEnv(input.env, 'VITE_FIREBASE_AUTH_DOMAIN');
    const projectId = readTrimmedEnv(input.env, 'VITE_FIREBASE_PROJECT_ID');
    const storageBucket = readTrimmedEnv(input.env, 'VITE_FIREBASE_STORAGE_BUCKET');
    const messagingSenderId = readTrimmedEnv(input.env, 'VITE_FIREBASE_MESSAGING_SENDER_ID');
    const appId = readTrimmedEnv(input.env, 'VITE_FIREBASE_APP_ID');
    const firestoreDatabaseId = readTrimmedEnv(input.env, 'VITE_FIREBASE_DATABASE_ID');
    const measurementId = readTrimmedEnv(input.env, 'VITE_FIREBASE_MEASUREMENT_ID');
    const vapidKey = readTrimmedEnv(input.env, 'VITE_FIREBASE_VAPID_KEY');

    if (projectId === PRODUCTION_FIREBASE_PROJECT_ID) {
      throw new Error(
        `[FirebaseEnv] Protección contra conexión cruzada: staging no puede apuntar al proyecto productivo "${PRODUCTION_FIREBASE_PROJECT_ID}".`
      );
    }

    if (projectId !== STAGING_FIREBASE_PROJECT_ID) {
      throw new Error(
        `[FirebaseEnv] Project ID inválido para staging ("${projectId}"). Se requiere exactamente "${STAGING_FIREBASE_PROJECT_ID}".`
      );
    }

    if (firestoreDatabaseId !== STAGING_FIRESTORE_DATABASE_ID) {
      throw new Error(
        `[FirebaseEnv] Database ID inválido para staging ("${firestoreDatabaseId}"). Se requiere exactamente "${STAGING_FIRESTORE_DATABASE_ID}".`
      );
    }

    if (
      authDomain.includes(PRODUCTION_FIREBASE_PROJECT_ID) ||
      storageBucket.includes(PRODUCTION_FIREBASE_PROJECT_ID) ||
      messagingSenderId === PRODUCTION_MESSAGING_SENDER_ID ||
      appId.startsWith(`1:${PRODUCTION_MESSAGING_SENDER_ID}:`)
    ) {
      throw new Error(
        `[FirebaseEnv] Protección contra conexión cruzada: se detectaron parámetros vinculados al proyecto productivo "${PRODUCTION_FIREBASE_PROJECT_ID}" dentro de la configuración staging.`
      );
    }

    return {
      environment: 'staging',
      projectId,
      firestoreDatabaseId,
      firebaseConfig: {
        apiKey,
        authDomain,
        projectId,
        storageBucket,
        messagingSenderId,
        appId,
        ...(measurementId ? { measurementId } : {}),
      },
      ...(vapidKey ? { vapidKey } : {}),
    };
  }

  const prod = input.productionConfig;
  if (!prod) {
    throw new Error(
      '[FirebaseEnv] Configuración productiva ausente: se requiere firebase-applet-config.json para producción.'
    );
  }

  const prodProjectId = String(prod.projectId || '').trim();
  const prodDbId = String(prod.firestoreDatabaseId || '').trim();

  if (prodProjectId !== PRODUCTION_FIREBASE_PROJECT_ID) {
    throw new Error(
      `[FirebaseEnv] Configuración productiva inválida: projectId="${prodProjectId}" no coincide con "${PRODUCTION_FIREBASE_PROJECT_ID}".`
    );
  }

  if (prodDbId !== PRODUCTION_FIRESTORE_DATABASE_ID) {
    throw new Error(
      `[FirebaseEnv] Configuración productiva inválida: firestoreDatabaseId="${prodDbId}" no coincide con "${PRODUCTION_FIRESTORE_DATABASE_ID}".`
    );
  }

  validateProductionPublicAppUrl(readTrimmedEnv(input.env, 'VITE_PUBLIC_APP_URL'));

  return {
    environment: 'production',
    projectId: prodProjectId,
    firestoreDatabaseId: prodDbId,
    firebaseConfig: {
      apiKey: prod.apiKey,
      authDomain: prod.authDomain,
      projectId: prodProjectId,
      storageBucket: prod.storageBucket,
      messagingSenderId: prod.messagingSenderId,
      appId: prod.appId,
      ...(prod.measurementId ? { measurementId: prod.measurementId } : {}),
    },
  };
}

export interface FirebaseMessagingSwBrandingOptions {
  defaultTitle?: string;
  iconPath?: string;
  badgePath?: string;
}

export function buildFirebaseMessagingSwScript(
  config: FirebaseWebConfig,
  branding: FirebaseMessagingSwBrandingOptions = {}
): string {
  const safeConfig = {
    apiKey: config.apiKey,
    authDomain: config.authDomain,
    projectId: config.projectId,
    storageBucket: config.storageBucket,
    messagingSenderId: config.messagingSenderId,
    appId: config.appId,
  };
  const defaultTitle = branding.defaultTitle || 'Jogo';
  const iconPath = branding.iconPath || '/Logo-jogo-verde.jpg';
  const badgePath = branding.badgePath || '/Logo-jogo-verde.jpg';

  return `importScripts('https://www.gstatic.com/firebasejs/10.8.0/firebase-app-compat.js');
importScripts('https://www.gstatic.com/firebasejs/10.8.0/firebase-messaging-compat.js');

firebase.initializeApp(${JSON.stringify(safeConfig, null, 2)});

const messaging = firebase.messaging();

messaging.onBackgroundMessage((payload) => {
  if (payload.notification) {
    return;
  }

  const notificationTitle = payload.data?.title || ${JSON.stringify(defaultTitle)};
  const notificationOptions = {
    body: payload.data?.body || 'Nueva actualización en tu complejo',
    icon: ${JSON.stringify(iconPath)},
    badge: ${JSON.stringify(badgePath)},
    data: payload.data || {}
  };

  self.registration.showNotification(notificationTitle, notificationOptions);
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();

  const targetUrl = event.notification?.data?.url ||
                    event.notification?.data?.link ||
                    event.notification?.data?.click_action ||
                    event.notification?.data?.fcmOptions?.link ||
                    '/';

  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windowClients) => {
      for (let client of windowClients) {
        if ('focus' in client) {
          if (client.url && targetUrl !== '/' && !client.url.includes(targetUrl) && 'navigate' in client) {
            client.navigate(targetUrl);
          }
          return client.focus();
        }
      }
      if (clients.openWindow) {
        return clients.openWindow(targetUrl);
      }
    })
  );
});
`;
}
