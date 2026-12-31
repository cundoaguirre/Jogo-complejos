import React, { useEffect, useState } from 'react';
import {
  DAILY_MIN_LOADING_VISIBLE_MS,
  type DailyEntryOverlayMode,
} from '../../lib/dailyEntry';
import {
  PROD_ENTRY_TIMINGS_MS,
  PROD_RELOAD_TIMINGS_MS,
  STAGING_ENTRY_TIMINGS_MS,
  STAGING_RELOAD_TIMINGS_MS,
  type TransitionPhase,
} from '../../lib/onboardingTransition';
import { OnboardingTransitionOverlay } from '../onboarding/OnboardingTransitionOverlay';

export const AUTH_BOOTSTRAP_TIMEOUT_MS = 12000;

export interface DailyEntryOverlayProps {
  active: boolean;
  /** True cuando la ruta/flujo actual no debe mostrar ni precargar la experiencia diaria. */
  bypass?: boolean;
  /** True cuando la entrada diaria debe omitir la secuencia de logo verde (mismo día tras bienvenida). */
  skipWelcomeSequence: boolean;
  /** True cuando corresponde mostrar la imagen original de carga (sesión confirmada o recuperación de sesión previa). */
  showLoadingImage: boolean;
  /** True mientras Firebase aún verifica si hay sesión sin sesión previa persistida. */
  holdBeforeDecision: boolean;
  /** True cuando los datos necesarios del panel (o resolución de no-sesión) están listos. */
  isDashboardReady: boolean;
  /** Modo actual derivado para observabilidad y accesibilidad. */
  mode?: DailyEntryOverlayMode;
  /** Se ejecuta una única vez cuando termina la secuencia del logo verde (para marcar fecha local). */
  onLogoSequenceComplete: () => void;
  /** Se ejecuta una única vez cuando finaliza el fade de salida de 300 ms. */
  onSequenceComplete: () => void;
  /** Hook opcional para observar fases reales del componente compartido. */
  onPhaseChange?: (phase: TransitionPhase) => void;
  /** Callback opcional para reintentar si la verificación inicial de sesión excede el tiempo esperado. */
  onRetryBootstrap?: () => void;
  /** Timeout configurable para pruebas automatizadas. */
  bootstrapTimeoutMs?: number;
  /** Tema visual ('black' en Staging, 'green' en Producción, 'white' legacy). */
  theme?: 'white' | 'black' | 'green';
  /** Cuando es true en Staging/Producción, conserva la secuencia compacta de recarga (~2–3 s). */
  isReloadFlow?: boolean;
}

/**
 * Adaptador fino de la experiencia de entrada diaria.
 *
 * Reutiliza LITERALMENTE `OnboardingTransitionOverlay` (una única fuente de verdad visual):
 * - Cortina blanca, logo verde, asset/fallback, dimensiones y curvas de transición originales.
 * - Precarga temprana de `1000434785.jpg` y del logo verde.
 * - Espera real de disponibilidad de imagen con `whiteBeforeImage` (200 ms) e `imagePrepTimeout` (4000 ms).
 * - Imagen de carga original con logo blanco, degradados y `LoadingEllipsisText`.
 * - Fade de salida de 300 ms.
 *
 * Única parametrización exclusiva de entrada diaria:
 * - `minLoadingPresentationMs={DAILY_MIN_LOADING_VISIBLE_MS}` (1500 ms, sin afectar los 6000 ms del onboarding).
 * - `minLoadingCountFrom="fully_visible"` (los 1500 ms se cuentan desde que la imagen está cargada y visible).
 */
