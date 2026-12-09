import React, { useEffect, useRef } from 'react';
import { Loader2 } from 'lucide-react';
import { cn } from '../../../lib/utils';
import type { UserDirectoryListItem } from '../types/users.types';
import { DIRECTORY_GRID_COLUMNS, UserDirectoryRow } from './UserDirectoryRow';

export interface UsersDirectoryTableProps {
  items: UserDirectoryListItem[];
  loading: boolean;
  loadingMore: boolean;
  hasMore: boolean;
  error: { message: string } | null;
  onSelectItem: (item: UserDirectoryListItem) => void;
  onLoadMore: () => void;
  onRetry: () => void;
}

export const UsersDirectoryTable: React.FC<UsersDirectoryTableProps> = ({
  items,
  loading,
  loadingMore,
  hasMore,
  error,
  onSelectItem,
  onLoadMore,
  onRetry,
}) => {
  const sentinelRef = useRef<HTMLDivElement>(null);
  const onLoadMoreRef = useRef(onLoadMore);
  onLoadMoreRef.current = onLoadMore;

  useEffect(() => {
    if (!hasMore || loading || loadingMore || error) return;
    const node = sentinelRef.current;
    if (!node || typeof IntersectionObserver === 'undefined') return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          onLoadMoreRef.current();
        }
      },
      { rootMargin: '160px 0px' }
    );

    observer.observe(node);
    return () => observer.disconnect();
  }, [hasMore, loading, loadingMore, error, items.length]);

  useEffect(() => {
    if (!hasMore || loading || loadingMore || error) return;

    const handleScrollCheck = () => {
      const node = sentinelRef.current;
      if (!node) return;
      const rect = node.getBoundingClientRect();
      if (rect.top <= window.innerHeight + 160) {
        onLoadMoreRef.current();
      }
    };

    const mainScrollEl =
      typeof document !== 'undefined' ? document.getElementById('main-scroll') : null;
    window.addEventListener('scroll', handleScrollCheck, { passive: true });
    mainScrollEl?.addEventListener('scroll', handleScrollCheck, { passive: true });
    return () => {
      window.removeEventListener('scroll', handleScrollCheck);
      mainScrollEl?.removeEventListener('scroll', handleScrollCheck);
    };
  }, [hasMore, loading, loadingMore, error]);

  return (
    <div className="flex flex-col flex-1 min-h-0">
      {/* Encabezado de columnas */}
      <div
        className={cn(
          'grid items-center gap-1.5 sm:gap-3 px-4 sm:px-5 py-2.5 border-b border-black/[0.06] dark:border-slate-800 bg-[#FFFFFF] dark:bg-slate-900 sticky top-0 z-10',
          DIRECTORY_GRID_COLUMNS
        )}
      >
        <div className="text-[10px] md:text-xs font-bold text-[#535353] dark:text-slate-200 text-left">
          Usuario
        </div>
        <div className="text-[10px] md:text-xs font-bold text-[#535353] dark:text-slate-200 text-center">
          Reservas
        </div>
        <div className="text-[10px] md:text-xs font-bold text-[#535353] dark:text-slate-200 text-center">
          Jugados
        </div>
        <div className="text-[10px] md:text-xs font-bold text-[#535353] dark:text-slate-200 text-center whitespace-nowrap">
          Días sin jugar
        </div>
        <div className="text-[10px] md:text-xs font-bold text-[#535353] dark:text-slate-200 text-center">
          Actividad
        </div>
      </div>

      {/* Estado de error */}
      {error && (
        <div className="mx-4 my-3 p-3 rounded-xl bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900/50 flex items-center justify-between gap-3 text-xs text-red-700 dark:text-red-300">
          <span>{error.message || 'No se pudo cargar el listado de usuarios.'}</span>
          <button
            type="button"
            onClick={onRetry}
            className="px-3 py-1 rounded-lg bg-red-600 hover:bg-red-700 text-white font-semibold cursor-pointer shrink-0"
          >
            Reintentar
          </button>
        </div>
      )}

      {/* Carga inicial */}
      {loading && items.length === 0 ? (
        <div className="divide-y divide-black/[0.04] dark:divide-slate-800/60 px-4 sm:px-5 py-2">
          {Array.from({ length: 6 }).map((_, idx) => (
            <div key={idx} className="py-3.5 flex items-center justify-between gap-4 animate-pulse">
              <div className="space-y-1.5 flex-1">
                <div className="h-2.5 w-28 bg-slate-200 dark:bg-slate-800 rounded" />
                <div className="h-2.5 w-20 bg-slate-100 dark:bg-slate-800/60 rounded" />
              </div>
              <div className="h-2.5 w-6 bg-slate-200 dark:bg-slate-800 rounded" />
              <div className="h-2.5 w-6 bg-slate-200 dark:bg-slate-800 rounded" />
              <div className="h-5 w-14 bg-slate-200 dark:bg-slate-800 rounded-full" />
              <div className="h-2.5 w-8 bg-slate-200 dark:bg-slate-800 rounded" />
            </div>
          ))}
        </div>
      ) : items.length === 0 && !error ? (
        <div className="px-4 py-12 text-center text-[#999494] dark:text-slate-500 text-xs">
          No se encontraron usuarios con los filtros seleccionados.
        </div>
      ) : (
        <div className="divide-y divide-black/[0.04] dark:divide-slate-800/60">
          {items.map((item) => (
            <UserDirectoryRow
              key={item.id}
              item={item}
              onClick={onSelectItem}
            />
          ))}
        </div>
      )}

      {/* Centinela de scroll infinito + fallback manual */}
      <div ref={sentinelRef} className="py-3 flex flex-col items-center justify-center">
        {loadingMore && (
          <div className="inline-flex items-center gap-1.5 text-[11px] text-[#999494] dark:text-slate-400">
            <Loader2 size={13} className="animate-spin text-[#129D44]" />
            <span>Cargando más usuarios...</span>
          </div>
        )}
        {!loading && !loadingMore && hasMore && (
          <button
            type="button"
            onClick={onLoadMore}
            className="text-[10.5px] font-medium text-[#999494] hover:text-[#535353] dark:text-slate-400 dark:hover:text-slate-200 cursor-pointer py-1 px-3 rounded-lg transition-colors"
          >
            Cargar más usuarios
          </button>
        )}
      </div>

      {/* Espaciador inferior sobre navbar móvil y FAB */}
      <div aria-hidden="true" className="h-20" />
    </div>
  );
};
