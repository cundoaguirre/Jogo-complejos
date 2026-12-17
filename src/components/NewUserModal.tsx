import React, { useEffect, useMemo, useRef, useState } from 'react';
import { motion } from 'motion/react';
import {
  AlertCircle,
  Calendar,
  Mail,
  MapPin,
  Share2,
  Trash2,
  User as UserIcon,
  X,
} from 'lucide-react';
import type { User } from '../types';
import { normalizePhoneNumber } from '../lib/crmActivityIndex';
import { getCachedComplejoDocSnapshot } from '../lib/catalogs/catalogCache';
import { isValidEmailFormat } from '../lib/complexOnboarding';
import {
  normalizePhoneCountryCode,
  resolveComplexPhoneCountryCode,
  resolveInitialPhoneCountry,
  toE164Phone,
  validateStructuredPhoneInput,
} from '../shared/phone';
import { cn } from '../lib/utils';
import { ConfirmDeleteCardModal } from './ConfirmDeleteCardModal';
import { toCanonicalGender } from './UserFormModal';
import { PhoneInput } from './shared/PhoneInput';

export interface NewUserModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSave: (user: any) => Promise<string | void> | void;
  onDelete?: (userId: string | number) => Promise<void> | void;
  initialData?: User | null;
  isEdit?: boolean;
  existingUsers?: User[];
  complexId?: string;
  countryCode?: string | null;
  deleteWarningInfo?: {
    hasDebt?: boolean;
    debtAmount?: number;
    futureBookingsCount?: number;
  };
}

