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
