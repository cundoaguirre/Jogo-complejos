/**
 * Constantes de temporización y utilidades puras para la transición final
 * del onboarding de Jogo (pantalla de regalo -> blanco -> logo -> blanco -> imagen estática -> dashboard).
 *
 * Todos los tiempos de etapa están expresados en segundos y convertidos explícitamente a milisegundos.
 */

export const ONBOARDING_LOADING_IMAGE_SRC = '/assets/aistudio/1000434785.jpg';

export const ONBOARDING_LOGO_GREEN_SRC = '/assets/aistudio/Photoroom-20260208_161338_e1bc74ca.png';
export const ONBOARDING_LOGO_GREEN_FALLBACK_SRC = '/Logo-jogo-blanco.jpg';
export const ONBOARDING_LOGO_WHITE_SRC = '/assets/jogo-logo-white.png';
export const ONBOARDING_LOGO_WHITE_FALLBACK_SRC = '/logo-white.png';
export const STAGING_ENTRY_LOGO_SRC = '/assets/aistudio/1798604196591_5fde1a77.jpg';
export const INTRO_BACKGROUND_IMAGE_SRC =
  '/assets/aistudio/e94f9191adb49f03cefcb043b9c5aa3a_0b8084e3.jpg';

/**
 * Tiempos aprobados exclusivamente para el sistema unificado negro de Staging.
 * No alteran TRANSITION_TIMINGS_MS ni los contratos de Producción.
 */
export const STAGING_ENTRY_TIMINGS_MS = {
  logoHold: 3000,
  logoFadeOut: 300,
  blackPause: 250,
  screenFadeIn: 300,
  screenFadeOut: 300,
  minLoadingVisible: 5000,
  imagePrepTimeout: 4000,
  logoPrepFallbackTimeout: 1500,
} as const;

/**
 * Conserva el comportamiento compacto observado al reiniciar/recargar la app en Staging (~2–3 s)
 * sin imponerle la secuencia completa de apertura en frío (3 s logo + 5 s carga).
 */
export const STAGING_RELOAD_TIMINGS_MS = {
  logoHold: 600,
  logoFadeOut: 300,
  blackPause: 200,
  screenFadeIn: 300,
  screenFadeOut: 300,
  minLoadingVisible: 1500,
  imagePrepTimeout: 4000,
  logoPrepFallbackTimeout: 1000,
} as const;

/**
 * Identidad visual y tiempos independientes de Producción.
 * Conservan los mismos valores que Staging sin mantener referencia compartida ni acoplamiento.
 */
export const PROD_ENTRY_LOGO_SRC = '/assets/aistudio/1798672253604_c12a3399.jpg';
export const PROD_ENTRY_BG_COLOR = '#019F38';
export const PROD_ENTRY_TIMINGS_MS = {
  logoHold: 3000,
  logoFadeOut: 300,
  blackPause: 250,
  screenFadeIn: 300,
  screenFadeOut: 300,
  minLoadingVisible: 5000,
  imagePrepTimeout: 4000,
  logoPrepFallbackTimeout: 1500,
} as const;
export const PROD_RELOAD_TIMINGS_MS = {
  logoHold: 600,
  logoFadeOut: 300,
  blackPause: 200,
  screenFadeIn: 300,
  screenFadeOut: 300,
  minLoadingVisible: 1500,
  imagePrepTimeout: 4000,
  logoPrepFallbackTimeout: 1000,
} as const;

export type EntryVisualTheme = 'white' | 'black' | 'green';

/**
 * Resuelve de forma centralizada y contextual el color de fondo de las capas de entrada y carga.
 * Nunca cae por defecto al negro de Staging en Producción ni altera pantallas intencionalmente blancas.
 */
export function resolveEntryBackdropColor(options: {
  backgroundColor?: string | null;
  theme?: EntryVisualTheme;
  environment?: 'staging' | 'production';
}): string {
  const explicit =
    typeof options.backgroundColor === 'string' ? options.backgroundColor.trim() : '';
  if (explicit.length > 0) return explicit;
  if (options.theme === 'green') return PROD_ENTRY_BG_COLOR;
  if (options.theme === 'black') return '#000000';
  if (options.theme === 'white') return '#FFFFFF';
  if (options.environment === 'staging') return '#000000';
  if (options.environment === 'production') return PROD_ENTRY_BG_COLOR;
  return '#FFFFFF';
}

export interface EntryTimingsConfig {
  logoHold: number;
  logoFadeOut: number;
  blackPause: number;
  screenFadeIn: number;
  screenFadeOut: number;
  minLoadingVisible: number;
  imagePrepTimeout: number;
  logoPrepFallbackTimeout: number;
}