export const NewUserModal = ({
  isOpen,
  onClose,
  onSave,
  onDelete,
  initialData = null,
  isEdit = false,
  existingUsers = [],
  complexId = '',
  countryCode,
  deleteWarningInfo,
}: NewUserModalProps) => {
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const isFromJogoInitial = Boolean(
    initialData?.acquisitionChannel === 'Jogo' ||
      initialData?.acquisitionChannel?.toLowerCase() === 'jogo' ||
      (initialData as any)?.createdSource === 'jogo' ||
      (initialData as any)?.originSource === 'jogo'
  );
  const [formData, setFormData] = useState({
    name: '',
    phone: '',
    email: '',
    address: '',
    gender: toCanonicalGender(initialData?.gender),
    acquisitionChannel: isFromJogoInitial ? 'Jogo' : '',
    category: initialData?.category || 'jugador',
    birthDate: '',
  });
  const [phoneCountryCode, setPhoneCountryCode] = useState<string>('');
  const [phoneError, setPhoneError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);

  const resolvedComplexId = String(complexId || (initialData as any)?.complexId || '').trim();
  const cachedComplexData = resolvedComplexId
    ? getCachedComplejoDocSnapshot(resolvedComplexId)?.data
    : null;
  const effectiveComplexContext = useMemo(
    () => ({
      ...(cachedComplexData || {}),
      ...(countryCode ? { countryCode } : {}),
    }),
    [cachedComplexData, countryCode]
  );
  const initialStoredPhone = isEdit ? String(initialData?.phone || '').trim() : '';

  useEffect(() => {
    if (isOpen) {
      const isJogo = Boolean(
        initialData?.acquisitionChannel === 'Jogo' ||
          initialData?.acquisitionChannel?.toLowerCase() === 'jogo' ||
          (initialData as any)?.createdSource === 'jogo' ||
          (initialData as any)?.originSource === 'jogo'
      );
      const nextPhone = initialData?.phone || '';
      setFormData({
        name: initialData?.name || '',
        phone: nextPhone,
        email: initialData?.email || '',
        address: initialData?.address || initialData?.city || '',
        gender: toCanonicalGender(initialData?.gender),
        acquisitionChannel: isJogo ? 'Jogo' : initialData?.acquisitionChannel || '',
        category: initialData?.category || 'jugador',
        birthDate: initialData?.birthDate || '',
      });
      setPhoneCountryCode(
        resolveInitialPhoneCountry({
          explicitCountryCode: countryCode,
          existingPhone: nextPhone,
          complexContext: cachedComplexData,
        }) || ''
      );
      setPhoneError(null);
      setError(null);
      setIsSubmitting(false);
      setIsDeleting(false);
      setShowDeleteConfirm(false);

      if (!isEdit) {
        const timer = setTimeout(() => {
          nameInputRef.current?.focus();
        }, 100);
        return () => clearTimeout(timer);
      }
    }
  }, [isOpen, initialData, isEdit, countryCode]);

  const isAcquiredByJogo =
    formData.acquisitionChannel === 'Jogo' ||
    initialData?.acquisitionChannel === 'Jogo' ||
    (initialData as any)?.createdSource === 'jogo';

  if (!isOpen) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setPhoneError(null);

    const trimmedName = formData.name.trim();
    const trimmedPhone = formData.phone.trim();
    const trimmedEmail = formData.email.trim();

    if (!trimmedName) {
      setError('El nombre y apellido es obligatorio.');
      return;
    }
    if (!trimmedPhone) {
      setPhoneError('El teléfono es obligatorio.');
      setError('El teléfono es obligatorio.');
      return;
    }
    if (trimmedEmail && !isValidEmailFormat(trimmedEmail)) {
      setError('Ingresá un correo electrónico válido.');
      return;
    }

    const effectiveCountryCode =
      normalizePhoneCountryCode(phoneCountryCode) ??
      normalizePhoneCountryCode(countryCode) ??
      resolveComplexPhoneCountryCode(cachedComplexData) ??
      resolveInitialPhoneCountry({
        existingPhone: trimmedPhone,
        complexContext: effectiveComplexContext,
      });

    const isUntouchedLegacyPhone = Boolean(
      isEdit && initialStoredPhone && trimmedPhone === initialStoredPhone
    );

    let persistedPhone = trimmedPhone;
    if (!isUntouchedLegacyPhone) {
      const phoneValidation = validateStructuredPhoneInput({
        rawInput: trimmedPhone,
        countryCode: effectiveCountryCode,
        complexContext: effectiveComplexContext,
      });
      if (!phoneValidation.isValid) {
        const msg =
          phoneValidation.errorMessage ||
          'Ingresá un número de teléfono válido con su código de país.';
        setPhoneError(msg);
        setError(msg);
        return;
      }
      persistedPhone =
        phoneValidation.normalizedE164 ||
        toE164Phone(trimmedPhone, effectiveCountryCode) ||
        trimmedPhone;
    }

    // Comprobar colisión de teléfono dentro de la sede activa
    const normPhone = normalizePhoneNumber(persistedPhone, { countryCode: effectiveCountryCode });
    if (normPhone && Array.isArray(existingUsers) && existingUsers.length > 0) {
      const currentId = initialData?.id ? String(initialData.id) : null;
      const initialNormPhone = initialData?.phone
        ? normalizePhoneNumber(initialData.phone, { countryCode: effectiveCountryCode })
        : null;
      const duplicate = existingUsers.find((u) => {
        if (currentId && String(u.id) === currentId) return false;
        if (u.isDerived || String(u.id).startsWith('derived_')) return false;
        if (
          initialNormPhone &&
          initialNormPhone === normPhone &&
          ((u.canonicalId && initialData?.canonicalId && u.canonicalId === initialData.canonicalId) ||
            (Array.isArray(u.historicalIds) && currentId && u.historicalIds.includes(currentId)) ||
            String(initialData?.id || '').startsWith('derived_'))
        ) {
          return false;
        }
        return normalizePhoneNumber(u.phone, { countryCode: effectiveCountryCode }) === normPhone;
      });
      if (duplicate) {
        setError(
          `Ya existe otro jugador registrado con este número de teléfono (${duplicate.name || 'Ficha existente'}) en el complejo.`
        );
        return;
      }
    }

    try {
      setIsSubmitting(true);
      await onSave({
        name: trimmedName,
        phone: persistedPhone,
        email: trimmedEmail,
        address: formData.address.trim(),
        city: formData.address.trim(), // Compatibilidad hacia atrás
        gender: formData.gender === 'femenino' ? 'femenino' : 'masculino',
        acquisitionChannel: isAcquiredByJogo ? 'Jogo' : formData.acquisitionChannel || 'WhatsApp',
        category: formData.category || 'jugador',
        preferredFoot: isEdit ? initialData?.preferredFoot || '' : '',
        birthDate: formData.birthDate || '',
        notes: isEdit ? initialData?.notes || '' : '',
      });
      onClose();
    } catch (err: any) {
      console.error('Error al guardar jugador:', err);
      setError(err?.message || 'Error al guardar los datos del jugador. Por favor intente nuevamente.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleDeleteUserClick = () => {
    if (!initialData?.id || !onDelete) return;
    setError(null);
    setShowDeleteConfirm(true);
  };

  const handleConfirmDeleteUser = async () => {
    if (!initialData?.id || !onDelete) return;
    try {
      setIsDeleting(true);
      setError(null);
      await onDelete(initialData.id);
      setShowDeleteConfirm(false);
      onClose();
    } catch (err: any) {
      console.error('Error al ocultar usuario de la sede:', err);
      setError(err?.message || 'Error al eliminar el usuario de la sede.');
    } finally {
      setIsDeleting(false);
    }
  };

  const isMasculino = formData.gender === 'masculino';
  const isFemenino = formData.gender === 'femenino';
  const isCapitan =
    (formData.category || '').toLowerCase() === 'capitán' ||
    (formData.category || '').toLowerCase() === 'capitan';
  const isJugador = !isCapitan;

  return (
    <div
      className="fixed inset-0 bg-black/60 z-[90] flex items-center justify-center p-3 sm:p-4 pointer-events-auto"
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!isSubmitting) onClose();
      }}
    >
      <motion.div
        initial={{ opacity: 0, scale: 0.95 }}
        animate={{ opacity: 1, scale: 1 }}
        onClick={(e) => e.stopPropagation()}
        className="bg-white dark:bg-slate-900 rounded-2xl w-full max-w-lg shadow-2xl flex flex-col max-h-[92vh] md:max-h-[85vh] border border-gray-100 dark:border-slate-800 pointer-events-auto"
      >
        <div className="p-4 sm:p-5 border-b border-gray-100 dark:border-slate-800 flex justify-between items-center shrink-0">
          <div>
            <h3 className="font-bold text-base sm:text-lg text-gray-900 dark:text-white">
              {isEdit ? 'Editar perfil' : 'Nuevo Usuario'}
            </h3>
            <p className="text-[11px] sm:text-xs text-gray-500 dark:text-gray-400">
              {isEdit ? 'Modificar datos del jugador en la sede activa' : 'Alta de jugador o cliente para la sede activa'}
            </p>
          </div>
          <button
            type="button"
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              if (!isSubmitting) onClose();
            }}
            className="text-gray-400 hover:text-gray-600 dark:hover:text-slate-300 cursor-pointer p-1"
          >
            <X size={18} />
          </button>
        </div>

        <form id="new-user-form" onSubmit={handleSubmit} noValidate className="p-3.5 sm:p-5 space-y-2 overflow-y-auto flex-1">
          {error && (
            <div className="p-2.5 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 text-red-700 dark:text-red-300 text-xs rounded-xl flex items-center gap-2">
              <AlertCircle size={15} className="shrink-0 text-red-600 dark:text-red-400" />
              <span>{error}</span>
            </div>
          )}

          {/* Formulario fijo en 2 columnas sin importar pantalla */}
          <div className="grid grid-cols-2 gap-2">
            {/* Fila 1: Nombre y Apellido — Canal de Adquisición */}
            <div className="relative flex items-center">
              <UserIcon size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400 pointer-events-none" />
              <input
                ref={nameInputRef}
                required
                type="text"
                placeholder="Nombre y apellido *"
                autoFocus={false}
                className="w-full h-9 pl-8 pr-2.5 rounded-xl border border-gray-200 dark:border-slate-700 bg-gray-50 dark:bg-slate-800 text-xs font-medium text-gray-900 dark:text-white placeholder:text-gray-400 focus:ring-2 focus:ring-[#129D44] outline-none"
                value={formData.name}
                onChange={(e) => setFormData({ ...formData, name: e.target.value })}
              />
            </div>

            <div className="relative flex items-center">
              <Share2 size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400 pointer-events-none" />
              <select
                value={isAcquiredByJogo ? 'Jogo' : formData.acquisitionChannel}
                disabled={isAcquiredByJogo}
                onChange={(e) => {
                  if (isAcquiredByJogo) return;
                  setFormData({ ...formData, acquisitionChannel: e.target.value });
                }}
                className={cn(
                  'w-full h-9 pl-8 pr-2.5 rounded-xl border border-gray-200 dark:border-slate-700 text-xs font-medium focus:ring-2 focus:ring-[#129D44] outline-none',
                  isAcquiredByJogo
                    ? 'opacity-60 bg-gray-100 dark:bg-slate-800 cursor-not-allowed text-emerald-700 dark:text-emerald-400 font-bold'
                    : !formData.acquisitionChannel
                    ? 'bg-gray-50 dark:bg-slate-800 text-gray-400'
                    : 'bg-gray-50 dark:bg-slate-800 text-gray-900 dark:text-white'
                )}
              >
                <option value="" className="text-gray-400">
                  Canal de adquisición
                </option>
                <option value="Jogo" className="text-gray-900 dark:text-white">
                  Jogo
                </option>
                <option value="WhatsApp" className="text-gray-900 dark:text-white">
                  WhatsApp
                </option>
                <option value="Referido" className="text-gray-900 dark:text-white">
                  Referido
                </option>
                <option value="Instagram (Ig)" className="text-gray-900 dark:text-white">
                  Instagram (Ig)
                </option>
                <option value="Facebook (Fb)" className="text-gray-900 dark:text-white">
                  Facebook (Fb)
                </option>
                <option value="TikTok" className="text-gray-900 dark:text-white">
                  TikTok
                </option>
                <option value="Inbound" className="text-gray-900 dark:text-white">
                  Inbound
                </option>
                <option value="Outbound" className="text-gray-900 dark:text-white">
                  Outbound
                </option>
                <option value="Evento" className="text-gray-900 dark:text-white">
                  Evento
                </option>
                <option value="Cliente Presencial" className="text-gray-900 dark:text-white">
                  Cliente Presencial
                </option>
              </select>
            </div>

            {/* Fila 2: Teléfono — Email */}
            <div className="min-w-0">
              <PhoneInput
                id="new-user-phone"
                variant="modal"
                compact={true}
                ariaLabel="Teléfono del jugador"
                placeholder="Teléfono *"
                value={formData.phone}
                countryCode={phoneCountryCode || null}
                complexContext={effectiveComplexContext}
                disabled={isSubmitting || isDeleting}
                isHistoricalValue={Boolean(isEdit && initialStoredPhone)}
                historicalDirty={Boolean(
                  isEdit && initialStoredPhone && formData.phone.trim() !== initialStoredPhone
                )}
                onChange={(nextValue, meta) => {
                  setFormData((prev) => ({ ...prev, phone: nextValue }));
                  if (meta.countryCode) {
                    setPhoneCountryCode(meta.countryCode);
                  }
                  if (phoneError) setPhoneError(null);
                  if (error) setError(null);
                }}
                onCountryChange={(nextCountryCode) => {
                  setPhoneCountryCode(nextCountryCode);
                  if (phoneError) setPhoneError(null);
                  if (error) setError(null);
                }}
                error={phoneError}
              />
            </div>

            <div className="relative flex items-center">
              <Mail size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400 pointer-events-none" />
              <input
                type="email"
                placeholder="Email (opcional)"
                className="w-full h-9 pl-8 pr-2.5 rounded-xl border border-gray-200 dark:border-slate-700 bg-gray-50 dark:bg-slate-800 text-xs font-medium text-gray-900 dark:text-white placeholder:text-gray-400 focus:ring-2 focus:ring-[#129D44] outline-none"
                value={formData.email}
                onChange={(e) => setFormData({ ...formData, email: e.target.value })}
              />
            </div>

            {/* Fila 3: Género — Categoría */}
            <div className="grid grid-cols-2 gap-1 p-0.5 bg-gray-100 dark:bg-slate-800 rounded-xl h-9 items-center">
              <button
                type="button"
                onClick={() => setFormData((prev) => ({ ...prev, gender: 'masculino' }))}
                className={cn(
                  'h-full rounded-lg text-xs transition-all flex items-center justify-center cursor-pointer',
                  isMasculino
                    ? 'bg-white dark:bg-slate-700 text-gray-900 dark:text-white shadow-xs font-bold'
                    : 'text-gray-500 hover:text-gray-700 dark:text-gray-400 font-medium'
                )}
              >
                Masculino
              </button>
              <button
                type="button"
                onClick={() => setFormData((prev) => ({ ...prev, gender: 'femenino' }))}
                className={cn(
                  'h-full rounded-lg text-xs transition-all flex items-center justify-center cursor-pointer',
                  isFemenino
                    ? 'bg-white dark:bg-slate-700 text-gray-900 dark:text-white shadow-xs font-bold'
                    : 'text-gray-500 hover:text-gray-700 dark:text-gray-400 font-medium'
                )}
              >
                Femenino
              </button>
            </div>

            <div className="grid grid-cols-2 gap-1 p-0.5 bg-gray-100 dark:bg-slate-800 rounded-xl h-9 items-center">
              <button
                type="button"
                onClick={() => setFormData((prev) => ({ ...prev, category: 'jugador' }))}
                className={cn(
                  'h-full rounded-lg text-xs transition-all flex items-center justify-center cursor-pointer',
                  isJugador
                    ? 'bg-white dark:bg-slate-700 text-gray-900 dark:text-white shadow-xs font-bold'
                    : 'text-gray-500 hover:text-gray-700 dark:text-gray-400 font-medium'
                )}
              >
                Jugador
              </button>
              <button
                type="button"
                onClick={() => setFormData((prev) => ({ ...prev, category: 'capitán' }))}
                className={cn(
                  'h-full rounded-lg text-xs transition-all flex items-center justify-center cursor-pointer',
                  isCapitan
                    ? 'bg-white dark:bg-slate-700 text-gray-900 dark:text-white shadow-xs font-bold'
                    : 'text-gray-500 hover:text-gray-700 dark:text-gray-400 font-medium'
                )}
              >
                Capitán
              </button>
            </div>

            {/* Fila 4: Dirección — Fecha de nacimiento */}
            <div className="relative flex items-center">
              <MapPin size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400 pointer-events-none" />
              <input
                type="text"
                placeholder="Dirección (opcional)"
                className="w-full h-9 pl-8 pr-2.5 rounded-xl border border-gray-200 dark:border-slate-700 bg-gray-50 dark:bg-slate-800 text-xs font-medium text-gray-900 dark:text-white placeholder:text-gray-400 focus:ring-2 focus:ring-[#129D44] outline-none"
                value={formData.address}
                onChange={(e) => setFormData({ ...formData, address: e.target.value })}
              />
            </div>

            <div className="relative flex items-center">
              <Calendar size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400 pointer-events-none" />
              {!formData.birthDate && (
                <span className="absolute left-8 top-1/2 -translate-y-1/2 text-xs text-gray-400 pointer-events-none select-none">
                  Fecha de nac.
                </span>
              )}
              <input
                type="date"
                className={cn(
                  'w-full h-9 pl-8 pr-7 rounded-xl border border-gray-200 dark:border-slate-700 bg-gray-50 dark:bg-slate-800 text-xs font-medium focus:ring-2 focus:ring-[#129D44] outline-none',
                  !formData.birthDate ? 'text-transparent' : 'text-gray-900 dark:text-white'
                )}
                value={formData.birthDate}
                onChange={(e) => setFormData({ ...formData, birthDate: e.target.value })}
              />
              {formData.birthDate && (
                <button
                  type="button"
                  onClick={() => setFormData((prev) => ({ ...prev, birthDate: '' }))}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600 dark:hover:text-gray-200 p-1 cursor-pointer text-xs font-bold leading-none"
                  title="Borrar fecha"
                >
                  ✕
                </button>
              )}
            </div>
          </div>
        </form>

        <div className="p-3.5 sm:p-4 border-t border-gray-100 dark:border-slate-800 flex items-center justify-between gap-2.5 shrink-0">
          <div>
            {isEdit && initialData?.id && onDelete && (
              <button
                type="button"
                onClick={handleDeleteUserClick}
                disabled={isSubmitting || isDeleting}
                className="px-3 py-2 text-rose-600 hover:text-rose-700 hover:bg-rose-50 dark:hover:bg-rose-950/40 rounded-xl font-bold text-xs sm:text-sm flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50"
              >
                <Trash2 size={15} />
                <span>{isDeleting ? 'Eliminando...' : 'Eliminar usuario'}</span>
              </button>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              disabled={isSubmitting || isDeleting}
              className="px-4 py-2 text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-slate-800 rounded-xl font-medium cursor-pointer disabled:opacity-50 text-xs sm:text-sm"
            >
              Cancelar
            </button>
            <button
              type="submit"
              form="new-user-form"
              disabled={!formData.name || !formData.phone || isSubmitting || isDeleting}
              className="px-5 py-2 bg-[#129D44] text-white rounded-xl font-bold hover:bg-[#129D44]/90 disabled:opacity-50 cursor-pointer shadow-md shadow-emerald-900/10 flex items-center gap-2 text-xs sm:text-sm"
            >
              {isSubmitting ? 'Guardando...' : isEdit ? 'Guardar cambios' : 'Guardar Usuario'}
            </button>
          </div>
        </div>
      </motion.div>
      <ConfirmDeleteCardModal
        isOpen={showDeleteConfirm}
        onClose={() => {
          if (!isDeleting) {
            setError(null);
            setShowDeleteConfirm(false);
          }
        }}
        onConfirm={handleConfirmDeleteUser}
        targetName={initialData?.name || formData.name || 'este usuario'}
        warningNote={
          deleteWarningInfo?.hasDebt
            ? `Saldo pendiente: $${Number(deleteWarningInfo.debtAmount || 0).toLocaleString('es-AR')}`
            : Number(deleteWarningInfo?.futureBookingsCount || 0) > 0
            ? `${deleteWarningInfo?.futureBookingsCount} reserva(s) próxima(s) en agenda`
            : null
        }
        errorMessage={error}
        isDeleting={isDeleting}
      />
    </div>
  );
};
