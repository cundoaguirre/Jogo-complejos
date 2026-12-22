import { useCallback, useEffect, useRef, useState } from 'react';
import {
  computeReverseVideoTime,
  enforceVideoSilence,
  resolveVideoLoopBounds,
  resolveVideoStartTime,
  VIDEO_SEEK_TOLERANCE_SECONDS,
  type PingPongDirection,
  type TransitionVideoStatus,
} from '../../lib/onboardingTransition';

interface CapturedFrame {
  timeSec: number;
  objectUrl: string;
}

interface UseOnboardingTransitionVideoOptions {
  /** Cuando es true, al finalizar el recorrido actual en el límite 0,8 s se detiene para salir sin cortes. */
  shouldFinishAtBoundaryRef: React.MutableRefObject<boolean>;
  /** Se invoca exactamente al completar cada recorrido de ida y vuelta (0,8 -> 6,0 -> 0,8). */
  onCycleComplete?: (completedCycles: number) => void;
}

interface UseOnboardingTransitionVideoResult {
  videoRef: React.RefObject<HTMLVideoElement | null>;
  canvasRef: React.RefObject<HTMLCanvasElement | null>;
  status: TransitionVideoStatus;
  direction: PingPongDirection;
  showReverseCanvas: boolean;
  completedCycles: number;
  startPlayback: () => Promise<boolean>;
  markFailed: () => void;
}

const CAPTURE_MIN_INTERVAL_MS = 40; // ~25 fps máx.
const CAPTURE_MAX_WIDTH = 540;
const CAPTURE_JPEG_QUALITY = 0.78;
const CAPTURE_MAX_FRAMES = 140;
const DECODED_CACHE_LIMIT = 4;

/**
 * Precarga y gestiona la reproducción continua de ida y vuelta (ping-pong)
 * estrictamente dentro del intervalo [0,8 s, 6,0 s].
 *
 * Estrategia compatible con Android Chrome e iOS Safari:
 * - No usa loop nativo (evita reinicios desde 0,0 s).
 * - No usa playbackRate negativo (soporte deficiente en navegadores móviles).
 * - Durante el primer recorrido de ida (0,8 -> 6,0), captura fotogramas JPEG livianos
 *   en un canvas fuera de pantalla para reproducir la vuelta (6,0 -> 0,8) con fluidez real
 *   incluso en archivos H.264 con un único keyframe en 0,0 s, mientras el <video> oculto
 *   se reposiciona en silencio en 0,8 s.
 * - Si la captura por canvas no está disponible o falla, cae automáticamente a retroceso
 *   por posicionamiento temporal acotado a [0,8, 6,0] y sincronizado con `seeked`.
 */
