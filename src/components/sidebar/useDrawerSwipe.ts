import { useEffect, useRef, useState } from 'react';

const MAX_OPEN_START_RATIO = 0.85;
const SWIPE_LOCK_PX = 8;
const VERTICAL_BIAS_RATIO = 1.15;
const OPEN_CLOSE_RATIO = 0.28;
const VELOCITY_THRESHOLD_PX_PER_MS = 0.45;
const DESKTOP_BREAKPOINT_PX = 1024;

export interface UseDrawerSwipeOptions {
  isOpen: boolean;
  drawerWidth: number;
  enabled?: boolean;
  hasBlockingLayer?: boolean;
  onOpen: () => void;
  onClose: () => void;
}

export interface UseDrawerSwipeResult {
  isDragging: boolean;
  translateX: number;
  progress: number;
}

type GestureMode = 'open' | 'close' | null;
type GestureAxis = 'none' | 'x' | 'y';

interface GestureState {
  active: boolean;
  mode: GestureMode;
  axis: GestureAxis;
  startX: number;
  startY: number;
  lastX: number;
  startTime: number;
}

const isDesktopViewport = () =>
  typeof window !== 'undefined' && window.innerWidth >= DESKTOP_BREAKPOINT_PX;

const isInsideHorizontalScroller = (target: HTMLElement): boolean => {
  let node: HTMLElement | null = target;
  while (node && node !== document.body && node !== document.documentElement) {
    const style = window.getComputedStyle(node);
    const overflowX = style.overflowX;
    if (
      (overflowX === 'auto' || overflowX === 'scroll') &&
      node.scrollWidth > node.clientWidth + 2
    ) {
      return true;
    }
    node = node.parentElement;
  }
  return false;
};

const isExcludedTarget = (target: EventTarget | null) => {
  if (!(target instanceof HTMLElement)) return false;
  if (
    target.closest(
      'input, textarea, select, [role="slider"], [contenteditable="true"], [data-no-drawer-swipe="true"]'
    )
  ) {
    return true;
  }
  return isInsideHorizontalScroller(target);
};

