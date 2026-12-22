/**
 * Constantes de temporización y utilidades puras para la transición final
 * del onboarding de Jogo (pantalla de regalo -> blanco -> logo -> blanco -> video -> dashboard).
 *
 * Todos los tiempos de etapa están expresados en segundos y convertidos explícitamente a milisegundos.
 */

export const ONBOARDING_TRANSITION_VIDEO_SRC =
  '/assets/aistudio/gemini_generated_video_0f2bdd95_3cff2e19.mp4';

export const ONBOARDING_LOGO_GREEN_SRC = '/assets/aistudio/Photoroom-20260208_161338_e1bc74ca.png';
export const ONBOARDING_LOGO_GREEN_FALLBACK_SRC = '/Logo-jogo-blanco.jpg';
export const ONBOARDING_LOGO_WHITE_SRC = '/assets/jogo-logo-white.png';
export const ONBOARDING_LOGO_WHITE_FALLBACK_SRC = '/logo-white.png';

export const VIDEO_START_TIME_SECONDS = 0.8;
export const VIDEO_LOOP_END_SECONDS = 6.0;
export const VIDEO_FORWARD_DURATION_SECONDS = VIDEO_LOOP_END_SECONDS - VIDEO_START_TIME_SECONDS;
export const VIDEO_PING_PONG_CYCLE_SECONDS = VIDEO_FORWARD_DURATION_SECONDS * 2;
export const VIDEO_SEEK_TOLERANCE_SECONDS = 0.25;

export type PingPongDirection = 'forward' | 'reverse';

export const TRANSITION_TIMINGS_SECONDS = {
  giftToWhite: 0.3,
  whiteBeforeLogo: 0.2,
  whiteToLogo: 0.3,
  logoHold: 0.6,
  logoToWhite: 0.3,
  whiteBeforeVideo: 0.2,
  whiteToVideo: 0.3,
  minVideoPresentation: 6.0,
  videoPrepTimeout: 6.0,
} as const;

export const TRANSITION_TIMINGS_MS = {
  giftToWhite: TRANSITION_TIMINGS_SECONDS.giftToWhite * 1000,
  whiteBeforeLogo: TRANSITION_TIMINGS_SECONDS.whiteBeforeLogo * 1000,
  whiteToLogo: TRANSITION_TIMINGS_SECONDS.whiteToLogo * 1000,
  logoHold: TRANSITION_TIMINGS_SECONDS.logoHold * 1000,
  logoToWhite: TRANSITION_TIMINGS_SECONDS.logoToWhite * 1000,
  whiteBeforeVideo: TRANSITION_TIMINGS_SECONDS.whiteBeforeVideo * 1000,
  whiteToVideo: TRANSITION_TIMINGS_SECONDS.whiteToVideo * 1000,
  minVideoPresentation: TRANSITION_TIMINGS_SECONDS.minVideoPresentation * 1000,
  videoPrepTimeout: TRANSITION_TIMINGS_SECONDS.videoPrepTimeout * 1000,
} as const;

export type TransitionPhase =
  | 'idle'
  | 'gift_to_white'
  | 'white_before_logo'
  | 'white_to_logo'
  | 'logo_hold'
  | 'logo_to_white'
  | 'white_before_video'
  | 'white_to_video'
  | 'video_playing'
  | 'done';

export type TransitionVideoStatus = 'idle' | 'loading' | 'seeking' | 'ready' | 'failed';

/**
 * Calcula un tiempo de inicio seguro respetando la duración real del video
 * si el archivo llegara a ser más corto que 0,8 s.
 */
export function resolveVideoStartTime(durationSeconds: number): number {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    return VIDEO_START_TIME_SECONDS;
  }
  return Math.min(VIDEO_START_TIME_SECONDS, Math.max(0, durationSeconds - 0.1));
}

/**
 * Calcula el intervalo exacto de reproducción ping-pong [0,8 s, 6,0 s],
 * acotado a la duración real del archivo si fuera más corto.
 */
export function resolveVideoLoopBounds(durationSeconds: number): {
  start: number;
  end: number;
} {
  const start = resolveVideoStartTime(durationSeconds);
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    return { start, end: VIDEO_LOOP_END_SECONDS };
  }
  const safeEnd = Math.min(VIDEO_LOOP_END_SECONDS, Math.max(start, durationSeconds - 0.05));
  return { start, end: safeEnd };
}

/**
 * Calcula la posición temporal durante la reproducción inversa (6,0 -> 0,8),
 * acotada estrictamente al intervalo [start, end] para nunca mostrar < 0,8 s.
 */
export function computeReverseVideoTime(params: {
  start: number;
  end: number;
  elapsedSeconds: number;
}): number {
  const safeElapsed = Math.max(0, Number.isFinite(params.elapsedSeconds) ? params.elapsedSeconds : 0);
  const candidate = params.end - safeElapsed;
  if (candidate <= params.start) return params.start;
  if (candidate >= params.end) return params.end;
  return candidate;
}

/**
 * Fuerza reproducción estrictamente silenciosa en el elemento <video>,
 * incluso si el archivo MP4 contiene una pista de audio.
 */
export function enforceVideoSilence(video: HTMLVideoElement | null): void {
  if (!video) return;
  try {
    video.muted = true;
    video.defaultMuted = true;
    video.volume = 0;
    video.controls = false;
    video.setAttribute('muted', '');
    video.setAttribute('playsinline', '');
    video.setAttribute('webkit-playsinline', '');
    video.removeAttribute('controls');
  } catch {
    // Entornos sin implementación completa de media (p. ej., jsdom) pueden ignorar atributos opcionales
  }
}

/**
 * Determina si ya se cumplen todas las condiciones para cerrar la transición e ingresar al dashboard:
 * - Dashboard realmente listo.
 * - Presentación mínima de 6 s cumplida.
 * - Al menos un recorrido completo de ida y vuelta (0,8 -> 6,0 -> 0,8) finalizado en su límite.
 */
export function shouldFinishTransition(params: {
  isDashboardReady: boolean;
  minVideoElapsed: boolean;
  videoFailed: boolean;
  hasLeftWhiteBeforeVideo: boolean;
  completedCycles?: number;
  isAtCycleBoundary?: boolean;
}): boolean {
  if (!params.isDashboardReady) return false;
  if (params.videoFailed && params.hasLeftWhiteBeforeVideo) return true;
  const completedCycles = params.completedCycles ?? 0;
  const isAtCycleBoundary = params.isAtCycleBoundary ?? false;
  return params.minVideoElapsed && completedCycles >= 1 && isAtCycleBoundary;
}
