import { initializeApp, getApps, getApp } from 'firebase/app';
import { getAuth, GoogleAuthProvider, signInWithPopup, signOut } from 'firebase/auth';
import {
  getFirestore,
  doc,
  getDocFromServer,
} from 'firebase/firestore';
import productionAppletConfig from '../../firebase-applet-config.json';
import {
  resolveFirebaseEnvironment,
  type ProductionAppletConfig,
  type ResolvedFirebaseEnvironment,
} from './firebaseEnvironment';

const PRODUCTION_FCM_VAPID_KEY =
  'BE3J8LZglBVz5jSV3i-SvzARqRfUP2P9VEOMGR4gBBa_UhEJpu4SXCETPZ9ptmm007ZGXpWowrhN1TJpi3rBMiw';

declare const __JOGO_FIREBASE_BUILD_ENV__: 'staging' | 'production' | undefined;

// Referencias estáticas directas a import.meta.env (con guardia segura para Node fuera de Vite)
const hasMetaEnv =
  typeof import.meta !== 'undefined' &&
  typeof (import.meta as any).env === 'object' &&
  (import.meta as any).env !== null;

const staticMode: string | undefined = hasMetaEnv
  ? (import.meta as any).env.MODE
  : undefined;
const staticAppEnv: string | undefined = hasMetaEnv
  ? (import.meta as any).env.VITE_APP_ENV
  : undefined;
const staticApiKey: string | undefined = hasMetaEnv
  ? (import.meta as any).env.VITE_FIREBASE_API_KEY
  : undefined;
const staticAuthDomain: string | undefined = hasMetaEnv
  ? (import.meta as any).env.VITE_FIREBASE_AUTH_DOMAIN
  : undefined;
const staticProjectId: string | undefined = hasMetaEnv
  ? (import.meta as any).env.VITE_FIREBASE_PROJECT_ID
  : undefined;
const staticStorageBucket: string | undefined = hasMetaEnv
  ? (import.meta as any).env.VITE_FIREBASE_STORAGE_BUCKET
  : undefined;
const staticMessagingSenderId: string | undefined = hasMetaEnv
  ? (import.meta as any).env.VITE_FIREBASE_MESSAGING_SENDER_ID
  : undefined;
const staticAppId: string | undefined = hasMetaEnv
  ? (import.meta as any).env.VITE_FIREBASE_APP_ID
  : undefined;
const staticDatabaseId: string | undefined = hasMetaEnv
  ? (import.meta as any).env.VITE_FIREBASE_DATABASE_ID
  : undefined;
const staticVapidKey: string | undefined = hasMetaEnv
  ? (import.meta as any).env.VITE_FIREBASE_VAPID_KEY
  : undefined;

function isStagingPlaceholder(value: string): boolean {
  const clean = value.trim();
  if (!clean) return true;
  return [
    /^<.*>$/,
    /reemplazar/i,
    /replace[_-]?me/i,
    /placeholder/i,
    /^tu_/i,
    /^your[-_]/i,
    /^xxx+$/i,
    /changeme/i,
  ].some((pattern) => pattern.test(clean));
}

function resolveStagingFirebaseConfig(): ResolvedFirebaseEnvironment {
  const normalizedAppEnv = typeof staticAppEnv === 'string' ? staticAppEnv.trim().toLowerCase() : '';
  if (normalizedAppEnv && normalizedAppEnv !== 'staging') {
    throw new Error(
      `[FirebaseEnv] Contradicción de entorno: mode="staging" pero VITE_APP_ENV="${normalizedAppEnv}".`
    );
  }

  const requiredEntries: Array<[string, string]> = [
    ['VITE_FIREBASE_API_KEY', typeof staticApiKey === 'string' ? staticApiKey.trim() : ''],
    ['VITE_FIREBASE_AUTH_DOMAIN', typeof staticAuthDomain === 'string' ? staticAuthDomain.trim() : ''],
    ['VITE_FIREBASE_PROJECT_ID', typeof staticProjectId === 'string' ? staticProjectId.trim() : ''],
    ['VITE_FIREBASE_STORAGE_BUCKET', typeof staticStorageBucket === 'string' ? staticStorageBucket.trim() : ''],
    ['VITE_FIREBASE_MESSAGING_SENDER_ID', typeof staticMessagingSenderId === 'string' ? staticMessagingSenderId.trim() : ''],
    ['VITE_FIREBASE_APP_ID', typeof staticAppId === 'string' ? staticAppId.trim() : ''],
    ['VITE_FIREBASE_DATABASE_ID', typeof staticDatabaseId === 'string' ? staticDatabaseId.trim() : ''],
  ];

  const missingKeys = requiredEntries
    .filter(([, val]) => isStagingPlaceholder(val))
    .map(([key]) => key);

  if (missingKeys.length > 0) {
    throw new Error(
      `[FirebaseEnv] Configuración incompleta de staging. Faltan o tienen placeholders las variables obligatorias: ${missingKeys.join(', ')}.`
    );
  }

  const [
    [, apiKey],
    [, authDomain],
    [, projectId],
    [, storageBucket],
    [, messagingSenderId],
    [, appId],
    [, firestoreDatabaseId],
  ] = requiredEntries;

  if (projectId !== 'jogo-complejos-staging') {
    throw new Error(
      `[FirebaseEnv] Project ID inválido para staging ("${projectId}"). Se requiere exactamente "jogo-complejos-staging".`
    );
  }

  if (firestoreDatabaseId !== '(default)') {
    throw new Error(
      `[FirebaseEnv] Database ID inválido para staging ("${firestoreDatabaseId}"). Se requiere exactamente "(default)".`
    );
  }

  if (
    !authDomain.includes('jogo-complejos-staging') ||
    !storageBucket.includes('jogo-complejos-staging') ||
    messagingSenderId !== '143294753141' ||
    !appId.startsWith('1:143294753141:')
  ) {
    throw new Error(
      '[FirebaseEnv] Protección contra conexión cruzada: la configuración staging debe pertenecer exclusivamente al proyecto "jogo-complejos-staging" (143294753141).'
    );
  }

  const vapidKey = typeof staticVapidKey === 'string' ? staticVapidKey.trim() : '';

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
    },
    ...(vapidKey ? { vapidKey } : {}),
  };
}

