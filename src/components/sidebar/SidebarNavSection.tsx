import React, { useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { cn } from '../../lib/utils';
import type {
  SidebarActionId,
  SidebarNavOptionDef,
  SidebarNavSectionDef,
} from './SidebarConfig';

export interface SidebarNavSectionProps {
  section: SidebarNavSectionDef;
  items: SidebarNavOptionDef[];
  isExpanded: boolean;
  onToggle: () => void;
  onSelectItem: (actionId: SidebarActionId) => void;
}

export const SidebarNavSection: React.FC<SidebarNavSectionProps> = ({
  section,
  items,
  isExpanded,
  onToggle,
  onSelectItem,
}) => {
  const [pressedId, setPressedId] = useState<SidebarActionId | null>(null);

  if (items.length === 0) return null;

  return (
    <div className="select-none">
      <button
        type="button"
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          onToggle();
        }}
        aria-expanded={isExpanded}
        className="w-full flex items-center justify-between px-4 py-2 text-left cursor-pointer rounded-md active:bg-slate-100/80 dark:active:bg-slate-800/70 transition-colors"
      >
        <span className="text-[12px] font-bold text-[#999494] dark:text-slate-400 tracking-[0.01em] leading-none">
          {section.label}
        </span>
        <span className="w-5 h-5 flex items-center justify-center shrink-0 text-[#999494] dark:text-slate-400">
          {isExpanded ? (
            <ChevronDown size={15} strokeWidth={2.4} />
          ) : (
            <ChevronRight size={15} strokeWidth={2.4} />
          )}
        </span>
      </button>

      <div
        className={cn(
          'grid transition-[grid-template-rows,opacity] duration-200 ease-out',
          isExpanded ? 'grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0'
        )}
      >
        <div className="overflow-hidden">
          <nav className="pt-0.5 pb-2 space-y-0.5" aria-label={section.label}>
            {items.map((item) => {
              const Icon = item.icon;
              const isPressed = pressedId === item.id;

              return (
                <button
                  key={item.id}
                  type="button"
                  onPointerDown={() => setPressedId(item.id)}
                  onPointerUp={() => setPressedId(null)}
                  onPointerLeave={() => setPressedId(null)}
                  onPointerCancel={() => setPressedId(null)}
                  onClick={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    setPressedId(null);
                    onSelectItem(item.id);
                  }}
                  className={cn(
                    'w-full flex items-center gap-3 px-4 py-2.5 text-left cursor-pointer rounded-md transition-colors',
                    isPressed
                      ? 'bg-slate-100 dark:bg-slate-800'
                      : 'bg-transparent active:bg-slate-100 dark:active:bg-slate-800'
                  )}
                >
                  <span
                    className="w-5 h-5 flex items-center justify-center shrink-0 text-[#535353] dark:text-slate-200"
                    aria-hidden="true"
                  >
                    <Icon
                      size={17}
                      strokeWidth={item.filledIcon ? 1.8 : 2.6}
                      fill={item.filledIcon ? 'currentColor' : 'none'}
                    />
                  </span>
                  <span className="text-[12px] font-bold text-[#535353] dark:text-slate-200 leading-tight truncate">
                    {item.label}
                  </span>
                </button>
              );
            })}
          </nav>
        </div>
      </div>
    </div>
  );
};