/** Detecta si la carga actual del documento proviene de una recarga/reinicio del navegador. */
export function isBrowserReloadNavigation(): boolean {
  if (typeof window === 'undefined' || typeof performance === 'undefined') return false;
  try {
    if (typeof performance.getEntriesByType === 'function') {
      const entries = performance.getEntriesByType('navigation') as PerformanceNavigationTiming[];
      if (entries.length > 0 && entries[0]?.type) {
        return entries[0].type === 'reload';
      }
    }
    const legacyNav = (performance as { navigation?: { type?: number } }).navigation;
    return legacyNav?.type === 1;
  } catch {
    return false;
  }
}

/** Detecta preferencia del sistema operativo por movimiento reducido. */
export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

/**
 * Espera de forma segura la decodificación de un HTMLImageElement cuando el entorno soporta `decode()`.
 * Nunca rechaza ni bloquea indefinidamente.
 */
export async function decodeImageSafe(img: HTMLImageElement | null): Promise<boolean> {
  if (!img) return false;
  if (typeof img.decode !== 'function') {
    return true;
  }
  try {
    await img.decode();
    return true;
  } catch {
    return img.naturalWidth > 0;
  }
}

/** Precarga y decodifica una imagen en segundo plano para evitar apariciones repentinas. */
export function preloadAndDecodeImage(src: string): Promise<'ready' | 'failed'> {
  if (typeof window === 'undefined' || typeof Image === 'undefined') {
    return Promise.resolve('ready');
  }
  return new Promise((resolve) => {
    const img = new Image();
    let settled = false;
    const finish = (status: 'ready' | 'failed') => {
      if (settled) return;
      settled = true;
      resolve(status);
    };
    img.onload = () => {
      void decodeImageSafe(img).then(() => finish('ready'));
    };
    img.onerror = () => finish('failed');
    img.src = src;
    if (img.complete) {
      if (img.naturalWidth > 0) {
        void decodeImageSafe(img).then(() => finish('ready'));
      } else {
        finish('failed');
      }
    }
  });
}

export const TRANSITION_TIMINGS_SECONDS = {
  giftToWhite: 0.3,
  whiteBeforeLogo: 0.2,
  whiteToLogo: 0.3,
  logoHold: 0.6,
  logoToWhite: 0.3,
  whiteBeforeImage: 0.2,
  whiteToImage: 0.3,
  minLoadingPresentation: 6.0,
  imagePrepTimeout: 4.0,
  exitFade: 0.3,
} as const;

export const TRANSITION_TIMINGS_MS = {
  giftToWhite: TRANSITION_TIMINGS_SECONDS.giftToWhite * 1000,
  whiteBeforeLogo: TRANSITION_TIMINGS_SECONDS.whiteBeforeLogo * 1000,
  whiteToLogo: TRANSITION_TIMINGS_SECONDS.whiteToLogo * 1000,
  logoHold: TRANSITION_TIMINGS_SECONDS.logoHold * 1000,
  logoToWhite: TRANSITION_TIMINGS_SECONDS.logoToWhite * 1000,
  whiteBeforeImage: TRANSITION_TIMINGS_SECONDS.whiteBeforeImage * 1000,
  whiteToImage: TRANSITION_TIMINGS_SECONDS.whiteToImage * 1000,
  minLoadingPresentation: TRANSITION_TIMINGS_SECONDS.minLoadingPresentation * 1000,
  imagePrepTimeout: TRANSITION_TIMINGS_SECONDS.imagePrepTimeout * 1000,
  exitFade: TRANSITION_TIMINGS_SECONDS.exitFade * 1000,
} as const;

export type TransitionPhase =
  | 'idle'
  | 'gift_to_white'
  | 'white_before_logo'
  | 'white_to_logo'
  | 'logo_hold'
  | 'logo_to_white'
  | 'white_before_image'
  | 'white_to_image'
  | 'loading_visible'
  | 'exiting'
  | 'done';

export type TransitionImageStatus = 'loading' | 'ready' | 'failed';

/**
 * Determina si ya se cumplen todas las condiciones para iniciar la salida suave hacia el dashboard:
 * - Dashboard realmente listo.
 * - Si la imagen falló al cargar, permite salir en cuanto el dashboard esté listo para no bloquear al usuario.
 * - En carga normal, exige haber salido de la pantalla blanca previa y cumplido la presentación mínima de 6 s.
 */
export function shouldFinishTransition(params: {
  isDashboardReady: boolean;
  minLoadingElapsed: boolean;
  imageFailed: boolean;
  hasLeftWhiteBeforeImage: boolean;
}): boolean {
  if (!params.isDashboardReady) return false;
  if (params.imageFailed && params.hasLeftWhiteBeforeImage) return true;
  return params.minLoadingElapsed && params.hasLeftWhiteBeforeImage;
}
