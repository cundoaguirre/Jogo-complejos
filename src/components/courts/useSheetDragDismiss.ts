import { useCallback, useRef, useState } from 'react';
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
}

const INTERACTIVE_SELECTOR =
  'input, textarea, select, button, a, label, [role="listbox"], [role="option"], [role="menu"], [data-court-no-drag="true"], [data-court-dropdown-panel="true"]';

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
 * desde cualquier zona no interactiva de la superficie.
 * Responde en tiempo real al movimiento del dedo/puntero sin temporizadores artificiales.
 */
export function useSheetDragDismiss({
  disabled = false,
  onDismissRequest,
  distanceThresholdPx = 110,
  velocityThresholdPxPerMs = 0.55,
}: UseSheetDragDismissOptions) {
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const [dragOffsetY, setDragOffsetY] = useState(0);
  const [isDragging, setIsDragging] = useState(false);

  const gestureRef = useRef<{
    active: boolean;
    engaged: boolean;
    startX: number;
    startY: number;
    lastY: number;
    startTime: number;
    lastTime: number;
    fromHandle: boolean;
    scrollableEl: HTMLElement | null;
  }>({
    active: false,
    engaged: false,
    startX: 0,
    startY: 0,
    lastY: 0,
    startTime: 0,
    lastTime: 0,
    fromHandle: false,
    scrollableEl: null,
  });

  const resetGesture = useCallback(() => {
    gestureRef.current.active = false;
    gestureRef.current.engaged = false;
    gestureRef.current.scrollableEl = null;
    setIsDragging(false);
    setDragOffsetY(0);
  }, []);

  const beginGesture = useCallback(
    (clientX: number, clientY: number, target: EventTarget | null) => {
      if (disabled) return;
      const fromHandle =
        target instanceof Element && Boolean(target.closest('[data-court-drag-handle="true"]'));
      if (!fromHandle && isInteractiveTarget(target)) {
        return;
      }
      const scrollableEl = fromHandle
        ? null
        : getScrollableAncestor(target, sheetRef.current);
      if (scrollableEl && scrollableEl.scrollTop > 0) {
        return;
      }
      const now = Date.now();
      gestureRef.current = {
        active: true,
        engaged: fromHandle,
        startX: clientX,
        startY: clientY,
        lastY: clientY,
        startTime: now,
        lastTime: now,
        fromHandle,
        scrollableEl,
      };
      if (fromHandle) {
        setIsDragging(true);
      }
    },
    [disabled]
  );

  const updateGesture = useCallback(
    (clientX: number, clientY: number, preventDefault?: () => void) => {
      const g = gestureRef.current;
      if (!g.active || disabled) return;

      const deltaY = clientY - g.startY;
      const deltaX = clientX - g.startX;

      if (!g.engaged) {
        if (g.scrollableEl && g.scrollableEl.scrollTop > 0) {
          g.active = false;
          return;
        }
        // Solo enganchar el gesto cuando el desplazamiento es claramente vertical hacia abajo
        if (deltaY < -6 || (Math.abs(deltaX) > 10 && Math.abs(deltaX) > Math.abs(deltaY))) {
          g.active = false;
          return;
        }
        if (deltaY < 8) return;
        g.engaged = true;
        g.startY = clientY;
        g.startTime = Date.now();
        setIsDragging(true);
      }

      const engagedDelta = Math.max(0, clientY - g.startY);
      g.lastY = clientY;
      g.lastTime = Date.now();
      if (engagedDelta > 0) {
        preventDefault?.();
      }
      setDragOffsetY(engagedDelta);
    },
    [disabled]
  );

  const endGesture = useCallback(() => {
    const g = gestureRef.current;
    if (!g.active) return;

    const wasEngaged = g.engaged;
    const distance = Math.max(0, g.lastY - g.startY);
    const elapsed = Math.max(1, g.lastTime - g.startTime);
    const velocity = distance / elapsed;

    resetGesture();

    if (!wasEngaged || disabled) return;

    const sheetHeight = sheetRef.current?.offsetHeight || 500;
    const dynamicThreshold = Math.min(distanceThresholdPx, Math.max(72, sheetHeight * 0.22));
    const shouldDismiss =
      distance >= dynamicThreshold || (distance >= 36 && velocity >= velocityThresholdPxPerMs);

    if (shouldDismiss) {
      onDismissRequest();
    }
  }, [disabled, distanceThresholdPx, onDismissRequest, resetGesture, velocityThresholdPxPerMs]);

  const sheetHandlers = {
    onTouchStart: (e: React.TouchEvent<HTMLDivElement>) => {
      const touch = e.touches[0];
      if (!touch) return;
      beginGesture(touch.clientX, touch.clientY, e.target);
    },
    onTouchMove: (e: React.TouchEvent<HTMLDivElement>) => {
      const touch = e.touches[0];
      if (!touch) return;
      updateGesture(touch.clientX, touch.clientY, () => {
        if (e.cancelable) e.preventDefault();
      });
    },
    onTouchEnd: () => endGesture(),
    onTouchCancel: () => resetGesture(),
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
