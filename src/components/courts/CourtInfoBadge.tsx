import React, { useEffect, useRef } from 'react';
import { Info } from 'lucide-react';
import { cn } from '../../lib/utils';

interface CourtInfoBadgeProps {
  id: string;
  text: string;
  isOpen: boolean;
  onToggle: () => void;
  onClose: () => void;
  align?: 'left' | 'right' | 'center';
}

export const CourtInfoBadge: React.FC<CourtInfoBadgeProps> = ({
  id,
  text,
  isOpen,
  onToggle,
  onClose,
  align = 'left',
}) => {
  const containerRef = useRef<HTMLSpanElement | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    const handleOutside = (event: MouseEvent | TouchEvent) => {
      const target = event.target as Node | null;
      if (containerRef.current && target && !containerRef.current.contains(target)) {
        onClose();
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('touchstart', handleOutside);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('touchstart', handleOutside);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen, onClose]);

  return (
    <span ref={containerRef} className="relative inline-flex items-center">
      <button
        type="button"
        data-court-info-trigger={id}
        aria-label="Más información"
        aria-expanded={isOpen}
        onClick={onToggle}
        className="inline-flex items-center justify-center w-4 h-4 rounded-full text-[#1D74C8] hover:text-[#15599C] cursor-pointer transition-colors"
      >
        <Info size={14} strokeWidth={2} />
      </button>

      {isOpen && (
        <span
          role="tooltip"
          data-court-info-popover={id}
          style={{ color: '#999494' }}
          className={cn(
            'absolute bottom-[calc(100%+6px)] z-[65] w-[220px] sm:w-[250px] rounded-[10px] bg-white dark:bg-slate-800 border border-slate-100 dark:border-slate-700 shadow-[0_8px_24px_rgba(0,0,0,0.12)] px-3 py-2 text-[10px] font-normal leading-[1.35] text-left',
            align === 'right'
              ? 'right-0'
              : align === 'center'
              ? 'left-1/2 -translate-x-1/2'
              : 'left-0'
          )}
        >
          {text}
        </span>
      )}
    </span>
  );
};
