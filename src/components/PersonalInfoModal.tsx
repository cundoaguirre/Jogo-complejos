import React, { useEffect, useMemo, useState } from 'react';
import { doc, serverTimestamp, setDoc } from 'firebase/firestore';
import type { User as FirebaseUser } from 'firebase/auth';
import { X } from 'lucide-react';
import { db } from '../lib/firebase';
import {
  saveVenueProfileInFirestore,
  subscribeToVenueProfile,
} from '../lib/firestoreSync';
import type { SaveVenueProfileOptions } from '../lib/catalogs';
import { formatPersonFullName, splitPersonDisplayName } from '../lib/authValidation';
import {
  getLegacyPhoneReviewState,
  type ResolveLegacyPhoneRequest,
  type ResolveLegacyPhoneResult,
} from '../lib/legacyPhoneResolution';
import { useFirebase } from './FirebaseContext';
import { PhoneInput } from './shared/PhoneInput';
import { LegacyPhoneResolutionPanel } from './shared/LegacyPhoneResolutionPanel';
import {
  normalizePhoneCountryCode,
  resolveInitialPhoneCountry,
  toE164Phone,
  validateStructuredPhoneInput,
} from '../shared/phone';
import type { CollaboratorProfile } from '../types';

export interface PersonalInfoFirebaseOverride {
  user?: FirebaseUser | null;
  collaboratorData?: CollaboratorProfile | null;
  activeComplex?: Record<string, any> | null;
  isStaff?: boolean;
  isOwner?: boolean;
}

export interface PersonalInfoModalProps {
  isOpen: boolean;
  onClose: () => void;
  complexId: string;
  firebaseOverride?: PersonalInfoFirebaseOverride;
  subscribeFnOverride?: (
    complexId: string,
    onUpdate: (profile: any) => void
  ) => () => void;
  saveVenueFnOverride?: (
    complexId: string,
    profile: any,
    options?: SaveVenueProfileOptions
  ) => Promise<void>;
  saveCollabFnOverride?: (
    uid: string,
    updates: {
      uid: string;
      firstName: string;
      lastName: string;
      name?: string;
      phone: string;
    }
  ) => Promise<void>;
  resolveLegacyPhoneFnOverride?: (
    request: ResolveLegacyPhoneRequest
  ) => Promise<ResolveLegacyPhoneResult>;
}

interface PersonalInfoErrors {
  collabFirstName?: string;
  collabLastName?: string;
  collabPhone?: string;
  managerPhone?: string;
  submit?: string;
}

