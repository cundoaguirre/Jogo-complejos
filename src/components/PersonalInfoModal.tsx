import React, { useEffect, useMemo, useState } from 'react';
import type { User as FirebaseUser } from 'firebase/auth';
import { X } from 'lucide-react';
import { FIREBASE_ENVIRONMENT } from '../lib/firebase';
import { splitPersonDisplayName } from '../lib/authValidation';
import {
  fetchComplexPrivateOwnerDoc,
  mergeOwnerPrivateWithLegacyComplex,
} from '../lib/complexPrivateData';
import {
  savePersonalProfileAtomic,
  validatePersonalProfileInput,
  type SavePersonalProfileAtomicInput,
  type SavePersonalProfileAtomicResult,
} from '../lib/personalProfile';
import {
  getLegacyPhoneReviewState,
  type ResolveLegacyPhoneRequest,
  type ResolveLegacyPhoneResult,
} from '../lib/legacyPhoneResolution';
import { useFirebase } from './FirebaseContext';
import { PhoneInput } from './shared/PhoneInput';
import { LegacyPhoneResolutionPanel } from './shared/LegacyPhoneResolutionPanel';
import { resolveInitialPhoneCountry } from '../shared/phone';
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
  fetchPrivateOwnerFnOverride?: (
    complexId: string
  ) => Promise<Record<string, any> | null>;
  savePersonalProfileFnOverride?: (
    input: SavePersonalProfileAtomicInput
  ) => Promise<SavePersonalProfileAtomicResult>;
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
  submit?: string;
}

