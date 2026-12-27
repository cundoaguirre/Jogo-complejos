import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Info } from 'lucide-react';

interface CourtInfoBadgeProps {
  id: string;
  text: string;
  isOpen: boolean;
  onToggle: () => void;
  onClose: () => void;
  align?: 'left' | 'right' | 'center';
}

const VIEWPORT_MARGIN_PX = 12;
const POPOVER_GAP_PX = 6;
const PREFERRED_MAX_WIDTH_PX = 250;

interface PopoverPosition {
  top: number;
  left: number;
  maxWidth: number;
  placement: 'top' | 'bottom';
}

function computePopoverPosition(
  triggerRect: DOMRect,
  popoverWidth: number,
  popoverHeight: number,
  align: 'left' | 'right' | 'center'
): PopoverPosition {
  const vw =
    typeof window !== 'undefined'
      ? Math.min(window.innerWidth || 0, document.documentElement?.clientWidth || window.innerWidth || 0) ||
        window.innerWidth ||
        360
      : 360;
  const vh = typeof window !== 'undefined' ? window.innerHeight || 640 : 640;

  const maxWidth = Math.max(140, Math.min(PREFERRED_MAX_WIDTH_PX, vw - VIEWPORT_MARGIN_PX * 2));
  const effectiveWidth = Math.min(maxWidth, popoverWidth > 0 ? popoverWidth : maxWidth);

  let desiredLeft = triggerRect.left;
  if (align === 'right') {
    desiredLeft = triggerRect.right - effectiveWidth;
  } else if (align === 'center') {
    desiredLeft = triggerRect.left + triggerRect.width / 2 - effectiveWidth / 2;
  }

  const maxLeft = Math.max(VIEWPORT_MARGIN_PX, vw - VIEWPORT_MARGIN_PX - effectiveWidth);
  const left = Math.round(Math.min(Math.max(desiredLeft, VIEWPORT_MARGIN_PX), maxLeft));

  const effectiveHeight = popoverHeight > 0 ? popoverHeight : 64;
  const spaceAbove = triggerRect.top - VIEWPORT_MARGIN_PX - POPOVER_GAP_PX;
  const spaceBelow = vh - triggerRect.bottom - VIEWPORT_MARGIN_PX - POPOVER_GAP_PX;

  let placement: 'top' | 'bottom' = 'top';
  let top = triggerRect.top - POPOVER_GAP_PX - effectiveHeight;

  if (spaceAbove < effectiveHeight && spaceBelow > spaceAbove) {
    placement = 'bottom';
    top = triggerRect.bottom + POPOVER_GAP_PX;
  }

  const maxTop = Math.max(VIEWPORT_MARGIN_PX, vh - VIEWPORT_MARGIN_PX - effectiveHeight);
  top = Math.round(Math.min(Math.max(top, VIEWPORT_MARGIN_PX), maxTop));

  return { top, left, maxWidth, placement };
}

export const CourtInfoBadge: React.FC<CourtInfoBadgeProps> = ({
  id,
  text,
  isOpen,
  onToggle,
  onClose,
  align = 'left',
}) => {
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLSpanElement | null>(null);
  const [position, setPosition] = useState<PopoverPosition>({
    top: VIEWPORT_MARGIN_PX,
    left: VIEWPORT_MARGIN_PX,
    maxWidth: PREFERRED_MAX_WIDTH_PX,
    placement: 'top',
  });

  const updatePosition = useCallback(() => {
    const triggerEl = triggerRef.current;
    if (!triggerEl) return;
    const triggerRect = triggerEl.getBoundingClientRect();
    const popRect = popoverRef.current?.getBoundingClientRect();
    const next = computePopoverPosition(
      triggerRect,
      popRect?.width || 0,
      popRect?.height || 0,
      align
    );
    setPosition(next);
  }, [align]);

  useLayoutEffect(() => {
    if (!isOpen) return;
    updatePosition();
    const rafId =
      typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function'
        ? window.requestAnimationFrame(updatePosition)
        : null;
    return () => {
      if (rafId !== null && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, [isOpen, text, updatePosition]);

  useEffect(() => {
    if (!isOpen) return;
    const handleOutside = (event: MouseEvent | TouchEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target) || popoverRef.current?.contains(target)) {
        return;
      }
      onClose();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    };
    const handleReposition = () => updatePosition();

    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('touchstart', handleOutside);
    document.addEventListener('keydown', handleKeyDown);
    window.addEventListener('resize', handleReposition);
    window.addEventListener('scroll', handleReposition, true);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('touchstart', handleOutside);
      document.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('resize', handleReposition);
      window.removeEventListener('scroll', handleReposition, true);
    };
  }, [isOpen, onClose, updatePosition]);

  const popoverNode = isOpen ? (
    <span
      ref={popoverRef}
      role="tooltip"
      data-court-info-popover={id}
      data-popover-placement={position.placement}
      data-court-no-drag="true"
      style={{
        position: 'fixed',
        top: `${position.top}px`,
        left: `${position.left}px`,
        maxWidth: `${position.maxWidth}px`,
        width: 'max-content',
        color: '#999494',
      }}
      className="z-[120] rounded-[10px] bg-white dark:bg-slate-800 border border-slate-100 dark:border-slate-700 shadow-[0_8px_24px_rgba(0,0,0,0.12)] px-3 py-2 text-[10px] font-normal leading-[1.35] text-left whitespace-normal break-words pointer-events-auto font-['Source_Sans_3',system-ui,sans-serif]"
    >
      {text}
    </span>
  ) : null;

  return (
    <span className="relative inline-flex items-center">
      <button
        ref={triggerRef}
        type="button"
        data-court-info-trigger={id}
        aria-label="Más información"
        aria-expanded={isOpen}
        onClick={onToggle}
        className="inline-flex items-center justify-center w-4 h-4 rounded-full text-[#1D74C8] hover:text-[#15599C] cursor-pointer transition-colors"
      >
        <Info size={14} strokeWidth={2} />
      </button>

      {popoverNode &&
        (typeof document !== 'undefined' && document.body
          ? createPortal(popoverNode, document.body)
          : popoverNode)}
    </span>
  );
};
