import { useCallback, useEffect, useRef, useState } from 'react';
import type React from 'react';

interface UseSheetDragDismissOptions {
  /** Deshabilita temporalmente el arrastre (por ejemplo cuando hay un diálogo o guardado activo). */
  disabled?: boolean;
  /** Callback ejecutado cuando el gesto supera el umbral de distancia o velocidad. */
  onDismissRequest: () => void;
  /** Distancia mínima en px para cerrar (sin velocidad). */
  distanceThresholdPx?: number;
  /** Velocidad mínima en px/ms para cerrar con arrastre corto. */
  velocityThresholdPxPerMs?: number;
  /** Permite iniciar el toque con scrollTop > 0 y continuar al arrastre de cierre al llegar al tope. */
  handoffFromScroll?: boolean;
  /** Permite re-vincular listeners nativos en sheets que permanecen montados cuando están cerrados. */
  isOpen?: boolean;
}

/**
 * Controles interactivos cuya interacción propia nunca debe convertirse en gesto de cierre.
 * Se excluyen deliberadamente las etiquetas estáticas (<label>, títulos, padding) para
 * permitir cerrar arrastrando desde cualquier zona no interactiva del formulario.
 */
const INTERACTIVE_SELECTOR =
  'input, textarea, select, button, a, [role="checkbox"], [role="radio"], [role="listbox"], [role="option"], [role="menu"], [data-court-no-drag="true"], [data-court-dropdown-panel="true"], [data-court-actions-menu="true"], [data-geo-select-panel]';

const BODY_ENGAGE_PX = 6;

function isInteractiveTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(target.closest(INTERACTIVE_SELECTOR));
}

function getScrollableAncestor(
  target: EventTarget | null,
  boundary: HTMLElement | null
): HTMLElement | null {
  let current = target instanceof HTMLElement ? target : null;
  while (current && current !== boundary) {
    if (current.scrollHeight > current.clientHeight + 1) {
      const style = window.getComputedStyle(current);
      if (style.overflowY === 'auto' || style.overflowY === 'scroll') {
        return current;
      }
    }
    current = current.parentElement;
  }
  if (boundary && boundary.scrollHeight > boundary.clientHeight + 1) {
    return boundary;
  }
  return null;
}

/**
 * Gestiona el gesto real de arrastre hacia abajo para cerrar un bottom sheet
 * desde cualquier zona no interactiva de su superficie.
 *
 * Usa listeners nativos de `touchmove` con `{ passive: false }` para que
 * `preventDefault()` impida de forma efectiva el pull-to-refresh global del
 * navegador/PWA sin afectar otros formularios ni gestos globales de Jogo.
 */
