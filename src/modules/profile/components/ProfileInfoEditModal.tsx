import React, { useState } from 'react';
import { Store, X } from 'lucide-react';
import { PhoneInput } from '../../../components/shared/PhoneInput';
import { resolveInitialPhoneCountry } from '../../../shared/phone';
import { cn } from '../../../lib/utils';
import type {
  ComplexInfoDraft,
  ComplexProfileState,
  SaveProfileResult,
} from '../types/profile.types';
import type { SaveInfoMeta } from '../hooks/useComplexProfileMutations';
import { PROFILE_DESCRIPTION_MAX_LENGTH } from '../utils/profileDerivations';

export interface ProfileInfoEditModalProps {
  profile: ComplexProfileState;
  complexContext: Record<string, any> | null | undefined;
  isSaving: boolean;
  phoneError: string | null;
  saveError: string | null;
  onClearPhoneError: () => void;
  onClearErrors: () => void;
  onSave: (draft: ComplexInfoDraft, meta: SaveInfoMeta) => Promise<SaveProfileResult>;
  onClose: () => void;
}

export const ProfileInfoEditModal: React.FC<ProfileInfoEditModalProps> = ({
  profile,
  complexContext,
  isSaving,
  phoneError,
  saveError,
  onClearPhoneError,
  onClearErrors,
  onSave,
  onClose,
}) => {
  const [initialPhone] = useState(() => String(profile.phone || '').trim());
  const [initialDescription] = useState(() => String(profile.description || ''));
  const [phoneCountry, setPhoneCountry] = useState<string>(
    () =>
      resolveInitialPhoneCountry({
        existingPhone: String(profile.phone || '').trim(),
        complexContext: complexContext || profile,
      }) || ''
  );
  const [draft, setDraft] = useState<ComplexInfoDraft>(() => ({
    name: profile.name || '',
    address: profile.address || '',
    alias: profile.alias || '',
    phone: profile.phone || '',
    instagram: profile.instagram || '',
    email: profile.email || '',
    description: profile.description || '',
  }));

  const isLegacyLongDescription = initialDescription.length > PROFILE_DESCRIPTION_MAX_LENGTH;
  const descriptionLength = draft.description.length;
  const isDescriptionOverLimit = descriptionLength > PROFILE_DESCRIPTION_MAX_LENGTH;
  const descriptionEdited = draft.description !== initialDescription;

  const handleClose = () => {
    if (isSaving) return;
    onClearErrors();
    onClose();
  };

  const handleSubmit = async () => {
    const result = await onSave(draft, {
      initialPhone,
      phoneCountry,
      initialDescription,
    });
    if (result.ok) {
      onClose();
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-xs"
      onClick={handleClose}
    >
      <div
        className="bg-white dark:bg-slate-900 w-full max-w-md rounded-[28px] border border-gray-100 dark:border-slate-800 p-6 shadow-2xl relative space-y-4 max-h-[85vh] overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex justify-between items-center pb-2 border-b border-gray-100 dark:border-slate-800">
          <h3 className="font-bold text-xl text-[#535353] dark:text-slate-100">
            Editar perfil
          </h3>
          <button
            type="button"
            onClick={handleClose}
            disabled={isSaving}
            aria-label="Cerrar"
            className="text-[#999494] hover:text-[#535353] dark:hover:text-slate-200 cursor-pointer disabled:opacity-50"
          >
            <X size={20} />
          </button>
        </div>

        {/* Estado honesto de foto de perfil (pendiente de Firebase Storage) */}
        <div className="flex items-center gap-3.5 rounded-2xl bg-[#F9F9F9] dark:bg-slate-800/70 p-3">
          <div
            aria-label="Foto de perfil del complejo"
            className="w-12 h-12 rounded-full bg-white dark:bg-slate-900 flex items-center justify-center shrink-0"
          >
            <Store size={22} strokeWidth={1.75} className="text-[#999494] dark:text-slate-400" />
          </div>
          <p className="text-[11px] leading-snug text-[#999494] dark:text-slate-400">
            La carga de foto de perfil aún no está disponible porque requiere configurar almacenamiento de archivos (Storage).
          </p>
        </div>

        <div className="space-y-3.5">
          <div>
            <label className="block text-xs font-bold text-[#535353] dark:text-slate-300 mb-1">
              Nombre
            </label>
            <input
              value={draft.name}
              onChange={(e) => setDraft({ ...draft, name: e.target.value })}
              className="w-full px-3.5 py-2.5 bg-[#F9F9F9] dark:bg-slate-800 rounded-xl border border-gray-200 dark:border-slate-700 font-medium outline-none focus:ring-2 focus:ring-[#019F3A] text-sm text-[#535353] dark:text-white"
              placeholder="Ej: Complejo Jogo"
            />
          </div>

          <div>
            <label className="block text-xs font-bold text-[#535353] dark:text-slate-300 mb-1">
              Dirección
            </label>
            <input
              value={draft.address}
              onChange={(e) => setDraft({ ...draft, address: e.target.value })}
              className="w-full px-3.5 py-2.5 bg-[#F9F9F9] dark:bg-slate-800 rounded-xl border border-gray-200 dark:border-slate-700 font-medium outline-none focus:ring-2 focus:ring-[#019F3A] text-sm text-[#535353] dark:text-white"
              placeholder="Ej: Av. San Martín 1234"
            />
          </div>

          <div>
            <label className="block text-xs font-bold text-[#535353] dark:text-slate-300 mb-1">
              Alias bancario del complejo
            </label>
            <input
              value={draft.alias}
              onChange={(e) => setDraft({ ...draft, alias: e.target.value })}
              className="w-full px-3.5 py-2.5 bg-[#F9F9F9] dark:bg-slate-800 rounded-xl border border-gray-200 dark:border-slate-700 font-medium outline-none focus:ring-2 focus:ring-[#019F3A] text-sm text-[#535353] dark:text-white"
              placeholder="Ej: complejo.canchas.mp"
            />
          </div>

          <div>
            <label
              htmlFor="venue-info-phone"
              className="block text-xs font-bold text-[#535353] dark:text-slate-300 mb-1"
            >
              Teléfono comercial
            </label>
            <PhoneInput
              id="venue-info-phone"
              variant="modal"
              value={draft.phone}
              countryCode={phoneCountry || null}
              complexContext={complexContext || profile}
              isHistoricalValue={Boolean(initialPhone)}
              historicalDirty={
                Boolean(initialPhone) && String(draft.phone || '').trim() !== initialPhone
              }
              onChange={(nextValue, meta) => {
                setDraft({ ...draft, phone: nextValue });
                if (meta.countryCode) {
                  setPhoneCountry(meta.countryCode);
                }
                if (phoneError) onClearPhoneError();
              }}
              onCountryChange={(nextCountryCode) => {
                setPhoneCountry(nextCountryCode);
                if (phoneError) onClearPhoneError();
              }}
              error={phoneError}
            />
          </div>

          <div>
            <label className="block text-xs font-bold text-[#535353] dark:text-slate-300 mb-1">
              Instagram
            </label>
            <input
              value={draft.instagram}
              onChange={(e) => setDraft({ ...draft, instagram: e.target.value })}
              className="w-full px-3.5 py-2.5 bg-[#F9F9F9] dark:bg-slate-800 rounded-xl border border-gray-200 dark:border-slate-700 font-medium outline-none focus:ring-2 focus:ring-[#019F3A] text-sm text-[#535353] dark:text-white"
              placeholder="Ej: @complejojogo"
            />
          </div>

          <div>
            <label className="block text-xs font-bold text-[#535353] dark:text-slate-300 mb-1">
              Correo electrónico
            </label>
            <input
              type="email"
              value={draft.email}
              onChange={(e) => setDraft({ ...draft, email: e.target.value })}
              className="w-full px-3.5 py-2.5 bg-[#F9F9F9] dark:bg-slate-800 rounded-xl border border-gray-200 dark:border-slate-700 font-medium outline-none focus:ring-2 focus:ring-[#019F3A] text-sm text-[#535353] dark:text-white"
              placeholder="Ej: contacto@complejo.com"
            />
          </div>

          <div>
            <div className="flex items-center justify-between mb-1">
              <label
                htmlFor="venue-info-description"
                className="block text-xs font-bold text-[#535353] dark:text-slate-300"
              >
                Descripción
              </label>
              <span
                className={cn(
                  'text-[11px] tabular-nums',
                  isDescriptionOverLimit && descriptionEdited
                    ? 'font-bold text-red-600 dark:text-red-400'
                    : 'text-[#999494] dark:text-slate-400'
                )}
              >
                {descriptionLength} / {PROFILE_DESCRIPTION_MAX_LENGTH}
              </span>
            </div>
            <textarea
              id="venue-info-description"
              value={draft.description}
              maxLength={isLegacyLongDescription ? undefined : PROFILE_DESCRIPTION_MAX_LENGTH}
              onChange={(e) => {
                setDraft({ ...draft, description: e.target.value });
                if (saveError) onClearErrors();
              }}
              className="w-full px-3.5 py-2 bg-[#F9F9F9] dark:bg-slate-800 rounded-xl border border-gray-200 dark:border-slate-700 font-medium outline-none focus:ring-2 focus:ring-[#019F3A] text-sm text-[#535353] dark:text-white"
              rows={3}
              placeholder="Descripción del complejo y sus instalaciones..."
            />
            {isLegacyLongDescription && (
              <p className="mt-1 text-[11px] text-[#999494] dark:text-slate-400">
                Tu descripción actual supera los {PROFILE_DESCRIPTION_MAX_LENGTH} caracteres y no se recorta automáticamente. Si la editás, deberás ajustarla a ese límite.
              </p>
            )}
          </div>

          {saveError && (
            <div
              role="alert"
              className="px-3 py-2 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 text-xs font-semibold text-red-600 dark:text-red-400"
            >
              {saveError}
            </div>
          )}

          <div className="pt-2 flex flex-col gap-2">
            <button
              type="button"
              onClick={handleSubmit}
              disabled={isSaving}
              className="w-full bg-[#019F3A] hover:bg-[#018530] text-white py-3 rounded-xl font-bold transition-colors cursor-pointer disabled:opacity-50"
            >
              {isSaving ? 'Guardando...' : 'Guardar'}
            </button>
            <button
              type="button"
              onClick={handleClose}
              disabled={isSaving}
              className="w-full py-2.5 text-[#999494] hover:text-[#535353] dark:text-slate-400 font-semibold text-sm cursor-pointer disabled:opacity-50"
            >
              Cancelar
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