export function useDrawerSwipe({
  isOpen,
  drawerWidth,
  enabled = true,
  hasBlockingLayer = false,
  onOpen,
  onClose,
}: UseDrawerSwipeOptions): UseDrawerSwipeResult {
  const safeWidth = Math.max(drawerWidth, 200);
  const [isDragging, setIsDragging] = useState(false);
  const [dragTranslateX, setDragTranslateX] = useState<number>(isOpen ? 0 : -safeWidth);

  const gestureRef = useRef<GestureState>({
    active: false,
    mode: null,
    axis: 'none',
    startX: 0,
    startY: 0,
    lastX: 0,
    startTime: 0,
  });

  const latestRef = useRef({
    isOpen,
    safeWidth,
    enabled,
    hasBlockingLayer,
    onOpen,
    onClose,
  });

  useEffect(() => {
    latestRef.current = {
      isOpen,
      safeWidth,
      enabled,
      hasBlockingLayer,
      onOpen,
      onClose,
    };
  }, [isOpen, safeWidth, enabled, hasBlockingLayer, onOpen, onClose]);

  useEffect(() => {
    if (!isDragging) {
      setDragTranslateX(isOpen ? 0 : -safeWidth);
    }
  }, [isOpen, safeWidth, isDragging]);

  useEffect(() => {
    if (typeof window === 'undefined') return;

    const resetGesture = () => {
      gestureRef.current = {
        active: false,
        mode: null,
        axis: 'none',
        startX: 0,
        startY: 0,
        lastX: 0,
        startTime: 0,
      };
      setIsDragging(false);
      setDragTranslateX(latestRef.current.isOpen ? 0 : -latestRef.current.safeWidth);
    };

    const handleTouchStart = (event: TouchEvent) => {
      const { isOpen: open, enabled: active, hasBlockingLayer: blocked } = latestRef.current;
      if (!active || blocked || isDesktopViewport()) return;
      if (event.touches.length !== 1) return;
      if (isExcludedTarget(event.target)) return;

      const touch = event.touches[0];
      let mode: GestureMode = null;

      if (!open && touch.clientX >= 0 && touch.clientX <= window.innerWidth * MAX_OPEN_START_RATIO) {
        mode = 'open';
      } else if (open) {
        mode = 'close';
      }

      if (!mode) return;

      gestureRef.current = {
        active: true,
        mode,
        axis: 'none',
        startX: touch.clientX,
        startY: touch.clientY,
        lastX: touch.clientX,
        startTime: performance.now(),
      };
    };

    const handleTouchMove = (event: TouchEvent) => {
      const gesture = gestureRef.current;
      if (!gesture.active || !gesture.mode || event.touches.length !== 1) return;

      const { safeWidth: width, hasBlockingLayer: blocked, enabled: active } = latestRef.current;
      if (!active || blocked || isDesktopViewport()) {
        resetGesture();
        return;
      }

      const touch = event.touches[0];
      const dx = touch.clientX - gesture.startX;
      const dy = touch.clientY - gesture.startY;
      gesture.lastX = touch.clientX;

      if (gesture.axis === 'none') {
        const absX = Math.abs(dx);
        const absY = Math.abs(dy);
        if (absX < SWIPE_LOCK_PX && absY < SWIPE_LOCK_PX) return;

        // Cedemos prioridad al scroll vertical igual que en IntroPresentationView
        if (absY > absX * VERTICAL_BIAS_RATIO) {
          gesture.axis = 'y';
          gesture.active = false;
          return;
        }

        // Dirección válida según estado actual
        if (gesture.mode === 'open' && dx <= 0) {
          gesture.axis = 'y';
          gesture.active = false;
          return;
        }
        if (gesture.mode === 'close' && dx >= 0) {
          gesture.axis = 'y';
          gesture.active = false;
          return;
        }

        gesture.axis = 'x';
        setIsDragging(true);
      }

      if (gesture.axis !== 'x') return;

      if (event.cancelable) {
        event.preventDefault();
      }

      if (gesture.mode === 'open') {
        const nextX = Math.min(0, Math.max(-width, -width + dx));
        setDragTranslateX(nextX);
      } else {
        const nextX = Math.min(0, Math.max(-width, dx));
        setDragTranslateX(nextX);
      }
    };

    const handleTouchEnd = () => {
      const gesture = gestureRef.current;
      if (!gesture.active || !gesture.mode) return;

      const wasHorizontal = gesture.axis === 'x';
      const dx = gesture.lastX - gesture.startX;
      const elapsedMs = Math.max(performance.now() - gesture.startTime, 1);
      const velocityX = dx / elapsedMs;
      const { safeWidth: width, onOpen: openCb, onClose: closeCb } = latestRef.current;
      const distanceThreshold = Math.min(width * OPEN_CLOSE_RATIO, 72);

      const mode = gesture.mode;
      gestureRef.current.active = false;
      gestureRef.current.mode = null;
      gestureRef.current.axis = 'none';
      setIsDragging(false);

      if (!wasHorizontal) {
        setDragTranslateX(latestRef.current.isOpen ? 0 : -width);
        return;
      }

      if (mode === 'open') {
        if (dx >= distanceThreshold || velocityX >= VELOCITY_THRESHOLD_PX_PER_MS) {
          setDragTranslateX(0);
          openCb();
        } else {
          setDragTranslateX(-width);
        }
      } else if (mode === 'close') {
        if (dx <= -distanceThreshold || velocityX <= -VELOCITY_THRESHOLD_PX_PER_MS) {
          setDragTranslateX(-width);
          closeCb();
        } else {
          setDragTranslateX(0);
        }
      }
    };

    window.addEventListener('touchstart', handleTouchStart, { passive: true });
    window.addEventListener('touchmove', handleTouchMove, { passive: false });
    window.addEventListener('touchend', handleTouchEnd, { passive: true });
    window.addEventListener('touchcancel', resetGesture, { passive: true });

    return () => {
      window.removeEventListener('touchstart', handleTouchStart);
      window.removeEventListener('touchmove', handleTouchMove);
      window.removeEventListener('touchend', handleTouchEnd);
      window.removeEventListener('touchcancel', resetGesture);
    };
  }, []);

  const translateX = isDragging ? dragTranslateX : isOpen ? 0 : -safeWidth;
  const progress = Math.min(1, Math.max(0, (translateX + safeWidth) / safeWidth));

  return {
    isDragging,
    translateX,
    progress,
  };
}