export function useSheetDragDismiss({
  disabled = false,
  onDismissRequest,
  distanceThresholdPx = 100,
  velocityThresholdPxPerMs = 0.45,
  handoffFromScroll = false,
  isOpen = true,
}: UseSheetDragDismissOptions) {
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const [dragOffsetY, setDragOffsetY] = useState(0);
  const [isDragging, setIsDragging] = useState(false);

  const disabledRef = useRef(disabled);
  const onDismissRef = useRef(onDismissRequest);
  const handoffFromScrollRef = useRef(handoffFromScroll);
  disabledRef.current = disabled;
  onDismissRef.current = onDismissRequest;
  handoffFromScrollRef.current = handoffFromScroll;

  const gestureRef = useRef<{
    active: boolean;
    engaged: boolean;
    waitingForScrollTop: boolean;
    originX: number;
    originY: number;
    lastY: number;
    originTime: number;
    prevY: number;
    prevTime: number;
    lastTime: number;
    deadzonePx: number;
    scrollableEl: HTMLElement | null;
  }>({
    active: false,
    engaged: false,
    waitingForScrollTop: false,
    originX: 0,
    originY: 0,
    lastY: 0,
    originTime: 0,
    prevY: 0,
    prevTime: 0,
    lastTime: 0,
    deadzonePx: 0,
    scrollableEl: null,
  });

  const resetGesture = useCallback(() => {
    gestureRef.current.active = false;
    gestureRef.current.engaged = false;
    gestureRef.current.waitingForScrollTop = false;
    gestureRef.current.scrollableEl = null;
    setIsDragging(false);
    setDragOffsetY(0);
  }, []);

  const beginGesture = useCallback((clientX: number, clientY: number, target: EventTarget | null) => {
    if (disabledRef.current) return;
    const fromHandle =
      target instanceof Element && Boolean(target.closest('[data-court-drag-handle="true"]'));
    if (!fromHandle && isInteractiveTarget(target)) {
      return;
    }
    const scrollableEl = fromHandle ? null : getScrollableAncestor(target, sheetRef.current);
    const isScrolled = Boolean(scrollableEl && scrollableEl.scrollTop > 0);
    if (isScrolled && !handoffFromScrollRef.current) {
      return;
    }
    const now = Date.now();
    gestureRef.current = {
      active: true,
      engaged: fromHandle,
      waitingForScrollTop: isScrolled && handoffFromScrollRef.current,
      originX: clientX,
      originY: clientY,
      lastY: clientY,
      originTime: now,
      prevY: clientY,
      prevTime: now,
      lastTime: now,
      deadzonePx: fromHandle ? 0 : BODY_ENGAGE_PX,
      scrollableEl,
    };
    if (fromHandle) {
      setIsDragging(true);
    }
  }, []);

  const updateGesture = useCallback(
    (clientX: number, clientY: number, onPreventNative?: () => void) => {
      const g = gestureRef.current;
      if (!g.active || disabledRef.current) return;

      const now = Date.now();

      if (g.waitingForScrollTop) {
        if (g.scrollableEl && g.scrollableEl.scrollTop > 0) {
          g.lastY = clientY;
          g.lastTime = now;
          return;
        }
        // Solo enganchar la transición al llegar al tope si el movimiento continúa hacia abajo
        if (clientY <= g.lastY) {
          g.lastY = clientY;
          g.lastTime = now;
          return;
        }
        g.waitingForScrollTop = false;
        g.originX = clientX;
        g.originY = g.lastY;
        g.originTime = g.lastTime;
        g.prevY = g.lastY;
        g.prevTime = g.lastTime;
      }

      const deltaY = clientY - g.originY;
      const deltaX = clientX - g.originX;

      if (!g.engaged) {
        if (g.scrollableEl && g.scrollableEl.scrollTop > 0) {
          g.active = false;
          return;
        }
        // Si el usuario desplaza hacia arriba (scrollear contenido) o claramente horizontal, ceder el control
        if (deltaY < -6 || (Math.abs(deltaX) > 10 && Math.abs(deltaX) > Math.abs(deltaY))) {
          g.active = false;
          return;
        }
        // Bloquear de inmediato el pull-to-refresh nativo apenas hay intención descendente en scrollTop === 0
        if (deltaY > 2 && Math.abs(deltaY) >= Math.abs(deltaX)) {
          onPreventNative?.();
        }
        if (deltaY < g.deadzonePx) return;
        g.engaged = true;
        setIsDragging(true);
      }

      // Preservar originY y originTime para no perder la velocidad real de un deslizamiento rápido
      if (now - g.lastTime > 4) {
        g.prevY = g.lastY;
        g.prevTime = g.lastTime;
      }
      g.lastY = clientY;
      g.lastTime = now;

      const engagedDelta = Math.max(0, deltaY - g.deadzonePx);
      if (engagedDelta > 0) {
        onPreventNative?.();
      }
      setDragOffsetY(engagedDelta);
    },
    []
  );

  const endGesture = useCallback(() => {
    const g = gestureRef.current;
    if (!g.active) return;

    const wasEngaged = g.engaged;
    const totalDistance = Math.max(0, g.lastY - g.originY - g.deadzonePx);
    const totalElapsed = Math.max(1, g.lastTime - g.originTime);
    const totalVelocity = totalDistance / totalElapsed;

    const recentDistance = Math.max(0, g.lastY - g.prevY);
    const recentElapsed = Math.max(1, g.lastTime - g.prevTime);
    const recentVelocity = recentDistance / recentElapsed;
    const peakVelocity = Math.max(totalVelocity, recentVelocity);

    resetGesture();

    if (!wasEngaged || disabledRef.current) return;

    const sheetHeight = sheetRef.current?.offsetHeight || 500;
    const dynamicThreshold = Math.min(distanceThresholdPx, Math.max(68, sheetHeight * 0.2));
    const shouldDismiss =
      totalDistance >= dynamicThreshold ||
      (totalDistance >= 32 && peakVelocity >= velocityThresholdPxPerMs);

    if (shouldDismiss) {
      onDismissRef.current();
    }
  }, [distanceThresholdPx, resetGesture, velocityThresholdPxPerMs]);

  // Listeners táctiles nativos (touchmove NO pasivo) para impedir pull-to-refresh global dentro del bottom sheet
  useEffect(() => {
    if (!isOpen) {
      resetGesture();
      return;
    }
    const el = sheetRef.current;
    if (!el) return;

    const handleTouchStart = (e: TouchEvent) => {
      if (e.touches.length !== 1) return;
      const touch = e.touches[0];
      if (!touch) return;
      beginGesture(touch.clientX, touch.clientY, e.target);
    };

    const handleTouchMove = (e: TouchEvent) => {
      if (e.touches.length !== 1) return;
      const touch = e.touches[0];
      if (!touch) return;
      updateGesture(touch.clientX, touch.clientY, () => {
        if (e.cancelable) {
          e.preventDefault();
        }
        e.stopPropagation();
      });
    };

    const handleTouchEnd = () => endGesture();
    const handleTouchCancel = () => resetGesture();

    el.addEventListener('touchstart', handleTouchStart, { passive: true });
    el.addEventListener('touchmove', handleTouchMove, { passive: false });
    el.addEventListener('touchend', handleTouchEnd, { passive: true });
    el.addEventListener('touchcancel', handleTouchCancel, { passive: true });

    return () => {
      el.removeEventListener('touchstart', handleTouchStart);
      el.removeEventListener('touchmove', handleTouchMove);
      el.removeEventListener('touchend', handleTouchEnd);
      el.removeEventListener('touchcancel', handleTouchCancel);
    };
  }, [isOpen, beginGesture, updateGesture, endGesture, resetGesture]);

  // Handlers de puntero solo para mouse/pen (evita doble disparo con eventos táctiles nativos)
  const sheetHandlers = {
    onPointerDown: (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.pointerType === 'touch') return;
      if (e.button !== 0) return;
      beginGesture(e.clientX, e.clientY, e.target);
    },
    onPointerMove: (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.pointerType === 'touch') return;
      updateGesture(e.clientX, e.clientY);
    },
    onPointerUp: (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.pointerType === 'touch') return;
      endGesture();
    },
    onPointerCancel: (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.pointerType === 'touch') return;
      resetGesture();
    },
  };

  return {
    sheetRef,
    dragOffsetY,
    isDragging,
    sheetHandlers,
    resetGesture,
  };
}
