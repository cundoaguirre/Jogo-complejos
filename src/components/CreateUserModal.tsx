import React, { useEffect, useState } from 'react';
import { motion } from 'motion/react';
import { X } from 'lucide-react';
import { isValidEmailFormat } from '../lib/complexOnboarding';
import {
  normalizePhoneCountryCode,
  resolveInitialPhoneCountry,
  toE164Phone,
  validateStructuredPhoneInput,
} from '../shared/phone';
import { PhoneInput } from './shared/PhoneInput';

export interface CreateUserModalProps {
  isOpen: boolean;
  onClose: () => void;
  onCreate: (user: any) => Promise<any> | void;
  complexContext?: Record<string, any> | null;
  countryCode?: string | null;
}

export const CreateUserModal: React.FC<CreateUserModalProps> = ({
  isOpen,
  onClose,
  onCreate,
  complexContext,
  countryCode,
}) => {
  const [formData, setFormData] = useState({
    name: '',
    phone: '',
    email: '',
    gender: '',
    city: '',
    category: 'jugador',
    status: 'activo',
    acquisitionChannel: '',
    notes: '',
  });
  const [phoneCountryCode, setPhoneCountryCode] = useState<string>('');
  const [phoneError, setPhoneError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setFormData({
      name: '',
      phone: '',
      email: '',
      gender: '',
      city: '',
      category: 'jugador',
      status: 'activo',
      acquisitionChannel: '',
      notes: '',
    });
    setPhoneCountryCode(
      resolveInitialPhoneCountry({
        explicitCountryCode: countryCode,
        complexContext,
      }) || ''
    );
    setPhoneError(null);
    setError(null);
  }, [isOpen, countryCode, complexContext]);

  if (!isOpen) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting) return;
    setError(null);
    setPhoneError(null);

    const cleanName = formData.name.trim();
    if (!cleanName) {
      setError('Ingresá el nombre y apellido del jugador.');
      return;
    }

    const phoneValidation = validateStructuredPhoneInput({
      rawInput: formData.phone,
      countryCode: phoneCountryCode || null,
      complexContext,
    });
    if (!phoneValidation.isValid) {
      setPhoneError(phoneValidation.errorMessage || 'Ingresá un número de teléfono válido.');
      return;
    }

    const resolvedCountry =
      normalizePhoneCountryCode(phoneCountryCode) ??
      phoneValidation.effectiveCountryCode ??
      resolveInitialPhoneCountry({
        explicitCountryCode: countryCode,
        existingPhone: formData.phone,
        complexContext,
      });

    const normalizedPhone =
      phoneValidation.normalizedE164 ||
      toE164Phone(formData.phone, resolvedCountry) ||
      formData.phone.trim();

    const cleanEmail = formData.email.trim();
    if (cleanEmail && !isValidEmailFormat(cleanEmail)) {
      setError('Ingresá un correo electrónico válido.');
      return;
    }

    try {
      setIsSubmitting(true);
      await onCreate({
        name: cleanName,
        phone: normalizedPhone,
        email: cleanEmail,
        gender: formData.gender,
        address: formData.city.trim(),
        city: formData.city.trim(),
        category: formData.category,
        status: formData.status,
        acquisitionChannel: formData.acquisitionChannel || 'WhatsApp',
        notes: formData.notes.trim(),
      });
      onClose();
    } catch (err: any) {
      setError(err?.message || 'Error al registrar el usuario.');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center bg-black/50 backdrop-blur-sm p-4 pointer-events-auto"
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }}
    >
      <motion.div
        initial={{ opacity: 0, scale: 0.95 }}
        animate={{ opacity: 1, scale: 1 }}
        onClick={(e) => e.stopPropagation()}
        className="bg-white w-full max-w-lg rounded-2xl p-6 shadow-2xl max-h-[90vh] overflow-y-auto pointer-events-auto"
      >
        <div className="flex justify-between items-center mb-4">
          <div>
            <h2 className="text-xl font-bold text-gray-900">Nuevo Usuario</h2>
            <p className="text-xs text-gray-500">Alta de cliente según contrato canónico de producción</p>
          </div>
          <button
            type="button"
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              onClose();
            }}
            aria-label="Cerrar nuevo usuario"
            className="text-gray-400 hover:text-gray-600 p-1 cursor-pointer"
          >
            <X size={20} />
          </button>
        </div>
        <form onSubmit={handleSubmit} className="space-y-3.5">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label
                htmlFor="create-user-name"
                className="block text-xs font-bold text-gray-700 mb-1"
              >
                Nombre y Apellido *
              </label>
              <input
                id="create-user-name"
                required
                type="text"
                placeholder="Ej: Facundo Aguirre"
                value={formData.name}
                onChange={(e) => setFormData({ ...formData, name: e.target.value })}
                className="w-full p-2.5 text-sm bg-gray-50 border border-gray-200 rounded-xl outline-none focus:ring-2 focus:ring-emerald-500"
              />
            </div>
            <div>
              <label
                htmlFor="create-user-phone"
                className="block text-xs font-bold text-gray-700 mb-1"
              >
                Teléfono *
              </label>
              <PhoneInput
                id="create-user-phone"
                variant="modal"
                value={formData.phone}
                countryCode={phoneCountryCode || null}
                complexContext={complexContext}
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
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label
                htmlFor="create-user-email"
                className="block text-xs font-bold text-gray-700 mb-1"
              >
                Email <span className="text-gray-400 font-normal">(Opcional)</span>
              </label>
              <input
                id="create-user-email"
                type="email"
                placeholder="jugador@ejemplo.com"
                value={formData.email}
                onChange={(e) => setFormData({ ...formData, email: e.target.value })}
                className="w-full p-2.5 text-sm bg-gray-50 border border-gray-200 rounded-xl outline-none focus:ring-2 focus:ring-emerald-500"
              />
            </div>
            <div>
              <label
                htmlFor="create-user-city"
                className="block text-xs font-bold text-gray-700 mb-1"
              >
                Ciudad / Localidad
              </label>
              <input
                id="create-user-city"
                type="text"
                placeholder="Ej: CABA / Palermo"
                value={formData.city}
                onChange={(e) => setFormData({ ...formData, city: e.target.value })}
                className="w-full p-2.5 text-sm bg-gray-50 border border-gray-200 rounded-xl outline-none focus:ring-2 focus:ring-emerald-500"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label
                htmlFor="create-user-gender"
                className="block text-xs font-bold text-gray-700 mb-1"
              >
                Género
              </label>
              <select
                id="create-user-gender"
                value={formData.gender}
                onChange={(e) => setFormData({ ...formData, gender: e.target.value })}
                className="w-full p-2.5 text-sm bg-gray-50 border border-gray-200 rounded-xl outline-none focus:ring-2 focus:ring-emerald-500 font-medium"
              >
                <option value="">Seleccionar género...</option>
                <option value="masculino">Masculino</option>
                <option value="femenino">Femenino</option>
                <option value="mixto">Mixto</option>
                <option value="otro">Otro</option>
              </select>
            </div>
            <div>
              <label
                htmlFor="create-user-channel"
                className="block text-xs font-bold text-gray-700 mb-1"
              >
                Canal de Adquisición *
              </label>
              <select
                id="create-user-channel"
                required
                value={formData.acquisitionChannel}
                onChange={(e) => setFormData({ ...formData, acquisitionChannel: e.target.value })}
                className="w-full p-2.5 text-sm bg-gray-50 border border-gray-200 rounded-xl outline-none focus:ring-2 focus:ring-emerald-500 font-medium"
              >
                <option value="">Seleccionar canal...</option>
                <option value="WhatsApp">WhatsApp</option>
                <option value="Referido">Referido</option>
                <option value="Ig">Instagram (Ig)</option>
                <option value="Fb">Facebook (Fb)</option>
                <option value="Tiktok">TikTok</option>
                <option value="inbound">Inbound</option>
                <option value="outbound">Outbound</option>
                <option value="Evento">Evento</option>
                <option value="Cliente">Cliente Presencial</option>
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label
                htmlFor="create-user-category"
                className="block text-xs font-bold text-gray-700 mb-1"
              >
                Categoría
              </label>
              <select
                id="create-user-category"
                value={formData.category}
                onChange={(e) => setFormData({ ...formData, category: e.target.value })}
                className="w-full p-2.5 text-sm bg-gray-50 border border-gray-200 rounded-xl outline-none focus:ring-2 focus:ring-emerald-500 font-medium"
              >
                <option value="jugador">Jugador</option>
                <option value="capitán">Capitán</option>
              </select>
            </div>
            <div>
              <label
                htmlFor="create-user-status"
                className="block text-xs font-bold text-gray-700 mb-1"
              >
                Estado de Negocio
              </label>
              <select
                id="create-user-status"
                value={formData.status}
                onChange={(e) => setFormData({ ...formData, status: e.target.value })}
                className="w-full p-2.5 text-sm bg-gray-50 border border-gray-200 rounded-xl outline-none focus:ring-2 focus:ring-emerald-500 font-medium"
              >
                <option value="activo">Activo</option>
                <option value="nuevo">Nuevo</option>
                <option value="frecuente">Frecuente</option>
                <option value="inactivo">Inactivo</option>
              </select>
            </div>
          </div>

          <div>
            <label
              htmlFor="create-user-notes"
              className="block text-xs font-bold text-gray-700 mb-1"
            >
              Notas u Observaciones
            </label>
            <textarea
              id="create-user-notes"
              rows={2}
              placeholder="Preferencias de horario, observaciones..."
              value={formData.notes}
              onChange={(e) => setFormData({ ...formData, notes: e.target.value })}
              className="w-full p-2.5 text-sm bg-gray-50 border border-gray-200 rounded-xl outline-none focus:ring-2 focus:ring-emerald-500"
            />
          </div>

          {error && (
            <div className="p-2.5 rounded-xl bg-red-50 border border-red-200 text-red-700 text-xs font-medium">
              {error}
            </div>
          )}

          <button
            type="submit"
            disabled={isSubmitting || !formData.name || !formData.phone}
            className="w-full bg-emerald-600 text-white py-3 rounded-xl font-bold hover:bg-emerald-700 active:scale-[0.99] transition-all disabled:opacity-50 cursor-pointer shadow-md shadow-emerald-900/10 mt-2"
          >
            {isSubmitting ? 'Guardando...' : 'Guardar y Registrar Usuario'}
          </button>
        </form>
      </motion.div>
    </div>
  );
};