export const PersonalInfoModal: React.FC<PersonalInfoModalProps> = ({
  isOpen,
  onClose,
  complexId,
  firebaseOverride,
  fetchPrivateOwnerFnOverride,
  savePersonalProfileFnOverride,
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

  const [isSaving, setIsSaving] = useState(false);
  const [errors, setErrors] = useState<PersonalInfoErrors>({});

  // Perfil personal exclusivo del usuario autenticado (collaborators/{uid})
  const [collabFirstName, setCollabFirstName] = useState('');
  const [initialCollabFirstName, setInitialCollabFirstName] = useState('');
  const [collabLastName, setCollabLastName] = useState('');
  const [initialCollabLastName, setInitialCollabLastName] = useState('');
  const [collabPhone, setCollabPhone] = useState('');
  const [collabPhoneCountry, setCollabPhoneCountry] = useState('');
  const [initialCollabPhone, setInitialCollabPhone] = useState('');

  // Metadatos privados administrativos bajo complejos/{complexId}/private/owner (solo Owner)
  const [privateOwnerDoc, setPrivateOwnerDoc] = useState<Record<string, any> | null>(null);
  const [resolvedComplexOverlay, setResolvedComplexOverlay] = useState<{
    phoneCleared?: boolean;
    ownerPhoneCleared?: boolean;
    reviewStatus?: string | null;
  }>({});

  const membershipForComplex = useMemo(
    () =>
      collaboratorData?.memberships?.find((m) => m?.complexId === complexId) ||
      null,
    [collaboratorData?.memberships, complexId]
  );

  const hasOwnerMembership = membershipForComplex?.role === 'owner';
  const isOwner =
    firebaseOverride && 'isOwner' in firebaseOverride
      ? Boolean(!isStaff && firebaseOverride.isOwner)
      : firebaseOverride
        ? Boolean(
            !isStaff &&
              (hasOwnerMembership ||
                (user?.uid && activeComplex?.ownerUid === user.uid))
          )
        : !isStaff && firebaseCtx.isOwner;

  const displayRoleLabel = useMemo(() => {
    if (isStaff || membershipForComplex?.role === 'staff') return 'Staff';
    if (isOwner || membershipForComplex?.role === 'owner') return 'Propietario';
    return 'Encargado';
  }, [isOwner, isStaff, membershipForComplex?.role]);

  const complexContext = useMemo(
    () => ({
      countryCode: activeComplex?.countryCode,
      country: activeComplex?.country,
      timeZone: activeComplex?.timeZone,
    }),
    [activeComplex?.country, activeComplex?.countryCode, activeComplex?.timeZone]
  );

  // Hidratar perfil personal del colaborador desde collaborators/{uid} (0 lecturas extra)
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
    setResolvedComplexOverlay({});
    setErrors({});
  }, [
    isOpen,
    collaboratorData?.firstName,
    collaboratorData?.lastName,
    collaboratorData?.name,
    collaboratorData?.phone,
    user?.displayName,
  ]);

  // Carga bajo demanda de private/owner EXCLUSIVAMENTE para Owner (nunca Manager ni Staff)
  useEffect(() => {
    if (!isOpen || !complexId || !isOwner || isStaff) {
      setPrivateOwnerDoc(null);
      return;
    }

    if (FIREBASE_ENVIRONMENT !== 'staging' && !fetchPrivateOwnerFnOverride) {
      setPrivateOwnerDoc(null);
      return;
    }

    let cancelled = false;
    const fetchFn = fetchPrivateOwnerFnOverride || fetchComplexPrivateOwnerDoc;
    fetchFn(complexId)
      .then((docData) => {
        if (!cancelled) {
          setPrivateOwnerDoc(docData || null);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setPrivateOwnerDoc(null);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [isOpen, complexId, isOwner, isStaff, fetchPrivateOwnerFnOverride]);

  const effectiveComplexDocForReview = useMemo(() => {
    if (!isOwner || isStaff || !activeComplex) return null;
    const next = { ...activeComplex };
    if (resolvedComplexOverlay.phoneCleared) {
      delete next.phone;
    }
    if (resolvedComplexOverlay.ownerPhoneCleared) {
      delete next.ownerPhone;
    }
    return next;
  }, [isOwner, isStaff, activeComplex, resolvedComplexOverlay]);

  const effectivePrivateOwnerForReview = useMemo(() => {
    if (!isOwner || isStaff) return null;
    const merged = mergeOwnerPrivateWithLegacyComplex(
      privateOwnerDoc,
      effectiveComplexDocForReview
    );
    if (resolvedComplexOverlay.ownerPhoneCleared) {
      delete merged.ownerPhone;
    }
    if (resolvedComplexOverlay.reviewStatus) {
      merged.legacyPhoneReviewStatus = resolvedComplexOverlay.reviewStatus as any;
    }
    return merged;
  }, [isOwner, isStaff, privateOwnerDoc, effectiveComplexDocForReview, resolvedComplexOverlay]);

  const legacyReviewState = useMemo(
    () =>
      getLegacyPhoneReviewState({
        isOwner,
        isStaff,
        complexDoc: effectiveComplexDocForReview,
        privateOwnerDoc: effectivePrivateOwnerForReview,
        collaboratorDoc: {
          ...(collaboratorData || {}),
          phone: initialCollabPhone,
        },
      }),
    [
      isOwner,
      isStaff,
      effectiveComplexDocForReview,
      effectivePrivateOwnerForReview,
      collaboratorData,
      initialCollabPhone,
    ]
  );

  if (!isOpen) return null;

  const handleLegacyResolved = (result: ResolveLegacyPhoneResult) => {
    if (
      result.resultingCollaboratorPhone &&
      result.resultingCollaboratorPhone !== initialCollabPhone
    ) {
      setCollabPhone(result.resultingCollaboratorPhone);
      setInitialCollabPhone(result.resultingCollaboratorPhone);
      const nextCc = resolveInitialPhoneCountry({
        existingPhone: result.resultingCollaboratorPhone,
        complexContext,
      });
      if (nextCc) setCollabPhoneCountry(nextCc);
    }

    setResolvedComplexOverlay((prev) => ({
      phoneCleared: prev.phoneCleared || result.complexPhoneCleared,
      ownerPhoneCleared: prev.ownerPhoneCleared || result.ownerPhoneCleared,
      reviewStatus: result.reviewStatus ?? prev.reviewStatus ?? null,
    }));

    setPrivateOwnerDoc((prev) => {
      if (!prev && !result.reviewStatus && !result.ownerPhoneCleared) return prev;
      const next = { ...(prev || {}) };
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
    if (!user) {
      onClose();
      return;
    }

    const validation = validatePersonalProfileInput({
      firstName: collabFirstName,
      lastName: collabLastName,
      phone: collabPhone,
      phoneCountryCode: collabPhoneCountry || null,
      complexContext,
    });

    if (!validation.isValid) {
      setErrors({
        collabFirstName: validation.errors.firstName,
        collabLastName: validation.errors.lastName,
        collabPhone: validation.errors.phone,
      });
      return;
    }

    const colabInfoChanged =
      validation.cleanFirstName !== initialCollabFirstName ||
      validation.cleanLastName !== initialCollabLastName ||
      validation.normalizedPhone !== initialCollabPhone;

    setErrors({});
    if (!colabInfoChanged) {
      onClose();
      return;
    }

    setIsSaving(true);
    try {
      if (savePersonalProfileFnOverride) {
        await savePersonalProfileFnOverride({
          uid: user.uid,
          complexId: complexId || null,
          firstName: validation.cleanFirstName,
          lastName: validation.cleanLastName,
          phone: validation.normalizedPhone,
        });
      } else if (saveCollabFnOverride) {
        await saveCollabFnOverride(user.uid, {
          uid: collaboratorData?.uid || user.uid,
          firstName: validation.cleanFirstName,
          lastName: validation.cleanLastName,
          ...(validation.fullName ? { name: validation.fullName } : {}),
          phone: validation.normalizedPhone,
        });
      } else {
        await savePersonalProfileAtomic({
          uid: user.uid,
          complexId: complexId || null,
          firstName: validation.cleanFirstName,
          lastName: validation.cleanLastName,
          phone: validation.normalizedPhone,
        });
      }

      setInitialCollabFirstName(validation.cleanFirstName);
      setInitialCollabLastName(validation.cleanLastName);
      setInitialCollabPhone(validation.normalizedPhone);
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
              Mi perfil
            </h3>
            <p className="text-xs text-slate-400 mt-0.5">
              Tu cuenta personal y datos de contacto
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
                  {displayRoleLabel}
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
                        setErrors((prev) => ({
                          ...prev,
                          collabFirstName: undefined,
                        }));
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
                        setErrors((prev) => ({
                          ...prev,
                          collabLastName: undefined,
                        }));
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
                      setErrors((prev) => ({
                        ...prev,
                        collabPhone: undefined,
                      }));
                    }
                  }}
                  onCountryChange={(nextCountryCode) => {
                    setCollabPhoneCountry(nextCountryCode);
                    if (errors.collabPhone) {
                      setErrors((prev) => ({
                        ...prev,
                        collabPhone: undefined,
                      }));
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