export const DailyEntryOverlay: React.FC<DailyEntryOverlayProps> = ({
  active,
  bypass = false,
  skipWelcomeSequence,
  showLoadingImage,
  holdBeforeDecision,
  isDashboardReady,
  mode = 'hidden',
  onLogoSequenceComplete,
  onSequenceComplete,
  onPhaseChange,
  onRetryBootstrap,
  bootstrapTimeoutMs = AUTH_BOOTSTRAP_TIMEOUT_MS,
  theme = 'white',
  isReloadFlow = false,
}) => {
  const isBlackTheme = theme === 'black';
  const isGreenTheme = theme === 'green';
  const isSystemTheme = isBlackTheme || isGreenTheme;
  const systemTimings = isGreenTheme
    ? isReloadFlow
      ? PROD_RELOAD_TIMINGS_MS
      : PROD_ENTRY_TIMINGS_MS
    : isReloadFlow
      ? STAGING_RELOAD_TIMINGS_MS
      : STAGING_ENTRY_TIMINGS_MS;
  const [bootstrapTimedOut, setBootstrapTimedOut] = useState(false);

  // Recuperación controlada si la verificación inicial de Firebase demora demasiado esperando decisión de auth
  useEffect(() => {
    if (bypass || !active || !holdBeforeDecision) {
      setBootstrapTimedOut(false);
      return;
    }

    let cancelled = false;
    const id = window.setTimeout(() => {
      if (!cancelled) {
        setBootstrapTimedOut(true);
      }
    }, bootstrapTimeoutMs);

    return () => {
      cancelled = true;
      window.clearTimeout(id);
    };
  }, [active, bootstrapTimeoutMs, bypass, holdBeforeDecision]);

  if (bypass) {
    return null;
  }

  const handleRetry = () => {
    if (onRetryBootstrap) {
      onRetryBootstrap();
      return;
    }
    if (typeof window !== 'undefined') {
      window.location.reload();
    }
  };

  const retryUi = bootstrapTimedOut ? (
    <div data-daily-entry-bootstrap-timeout="true" className="max-w-xs space-y-4">
      <p
        className={`m-0 text-[15px] font-bold ${isSystemTheme ? 'text-white' : 'text-[#535353]'}`}
      >
        Está tardando más de lo esperado
      </p>
      <p
        className={`m-0 text-[13px] font-normal leading-snug ${
          isSystemTheme ? 'text-white/85' : 'text-[#999494]'
        }`}
      >
        No pudimos verificar tu sesión en este momento. Revisá tu conexión e intentá nuevamente.
      </p>
      <button
        type="button"
        data-daily-entry-retry="true"
        onClick={handleRetry}
        className={`w-full h-[46px] rounded-[7px] text-[15px] font-semibold cursor-pointer transition-colors ${
          isGreenTheme
            ? 'bg-white hover:bg-white/90 text-[#019F38]'
            : 'bg-[#019F3A] hover:bg-[#018A33] text-white'
        }`}
        style={isGreenTheme ? { backgroundColor: '#FFFFFF', color: '#019F38' } : { backgroundColor: '#019F3A' }}
      >
        Reintentar
      </button>
    </div>
  ) : undefined;

  return (
    <div
      data-daily-entry-overlay={active ? 'true' : undefined}
      data-daily-entry-mode={active ? mode : undefined}
      aria-busy={active && mode !== 'exiting' && !bootstrapTimedOut ? true : undefined}
    >
      <OnboardingTransitionOverlay
        active={active}
        isDashboardReady={isDashboardReady}
        onComplete={onSequenceComplete}
        onPhaseChange={onPhaseChange}
        onLogoSequenceComplete={onLogoSequenceComplete}
        minLoadingPresentationMs={
          isSystemTheme ? systemTimings.minLoadingVisible : DAILY_MIN_LOADING_VISIBLE_MS
        }
        minLoadingCountFrom="fully_visible"
        showLoadingImage={showLoadingImage}
        skipWelcomeSequence={skipWelcomeSequence}
        startWithOpaqueCurtain={!skipWelcomeSequence}
        holdBeforeDecision={holdBeforeDecision}
        preloadImage={true}
        preloadIntroImage={isSystemTheme && !showLoadingImage}
        logoHoldMs={isSystemTheme ? systemTimings.logoHold : undefined}
        logoFadeOutMs={isSystemTheme ? systemTimings.logoFadeOut : undefined}
        blackPauseMs={isSystemTheme ? systemTimings.blackPause : undefined}
        screenFadeInMs={isSystemTheme ? systemTimings.screenFadeIn : undefined}
        exitFadeMs={isSystemTheme ? systemTimings.screenFadeOut : undefined}
        logoPrepFallbackTimeoutMs={
          isSystemTheme ? systemTimings.logoPrepFallbackTimeout : undefined
        }
        zIndexClassName="z-[140]"
        whiteScreenFallback={retryUi}
        theme={theme}
      />
    </div>
  );
};
