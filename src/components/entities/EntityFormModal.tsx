import React, { useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { AlertCircle, Trash2, X } from 'lucide-react';
import type { ExpenseEntity, ExpenseEntityType } from '../../types';
import { saveExpenseEntityInFirestore, deleteExpenseEntityInFirestore } from '../../lib/firestoreSync';
import { cn } from '../../lib/utils';

export interface EntityFormState {
  id?: string;
  name: string;
  type: ExpenseEntityType;
  location: string;
  cuit: string;
  phone: string;
  email: string;
  notes: string;
  status: 'activo' | 'inactivo';
}

const createEmptyEntityForm = (initialName = ''): EntityFormState => ({
  id: undefined,
  name: initialName,
  type: 'Empresa',
  location: '',
  cuit: '',
  phone: '',
  email: '',
  notes: '',
  status: 'activo',
});

const ENTITY_TYPE_OPTIONS: Array<{
  type: ExpenseEntityType;
  label: string;
  activeClass: string;
}> = [
  { type: 'Empresa', label: 'Empresa', activeClass: 'bg-[#062EFC] text-white shadow-2xs' },
  { type: 'Sector Público', label: 'S. Público', activeClass: 'bg-[#eab308] text-slate-900 shadow-2xs' },
  { type: 'Persona', label: 'Persona', activeClass: 'bg-[#cbd5e1] text-slate-800 shadow-2xs' },
  { type: 'ONG', label: 'ONG', activeClass: 'bg-[#9333ea] text-white shadow-2xs' },
  { type: 'Otro', label: 'Otro', activeClass: 'bg-[#ef4444] text-white shadow-2xs' },
];

export interface EntityFormModalProps {
  isOpen: boolean;
  complexId: string;
  mode: 'create' | 'edit';
  initialEntity?: ExpenseEntity | null;
  initialName?: string;
  onClose: () => void;
  onSaved?: (entity: ExpenseEntity, mode: 'create' | 'edit') => void;
  onDeleted?: (entityId: string) => void;
}

export const EntityFormModal: React.FC<EntityFormModalProps> = ({
  isOpen,
  complexId,
  mode,
  initialEntity,
  initialName = '',
  onClose,
  onSaved,
  onDeleted,
}) => {
  const [form, setForm] = useState<EntityFormState>(() => createEmptyEntityForm(initialName));
  const [error, setError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    setError(null);
    setIsSaving(false);

    if (mode === 'edit' && initialEntity) {
      setForm({
        id: initialEntity.id,
        name: initialEntity.name,
        type: initialEntity.type,
        location: initialEntity.location || '',
        cuit: initialEntity.cuit || '',
        phone: initialEntity.phone || '',
        email: initialEntity.email || '',
        notes: initialEntity.notes || '',
        status: initialEntity.status || 'activo',
      });
    } else {
      setForm(createEmptyEntityForm(initialName));
    }
  }, [isOpen, mode, initialEntity, initialName]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !isSaving) {
        event.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, isSaving, onClose]);

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    const cleanName = form.name.trim();
    if (!cleanName) {
      setError('El nombre de la entidad es obligatorio.');
      return;
    }

    setIsSaving(true);
    setError(null);
    try {
      const savedEntity = await saveExpenseEntityInFirestore(complexId, {
        id: form.id,
        name: cleanName,
        type: form.type,
        location: form.location.trim() || undefined,
        cuit: form.cuit.trim() || undefined,
        phone: form.phone.trim() || undefined,
        email: form.email.trim() || undefined,
        notes: form.notes.trim() || undefined,
        status: form.status,
      });
      onSaved?.(savedEntity, mode);
      onClose();
    } catch (err: any) {
      setError(err?.message || 'Error al guardar la entidad');
    } finally {
      setIsSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!form.id || isSaving) return;
    setIsSaving(true);
    setError(null);
    try {
      await deleteExpenseEntityInFirestore(form.id, complexId);
      onDeleted?.(form.id);
      onClose();
    } catch (err: any) {
      setError(err?.message || 'Error al eliminar entidad');
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <AnimatePresence>
      {isOpen && (
        <div className="fixed inset-0 z-[80] flex items-center justify-center p-3 sm:p-4">
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={() => {
              if (!isSaving) onClose();
            }}
            className="fixed inset-0 bg-black/60 backdrop-blur-xs"
          />
          <motion.div
            initial={{ opacity: 0, scale: 0.95 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.95 }}
            onClick={(event) => event.stopPropagation()}
            className="relative max-w-md w-full p-4 rounded-3xl space-y-2.5 bg-white dark:bg-slate-900 shadow-2xl border border-slate-200 dark:border-slate-800 z-10"
          >
            {/* Cabecera compacta */}
            <div className="flex items-center justify-between pb-1.5 border-b border-slate-100 dark:border-slate-800">
              <h3 className="text-sm font-bold text-slate-800 dark:text-white">
                {mode === 'create' ? 'Nueva entidad' : 'Editar entidad'}
              </h3>
              <div className="flex items-center gap-1.5">
                {mode === 'edit' && form.id && (
                  <button
                    type="button"
                    disabled={isSaving}
                    onClick={handleDelete}
                    className="p-1.5 text-slate-400 hover:text-red-500 dark:hover:text-red-400 rounded-lg hover:bg-red-50 dark:hover:bg-red-950/40 cursor-pointer transition-colors disabled:opacity-50"
                    title="Eliminar entidad"
                  >
                    <Trash2 size={15} />
                  </button>
                )}
                <button
                  type="button"
                  disabled={isSaving}
                  onClick={onClose}
                  className="p-1 text-slate-400 hover:text-slate-600 dark:hover:text-white rounded-full cursor-pointer disabled:opacity-50"
                  aria-label="Cerrar formulario de entidad"
                >
                  <X size={17} />
                </button>
              </div>
            </div>

            {error && (
              <div className="py-1 px-2.5 bg-red-50 dark:bg-red-950/40 text-red-600 dark:text-red-400 rounded-xl text-[11px] font-bold flex items-center gap-1.5">
                <AlertCircle size={14} className="shrink-0" />
                <span className="truncate">{error}</span>
              </div>
            )}

            <form onSubmit={handleSubmit} className="space-y-2.5">
              {/* Fila 1 — Nombre * y CUIT / CUIL */}
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="text-[11px] font-bold text-slate-600 dark:text-slate-300 mb-0.5 block">
                    Nombre *
                  </label>
                  <input
                    type="text"
                    required
                    placeholder="Ej. EDENOR"
                    value={form.name}
                    onChange={(event) => setForm({ ...form, name: event.target.value })}
                    className="w-full h-8.5 px-2.5 py-1 text-xs rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-900 dark:text-white outline-none focus:border-emerald-500"
                  />
                </div>
                <div>
                  <label className="text-[11px] font-bold text-slate-600 dark:text-slate-300 mb-0.5 block">
                    CUIT / CUIL
                  </label>
                  <input
                    type="text"
                    placeholder="30-00000000-0"
                    value={form.cuit}
                    onChange={(event) => setForm({ ...form, cuit: event.target.value })}
                    className="w-full h-8.5 px-2.5 py-1 text-xs font-mono rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-900 dark:text-white outline-none focus:border-emerald-500"
                  />
                </div>
              </div>

              {/* Fila 2 — Dirección / Ubicación */}
              <div>
                <label className="text-[11px] font-bold text-slate-600 dark:text-slate-300 mb-0.5 block">
                  Dirección / Ubicación
                </label>
                <input
                  type="text"
                  placeholder="Calle, número, localidad..."
                  value={form.location}
                  onChange={(event) => setForm({ ...form, location: event.target.value })}
                  className="w-full h-8.5 px-2.5 py-1 text-xs rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-900 dark:text-white outline-none focus:border-emerald-500"
                />
              </div>

              {/* Fila 3 — Teléfono y Correo */}
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="text-[11px] font-bold text-slate-600 dark:text-slate-300 mb-0.5 block">
                    Teléfono
                  </label>
                  <input
                    type="tel"
                    placeholder="11 2345-6789"
                    value={form.phone}
                    onChange={(event) => setForm({ ...form, phone: event.target.value })}
                    className="w-full h-8.5 px-2.5 py-1 text-xs rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-900 dark:text-white outline-none focus:border-emerald-500"
                  />
                </div>
                <div>
                  <label className="text-[11px] font-bold text-slate-600 dark:text-slate-300 mb-0.5 block">
                    Correo
                  </label>
                  <input
                    type="email"
                    placeholder="correo@entidad.com"
                    value={form.email}
                    onChange={(event) => setForm({ ...form, email: event.target.value })}
                    className="w-full h-8.5 px-2.5 py-1 text-xs rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-900 dark:text-white outline-none focus:border-emerald-500"
                  />
                </div>
              </div>

              {/* Fila 4 — Tipo de entidad * */}
              <div>
                <label className="text-[11px] font-bold text-slate-600 dark:text-slate-300 mb-0.5 block">
                  Tipo de entidad *
                </label>
                <div className="grid grid-cols-5 gap-1">
                  {ENTITY_TYPE_OPTIONS.map((option) => {
                    const isSelected = form.type === option.type;
                    return (
                      <button
                        key={`entity-type-${option.type}`}
                        type="button"
                        onClick={() => setForm({ ...form, type: option.type })}
                        className={cn(
                          'py-1.5 px-1 rounded-lg text-[10px] sm:text-[11px] font-bold text-center truncate whitespace-nowrap transition-all cursor-pointer',
                          isSelected
                            ? option.activeClass
                            : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700'
                        )}
                      >
                        {option.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Fila 5 — Observaciones */}
              <div>
                <label className="text-[11px] font-bold text-slate-600 dark:text-slate-300 mb-0.5 block">
                  Observaciones
                </label>
                <input
                  type="text"
                  placeholder="Notas u observaciones opcionales..."
                  value={form.notes}
                  onChange={(event) => setForm({ ...form, notes: event.target.value })}
                  className="w-full h-8.5 px-2.5 py-1 text-xs rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-900 dark:text-white outline-none focus:border-emerald-500"
                />
              </div>

              {/* Fila 6 — Activo / Inactivo */}
              <div className="grid grid-cols-2 gap-1.5 p-0.5 bg-slate-100 dark:bg-slate-800 rounded-xl h-8 items-center">
                <button
                  type="button"
                  onClick={() => setForm({ ...form, status: 'activo' })}
                  className={cn(
                    'h-7 text-xs font-bold rounded-lg transition-all cursor-pointer flex items-center justify-center',
                    form.status === 'activo'
                      ? 'bg-white dark:bg-slate-900 text-[#129D44] shadow-2xs'
                      : 'text-slate-500 hover:text-slate-800 dark:text-slate-400'
                  )}
                >
                  Activo
                </button>
                <button
                  type="button"
                  onClick={() => setForm({ ...form, status: 'inactivo' })}
                  className={cn(
                    'h-7 text-xs font-bold rounded-lg transition-all cursor-pointer flex items-center justify-center',
                    form.status === 'inactivo'
                      ? 'bg-white dark:bg-slate-900 text-red-500 shadow-2xs'
                      : 'text-slate-500 hover:text-slate-800 dark:text-slate-400'
                  )}
                >
                  Inactivo
                </button>
              </div>

              {/* Fila 7 — Botones Cancelar y Guardar */}
              <div className="flex items-center gap-2 pt-1">
                <button
                  type="button"
                  disabled={isSaving}
                  onClick={onClose}
                  className="h-9 flex-1 rounded-xl text-xs font-bold bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-300 transition-colors cursor-pointer disabled:opacity-50"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={isSaving}
                  className="h-9 flex-1 rounded-xl text-xs font-bold bg-[#129D44] hover:bg-[#099609] active:scale-95 text-white shadow-xs transition-all cursor-pointer flex items-center justify-center gap-1.5 disabled:opacity-50"
                >
                  {isSaving
                    ? 'Guardando...'
                    : mode === 'create'
                      ? 'Crear Entidad'
                      : 'Guardar Cambios'}
                </button>
              </div>
            </form>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
};
