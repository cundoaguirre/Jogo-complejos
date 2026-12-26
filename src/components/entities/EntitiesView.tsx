import React, { useEffect, useMemo, useState } from 'react';
import { ArrowLeft, Briefcase, Plus, Search, X } from 'lucide-react';
import { getExpenseEntityTypeBadgeClass, type ExpenseEntity } from '../../types';
import {
  getCachedVenueProfile,
  subscribeToExpenseEntities,
} from '../../lib/firestoreSync';
import {
  buildWhatsappUrl,
  resolveComplexPhoneCountryCode,
} from '../../shared/phone';
import { cn } from '../../lib/utils';
import { EntityFormModal } from './EntityFormModal';

export interface EntitiesViewProps {
  isOpen: boolean;
  complexId: string;
  onClose: () => void;
  isStaff?: boolean;
}

export const EntitiesView: React.FC<EntitiesViewProps> = ({
  isOpen,
  complexId,
  onClose,
  isStaff = false,
}) => {
  const targetId = String(complexId || '').trim();
  const [entities, setEntities] = useState<ExpenseEntity[]>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [toastMessage, setToastMessage] = useState<string | null>(null);

  const [isModalOpen, setIsModalOpen] = useState(false);
  const [modalMode, setModalMode] = useState<'create' | 'edit'>('create');
  const [editingEntity, setEditingEntity] = useState<ExpenseEntity | null>(null);

  const showToast = (msg: string) => {
    setToastMessage(msg);
    setTimeout(() => {
      setToastMessage((prev) => (prev === msg ? null : prev));
    }, 3000);
  };

  useEffect(() => {
    if (!isOpen || !targetId || isStaff) {
      setEntities([]);
      return;
    }

    const unsub = subscribeToExpenseEntities(targetId, (nextEntities) => {
      setEntities(nextEntities);
    });

    return () => {
      unsub();
    };
  }, [isOpen, targetId, isStaff]);

  useEffect(() => {
    if (!isOpen) {
      setSearchQuery('');
      setIsModalOpen(false);
      setEditingEntity(null);
    }
  }, [isOpen]);

  const complexCountryCode = useMemo(() => {
    if (!isOpen || !targetId) return undefined;
    return resolveComplexPhoneCountryCode(getCachedVenueProfile(targetId));
  }, [isOpen, targetId]);

  const filteredEntities = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    if (!query) return entities;
    return entities.filter(
      (entity) =>
        entity.name.toLowerCase().includes(query) ||
        (entity.phone || '').toLowerCase().includes(query) ||
        (entity.email || '').toLowerCase().includes(query) ||
        (entity.cuit || '').toLowerCase().includes(query) ||
        (entity.type || '').toLowerCase().includes(query)
    );
  }, [entities, searchQuery]);

  if (!isOpen || isStaff) return null;

  const handleOpenCreate = () => {
    setEditingEntity(null);
    setModalMode('create');
    setIsModalOpen(true);
  };

  const handleOpenEdit = (entity: ExpenseEntity) => {
    setEditingEntity(entity);
    setModalMode('edit');
    setIsModalOpen(true);
  };

  return (
    <div
      data-no-drawer-swipe="true"
      className="fixed inset-0 z-[60] bg-[#F4F5F7] dark:bg-slate-950 flex flex-col overflow-hidden text-left"
    >
      {/* Header superior siguiendo patrón visual de Jogo */}
      <header className="sticky top-0 z-20 flex items-center justify-between px-4 sm:px-6 py-3.5 border-b border-gray-100 dark:border-slate-800 bg-white/95 dark:bg-slate-900/95 backdrop-blur-sm shrink-0">
        <div className="flex items-center gap-3 min-w-0">
          <button
            type="button"
            onClick={onClose}
            className="p-2 -ml-1 text-gray-600 dark:text-gray-300 hover:text-gray-900 dark:hover:text-white hover:bg-gray-100 dark:hover:bg-slate-800 rounded-full transition-colors cursor-pointer shrink-0"
            aria-label="Volver al menú"
          >
            <ArrowLeft size={20} />
          </button>
          <div className="min-w-0">
            <h1 className="text-base sm:text-lg font-bold text-gray-900 dark:text-white leading-tight truncate">
              Entidades
            </h1>
            <p className="text-[11px] sm:text-xs text-gray-400 dark:text-slate-400 truncate">
              Proveedores, organismos y contactos del complejo
            </p>
          </div>
        </div>
      </header>

      {/* Contenido principal a pantalla completa */}
      <main className="flex-1 overflow-y-auto px-4 sm:px-6 py-5 pb-24">
        <div className="max-w-4xl mx-auto w-full space-y-5">
          {/* Buscador */}
          <div className="relative">
            <Search
              size={18}
              className="absolute left-4 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none"
            />
            <input
              type="text"
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              placeholder="Buscar entidad, teléfono o correo"
              className="w-full pl-11 pr-10 py-3 rounded-full border border-slate-200/90 dark:border-slate-700 bg-white dark:bg-slate-900 text-sm text-slate-900 dark:text-white placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-emerald-500/20 shadow-xs"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                className="absolute right-4 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
                aria-label="Limpiar búsqueda"
              >
                <X size={16} />
              </button>
            )}
          </div>

          {/* Tabla de Entidades */}
          <div className="bg-white dark:bg-slate-900 rounded-3xl border border-slate-200/90 dark:border-slate-800 overflow-hidden shadow-xs">
            <div className="flex items-center px-4 py-2.5 border-b border-slate-100 dark:border-slate-800 text-xs text-slate-500 dark:text-slate-400 font-medium">
              <div className="w-[32%] shrink-0 pr-1">Nombre / Contacto</div>
              <div className="w-[28%] shrink-0 pr-1">Correo</div>
              <div className="w-[20%] shrink-0 text-center">Tipo</div>
              <div className="w-[20%] shrink-0 text-right">CUIT</div>
            </div>

            {filteredEntities.length === 0 ? (
              <div className="py-14 px-4 text-center text-slate-400 text-xs">
                {searchQuery.trim()
                  ? 'No se encontraron entidades para tu búsqueda.'
                  : 'No hay entidades registradas. Creá una tocando el botón inferior.'}
              </div>
            ) : (
              <div className="divide-y divide-slate-100 dark:divide-slate-800">
                {filteredEntities.map((entity, idx) => {
                  const phoneClean = (entity.phone || '').trim();
                  const waUrl =
                    buildWhatsappUrl(phoneClean, { countryCode: complexCountryCode }) ?? '#';

                  return (
                    <div
                      key={`entity-row-${entity.id || idx}-${idx}`}
                      onClick={() => handleOpenEdit(entity)}
                      className="flex items-center px-4 py-3 hover:bg-slate-50/80 dark:hover:bg-slate-800/60 transition cursor-pointer text-xs"
                    >
                      <div className="w-[32%] shrink-0 pr-1 min-w-0">
                        <h5 className="font-bold text-slate-900 dark:text-white truncate">
                          {entity.name}
                        </h5>
                        {phoneClean ? (
                          waUrl !== '#' ? (
                            <a
                              href={waUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              onClick={(event) => event.stopPropagation()}
                              className="text-[#129D44] font-semibold hover:underline truncate block"
                              title="Abrir WhatsApp"
                            >
                              {phoneClean}
                            </a>
                          ) : (
                            <span className="text-slate-600 dark:text-slate-300 font-semibold truncate block">
                              {phoneClean}
                            </span>
                          )
                        ) : (
                          <span className="text-slate-400">—</span>
                        )}
                      </div>

                      <div className="w-[28%] shrink-0 pr-1 text-slate-600 dark:text-slate-300 truncate">
                        {entity.email ? (
                          <span title={entity.email} className="truncate block">
                            {entity.email}
                          </span>
                        ) : (
                          <span className="text-slate-400">—</span>
                        )}
                      </div>

                      <div className="w-[20%] shrink-0 flex justify-center">
                        <span
                          className={cn(
                            'px-2.5 py-0.5 rounded-full text-[11px] font-bold truncate max-w-[100px] text-center',
                            getExpenseEntityTypeBadgeClass(entity.type)
                          )}
                        >
                          {entity.type}
                        </span>
                      </div>

                      <div className="w-[20%] shrink-0 text-right font-mono text-slate-600 dark:text-slate-400 truncate">
                        {entity.cuit ? entity.cuit : <span className="text-slate-400">—</span>}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </main>

      {/* Botón flotante para crear entidad */}
      <div className="fixed right-5 bottom-5 z-30">
        <button
          type="button"
          onClick={handleOpenCreate}
          className="h-14 px-5 rounded-2xl bg-[#129D44] hover:bg-[#099609] active:scale-95 text-white shadow-xl shadow-green-950/20 flex items-center gap-2 cursor-pointer transition-transform text-sm font-bold"
          title="Nueva entidad"
          aria-label="Nueva entidad"
        >
          <Briefcase size={18} strokeWidth={2.2} />
          <Plus size={16} strokeWidth={2.6} />
        </button>
      </div>

      {/* Toast discreto */}
      {toastMessage && (
        <div className="fixed top-18 left-1/2 -translate-x-1/2 z-[90] px-4 py-2 rounded-full bg-slate-900 dark:bg-white text-white dark:text-slate-900 text-xs font-bold shadow-lg pointer-events-none">
          {toastMessage}
        </div>
      )}

      {/* Formulario compartido de Entidades */}
      <EntityFormModal
        isOpen={isModalOpen}
        complexId={targetId}
        mode={modalMode}
        initialEntity={editingEntity}
        onClose={() => setIsModalOpen(false)}
        onSaved={(_saved, savedMode) => {
          showToast(
            savedMode === 'create'
              ? 'Entidad creada exitosamente'
              : 'Entidad actualizada'
          );
        }}
        onDeleted={() => {
          showToast('Entidad eliminada');
        }}
      />
    </div>
  );
};