const staticIsDev: boolean = hasMetaEnv ? Boolean((import.meta as any).env.DEV) : false;
const buildEnv: string | undefined =
  typeof __JOGO_FIREBASE_BUILD_ENV__ !== 'undefined' ? __JOGO_FIREBASE_BUILD_ENV__ : undefined;

const isNodeTestRunner: boolean =
  !hasMetaEnv &&
  buildEnv === undefined &&
  typeof window === 'undefined' &&
  typeof process !== 'undefined' &&
  (Boolean(process.env?.NODE_TEST_CONTEXT) ||
    (Array.isArray(process.execArgv) && process.execArgv.includes('--test')));

if (
  staticIsDev &&
  (buildEnv === 'production' || staticMode === 'production' || staticAppEnv === 'production')
) {
  throw new Error(
    '[FirebaseEnv] Bloqueado en cliente: el entorno de desarrollo / Preview no puede conectarse a Producción; requiere Staging obligatorio ("jogo-complejos-staging").'
  );
}

const isStagingBuild: boolean =
  buildEnv !== undefined
    ? buildEnv === 'staging'
    : staticMode !== 'production' || staticAppEnv === 'staging';

const resolvedFirebase: ResolvedFirebaseEnvironment = isNodeTestRunner
  ? {
      environment: 'staging',
      projectId: 'jogo-complejos-staging',
      firestoreDatabaseId: '(default)',
      firebaseConfig: {
        apiKey: 'node-test-only-inert-staging-key',
        authDomain: 'jogo-complejos-staging.firebaseapp.com',
        projectId: 'jogo-complejos-staging',
        storageBucket: 'jogo-complejos-staging.firebasestorage.app',
        messagingSenderId: '143294753141',
        appId: '1:143294753141:web:nodetestinertstub001',
      },
    }
  : isStagingBuild
    ? resolveStagingFirebaseConfig()
    : resolveFirebaseEnvironment({
        mode: typeof staticMode === 'string' ? staticMode : undefined,
        command: staticIsDev ? 'serve' : 'build',
        env: {
          MODE: staticMode,
          VITE_APP_ENV: staticAppEnv,
          VITE_FIREBASE_API_KEY: staticApiKey,
          VITE_FIREBASE_AUTH_DOMAIN: staticAuthDomain,
          VITE_FIREBASE_PROJECT_ID: staticProjectId,
          VITE_FIREBASE_STORAGE_BUCKET: staticStorageBucket,
          VITE_FIREBASE_MESSAGING_SENDER_ID: staticMessagingSenderId,
          VITE_FIREBASE_APP_ID: staticAppId,
          VITE_FIREBASE_DATABASE_ID: staticDatabaseId,
          VITE_FIREBASE_VAPID_KEY: staticVapidKey,
        },
        productionConfig: productionAppletConfig as ProductionAppletConfig | null,
      });

export const FIREBASE_ENVIRONMENT = resolvedFirebase.environment;
export const FIREBASE_PROJECT_ID = resolvedFirebase.projectId;
// Explicitly target the environment-specific Firestore database instance
export const FIRESTORE_DATABASE_ID = resolvedFirebase.firestoreDatabaseId;
export const FIREBASE_VAPID_KEY = isStagingBuild
  ? resolvedFirebase.vapidKey || ''
  : PRODUCTION_FCM_VAPID_KEY;

export const app =
  getApps().length > 0 ? getApp() : initializeApp(resolvedFirebase.firebaseConfig);

if (app.options.projectId !== FIREBASE_PROJECT_ID) {
  throw new Error(
    `[Firebase] Protección contra conexión cruzada: app inicializada con projectId="${app.options.projectId}" distinto de "${FIREBASE_PROJECT_ID}" (${FIREBASE_ENVIRONMENT}).`
  );
}

export const db = getFirestore(app, FIRESTORE_DATABASE_ID); /* CRITICAL: The app will break without this line */
export const auth = getAuth(app);
export const googleProvider = new GoogleAuthProvider();
// Force account selection so users with multiple Google accounts can choose which one to sign in with
googleProvider.setCustomParameters({
  prompt: 'select_account'
});

let connectionTestPromise: Promise<void> | null = null;

export async function testConnection() {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return;
  }
  if (connectionTestPromise) return connectionTestPromise;

  connectionTestPromise = (async () => {
    try {
      await getDocFromServer(doc(db, 'test', 'connection'));
      console.log(
        `Connected to Firestore (${FIREBASE_ENVIRONMENT}) project:`,
        FIREBASE_PROJECT_ID,
        'database:',
        FIRESTORE_DATABASE_ID
      );
    } catch (error) {
      if (error instanceof Error && error.message.includes('the client is offline')) {
        console.warn(
          `Firestore backend unreachable (offline mode, ${FIREBASE_ENVIRONMENT}). Retrying automatically when network stabilizes. Database:`,
          FIRESTORE_DATABASE_ID
        );
      }
    } finally {
      connectionTestPromise = null;
    }
  })();

  return connectionTestPromise;
}

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(error: unknown, operationType: OperationType, path: string | null): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo: auth.currentUser?.providerData?.map(provider => ({
        providerId: provider.providerId,
        email: provider.email,
      })) || []
    },
    operationType,
    path
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export { signInWithPopup, signOut };