export const PersonalInfoModal: React.FC<PersonalInfoModalProps> = ({
  isOpen,
  onClose,
  complexId,
  firebaseOverride,
  subscribeFnOverride,
  saveVenueFnOverride,
  saveCollabFnOverride,
  resolveLegacyPhoneFnOverride,
}) => {
  const firebaseCtx = useFirebase();
  const user =
    firebaseOverride && 'user' in firebaseOverride
      ? (firebaseOverride.user ?? null)
      : firebaseCtx.user;
  const collaboratorData =
    firebaseOverride && 'collaboratorData' in firebaseOverride
      ? (firebaseOverride.collaboratorData ?? null)
      : firebaseCtx.collaboratorData;
  const activeComplex =
    firebaseOverride && 'activeComplex' in firebaseOverride
      ? (firebaseOverride.activeComplex ?? null)
      : firebaseCtx.activeComplex;
  const isStaff = firebaseOverride?.isStaff ?? firebaseCtx.isStaff;

  const [profile, setProfile] = useState<any>({});
  const [isSaving, setIsSaving] = useState(false);
  const [errors, setErrors] = useState<PersonalInfoErrors>({});

  // Perfil personal del colaborador autenticado (collaborators/{uid})
  const [collabFirstName, setCollabFirstName] = useState('');
  const [initialCollabFirstName, setInitialCollabFirstName] = useState('');
  const [collabLastName, setCollabLastName] = useState('');
  const [initialCollabLastName, setInitialCollabLastName] = useState('');
  const [collabPhone, setCollabPhone] = useState('');
  const [collabPhoneCountry, setCollabPhoneCountry] = useState('');
  const [initialCollabPhone, setInitialCollabPhone] = useState('');

  // Datos institucionales visibles según rol (Owner: Dueño nombre/email + Encargado; Manager: Encargado; Staff: solo cuenta personal)
  const [ownerName, setOwnerName] = useState('');
  const [initialOwnerName, setInitialOwnerName] = useState('');
  const [ownerEmail, setOwnerEmail] = useState('');
  const [initialOwnerEmail, setInitialOwnerEmail] = useState('');

  const [managerName, setManagerName] = useState('');
  const [initialManagerName, setInitialManagerName] = useState('');
  const [managerPhone, setManagerPhone] = useState('');
  const [managerPhoneCountry, setManagerPhoneCountry] = useState('');
  const [initialManagerPhone, setInitialManagerPhone] = useState('');
  const [managerEmail, setManagerEmail] = useState('');
  const [initialManagerEmail, setInitialManagerEmail] = useState('');

  const hasOwnerMembership = Boolean(
    collaboratorData?.memberships?.some(
      (m) => m?.complexId === complexId && m?.role === 'owner'
    )
  );
  const isOwner =
    firebaseOverride && 'isOwner' in firebaseOverride
      ? Boolean(!isStaff && firebaseOverride.isOwner)
      : firebaseOverride
        ? Boolean(
            !isStaff &&
              (hasOwnerMembership ||
                (user?.uid &&
                  (activeComplex?.ownerUid === user.uid ||
                    profile?.ownerUid === user.uid)))
          )
        : !isStaff && firebaseCtx.isOwner;

  const complexContext = useMemo(
    () => ({
      countryCode: profile?.countryCode ?? activeComplex?.countryCode,
      country: profile?.country ?? activeComplex?.country,
      timeZone: profile?.timeZone ?? activeComplex?.timeZone,
    }),
    [
      activeComplex?.country,
      activeComplex?.countryCode,
      activeComplex?.timeZone,
      profile?.country,
      profile?.countryCode,
      profile?.timeZone,
    ]
  );

  // Hidratar perfil personal del colaborador desde FirebaseContext (0 lecturas extra)
  useEffect(() => {
    if (!isOpen) return;
    const colabNameParts = splitPersonDisplayName(
      collaboratorData?.name || user?.displayName
    );
    const nextFirst = (
      collaboratorData?.firstName ||
      colabNameParts.firstName ||
      ''
    ).trim();
    const nextLast = (
      collaboratorData?.lastName ||
      colabNameParts.lastName ||
      ''
    ).trim();
    const nextPhone = (collaboratorData?.phone || '').trim();

    setCollabFirstName(nextFirst);
    setInitialCollabFirstName(nextFirst);
    setCollabLastName(nextLast);
    setInitialCollabLastName(nextLast);
    setCollabPhone(nextPhone);
    setInitialCollabPhone(nextPhone);
    setCollabPhoneCountry(
      resolveInitialPhoneCountry({
        existingPhone: nextPhone,
        complexContext,
      }) || ''
    );
    setErrors({});
  }, [
    isOpen,
    collaboratorData?.firstName,
    collaboratorData?.lastName,
    collaboratorData?.name,
    collaboratorData?.phone,
    user?.displayName,
  ]);

  // Suscripción existente al perfil del complejo solo para roles no-Staff (0 lecturas extra y sin exposición a Staff)
  useEffect(() => {
    if (!complexId || !isOpen || isStaff) {
      setProfile({});
      setOwnerName('');
      setInitialOwnerName('');
      setOwnerEmail('');
      setInitialOwnerEmail('');
      setManagerName('');
      setInitialManagerName('');
      setManagerPhone('');
      setInitialManagerPhone('');
      setManagerEmail('');
      setInitialManagerEmail('');
      return;
    }
    const subscribeFn = subscribeFnOverride || subscribeToVenueProfile;
    const unsub = subscribeFn(complexId, (data) => {
      if (data) {
        setProfile(data);
        const loadedOwnerName = String(data.ownerName || '').trim();
        const loadedOwnerEmail = String(data.ownerEmail || '').trim();
        const loadedManagerName = String(data.managerName || '').trim();
        const loadedManagerPhone = String(data.managerPhone || '').trim();
        const loadedManagerEmail = String(data.managerEmail || '').trim();
        const loadedContext = {
          countryCode: data.countryCode ?? activeComplex?.countryCode,
          country: data.country ?? activeComplex?.country,
          timeZone: data.timeZone ?? activeComplex?.timeZone,
        };

        setOwnerName(data.ownerName || '');
        setInitialOwnerName(loadedOwnerName);
        setOwnerEmail(data.ownerEmail || '');
        setInitialOwnerEmail(loadedOwnerEmail);

        setManagerName(data.managerName || '');
        setInitialManagerName(loadedManagerName);
        setManagerPhone(loadedManagerPhone);
        setInitialManagerPhone(loadedManagerPhone);
        setManagerPhoneCountry(
          resolveInitialPhoneCountry({
            existingPhone: loadedManagerPhone,
            complexContext: loadedContext,
          }) || ''
        );
        setManagerEmail(data.managerEmail || '');
        setInitialManagerEmail(loadedManagerEmail);
      }
    });
    return () => unsub();
  }, [
    complexId,
    isOpen,
    isStaff,
    subscribeFnOverride,
    activeComplex?.country,
    activeComplex?.countryCode,
    activeComplex?.timeZone,
  ]);

  // Estado de revisión histórica (exclusivo para Owner, nunca visible a Manager ni Staff)
  const effectiveComplexDocForReview = useMemo(() => {
    if (!isOwner || isStaff) return null;
    if (profile && Object.keys(profile).length > 0) {
      return {
        ...(activeComplex || {}),
        ...profile,
      };
    }
    return activeComplex || null;
  }, [isOwner, isStaff, profile, activeComplex]);

  const legacyReviewState = useMemo(
    () =>
      getLegacyPhoneReviewState({
        isOwner,
        isStaff,
        complexDoc: effectiveComplexDocForReview,
        collaboratorDoc: {
          ...(collaboratorData || {}),
          phone: initialCollabPhone,
        },
      }),
    [isOwner, isStaff, effectiveComplexDocForReview, collaboratorData, initialCollabPhone]
  );

  if (!isOpen) return null;

  const isCollabPhoneUntouchedLegacy = Boolean(
    initialCollabPhone && collabPhone.trim() === initialCollabPhone
  );
  const isManagerPhoneUntouchedLegacy = Boolean(
    initialManagerPhone && managerPhone.trim() === initialManagerPhone
  );

  const handleLegacyResolved = (result: ResolveLegacyPhoneResult) => {
    if (result.resultingCollaboratorPhone && result.resultingCollaboratorPhone !== initialCollabPhone) {
      setCollabPhone(result.resultingCollaboratorPhone);
      setInitialCollabPhone(result.resultingCollaboratorPhone);
      const nextCc = resolveInitialPhoneCountry({
        existingPhone: result.resultingCollaboratorPhone,
        complexContext,
      });
      if (nextCc) setCollabPhoneCountry(nextCc);
    }

    setProfile((prev: any) => {
      const next = { ...(prev || {}) };
      if (result.complexPhoneCleared) {
        delete next.phone;
      }
      if (result.ownerPhoneCleared) {
        delete next.ownerPhone;
      }
      if (result.reviewStatus) {
        next.legacyPhoneReviewStatus = result.reviewStatus;
      }
      return next;
    });
  };

  const handleSave = async () => {
    const nextErrors: PersonalInfoErrors = {};

    const cleanCollabPhone = collabPhone.trim();
    const collabPhoneChanged = cleanCollabPhone !== initialCollabPhone;
    let persistedCollabPhone = cleanCollabPhone;

    if (user && cleanCollabPhone && !isCollabPhoneUntouchedLegacy) {
      const collabValidation = validateStructuredPhoneInput({
        rawInput: cleanCollabPhone,
        countryCode: collabPhoneCountry || null,
        complexContext,
      });
      if (!collabValidation.isValid) {
        nextErrors.collabPhone =
          collabValidation.errorMessage || 'Ingresá un número de teléfono válido.';
      } else {
        persistedCollabPhone = collabValidation.normalizedE164 || cleanCollabPhone;
      }
    }

    const cleanFirst = collabFirstName.trim();
    const cleanLast = collabLastName.trim();
    if (user) {
      if (initialCollabFirstName && cleanFirst.length === 0) {
        nextErrors.collabFirstName = 'Ingresá tu nombre.';
      } else if (cleanFirst.length > 120) {
        nextErrors.collabFirstName = 'El nombre no puede superar los 120 caracteres.';
      }
      if (cleanLast.length > 120) {
        nextErrors.collabLastName = 'El apellido no puede superar los 120 caracteres.';
      }
    }

    const cleanManagerPhone = managerPhone.trim();
    const managerPhoneChanged = cleanManagerPhone !== initialManagerPhone;
    let persistedManagerPhone = cleanManagerPhone;
    if (!isStaff && cleanManagerPhone && !isManagerPhoneUntouchedLegacy) {
      const managerValidation = validateStructuredPhoneInput({
        rawInput: cleanManagerPhone,
        countryCode: managerPhoneCountry || null,
        complexContext,
      });
      if (!managerValidation.isValid) {
        nextErrors.managerPhone =
          managerValidation.errorMessage || 'Ingresá un número de teléfono válido.';
      } else {
        persistedManagerPhone =
          managerValidation.normalizedE164 || cleanManagerPhone;
      }
    } else if (!isStaff && isManagerPhoneUntouchedLegacy) {
      persistedManagerPhone = initialManagerPhone;
    }

    if (
      nextErrors.collabFirstName ||
      nextErrors.collabLastName ||
      nextErrors.collabPhone ||
      nextErrors.managerPhone
    ) {
      setErrors(nextErrors);
      return;
    }

    setErrors({});
    setIsSaving(true);
    try {
      const fullCollabName = formatPersonFullName(cleanFirst, cleanLast);
      const colabInfoChanged = Boolean(
        user &&
          (cleanFirst !== initialCollabFirstName ||
            cleanLast !== initialCollabLastName ||
            collabPhoneChanged)
      );

      if (user && colabInfoChanged) {
        const colabUpdate = {
          uid: collaboratorData?.uid || user.uid,
          firstName: cleanFirst,
          lastName: cleanLast,
          ...(fullCollabName ? { name: fullCollabName } : {}),
          phone: persistedCollabPhone,
        };
        if (saveCollabFnOverride) {
          await saveCollabFnOverride(user.uid, colabUpdate);
        } else {
          await setDoc(
            doc(db, 'collaborators', user.uid),
            {
              ...colabUpdate,
              updatedAt: serverTimestamp(),
            },
            { merge: true }
          );
        }
        setInitialCollabFirstName(cleanFirst);
        setInitialCollabLastName(cleanLast);
        setInitialCollabPhone(persistedCollabPhone);
      }

      const saveVenueFn = saveVenueFnOverride || saveVenueProfileInFirestore;

      // Owner puede editar únicamente nombre y email en Dueño (nunca ownerPhone ni phone)
      const ownerIdentityChanged = Boolean(
        !isStaff &&
          isOwner &&
          complexId &&
          (ownerName.trim() !== initialOwnerName ||
            ownerEmail.trim() !== initialOwnerEmail)
      );
      if (ownerIdentityChanged) {
        await saveVenueFn(
          complexId,
          {
            ownerName,
            ownerEmail,
          },
          { scope: 'owner_identity', isOwner: true }
        );
        setInitialOwnerName(ownerName.trim());
        setInitialOwnerEmail(ownerEmail.trim());
      }

      // Owner y Manager pueden editar Encargado sin tocar ownerPhone, phone ni metadata de revisión
      const managerInfoChanged = Boolean(
        !isStaff &&
          complexId &&
          (managerName.trim() !== initialManagerName ||
            managerEmail.trim() !== initialManagerEmail ||
            managerPhoneChanged)
      );
      if (managerInfoChanged) {
        const resolvedManagerCountry =
          normalizePhoneCountryCode(managerPhoneCountry) ??
          resolveInitialPhoneCountry({
            existingPhone: persistedManagerPhone,
            complexContext,
          });
        const finalManagerPhone =
          !isManagerPhoneUntouchedLegacy && persistedManagerPhone
            ? toE164Phone(persistedManagerPhone, resolvedManagerCountry) ||
              persistedManagerPhone
            : persistedManagerPhone;

        await saveVenueFn(
          complexId,
          {
            managerName,
            managerPhone: finalManagerPhone,
            managerEmail,
          },
          { scope: 'manager', isOwner }
        );
        setInitialManagerName(managerName.trim());
        setInitialManagerPhone(finalManagerPhone);
        setInitialManagerEmail(managerEmail.trim());
      }

      onClose();
    } catch (e: any) {
      console.error('Error al guardar información personal:', e);
      setErrors({
        submit:
          e?.message ||
          'No se pudieron guardar los cambios. Verificá tu conexión o permisos.',
      });
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-xs"
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }}
    >
      <div
        className="bg-white dark:bg-slate-900 w-full max-w-md rounded-[28px] border border-gray-100 dark:border-slate-800 p-6 shadow-2xl relative space-y-5"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between pb-2 border-b border-gray-100 dark:border-slate-800">
          <div>
            <h3 className="text-xl font-bold text-slate-800 dark:text-slate-100 tracking-tight">
              Información personal
            </h3>
            <p className="text-xs text-slate-400 mt-0.5">
              {isStaff
                ? 'Tu cuenta personal'
                : isOwner
                  ? 'Tu cuenta personal y datos de dueño / encargado'
                  : 'Tu cuenta personal y datos de encargado'}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Cerrar información personal"
            className="p-1 rounded-full text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
          >
            <X size={20} />
          </button>
        </div>

        <div className="space-y-4 max-h-[65vh] overflow-y-auto pr-1">
          {/* Mi perfil personal (collaborators/{uid}) */}
          {user && (
            <div className="space-y-2.5" data-personal-self-section="true">
              <div className="flex items-center justify-between gap-2">
                <h4 className="text-xs font-bold uppercase tracking-wider text-slate-400">
                  Mi cuenta personal
                </h4>
                <span
                  data-personal-role-badge="true"
                  className="text-[11px] font-bold px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300"
                >
                  {isOwner ? 'Propietario' : isStaff ? 'Staff' : 'Encargado'}
                </span>
              </div>
              <div className="grid grid-cols-2 gap-2.5">
                <div>
                  <label
                    htmlFor="personal-collab-firstname"
                    className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1"
                  >
                    Nombre
                  </label>
                  <input
                    id="personal-collab-firstname"
                    type="text"
                    maxLength={120}
                    value={collabFirstName}
                    onChange={(e) => {
                      setCollabFirstName(e.target.value);
                      if (errors.collabFirstName) {
                        setErrors((prev) => ({ ...prev, collabFirstName: undefined }));
                      }
                    }}
                    placeholder="Tu nombre"
                    className="w-full px-3.5 py-2.5 bg-slate-50 dark:bg-slate-800/80 rounded-xl border border-gray-200 dark:border-slate-700 text-sm font-medium text-slate-800 dark:text-white outline-none focus:ring-2 focus:ring-[#129D44]"
                  />
                  {errors.collabFirstName && (
                    <p className="text-[11px] text-red-600 dark:text-red-400 mt-1 font-medium">
                      {errors.collabFirstName}
                    </p>
                  )}
                </div>
                <div>
                  <label
                    htmlFor="personal-collab-lastname"
                    className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1"
                  >
                    Apellido
                  </label>
                  <input
                    id="personal-collab-lastname"
                    type="text"
                    maxLength={120}
                    value={collabLastName}
                    onChange={(e) => {
                      setCollabLastName(e.target.value);
                      if (errors.collabLastName) {
                        setErrors((prev) => ({ ...prev, collabLastName: undefined }));
                      }
                    }}
                    placeholder="Tu apellido"
                    className="w-full px-3.5 py-2.5 bg-slate-50 dark:bg-slate-800/80 rounded-xl border border-gray-200 dark:border-slate-700 text-sm font-medium text-slate-800 dark:text-white outline-none focus:ring-2 focus:ring-[#129D44]"
                  />
                  {errors.collabLastName && (
                    <p className="text-[11px] text-red-600 dark:text-red-400 mt-1 font-medium">
                      {errors.collabLastName}
                    </p>
                  )}
                </div>
              </div>
              <div>
                <label
                  htmlFor="personal-collab-email"
                  className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1"
                >
                  Correo de acceso
                </label>
                <input
                  id="personal-collab-email"
                  type="email"
                  readOnly
                  disabled
                  value={user.email || collaboratorData?.email || ''}
                  className="w-full px-3.5 py-2.5 bg-slate-100 dark:bg-slate-800/50 rounded-xl border border-gray-200 dark:border-slate-700/70 text-sm font-medium text-slate-500 dark:text-slate-400 cursor-not-allowed"
                />
                <p className="text-[11px] text-slate-400 mt-1">
                  El correo de acceso está vinculado a tu cuenta y no es editable.
                </p>
              </div>
              <div>
                <label
                  htmlFor="personal-collab-phone"
                  className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1"
                >
                  Mi teléfono personal
                </label>
                <PhoneInput
                  id="personal-collab-phone"
                  variant="modal"
                  value={collabPhone}
                  countryCode={collabPhoneCountry || null}
                  complexContext={complexContext}
                  isHistoricalValue={Boolean(initialCollabPhone)}
                  historicalDirty={
                    Boolean(initialCollabPhone) &&
                    collabPhone.trim() !== initialCollabPhone
                  }
                  onChange={(nextValue, meta) => {
                    setCollabPhone(nextValue);
                    if (meta.countryCode) {
                      setCollabPhoneCountry(meta.countryCode);
                    }
                    if (errors.collabPhone) {
                      setErrors((prev) => ({ ...prev, collabPhone: undefined }));
                    }
                  }}
                  onCountryChange={(nextCountryCode) => {
                    setCollabPhoneCountry(nextCountryCode);
                    if (errors.collabPhone) {
                      setErrors((prev) => ({ ...prev, collabPhone: undefined }));
                    }
                  }}
                  error={errors.collabPhone || null}
                />
              </div>

              {/* Asistente guiado de revisión histórica: exclusivo para Owner */}
              {isOwner && !isStaff && legacyReviewState.needsReview && (
                <LegacyPhoneResolutionPanel
                  complexId={complexId}
                  user={user}
                  reviewState={legacyReviewState}
                  disabled={isSaving}
                  onResolved={handleLegacyResolved}
                  resolveFnOverride={resolveLegacyPhoneFnOverride}
                />
              )}
            </div>
          )}

          {/* Sección Dueño: visible exclusivamente para Owner (sin campo editable ownerPhone; Manager y Staff nunca la ven) */}
          {!isStaff && isOwner && (
            <div
              data-personal-owner-section="true"
              className={`space-y-2.5 ${
                user ? 'pt-3 border-t border-gray-100 dark:border-slate-800' : ''
              }`}
            >
              <div className="flex items-center justify-between">
                <h4 className="text-xs font-bold uppercase tracking-wider text-slate-400">
                  Dueño
                </h4>
              </div>
              <div>
                <label
                  htmlFor="personal-owner-name"
                  className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1"
                >
                  Nombre y apellido
                </label>
                <input
                  id="personal-owner-name"
                  type="text"
                  value={ownerName}
                  onChange={(e) => setOwnerName(e.target.value)}
                  placeholder="Nombre del dueño"
                  className="w-full px-3.5 py-2.5 bg-slate-50 dark:bg-slate-800/80 rounded-xl border border-gray-200 dark:border-slate-700 text-sm font-medium text-slate-800 dark:text-white outline-none focus:ring-2 focus:ring-[#129D44]"
                />
              </div>
              <div>
                <label
                  htmlFor="personal-owner-email"
                  className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1"
                >
                  Email
                </label>
                <input
                  id="personal-owner-email"
                  type="email"
                  value={ownerEmail}
                  onChange={(e) => setOwnerEmail(e.target.value)}
                  placeholder="dueno@complejo.com"
                  className="w-full px-3.5 py-2.5 bg-slate-50 dark:bg-slate-800/80 rounded-xl border border-gray-200 dark:border-slate-700 text-sm font-medium text-slate-800 dark:text-white outline-none focus:ring-2 focus:ring-[#129D44]"
                />
              </div>
            </div>
          )}

          {/* Sección Encargado: oculta por privacidad para Staff; visible para Owner y Manager */}
          {!isStaff && (
            <div className="space-y-2.5 pt-3 border-t border-gray-100 dark:border-slate-800">
              <div className="flex items-center justify-between">
                <h4 className="text-xs font-bold uppercase tracking-wider text-slate-400">
                  Encargado
                </h4>
              </div>
              <div>
                <label
                  htmlFor="personal-manager-name"
                  className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1"
                >
                  Nombre y apellido
                </label>
                <input
                  id="personal-manager-name"
                  type="text"
                  value={managerName}
                  onChange={(e) => setManagerName(e.target.value)}
                  placeholder="Nombre del encargado"
                  className="w-full px-3.5 py-2.5 bg-slate-50 dark:bg-slate-800/80 rounded-xl border border-gray-200 dark:border-slate-700 text-sm font-medium text-slate-800 dark:text-white outline-none focus:ring-2 focus:ring-[#129D44]"
                />
              </div>
              <div>
                <label
                  htmlFor="personal-manager-phone"
                  className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1"
                >
                  Teléfono
                </label>
                <PhoneInput
                  id="personal-manager-phone"
                  variant="modal"
                  value={managerPhone}
                  countryCode={managerPhoneCountry || null}
                  complexContext={complexContext}
                  isHistoricalValue={Boolean(initialManagerPhone)}
                  historicalDirty={
                    Boolean(initialManagerPhone) &&
                    managerPhone.trim() !== initialManagerPhone
                  }
                  onChange={(nextValue, meta) => {
                    setManagerPhone(nextValue);
                    if (meta.countryCode) {
                      setManagerPhoneCountry(meta.countryCode);
                    }
                    if (errors.managerPhone) {
                      setErrors((prev) => ({
                        ...prev,
                        managerPhone: undefined,
                      }));
                    }
                  }}
                  onCountryChange={(nextCountryCode) => {
                    setManagerPhoneCountry(nextCountryCode);
                    if (errors.managerPhone) {
                      setErrors((prev) => ({
                        ...prev,
                        managerPhone: undefined,
                      }));
                    }
                  }}
                  error={errors.managerPhone || null}
                />
              </div>
              <div>
                <label
                  htmlFor="personal-manager-email"
                  className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1"
                >
                  Email
                </label>
                <input
                  id="personal-manager-email"
                  type="email"
                  value={managerEmail}
                  onChange={(e) => setManagerEmail(e.target.value)}
                  placeholder="encargado@complejo.com"
                  className="w-full px-3.5 py-2.5 bg-slate-50 dark:bg-slate-800/80 rounded-xl border border-gray-200 dark:border-slate-700 text-sm font-medium text-slate-800 dark:text-white outline-none focus:ring-2 focus:ring-[#129D44]"
                />
              </div>
            </div>
          )}
        </div>

        {errors.submit && (
          <p className="text-xs text-red-600 dark:text-red-400 font-medium">
            {errors.submit}
          </p>
        )}

        <div className="pt-2 flex flex-col gap-2">
          <button
            type="button"
            onClick={handleSave}
            disabled={isSaving}
            className="w-full py-3 rounded-xl bg-[#129D44] hover:bg-emerald-700 text-white font-bold text-sm shadow-md transition-all active:scale-[0.98] cursor-pointer disabled:opacity-50"
          >
            {isSaving ? 'Guardando...' : 'Guardar'}
          </button>
          <button
            type="button"
            onClick={onClose}
            className="w-full py-2.5 rounded-xl text-slate-500 hover:text-slate-700 dark:text-slate-400 font-semibold text-sm cursor-pointer"
          >
            Cancelar
          </button>
        </div>
      </div>
    </div>
  );
};
