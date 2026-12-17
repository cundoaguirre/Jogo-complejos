import React, { useEffect, useMemo, useState } from 'react';
import type { User as FirebaseUser } from 'firebase/auth';
import { AlertTriangle, CheckCircle2, ShieldAlert } from 'lucide-react';
import { PhoneInput } from './PhoneInput';
import {
  assessLegacyPhoneCandidate,
  resolveLegacyComplexPhoneAtomic,
  type LegacyPhoneCommercialDecision,
  type LegacyPhoneReviewState,
  type ResolveLegacyPhoneRequest,
  type ResolveLegacyPhoneResult,
} from '../../lib/legacyPhoneResolution';
import { validateStructuredPhoneInput } from '../../shared/phone';

export interface LegacyPhoneResolutionPanelProps {
  complexId: string;
  user: FirebaseUser;
  reviewState: LegacyPhoneReviewState;
  disabled?: boolean;
  onResolved: (result: ResolveLegacyPhoneResult) => void;
  resolveFnOverride?: (request: ResolveLegacyPhoneRequest) => Promise<ResolveLegacyPhoneResult>;
}

export const LegacyPhoneResolutionPanel: React.FC<LegacyPhoneResolutionPanelProps> = ({
  complexId,
  user,
  reviewState,
  disabled = false,
  onResolved,
  resolveFnOverride,
}) => {
  // Estado para revisión de complejos.phone
  const [selectedCommercialDecision, setSelectedCommercialDecision] =
    useState<LegacyPhoneCommercialDecision | null>(null);
  const [commercialPersonalMode, setCommercialPersonalMode] = useState<
    'keep_existing' | 'replace_with_legacy' | 'save_legacy_to_personal' | null
  >(null);
  const [commercialPersonalInput, setCommercialPersonalInput] = useState('');
  const [commercialPersonalCountry, setCommercialPersonalCountry] = useState('');
  const [confirmedReplaceDifferentCommercial, setConfirmedReplaceDifferentCommercial] =
    useState(false);

  // Estado independiente para limpieza de complejos.ownerPhone
  const [ownerPanelExpanded, setOwnerPanelExpanded] = useState(false);
  const [ownerPersonalMode, setOwnerPersonalMode] = useState<
    'keep_existing' | 'replace_with_legacy' | 'save_legacy_to_personal' | null
  >(null);
  const [ownerPersonalInput, setOwnerPersonalInput] = useState('');
  const [ownerPersonalCountry, setOwnerPersonalCountry] = useState('');
  const [confirmedReplaceDifferentOwner, setConfirmedReplaceDifferentOwner] = useState(false);

  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const complexAssessment = useMemo(
    () =>
      assessLegacyPhoneCandidate({
        legacyPhone: reviewState.complexPhone,
        collaboratorPhone: reviewState.collaboratorPhone,
        complexContext: reviewState.complexContext,
      }),
    [
      reviewState.complexPhone,
      reviewState.collaboratorPhone,
      reviewState.complexContext,
    ]
  );

  const ownerAssessment = useMemo(
    () =>
      assessLegacyPhoneCandidate({
        legacyPhone: reviewState.ownerPhone,
        collaboratorPhone: reviewState.collaboratorPhone,
        complexContext: reviewState.complexContext,
      }),
    [
      reviewState.ownerPhone,
      reviewState.collaboratorPhone,
      reviewState.complexContext,
    ]
  );

  // Sincronizar valores locales cuando cambia el estado remoto del complejo o del colaborador
  useEffect(() => {
    setSelectedCommercialDecision(null);
    setConfirmedReplaceDifferentCommercial(false);
    setErrorMessage(null);

    if (!reviewState.collaboratorPhone) {
      setCommercialPersonalMode('save_legacy_to_personal');
      setCommercialPersonalInput(
        complexAssessment.normalizedE164 || complexAssessment.rawValue || ''
      );
      setCommercialPersonalCountry(complexAssessment.effectiveCountryCode || '');
    } else if (complexAssessment.personalPhoneState === 'matches') {
      setCommercialPersonalMode('keep_existing');
      setCommercialPersonalInput('');
      setCommercialPersonalCountry('');
    } else {
      setCommercialPersonalMode(null);
      setCommercialPersonalInput(
        complexAssessment.normalizedE164 || complexAssessment.rawValue || ''
      );
      setCommercialPersonalCountry(complexAssessment.effectiveCountryCode || '');
    }
  }, [
    complexId,
    reviewState.complexPhone,
    reviewState.collaboratorPhone,
    reviewState.reviewStatus,
    complexAssessment.normalizedE164,
    complexAssessment.rawValue,
    complexAssessment.effectiveCountryCode,
    complexAssessment.personalPhoneState,
  ]);

  useEffect(() => {
    setOwnerPanelExpanded(false);
    setConfirmedReplaceDifferentOwner(false);
    setErrorMessage(null);

    if (!reviewState.collaboratorPhone) {
      setOwnerPersonalMode('save_legacy_to_personal');
      setOwnerPersonalInput(
        ownerAssessment.normalizedE164 || ownerAssessment.rawValue || ''
      );
      setOwnerPersonalCountry(ownerAssessment.effectiveCountryCode || '');
    } else if (ownerAssessment.personalPhoneState === 'matches') {
      setOwnerPersonalMode('keep_existing');
      setOwnerPersonalInput('');
      setOwnerPersonalCountry('');
    } else {
      setOwnerPersonalMode(null);
      setOwnerPersonalInput(
        ownerAssessment.normalizedE164 || ownerAssessment.rawValue || ''
      );
      setOwnerPersonalCountry(ownerAssessment.effectiveCountryCode || '');
    }
  }, [
    complexId,
    reviewState.ownerPhone,
    reviewState.collaboratorPhone,
    ownerAssessment.normalizedE164,
    ownerAssessment.rawValue,
    ownerAssessment.effectiveCountryCode,
    ownerAssessment.personalPhoneState,
  ]);

  if (!reviewState.isOwnerEligible || !reviewState.needsReview) {
    return null;
  }

  const executeResolution = async (request: ResolveLegacyPhoneRequest) => {
    setErrorMessage(null);
    setIsSubmitting(true);
    try {
      const result = resolveFnOverride
        ? await resolveFnOverride(request)
        : await resolveLegacyComplexPhoneAtomic(request);
      onResolved(result);
    } catch (err: any) {
      setErrorMessage(
        err?.message || 'No se pudo completar la revisión. Intentá nuevamente.'
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleConfirmCommercialDecision = async () => {
    if (!selectedCommercialDecision || isSubmitting || disabled) return;
    setErrorMessage(null);

    let commercialPersonalResolution: ResolveLegacyPhoneRequest['commercialPersonalResolution'];

    if (
      selectedCommercialDecision === 'move_to_personal_and_clear' ||
      selectedCommercialDecision === 'share_explicit'
    ) {
      if (!reviewState.collaboratorPhone) {
        const validation = validateStructuredPhoneInput({
          rawInput: commercialPersonalInput,
          countryCode: commercialPersonalCountry || null,
          complexContext: reviewState.complexContext,
        });
        if (!validation.isValid || !validation.normalizedE164) {
          setErrorMessage(
            validation.errorMessage ||
              'Seleccioná el país y validá tu teléfono personal antes de confirmar.'
          );
          return;
        }
        commercialPersonalResolution = {
          mode: 'save_legacy_to_personal',
          personalPhone: validation.normalizedE164,
          countryCode: validation.effectiveCountryCode || commercialPersonalCountry || null,
          confirmedPersonalSave: true,
        };
      } else if (complexAssessment.personalPhoneState === 'matches') {
        commercialPersonalResolution = {
          mode: 'keep_existing',
        };
      } else {
        if (!commercialPersonalMode) {
          setErrorMessage(
            'Elegí si querés mantener tu teléfono personal actual o reemplazarlo.'
          );
          return;
        }
        if (commercialPersonalMode === 'keep_existing') {
          commercialPersonalResolution = {
            mode: 'keep_existing',
          };
        } else {
          if (!confirmedReplaceDifferentCommercial) {
            setErrorMessage(
              'Confirmá expresamente que querés reemplazar tu teléfono personal actual.'
            );
            return;
          }
          const validation = validateStructuredPhoneInput({
            rawInput: commercialPersonalInput,
            countryCode: commercialPersonalCountry || null,
            complexContext: reviewState.complexContext,
          });
          if (!validation.isValid || !validation.normalizedE164) {
            setErrorMessage(
              validation.errorMessage ||
                'Validá el teléfono antes de reemplazar tu número personal.'
            );
            return;
          }
          commercialPersonalResolution = {
            mode: 'replace_with_legacy',
            personalPhone: validation.normalizedE164,
            countryCode: validation.effectiveCountryCode || commercialPersonalCountry || null,
            confirmedReplaceDifferent: true,
          };
        }
      }
    }

    await executeResolution({
      complexId,
      user: {
        uid: user.uid,
        email: user.email,
        displayName: user.displayName,
      },
      expectedState: {
        complexPhone: reviewState.complexPhone,
        ownerPhone: reviewState.ownerPhone,
        collaboratorPhone: reviewState.collaboratorPhone,
        reviewStatus: reviewState.reviewStatus,
      },
      commercialDecision: selectedCommercialDecision,
      commercialPersonalResolution,
    });
  };

  const handleConfirmOwnerPhoneCleanup = async () => {
    if (isSubmitting || disabled || !reviewState.ownerPhone) return;
    setErrorMessage(null);

    let ownerPersonalResolution: ResolveLegacyPhoneRequest['ownerPersonalResolution'];

    if (!reviewState.collaboratorPhone) {
      const validation = validateStructuredPhoneInput({
        rawInput: ownerPersonalInput,
        countryCode: ownerPersonalCountry || null,
        complexContext: reviewState.complexContext,
      });
      if (!validation.isValid || !validation.normalizedE164) {
        setErrorMessage(
          validation.errorMessage ||
            'Seleccioná el país y validá el número para guardarlo en tu cuenta personal.'
        );
        return;
      }
      ownerPersonalResolution = {
        mode: 'save_legacy_to_personal',
        personalPhone: validation.normalizedE164,
        countryCode: validation.effectiveCountryCode || ownerPersonalCountry || null,
        confirmedPersonalSave: true,
      };
    } else if (ownerAssessment.personalPhoneState === 'matches') {
      ownerPersonalResolution = {
        mode: 'keep_existing',
      };
    } else {
      if (!ownerPersonalMode) {
        setErrorMessage(
          'Elegí si querés conservar tu teléfono personal actual o reemplazarlo antes de limpiar Dueño.'
        );
        return;
      }
      if (ownerPersonalMode === 'keep_existing') {
        ownerPersonalResolution = {
          mode: 'keep_existing',
        };
      } else {
        if (!confirmedReplaceDifferentOwner) {
          setErrorMessage(
            'Confirmá expresamente que querés reemplazar tu teléfono personal actual.'
          );
          return;
        }
        const validation = validateStructuredPhoneInput({
          rawInput: ownerPersonalInput,
          countryCode: ownerPersonalCountry || null,
          complexContext: reviewState.complexContext,
        });
        if (!validation.isValid || !validation.normalizedE164) {
          setErrorMessage(
            validation.errorMessage ||
              'Validá el teléfono antes de reemplazar tu número personal.'
          );
          return;
        }
        ownerPersonalResolution = {
          mode: 'replace_with_legacy',
          personalPhone: validation.normalizedE164,
          countryCode: validation.effectiveCountryCode || ownerPersonalCountry || null,
          confirmedReplaceDifferent: true,
        };
      }
    }

    await executeResolution({
      complexId,
      user: {
        uid: user.uid,
        email: user.email,
        displayName: user.displayName,
      },
      expectedState: {
        complexPhone: reviewState.complexPhone,
        ownerPhone: reviewState.ownerPhone,
        collaboratorPhone: reviewState.collaboratorPhone,
        reviewStatus: reviewState.reviewStatus,
      },
      commercialDecision: 'none',
      ownerPhoneDecision: 'clear_after_personal_check',
      ownerPersonalResolution,
    });
  };

  return (
    <div
      data-legacy-phone-wizard="true"
      className="space-y-3 pt-1"
    >
      {/* Bloque 1: Revisión histórica de complejos.phone */}
      {reviewState.needsComplexPhoneReview && (
        <div
          data-legacy-commercial-review="true"
          className="rounded-xl border border-amber-200 dark:border-amber-800/60 bg-amber-50/70 dark:bg-amber-950/30 p-3.5 space-y-3"
        >
          <div className="flex items-start gap-2">
            <AlertTriangle size={16} className="text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
            <div className="space-y-1">
              <p className="text-xs font-bold text-slate-800 dark:text-slate-100">
                Revisión del teléfono general del complejo
              </p>
              <p className="text-xs text-slate-700 dark:text-slate-200 leading-relaxed">
                El complejo tiene registrado <span className="font-bold">{reviewState.complexPhone}</span> en su perfil general. Indicá si es el teléfono comercial de la sede o tu teléfono personal.
              </p>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                {reviewState.collaboratorPhone
                  ? `Tu teléfono personal actual: ${reviewState.collaboratorPhone}`
                  : 'Tu cuenta personal todavía no tiene un teléfono guardado.'}
              </p>
            </div>
          </div>

          <div className="space-y-1.5">
            <button
              type="button"
              data-legacy-choice="confirm_commercial"
              onClick={() => {
                setSelectedCommercialDecision('confirm_commercial');
                setErrorMessage(null);
              }}
              className={`w-full text-left px-3 py-2 rounded-lg border text-xs font-semibold transition-colors cursor-pointer ${
                selectedCommercialDecision === 'confirm_commercial'
                  ? 'border-[#129D44] bg-emerald-50 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-200'
                  : 'border-amber-200/80 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200'
              }`}
            >
              Es el teléfono comercial del complejo
            </button>
            <button
              type="button"
              data-legacy-choice="move_to_personal_and_clear"
              onClick={() => {
                setSelectedCommercialDecision('move_to_personal_and_clear');
                setErrorMessage(null);
              }}
              className={`w-full text-left px-3 py-2 rounded-lg border text-xs font-semibold transition-colors cursor-pointer ${
                selectedCommercialDecision === 'move_to_personal_and_clear'
                  ? 'border-[#129D44] bg-emerald-50 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-200'
                  : 'border-amber-200/80 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200'
              }`}
            >
              Es mi teléfono personal (quitar del perfil comercial del complejo)
            </button>
            <button
              type="button"
              data-legacy-choice="share_explicit"
              onClick={() => {
                setSelectedCommercialDecision('share_explicit');
                setErrorMessage(null);
              }}
              className={`w-full text-left px-3 py-2 rounded-lg border text-xs font-semibold transition-colors cursor-pointer ${
                selectedCommercialDecision === 'share_explicit'
                  ? 'border-[#129D44] bg-emerald-50 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-200'
                  : 'border-amber-200/80 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200'
              }`}
            >
              Es compartido de forma explícita (personal y comercial)
            </button>
          </div>

          {selectedCommercialDecision === 'confirm_commercial' && (
            <div className="rounded-lg bg-white/80 dark:bg-slate-900/60 p-2.5 text-[11px] text-slate-600 dark:text-slate-300">
              Se conservará <span className="font-semibold">{reviewState.complexPhone}</span> como teléfono comercial del complejo sin modificar tu teléfono personal.
            </div>
          )}

          {(selectedCommercialDecision === 'move_to_personal_and_clear' ||
            selectedCommercialDecision === 'share_explicit') && (
            <div className="rounded-lg bg-white/90 dark:bg-slate-900/70 border border-amber-200/70 dark:border-slate-700 p-3 space-y-2.5">
              {!reviewState.collaboratorPhone ? (
                <div className="space-y-2">
                  <p className="text-[11px] text-slate-700 dark:text-slate-200 leading-relaxed">
                    Antes de {selectedCommercialDecision === 'move_to_personal_and_clear' ? 'quitarlo del complejo' : 'marcarlo como compartido'}, verificá y guardá este número en tu cuenta personal:
                  </p>
                  <PhoneInput
                    id="legacy-commercial-personal-phone"
                    variant="modal"
                    value={commercialPersonalInput}
                    countryCode={commercialPersonalCountry || null}
                    complexContext={reviewState.complexContext}
                    onChange={(nextVal, meta) => {
                      setCommercialPersonalInput(nextVal);
                      if (meta.countryCode) setCommercialPersonalCountry(meta.countryCode);
                      setErrorMessage(null);
                    }}
                    onCountryChange={(nextCc) => {
                      setCommercialPersonalCountry(nextCc);
                      setErrorMessage(null);
                    }}
                  />
                </div>
              ) : complexAssessment.personalPhoneState === 'matches' ? (
                <p className="text-[11px] text-emerald-700 dark:text-emerald-300 font-medium flex items-center gap-1.5">
                  <CheckCircle2 size={14} />
                  Tu cuenta personal ya tiene guardado {reviewState.collaboratorPhone}.
                </p>
              ) : (
                <div className="space-y-2" data-legacy-personal-conflict="commercial">
                  <p className="text-[11px] font-semibold text-slate-700 dark:text-slate-200">
                    Tu cuenta personal ya tiene otro número ({reviewState.collaboratorPhone}). ¿Cómo querés continuar?
                  </p>
                  <label className="flex items-start gap-2 text-[11px] text-slate-700 dark:text-slate-300 cursor-pointer">
                    <input
                      type="radio"
                      name="legacy-commercial-conflict"
                      checked={commercialPersonalMode === 'keep_existing'}
                      onChange={() => {
                        setCommercialPersonalMode('keep_existing');
                        setConfirmedReplaceDifferentCommercial(false);
                        setErrorMessage(null);
                      }}
                    />
                    <span>Mantener mi teléfono personal actual ({reviewState.collaboratorPhone})</span>
                  </label>
                  <label className="flex items-start gap-2 text-[11px] text-slate-700 dark:text-slate-300 cursor-pointer">
                    <input
                      type="radio"
                      name="legacy-commercial-conflict"
                      checked={commercialPersonalMode === 'replace_with_legacy'}
                      onChange={() => {
                        setCommercialPersonalMode('replace_with_legacy');
                        setErrorMessage(null);
                      }}
                    />
                    <span>
                      Reemplazar mi teléfono personal por el número del complejo (
                      {complexAssessment.normalizedE164 || reviewState.complexPhone})
                    </span>
                  </label>
                  {commercialPersonalMode === 'replace_with_legacy' && (
                    <div className="pl-5 space-y-2">
                      {!complexAssessment.normalizedE164 && (
                        <PhoneInput
                          id="legacy-commercial-replace-phone"
                          variant="modal"
                          value={commercialPersonalInput}
                          countryCode={commercialPersonalCountry || null}
                          complexContext={reviewState.complexContext}
                          onChange={(nextVal, meta) => {
                            setCommercialPersonalInput(nextVal);
                            if (meta.countryCode) setCommercialPersonalCountry(meta.countryCode);
                            setErrorMessage(null);
                          }}
                          onCountryChange={(nextCc) => {
                            setCommercialPersonalCountry(nextCc);
                            setErrorMessage(null);
                          }}
                        />
                      )}
                      <label className="flex items-start gap-2 text-[11px] text-amber-800 dark:text-amber-300 cursor-pointer">
                        <input
                          type="checkbox"
                          data-legacy-confirm-replace="commercial"
                          checked={confirmedReplaceDifferentCommercial}
                          onChange={(e) =>
                            setConfirmedReplaceDifferentCommercial(e.target.checked)
                          }
                        />
                        <span>Confirmo expresamente reemplazar mi teléfono personal actual</span>
                      </label>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {selectedCommercialDecision && (
            <div className="flex items-center gap-2 pt-1">
              <button
                type="button"
                data-legacy-confirm-btn="commercial"
                onClick={handleConfirmCommercialDecision}
                disabled={isSubmitting || disabled}
                className="flex-1 py-2 px-3 rounded-lg bg-[#129D44] hover:bg-emerald-700 text-white text-xs font-bold transition-colors cursor-pointer disabled:opacity-50"
              >
                {isSubmitting ? 'Procesando...' : 'Confirmar decisión'}
              </button>
              <button
                type="button"
                data-legacy-cancel-btn="commercial"
                onClick={() => {
                  setSelectedCommercialDecision(null);
                  setConfirmedReplaceDifferentCommercial(false);
                  setErrorMessage(null);
                }}
                disabled={isSubmitting}
                className="py-2 px-3 rounded-lg bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-xs font-semibold text-slate-600 dark:text-slate-300 cursor-pointer"
              >
                Cancelar
              </button>
            </div>
          )}
        </div>
      )}

      {/* Bloque 2: Resolución independiente de complejos.ownerPhone */}
      {reviewState.needsOwnerPhoneReview && (
        <div
          data-legacy-owner-review="true"
          className="rounded-xl border border-emerald-200 dark:border-emerald-800/60 bg-emerald-50/70 dark:bg-emerald-950/30 p-3.5 space-y-2.5"
        >
          <div className="flex items-start gap-2">
            <ShieldAlert size={16} className="text-emerald-700 dark:text-emerald-400 shrink-0 mt-0.5" />
            <div className="space-y-1">
              <p className="text-xs font-bold text-slate-800 dark:text-slate-100">
                Teléfono heredado en Dueño ({reviewState.ownerPhone})
              </p>
              <p className="text-[11px] text-slate-700 dark:text-slate-200 leading-relaxed">
                Este campo ya no se usa como fuente activa. Asegurá tu teléfono en tu cuenta personal y limpialo del documento del complejo.
              </p>
            </div>
          </div>

          {!ownerPanelExpanded ? (
            <button
              type="button"
              data-legacy-owner-start="true"
              onClick={() => {
                setOwnerPanelExpanded(true);
                setErrorMessage(null);
              }}
              className="w-full py-2 px-3 rounded-lg bg-white dark:bg-slate-800 border border-emerald-300 dark:border-emerald-700 text-xs font-bold text-emerald-700 dark:text-emerald-300 hover:bg-emerald-100/60 dark:hover:bg-emerald-900/40 transition-colors cursor-pointer"
            >
              Revisar y limpiar campo heredado
            </button>
          ) : (
            <div className="rounded-lg bg-white/90 dark:bg-slate-900/70 border border-emerald-200/80 dark:border-slate-700 p-3 space-y-2.5">
              {!reviewState.collaboratorPhone ? (
                <div className="space-y-2">
                  <p className="text-[11px] text-slate-700 dark:text-slate-200 leading-relaxed">
                    {ownerAssessment.normalizedE164
                      ? `Confirmá guardar ${ownerAssessment.normalizedE164} en tu cuenta personal antes de eliminar ownerPhone:`
                      : 'Este número histórico requiere país o corrección antes de guardarlo en tu cuenta personal:'}
                  </p>
                  <PhoneInput
                    id="legacy-owner-personal-phone"
                    variant="modal"
                    value={ownerPersonalInput}
                    countryCode={ownerPersonalCountry || null}
                    complexContext={reviewState.complexContext}
                    onChange={(nextVal, meta) => {
                      setOwnerPersonalInput(nextVal);
                      if (meta.countryCode) setOwnerPersonalCountry(meta.countryCode);
                      setErrorMessage(null);
                    }}
                    onCountryChange={(nextCc) => {
                      setOwnerPersonalCountry(nextCc);
                      setErrorMessage(null);
                    }}
                  />
                </div>
              ) : ownerAssessment.personalPhoneState === 'matches' ? (
                <p className="text-[11px] text-emerald-700 dark:text-emerald-300 font-medium flex items-center gap-1.5">
                  <CheckCircle2 size={14} />
                  Tu cuenta personal ya conserva {reviewState.collaboratorPhone}. Podés limpiar ownerPhone de forma segura.
                </p>
              ) : (
                <div className="space-y-2" data-legacy-personal-conflict="owner">
                  <p className="text-[11px] font-semibold text-slate-700 dark:text-slate-200">
                    Tu cuenta personal ya tiene guardado {reviewState.collaboratorPhone}. ¿Qué querés hacer antes de eliminar ownerPhone?
                  </p>
                  <label className="flex items-start gap-2 text-[11px] text-slate-700 dark:text-slate-300 cursor-pointer">
                    <input
                      type="radio"
                      name="legacy-owner-conflict"
                      checked={ownerPersonalMode === 'keep_existing'}
                      onChange={() => {
                        setOwnerPersonalMode('keep_existing');
                        setConfirmedReplaceDifferentOwner(false);
                        setErrorMessage(null);
                      }}
                    />
                    <span>Mantener mi teléfono personal actual ({reviewState.collaboratorPhone}) y limpiar Dueño</span>
                  </label>
                  <label className="flex items-start gap-2 text-[11px] text-slate-700 dark:text-slate-300 cursor-pointer">
                    <input
                      type="radio"
                      name="legacy-owner-conflict"
                      checked={ownerPersonalMode === 'replace_with_legacy'}
                      onChange={() => {
                        setOwnerPersonalMode('replace_with_legacy');
                        setErrorMessage(null);
                      }}
                    />
                    <span>
                      Reemplazar mi teléfono personal por {ownerAssessment.normalizedE164 || reviewState.ownerPhone} y limpiar Dueño
                    </span>
                  </label>
                  {ownerPersonalMode === 'replace_with_legacy' && (
                    <div className="pl-5 space-y-2">
                      {!ownerAssessment.normalizedE164 && (
                        <PhoneInput
                          id="legacy-owner-replace-phone"
                          variant="modal"
                          value={ownerPersonalInput}
                          countryCode={ownerPersonalCountry || null}
                          complexContext={reviewState.complexContext}
                          onChange={(nextVal, meta) => {
                            setOwnerPersonalInput(nextVal);
                            if (meta.countryCode) setOwnerPersonalCountry(meta.countryCode);
                            setErrorMessage(null);
                          }}
                          onCountryChange={(nextCc) => {
                            setOwnerPersonalCountry(nextCc);
                            setErrorMessage(null);
                          }}
                        />
                      )}
                      <label className="flex items-start gap-2 text-[11px] text-amber-800 dark:text-amber-300 cursor-pointer">
                        <input
                          type="checkbox"
                          data-legacy-confirm-replace="owner"
                          checked={confirmedReplaceDifferentOwner}
                          onChange={(e) =>
                            setConfirmedReplaceDifferentOwner(e.target.checked)
                          }
                        />
                        <span>Confirmo expresamente reemplazar mi teléfono personal actual</span>
                      </label>
                    </div>
                  )}
                </div>
              )}

              <div className="flex items-center gap-2 pt-1">
                <button
                  type="button"
                  data-legacy-confirm-btn="owner"
                  onClick={handleConfirmOwnerPhoneCleanup}
                  disabled={isSubmitting || disabled}
                  className="flex-1 py-2 px-3 rounded-lg bg-[#129D44] hover:bg-emerald-700 text-white text-xs font-bold transition-colors cursor-pointer disabled:opacity-50"
                >
                  {isSubmitting ? 'Procesando...' : 'Confirmar y limpiar Dueño'}
                </button>
                <button
                  type="button"
                  data-legacy-cancel-btn="owner"
                  onClick={() => {
                    setOwnerPanelExpanded(false);
                    setConfirmedReplaceDifferentOwner(false);
                    setErrorMessage(null);
                  }}
                  disabled={isSubmitting}
                  className="py-2 px-3 rounded-lg bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-xs font-semibold text-slate-600 dark:text-slate-300 cursor-pointer"
                >
                  Cancelar
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {errorMessage && (
        <p
          data-legacy-phone-error="true"
          className="text-xs text-red-600 dark:text-red-400 font-medium"
        >
          {errorMessage}
        </p>
      )}
    </div>
  );
};
