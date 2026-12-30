import { TRANSITION_TIMINGS_MS } from './onboardingTransition';

/**
 * Clave persistente por instalación/dispositivo para registrar el último día
 * calendario local en el que se presentó la bienvenida diaria completa.
 * No contiene información personal, credenciales ni identificadores de cuenta o complejo.
 */
export const DAILY_WELCOME_STORAGE_KEY = 'jogo_daily_welcome_seen_date_v1';

/**
 * Permanencia mínima perceptible de la imagen de carga (1.500 ms) EXCLUSIVA de la entrada diaria.
 * Se cuenta desde que la imagen está efectivamente cargada y visible (sin alterar los 6.000 ms del onboarding).
 */
export const DAILY_MIN_LOADING_VISIBLE_MS = 1500;

/**
 * Tiempos exactos reutilizados directamente desde onboardingTransition.ts (sin duplicar literales).
 */
export const DAILY_WELCOME_TIMINGS_MS = {
  curtainIn: TRANSITION_TIMINGS_MS.giftToWhite,
  whiteBeforeLogo: TRANSITION_TIMINGS_MS.whiteBeforeLogo,
  whiteToLogo: TRANSITION_TIMINGS_MS.whiteToLogo,
  logoHold: TRANSITION_TIMINGS_MS.logoHold,
  logoToWhite: TRANSITION_TIMINGS_MS.logoToWhite,
  whiteBeforeImage: TRANSITION_TIMINGS_MS.whiteBeforeImage,
  revealImage: TRANSITION_TIMINGS_MS.whiteToImage,
  imagePrepTimeout: TRANSITION_TIMINGS_MS.imagePrepTimeout,
  exitFade: TRANSITION_TIMINGS_MS.exitFade,
} as const;

export const DAILY_WELCOME_SEQUENCE_TOTAL_MS =
  DAILY_WELCOME_TIMINGS_MS.curtainIn +
  DAILY_WELCOME_TIMINGS_MS.whiteBeforeLogo +
  DAILY_WELCOME_TIMINGS_MS.whiteToLogo +
  DAILY_WELCOME_TIMINGS_MS.logoHold +
  DAILY_WELCOME_TIMINGS_MS.logoToWhite;

export type DailyEntryOverlayMode =
  | 'hidden'
  | 'welcome'
  | 'auth_bootstrap_white'
  | 'loading_image'
  | 'exiting';

export interface DailyEntryStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface DailyWelcomeStorageOptions {
  storage?: DailyEntryStorageLike | null;
  now?: Date;
}

function resolveDefaultStorage(): DailyEntryStorageLike | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage || null;
  } catch {
    return null;
  }
}

/**
 * Devuelve la fecha calendario local del dispositivo en formato YYYY-MM-DD.
 * No utiliza UTC ni timestamps remotos de Firebase.
 */
export function getLocalCalendarDateKey(now: Date = new Date()): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function readDailyWelcomeSeenDate(
  options?: DailyWelcomeStorageOptions
): string | null {
  const storage = options?.storage === undefined ? resolveDefaultStorage() : options.storage;
  if (!storage) return null;
  try {
    const raw = storage.getItem(DAILY_WELCOME_STORAGE_KEY);
    if (!raw || typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    return /^\d{4}-\d{2}-\d{2}$/.test(trimmed) ? trimmed : null;
  } catch {
    return null;
  }
}

/**
 * Indica si existe indicio local de una sesión activa previa (`activeComplexId` persistido
 * por FirebaseContext y eliminado al cerrar sesión). Se usa exclusivamente para evitar mostrar
 * una pantalla blanca vacía durante la recuperación de sesión del mismo día.
 */
export function hasPersistedSessionHint(
  storageOverride?: DailyEntryStorageLike | null
): boolean {
  const storage = storageOverride === undefined ? resolveDefaultStorage() : storageOverride;
  if (!storage) return false;
  try {
    const value = storage.getItem('activeComplexId');
    return typeof value === 'string' && value.trim().length > 0;
  } catch {
    return false;
  }
}

/**
 * Indica si corresponde presentar la bienvenida diaria en la apertura actual.
 * Solo devuelve true si no existe registro local coincidente con la fecha local de hoy.
 */
export function shouldShowDailyWelcome(
  options?: DailyWelcomeStorageOptions
): boolean {
  const todayKey = getLocalCalendarDateKey(options?.now);
  const seenKey = readDailyWelcomeSeenDate(options);
  return seenKey !== todayKey;
}

/**
 * Persiste que la bienvenida diaria ya fue presentada en el día calendario local actual.
 * No debe invocarse al cerrar sesión ni al cambiar de cuenta.
 */
export function markDailyWelcomeSeen(
  options?: DailyWelcomeStorageOptions
): string {
  const todayKey = getLocalCalendarDateKey(options?.now);
  const storage = options?.storage === undefined ? resolveDefaultStorage() : options.storage;
  if (!storage) return todayKey;
  try {
    storage.setItem(DAILY_WELCOME_STORAGE_KEY, todayKey);
  } catch {
    // Entornos sin almacenamiento disponible (p. ej. navegación privada restringida)
  }
  return todayKey;
}

/**
 * Regla pura para decidir qué capa visual de entrada debe mostrarse.
 * - Mientras `bypass` sea true (p. ej. enlaces de acción, onboarding de registro o invite), no interfiere.
 * - Mientras la bienvenida diaria esté activa, siempre tiene prioridad sobre cualquier estado de datos.
 * - Si el usuario ya está autenticado (o existe sesión previa persistida durante recuperación),
 *   muestra la imagen de carga en lugar de una pantalla blanca vacía.
 */
export function resolveDailyEntryOverlayMode(params: {
  bypass: boolean;
  welcomePending: boolean;
  isAuthenticated: boolean;
  isLoadingData: boolean;
  isExiting: boolean;
  hasSessionHint?: boolean;
}): DailyEntryOverlayMode {
  if (params.bypass) return 'hidden';
  if (params.welcomePending) return 'welcome';
  if (params.isAuthenticated && params.isLoadingData) return 'loading_image';
  if (params.isExiting) return 'exiting';
  if (!params.isAuthenticated && params.isLoadingData) {
    return params.hasSessionHint ? 'loading_image' : 'auth_bootstrap_white';
  }
  return 'hidden';
}
