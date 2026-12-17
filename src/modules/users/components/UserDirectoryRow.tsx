import React from 'react';
import { cn } from '../../../lib/utils';
import { getCachedComplejoDocSnapshot } from '../../../lib/catalogs/catalogCache';
import { buildWhatsappUrl, resolveComplexPhoneCountryCode } from '../../../shared/phone';
import type { UserDirectoryListItem } from '../types/users.types';

export interface UserDirectoryRowProps {
  item: UserDirectoryListItem;
  onClick: (item: UserDirectoryListItem) => void;
}

function resolveDaysBadgeColorClass(days: number): string {
  if (days <= 15) return 'bg-[#129D44]';
  if (days <= 30) return 'bg-[#F2B90F]';
  if (days <= 60) return 'bg-[#F2780F]';
  return 'bg-[#E53E3E]';
}

function buildWhatsAppUrl(phone: string, countryCode?: string | null): string | null {
  return buildWhatsappUrl(phone, { countryCode });
}

export const DIRECTORY_GRID_COLUMNS =
  'grid-cols-[minmax(112px,1.55fr)_minmax(46px,0.7fr)_minmax(46px,0.7fr)_minmax(76px,1.05fr)_minmax(50px,0.75fr)]';

export const UserDirectoryRow: React.FC<UserDirectoryRowProps> = ({ item, onClick }) => {
  const countryCode = item.complexId
    ? resolveComplexPhoneCountryCode(getCachedComplejoDocSnapshot(item.complexId)?.data)
    : null;
  const waUrl = item.phone ? buildWhatsAppUrl(item.phone, countryCode) : null;

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={() => onClick(item)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onClick(item);
        }
      }}
      className={cn(
        'grid items-center gap-1.5 sm:gap-3 px-4 sm:px-5 py-3 hover:bg-black/[0.015] dark:hover:bg-slate-800/40 active:bg-black/[0.03] transition-colors cursor-pointer text-left w-full',
        DIRECTORY_GRID_COLUMNS
      )}
    >
      {/* Usuario: Nombre (9.5px bold #999494) + Teléfono debajo (9.5px regular #129D44) */}
      <div className="min-w-0 pr-1 flex flex-col">
        <span className="text-[9.5px] md:text-xs font-bold text-[#999494] dark:text-slate-200 leading-tight truncate">
          {item.name}
        </span>
        {waUrl ? (
          <a
            href={waUrl}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => e.stopPropagation()}
            title={`Abrir WhatsApp con ${item.name}`}
            className="text-[9.5px] md:text-[11px] font-normal text-[#129D44] hover:underline leading-tight mt-0.5 truncate inline-block max-w-full"
          >
            {item.phone}
          </a>
        ) : item.phone ? (
          <span className="text-[9.5px] md:text-[11px] font-normal text-[#999494] dark:text-slate-400 leading-tight mt-0.5 truncate inline-block max-w-full">
            {item.phone}
          </span>
        ) : (
          <span className="text-[9.5px] md:text-[11px] font-normal text-[#999494] dark:text-slate-500 leading-tight mt-0.5">
            -
          </span>
        )}
      </div>

      {/* Reservas */}
      <div className="text-[9.5px] md:text-xs font-normal text-[#999494] dark:text-slate-300 text-center tabular-nums">
        {item.reservas}
      </div>

      {/* Jugados */}
      <div className="text-[9.5px] md:text-xs font-normal text-[#999494] dark:text-slate-300 text-center tabular-nums">
        {item.jugados}
      </div>

      {/* Días sin jugar */}
      <div className="flex items-center justify-center">
        {item.sinJugarDays !== null ? (
          <span
            className={cn(
              'inline-flex items-center justify-center px-2.5 py-[3px] rounded-full text-white text-[8.5px] md:text-[10px] font-medium leading-tight tabular-nums whitespace-nowrap',
              resolveDaysBadgeColorClass(item.sinJugarDays)
            )}
          >
            Hace {item.sinJugarDays}d
          </span>
        ) : (
          <span className="text-[9.5px] md:text-xs font-normal text-[#999494] dark:text-slate-500">
            -
          </span>
        )}
      </div>

      {/* Actividad */}
      <div className="text-[9.5px] md:text-xs font-normal text-[#999494] dark:text-slate-300 text-center tabular-nums">
        {item.actividadFormatted || '-'}
      </div>
    </div>
  );
};