export function useOnboardingTransitionVideo({
  shouldFinishAtBoundaryRef,
  onCycleComplete,
}: UseOnboardingTransitionVideoOptions): UseOnboardingTransitionVideoResult {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const mountedRef = useRef(true);
  const stoppedForExitRef = useRef(false);
  const seekRequestedRef = useRef(false);
  const seekConfirmedRef = useRef(false);
  const hasPlayedOnceRef = useRef(false);
  const isPlayingLoopActiveRef = useRef(false);
  const directionRef = useRef<PingPongDirection>('forward');
  const completedCyclesRef = useRef(0);
  const statusRef = useRef<TransitionVideoStatus>('loading');

  const loopRafRef = useRef<number | null>(null);
  const rvfcIdRef = useRef<number | null>(null);
  const reverseSeekTimerRef = useRef<number | null>(null);
  const tempSeekedListenerRef = useRef<(() => void) | null>(null);
  const isSeekingBackwardRef = useRef(false);
  const onCycleCompleteRef = useRef(onCycleComplete);

  // Buffer de fotogramas capturados durante la primera ida (reutilizado en ciclos siguientes)
  const capturedFramesRef = useRef<CapturedFrame[]>([]);
  const captureDoneRef = useRef(false);
  const captureFailedRef = useRef(false);
  const captureInFlightRef = useRef(0);
  const lastCaptureWallMsRef = useRef(0);
  const scratchCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const decodedCacheRef = useRef<Map<number, HTMLImageElement>>(new Map());
  const lastDrawnIndexRef = useRef<number>(-1);

  const [status, setStatus] = useState<TransitionVideoStatus>('loading');
  const [direction, setDirection] = useState<PingPongDirection>('forward');
  const [showReverseCanvas, setShowReverseCanvas] = useState(false);
  const [completedCycles, setCompletedCycles] = useState(0);

  onCycleCompleteRef.current = onCycleComplete;

  const nowMs = () =>
    typeof performance !== 'undefined' && typeof performance.now === 'function'
      ? performance.now()
      : Date.now();

  const updateStatus = useCallback((next: TransitionVideoStatus) => {
    if (!mountedRef.current) return;
    if (statusRef.current === next) return;
    statusRef.current = next;
    setStatus(next);
  }, []);

  const updateDirection = useCallback((next: PingPongDirection) => {
    directionRef.current = next;
    if (!mountedRef.current) return;
    setDirection(next);
  }, []);

  const cancelLoopScheduling = useCallback(() => {
    if (loopRafRef.current !== null) {
      if (typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(loopRafRef.current);
      }
      loopRafRef.current = null;
    }
    if (reverseSeekTimerRef.current !== null && typeof window !== 'undefined') {
      window.clearTimeout(reverseSeekTimerRef.current);
      reverseSeekTimerRef.current = null;
    }
    const video = videoRef.current as (HTMLVideoElement & {
      cancelVideoFrameCallback?: (handle: number) => void;
    }) | null;
    if (tempSeekedListenerRef.current && video) {
      video.removeEventListener('seeked', tempSeekedListenerRef.current);
      tempSeekedListenerRef.current = null;
    }
    if (rvfcIdRef.current !== null && video && typeof video.cancelVideoFrameCallback === 'function') {
      try {
        video.cancelVideoFrameCallback(rvfcIdRef.current);
      } catch {
        // No-op seguro si el callback ya se ejecutó
      }
      rvfcIdRef.current = null;
    }
  }, []);

  const releaseCapturedFrames = useCallback(() => {
    decodedCacheRef.current.clear();
    lastDrawnIndexRef.current = -1;
    const frames = capturedFramesRef.current;
    capturedFramesRef.current = [];
    if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      for (const frame of frames) {
        try {
          URL.revokeObjectURL(frame.objectUrl);
        } catch {
          // No-op seguro
        }
      }
    }
    scratchCanvasRef.current = null;
  }, []);

  const getScratchCanvas = useCallback((video: HTMLVideoElement): HTMLCanvasElement | null => {
    if (captureFailedRef.current) return null;
    const vw = video.videoWidth || 0;
    const vh = video.videoHeight || 0;
    if (vw <= 0 || vh <= 0 || typeof document === 'undefined') return null;

    if (!scratchCanvasRef.current) {
      const scratch = document.createElement('canvas');
      const scale = Math.min(1, CAPTURE_MAX_WIDTH / vw);
      scratch.width = Math.max(2, Math.round(vw * scale));
      scratch.height = Math.max(2, Math.round(vh * scale));
      scratchCanvasRef.current = scratch;
    }
    return scratchCanvasRef.current;
  }, []);

  const drawVideoToDisplayCanvas = useCallback((video: HTMLVideoElement): boolean => {
    const canvas = canvasRef.current;
    if (!canvas) return false;
    const vw = video.videoWidth || 0;
    const vh = video.videoHeight || 0;
    if (vw <= 0 || vh <= 0) return false;

    const scale = Math.min(1, CAPTURE_MAX_WIDTH / vw);
    const targetW = Math.max(2, Math.round(vw * scale));
    const targetH = Math.max(2, Math.round(vh * scale));
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }

    try {
      const ctx = canvas.getContext('2d');
      if (!ctx) return false;
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      return true;
    } catch {
      captureFailedRef.current = true;
      return false;
    }
  }, []);

  const captureCurrentFrame = useCallback(
    (video: HTMLVideoElement, force = false) => {
      if (
        !mountedRef.current ||
        captureDoneRef.current ||
        captureFailedRef.current ||
        capturedFramesRef.current.length >= CAPTURE_MAX_FRAMES
      ) {
        return;
      }

      const elapsedWall = nowMs() - lastCaptureWallMsRef.current;
      if (!force && elapsedWall < CAPTURE_MIN_INTERVAL_MS) return;

      const scratch = getScratchCanvas(video);
      if (!scratch || typeof scratch.toBlob !== 'function') {
        captureFailedRef.current = true;
        return;
      }

      let ctx: CanvasRenderingContext2D | null = null;
      try {
        ctx = scratch.getContext('2d');
        if (!ctx) {
          captureFailedRef.current = true;
          return;
        }
        ctx.drawImage(video, 0, 0, scratch.width, scratch.height);
      } catch {
        captureFailedRef.current = true;
        return;
      }

      const bounds = resolveVideoLoopBounds(video.duration);
      const timeSec = Math.max(bounds.start, Math.min(bounds.end, video.currentTime));
      lastCaptureWallMsRef.current = nowMs();
      captureInFlightRef.current += 1;

      try {
        scratch.toBlob(
          (blob) => {
            captureInFlightRef.current = Math.max(0, captureInFlightRef.current - 1);
            if (!mountedRef.current || !blob) return;
            if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return;

            const objectUrl = URL.createObjectURL(blob);
            capturedFramesRef.current.push({ timeSec, objectUrl });
          },
          'image/jpeg',
          CAPTURE_JPEG_QUALITY
        );
      } catch {
        captureInFlightRef.current = Math.max(0, captureInFlightRef.current - 1);
        captureFailedRef.current = true;
      }
    },
    [getScratchCanvas]
  );

  const preloadDecodedFrame = useCallback((index: number, frames: CapturedFrame[]) => {
    if (index < 0 || index >= frames.length) return;
    if (decodedCacheRef.current.has(index)) return;
    if (typeof Image === 'undefined') return;

    const img = new Image();
    img.decoding = 'async';
    img.src = frames[index].objectUrl;

    // Mantener acotada la caché de imágenes decodificadas
    if (decodedCacheRef.current.size >= DECODED_CACHE_LIMIT) {
      const oldestKey = decodedCacheRef.current.keys().next().value;
      if (oldestKey !== undefined) {
        decodedCacheRef.current.delete(oldestKey);
      }
    }
    decodedCacheRef.current.set(index, img);
  }, []);

  const drawCapturedFrameIndex = useCallback(
    (index: number, frames: CapturedFrame[]) => {
      const canvas = canvasRef.current;
      if (!canvas || index < 0 || index >= frames.length) return;
      if (index === lastDrawnIndexRef.current) return;

      let img = decodedCacheRef.current.get(index);
      if (!img) {
        preloadDecodedFrame(index, frames);
        img = decodedCacheRef.current.get(index);
      }
      if (!img || !img.complete || img.naturalWidth <= 0) return;

      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      lastDrawnIndexRef.current = index;
    },
    [preloadDecodedFrame]
  );

  const markFailed = useCallback(() => {
    isPlayingLoopActiveRef.current = false;
    stoppedForExitRef.current = true;
    cancelLoopScheduling();
    updateStatus('failed');
  }, [cancelLoopScheduling, updateStatus]);

  const scheduleForwardMonitorRef = useRef<() => void>(() => {});
  const startReversePassRef = useRef<() => void>(() => {});
  const completeCycleAndContinueOrStopRef = useRef<() => void>(() => {});

  const startForwardPass = useCallback(
    (seekToStartIfNeeded: boolean) => {
      const video = videoRef.current;
      if (!video || !mountedRef.current || stoppedForExitRef.current || statusRef.current === 'failed') {
        return;
      }

      cancelLoopScheduling();
      enforceVideoSilence(video);

      const bounds = resolveVideoLoopBounds(video.duration);
      if (seekToStartIfNeeded || video.currentTime < bounds.start - 0.05 || video.currentTime >= bounds.end) {
        try {
          video.currentTime = bounds.start;
        } catch {
          // Si falla el seek puntual, evitar bloquear
        }
      }

      updateDirection('forward');
      setShowReverseCanvas(false);
      lastDrawnIndexRef.current = -1;

      try {
        const p = video.play();
        if (p && typeof p.catch === 'function') {
          p.catch(() => {
            if (mountedRef.current && !stoppedForExitRef.current) {
              markFailed();
            }
          });
        }
      } catch {
        markFailed();
        return;
      }

      scheduleForwardMonitorRef.current();
    },
    [cancelLoopScheduling, markFailed, updateDirection]
  );

  completeCycleAndContinueOrStopRef.current = () => {
    if (!mountedRef.current || stoppedForExitRef.current) return;
    cancelLoopScheduling();

    const nextCycles = completedCyclesRef.current + 1;
    completedCyclesRef.current = nextCycles;
    setCompletedCycles(nextCycles);

    onCycleCompleteRef.current?.(nextCycles);

    if (shouldFinishAtBoundaryRef.current) {
      // Límite de ciclo completo alcanzado con condiciones cumplidas: detener sin cortar movimiento
      stoppedForExitRef.current = true;
      isPlayingLoopActiveRef.current = false;
      const video = videoRef.current;
      if (video) {
        try {
          video.pause();
        } catch {
          // No-op seguro
        }
      }
      return;
    }

    startForwardPass(false);
  };

  scheduleForwardMonitorRef.current = () => {
    const video = videoRef.current;
    if (
      !video ||
      !mountedRef.current ||
      stoppedForExitRef.current ||
      !isPlayingLoopActiveRef.current ||
      directionRef.current !== 'forward'
    ) {
      return;
    }

    const handleStep = () => {
      rvfcIdRef.current = null;
      loopRafRef.current = null;

      if (
        !mountedRef.current ||
        stoppedForExitRef.current ||
        !isPlayingLoopActiveRef.current ||
        directionRef.current !== 'forward'
      ) {
        return;
      }

      enforceVideoSilence(video);
      const bounds = resolveVideoLoopBounds(video.duration);

      // Resguardo: impedir mostrar jamás < 0,8 s
      if (video.currentTime < bounds.start - 0.05) {
        try {
          video.currentTime = bounds.start;
        } catch {
          // Safe noop
        }
      } else if (!captureDoneRef.current) {
        captureCurrentFrame(video, false);
      }

      if (video.currentTime >= bounds.end - 0.02) {
        startReversePassRef.current();
        return;
      }

      scheduleForwardMonitorRef.current();
    };

    const videoWithRvfc = video as HTMLVideoElement & {
      requestVideoFrameCallback?: (cb: () => void) => number;
    };
    if (typeof videoWithRvfc.requestVideoFrameCallback === 'function') {
      try {
        rvfcIdRef.current = videoWithRvfc.requestVideoFrameCallback(handleStep);
        return;
      } catch {
        rvfcIdRef.current = null;
      }
    }

    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      loopRafRef.current = window.requestAnimationFrame(handleStep);
    }
  };

  startReversePassRef.current = () => {
    const video = videoRef.current;
    if (!video || !mountedRef.current || stoppedForExitRef.current || statusRef.current === 'failed') {
      return;
    }

    cancelLoopScheduling();
    const bounds = resolveVideoLoopBounds(video.duration);

    if (!captureDoneRef.current) {
      captureCurrentFrame(video, true);
      captureDoneRef.current = true;
    }

    // Copiar el fotograma exacto de 6,0 s al canvas visible ANTES de pausar para evitar saltos
    const drewBoundaryFrame = drawVideoToDisplayCanvas(video);

    try {
      video.pause();
    } catch {
      // No-op seguro
    }
    enforceVideoSilence(video);
    updateDirection('reverse');

    const frames = capturedFramesRef.current;
    const canUseCanvasReverse =
      drewBoundaryFrame && !captureFailedRef.current && frames.length >= 6;

    if (canUseCanvasReverse) {
      // Ordenar por tiempo capturado ascendente y reproducir exactamente en orden inverso (6,0 -> 0,8)
      frames.sort((a, b) => a.timeSec - b.timeSec);
      setShowReverseCanvas(true);
      lastDrawnIndexRef.current = -1;

      // Precargar los últimos fotogramas para arrancar la vuelta sin latencia
      const lastIdx = frames.length - 1;
      for (let k = 0; k < Math.min(3, frames.length); k += 1) {
        preloadDecodedFrame(lastIdx - k, frames);
      }

      // Reposicionar el <video> oculto en 0,8 s con toda la vuelta (5,2 s) de margen para decodificar
      try {
        video.currentTime = bounds.start;
      } catch {
        // Safe noop
      }

      const reverseStartWallMs = nowMs();
      const reverseDurationSec = Math.max(0.2, bounds.end - bounds.start);

      const tickCanvasReverse = () => {
        loopRafRef.current = null;
        if (
          !mountedRef.current ||
          stoppedForExitRef.current ||
          !isPlayingLoopActiveRef.current ||
          directionRef.current !== 'reverse'
        ) {
          return;
        }

        const elapsedSec = (nowMs() - reverseStartWallMs) / 1000;
        const targetTime = computeReverseVideoTime({
          start: bounds.start,
          end: bounds.end,
          elapsedSeconds: elapsedSec,
        });

        // Encontrar el fotograma más cercano <= targetTime en orden inverso
        const progress = Math.min(1, Math.max(0, (bounds.end - targetTime) / reverseDurationSec));
        const targetIdx = Math.max(0, Math.min(frames.length - 1, Math.round((1 - progress) * (frames.length - 1))));

        drawCapturedFrameIndex(targetIdx, frames);
        preloadDecodedFrame(targetIdx - 1, frames);
        preloadDecodedFrame(targetIdx - 2, frames);

        if (elapsedSec >= reverseDurationSec) {
          drawCapturedFrameIndex(0, frames);
          completeCycleAndContinueOrStopRef.current();
          return;
        }

        if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
          loopRafRef.current = window.requestAnimationFrame(tickCanvasReverse);
        }
      };

      if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
        loopRafRef.current = window.requestAnimationFrame(tickCanvasReverse);
      }
      return;
    }

    // Fallback compatible: retroceso por posicionamiento temporal acotado a [0,8, 6,0] y gated por `seeked`
    setShowReverseCanvas(false);
    const reverseStartWallMs = nowMs();
    const reverseDurationSec = Math.max(0.2, bounds.end - bounds.start);

    const stepBackwardSeek = () => {
      loopRafRef.current = null;
      if (
        !mountedRef.current ||
        stoppedForExitRef.current ||
        !isPlayingLoopActiveRef.current ||
        directionRef.current !== 'reverse'
      ) {
        return;
      }

      const elapsedSec = (nowMs() - reverseStartWallMs) / 1000;
      const targetTime = computeReverseVideoTime({
        start: bounds.start,
        end: bounds.end,
        elapsedSeconds: elapsedSec,
      });

      if (elapsedSec >= reverseDurationSec || targetTime <= bounds.start + 0.001) {
        isSeekingBackwardRef.current = false;
        try {
          if (Math.abs(video.currentTime - bounds.start) > 0.02) {
            video.currentTime = bounds.start;
          }
        } catch {
          // Safe noop
        }
        completeCycleAndContinueOrStopRef.current();
        return;
      }

      if (!isSeekingBackwardRef.current) {
        isSeekingBackwardRef.current = true;
        try {
          video.currentTime = targetTime;
        } catch {
          isSeekingBackwardRef.current = false;
        }
        // Resguardo por si un entorno sin decoder (p. ej. jsdom) no dispara `seeked`
        if (typeof window !== 'undefined') {
          reverseSeekTimerRef.current = window.setTimeout(() => {
            reverseSeekTimerRef.current = null;
            isSeekingBackwardRef.current = false;
            stepBackwardSeek();
          }, 90);
        }
      }
    };

    const handleReverseSeeked = () => {
      if (
        !mountedRef.current ||
        stoppedForExitRef.current ||
        !isPlayingLoopActiveRef.current ||
        directionRef.current !== 'reverse'
      ) {
        return;
      }
      if (reverseSeekTimerRef.current !== null && typeof window !== 'undefined') {
        window.clearTimeout(reverseSeekTimerRef.current);
        reverseSeekTimerRef.current = null;
      }
      isSeekingBackwardRef.current = false;
      if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
        loopRafRef.current = window.requestAnimationFrame(stepBackwardSeek);
      }
    };

    // Registrar listener temporal hasta que termine este recorrido inverso (se limpia en cancelLoopScheduling)
    const onTempSeeked = () => {
      if (directionRef.current !== 'reverse') {
        video.removeEventListener('seeked', onTempSeeked);
        if (tempSeekedListenerRef.current === onTempSeeked) {
          tempSeekedListenerRef.current = null;
        }
        return;
      }
      handleReverseSeeked();
    };
    tempSeekedListenerRef.current = onTempSeeked;
    video.addEventListener('seeked', onTempSeeked);

    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      loopRafRef.current = window.requestAnimationFrame(stepBackwardSeek);
    } else {
      stepBackwardSeek();
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    stoppedForExitRef.current = false;
    const video = videoRef.current;
    if (!video) return;

    enforceVideoSilence(video);
    updateStatus('loading');

    const checkReady = () => {
      if (!mountedRef.current || statusRef.current === 'failed') return;
      if (seekConfirmedRef.current && video.readyState >= 2) {
        updateStatus('ready');
      }
    };

    const requestStartSeek = () => {
      if (!mountedRef.current || statusRef.current === 'failed') return;
      enforceVideoSilence(video);

      if (seekConfirmedRef.current) {
        checkReady();
        return;
      }

      if (video.readyState < 1) return;

      const targetTime = resolveVideoStartTime(video.duration);
      if (Math.abs(video.currentTime - targetTime) <= VIDEO_SEEK_TOLERANCE_SECONDS) {
        seekConfirmedRef.current = true;
        checkReady();
        return;
      }

      if (seekRequestedRef.current) return;
      seekRequestedRef.current = true;
      updateStatus('seeking');
      try {
        video.currentTime = targetTime;
      } catch {
        seekRequestedRef.current = false;
      }
    };

    const handleLoadedMetadata = () => {
      requestStartSeek();
    };

    const handleSeeked = () => {
      if (!mountedRef.current || statusRef.current === 'failed') return;
      if (isPlayingLoopActiveRef.current) return;

      const targetTime = resolveVideoStartTime(video.duration);
      if (Math.abs(video.currentTime - targetTime) <= VIDEO_SEEK_TOLERANCE_SECONDS) {
        seekConfirmedRef.current = true;
        checkReady();
      } else if (!hasPlayedOnceRef.current) {
        try {
          video.currentTime = targetTime;
        } catch {
          // Safe noop
        }
      }
    };

    const handleLoadedData = () => {
      if (!seekConfirmedRef.current) {
        requestStartSeek();
      } else {
        checkReady();
      }
    };

    const handleCanPlay = () => {
      if (!seekConfirmedRef.current) {
        requestStartSeek();
      } else {
        checkReady();
      }
    };

    const handleTimeUpdate = () => {
      if (
        !mountedRef.current ||
        stoppedForExitRef.current ||
        !isPlayingLoopActiveRef.current ||
        directionRef.current !== 'forward'
      ) {
        return;
      }
      const bounds = resolveVideoLoopBounds(video.duration);
      if (video.currentTime >= bounds.end - 0.02) {
        startReversePassRef.current();
      } else if (video.currentTime < bounds.start - 0.05) {
        try {
          video.currentTime = bounds.start;
        } catch {
          // Safe noop
        }
      }
    };

    // Resguardo defensivo: si el archivo alguna vez disparara `ended`, jamás reinicia en 0,0 s
    const handleEnded = () => {
      if (!mountedRef.current || stoppedForExitRef.current || !isPlayingLoopActiveRef.current) return;
      if (directionRef.current === 'forward') {
        startReversePassRef.current();
      }
    };

    const handleVolumeChange = () => {
      if (!video.muted || video.volume !== 0) {
        enforceVideoSilence(video);
      }
    };

    const handlePlay = () => {
      enforceVideoSilence(video);
    };

    const handleError = () => {
      if (!mountedRef.current) return;
      isPlayingLoopActiveRef.current = false;
      cancelLoopScheduling();
      updateStatus('failed');
    };

    video.addEventListener('loadedmetadata', handleLoadedMetadata);
    video.addEventListener('seeked', handleSeeked);
    video.addEventListener('loadeddata', handleLoadedData);
    video.addEventListener('canplay', handleCanPlay);
    video.addEventListener('timeupdate', handleTimeUpdate);
    video.addEventListener('ended', handleEnded);
    video.addEventListener('volumechange', handleVolumeChange);
    video.addEventListener('play', handlePlay);
    video.addEventListener('error', handleError);

    if (video.readyState >= 1) {
      requestStartSeek();
    } else {
      try {
        video.load();
      } catch {
        // Entorno sin media engine (p. ej., jsdom)
      }
    }

    return () => {
      mountedRef.current = false;
      isPlayingLoopActiveRef.current = false;
      stoppedForExitRef.current = true;
      cancelLoopScheduling();
      releaseCapturedFrames();
      video.removeEventListener('loadedmetadata', handleLoadedMetadata);
      video.removeEventListener('seeked', handleSeeked);
      video.removeEventListener('loadeddata', handleLoadedData);
      video.removeEventListener('canplay', handleCanPlay);
      video.removeEventListener('timeupdate', handleTimeUpdate);
      video.removeEventListener('ended', handleEnded);
      video.removeEventListener('volumechange', handleVolumeChange);
      video.removeEventListener('play', handlePlay);
      video.removeEventListener('error', handleError);
      try {
        video.pause();
      } catch {
        // Safe cleanup
      }
    };
  }, [cancelLoopScheduling, releaseCapturedFrames, updateStatus]);

  const startPlayback = useCallback(async (): Promise<boolean> => {
    const video = videoRef.current;
    if (!video || !mountedRef.current || statusRef.current === 'failed') {
      return false;
    }

    enforceVideoSilence(video);
    stoppedForExitRef.current = false;
    isPlayingLoopActiveRef.current = true;
    updateDirection('forward');
    setShowReverseCanvas(false);

    if (!hasPlayedOnceRef.current) {
      const targetTime = resolveVideoStartTime(video.duration);
      if (
        Number.isFinite(video.currentTime) &&
        Math.abs(video.currentTime - targetTime) > VIDEO_SEEK_TOLERANCE_SECONDS
      ) {
        try {
          video.currentTime = targetTime;
        } catch {
          // Safe noop
        }
      }
    }

    try {
      const playPromise = video.play();
      if (playPromise && typeof playPromise.then === 'function') {
        await playPromise;
      }
      hasPlayedOnceRef.current = true;
      enforceVideoSilence(video);
    } catch {
      if (mountedRef.current) {
        isPlayingLoopActiveRef.current = false;
        updateStatus('failed');
      }
      return false;
    }

    // Esperar al primer frame efectivamente decodificado/pintado antes de revelar el video
    await new Promise<void>((resolve) => {
      if (!mountedRef.current) {
        resolve();
        return;
      }
      const videoWithCallback = video as HTMLVideoElement & {
        requestVideoFrameCallback?: (cb: () => void) => number;
      };
      if (typeof videoWithCallback.requestVideoFrameCallback === 'function') {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        const fallbackTimer = window.setTimeout(finish, 120);
        try {
          videoWithCallback.requestVideoFrameCallback(() => {
            window.clearTimeout(fallbackTimer);
            finish();
          });
        } catch {
          window.clearTimeout(fallbackTimer);
          finish();
        }
      } else if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
        window.requestAnimationFrame(() => resolve());
      } else {
        resolve();
      }
    });

    if (!mountedRef.current || (statusRef.current as TransitionVideoStatus) === 'failed') {
      return false;
    }

    // Capturar primer frame exacto (0,8 s) y comenzar monitoreo ping-pong [0,8, 6,0]
    captureCurrentFrame(video, true);
    scheduleForwardMonitorRef.current();

    return true;
  }, [captureCurrentFrame, updateDirection, updateStatus]);

  return {
    videoRef,
    canvasRef,
    status,
    direction,
    showReverseCanvas,
    completedCycles,
    startPlayback,
    markFailed,
  };
}
