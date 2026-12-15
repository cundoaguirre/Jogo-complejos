import React, { useEffect, useState } from 'react';
import { X, ShieldCheck, UserPlus, UserX, CheckCircle2, Loader2, AlertCircle } from 'lucide-react';
import {
  authorizeStagingTester,
  setStagingTesterEnabled,
  subscribeStagingTestersList,
  type StagingTesterRecord,
  type StagingTesterRole,
} from '../lib/environmentAccess';
import { useFirebase } from './FirebaseContext';

interface StagingTestersModalProps {
  isOpen: boolean;
  onClose: () => void;
}

export const StagingTestersModal: React.FC<StagingTestersModalProps> = ({
  isOpen,
  onClose,
}) => {
  const { user, isEnvironmentAdmin } = useFirebase();
  const [testers, setTesters] = useState<StagingTesterRecord[]>([]);
  const [loadingList, setLoadingList] = useState(true);
  const [uidInput, setUidInput] = useState('');
  const [emailInput, setEmailInput] = useState('');
  const [nameInput, setNameInput] = useState('');
  const [roleInput, setRoleInput] = useState<StagingTesterRole>('tester');
  const [submitting, setSubmitting] = useState(false);
  const [togglingUid, setTogglingUid] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  useEffect(() => {
    if (!isOpen || !isEnvironmentAdmin) {
      setTesters([]);
      return;
    }

    setLoadingList(true);
    const unsub = subscribeStagingTestersList(
      (list) => {
        setTesters(list);
        setLoadingList(false);
      },
      () => {
        setLoadingList(false);
        setFeedback({
          type: 'error',
          text: 'No se pudo cargar la lista de testers desde Firestore.',
        });
      }
    );

    return () => unsub();
  }, [isOpen, isEnvironmentAdmin]);

  if (!isOpen || !isEnvironmentAdmin || !user) return null;

  const handleAuthorize = async (e: React.FormEvent) => {
    e.preventDefault();
    setFeedback(null);
    setSubmitting(true);
    try {
      await authorizeStagingTester({
        uid: uidInput,
        email: emailInput,
        displayName: nameInput,
        role: roleInput,
        actorUid: user.uid,
      });
      setUidInput('');
      setEmailInput('');
      setNameInput('');
      setRoleInput('tester');
      setFeedback({
        type: 'success',
        text: 'Tester habilitado correctamente en Juego Test.',
      });
    } catch (err: any) {
      setFeedback({
        type: 'error',
        text: err?.message || 'No se pudo autorizar el tester.',
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handleToggleEnabled = async (tester: StagingTesterRecord) => {
    setFeedback(null);
    setTogglingUid(tester.uid);
    try {
      await setStagingTesterEnabled({
        uid: tester.uid,
        enabled: !tester.enabled,
        actorUid: user.uid,
      });
      setFeedback({
        type: 'success',
        text: tester.enabled
          ? `Acceso revocado para ${tester.email}.`
          : `Acceso reactivado para ${tester.email}.`,
      });
    } catch (err: any) {
      setFeedback({
        type: 'error',
        text: err?.message || 'No se pudo actualizar el estado del tester.',
      });
    } finally {
      setTogglingUid(null);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[110] flex items-center justify-center p-4 bg-black/60 backdrop-blur-xs"
      onClick={onClose}
    >
      <div
        className="w-full max-w-xl bg-white dark:bg-slate-900 rounded-3xl border border-slate-200 dark:border-slate-800 shadow-2xl overflow-hidden flex flex-col max-h-[90vh]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-6 py-4 border-b border-slate-100 dark:border-slate-800 flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-xl bg-emerald-500/15 text-[#129D44] flex items-center justify-center">
              <ShieldCheck size={20} />
            </div>
            <div>
              <h3 className="text-base font-extrabold text-slate-900 dark:text-white">
                Testers autorizados · Jogo Test
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Control de acceso independiente de Producción (staging_testers)
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-2 rounded-xl text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
            aria-label="Cerrar"
          >
            <X size={18} />
          </button>
        </div>

        <div className="p-6 overflow-y-auto space-y-6">
          {feedback && (
            <div
              className={`p-3 rounded-2xl text-xs font-medium flex items-center gap-2 border ${
                feedback.type === 'success'
                  ? 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800/60'
                  : 'bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300 border-red-200 dark:border-red-800/60'
              }`}
            >
              {feedback.type === 'success' ? <CheckCircle2 size={16} /> : <AlertCircle size={16} />}
              <span>{feedback.text}</span>
            </div>
          )}

          <form onSubmit={handleAuthorize} className="space-y-3 bg-slate-50 dark:bg-slate-800/60 p-4 rounded-2xl border border-slate-200/80 dark:border-slate-700/60">
            <div className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Autorizar cuenta de prueba
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-300 mb-1">
                  UID de Firebase Auth *
                </label>
                <input
                  type="text"
                  required
                  value={uidInput}
                  onChange={(e) => setUidInput(e.target.value)}
                  placeholder="Ej: jwjraijUSoMfeSIJck..."
                  className="w-full px-3 py-2 rounded-xl text-xs bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white font-mono outline-none focus:border-[#129D44]"
                />
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-300 mb-1">
                  Correo electrónico verificado *
                </label>
                <input
                  type="email"
                  required
                  value={emailInput}
                  onChange={(e) => setEmailInput(e.target.value)}
                  placeholder="tester@gmail.com"
                  className="w-full px-3 py-2 rounded-xl text-xs bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white outline-none focus:border-[#129D44]"
                />
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-300 mb-1">
                  Nombre visible (opcional)
                </label>
                <input
                  type="text"
                  value={nameInput}
                  onChange={(e) => setNameInput(e.target.value)}
                  placeholder="Nombre del tester"
                  className="w-full px-3 py-2 rounded-xl text-xs bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white outline-none focus:border-[#129D44]"
                />
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-300 mb-1">
                  Rol en Staging
                </label>
                <select
                  value={roleInput}
                  onChange={(e) => setRoleInput(e.target.value === 'admin' ? 'admin' : 'tester')}
                  className="w-full px-3 py-2 rounded-xl text-xs bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white outline-none focus:border-[#129D44]"
                >
                  <option value="tester">Tester (operación completa)</option>
                  <option value="admin">Admin Staging (puede gestionar testers)</option>
                </select>
              </div>
            </div>
            <button
              type="submit"
              disabled={submitting}
              className="w-full sm:w-auto px-4 py-2 rounded-xl bg-[#129D44] hover:bg-[#0f853a] text-white text-xs font-bold inline-flex items-center justify-center gap-2 transition-colors cursor-pointer disabled:opacity-60"
            >
              {submitting ? <Loader2 size={14} className="animate-spin" /> : <UserPlus size={14} />}
              <span>Autorizar cuenta</span>
            </button>
          </form>

          <div className="space-y-2.5">
            <div className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Cuentas registradas ({testers.length})
            </div>

            {loadingList ? (
              <div className="py-8 flex items-center justify-center text-slate-400 text-xs gap-2">
                <Loader2 size={16} className="animate-spin" />
                <span>Cargando testers...</span>
              </div>
            ) : testers.length === 0 ? (
              <div className="p-4 rounded-2xl border border-dashed border-slate-200 dark:border-slate-700 text-center text-xs text-slate-500">
                No hay testers cargados aún.
              </div>
            ) : (
              <div className="divide-y divide-slate-100 dark:divide-slate-800 rounded-2xl border border-slate-200 dark:border-slate-800 overflow-hidden">
                {testers.map((t) => {
                  const isSelf = t.uid === user.uid;
                  return (
                    <div key={t.uid} className="p-3.5 bg-white dark:bg-slate-900 flex items-center justify-between gap-3">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-xs font-bold text-slate-900 dark:text-white truncate">
                            {t.displayName || t.email}
                          </span>
                          <span
                            className={`px-2 py-0.5 rounded-md text-[10px] font-bold uppercase ${
                              t.enabled
                                ? 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-400'
                                : 'bg-red-100 dark:bg-red-950/60 text-red-700 dark:text-red-400'
                            }`}
                          >
                            {t.enabled ? 'Habilitado' : 'Revocado'}
                          </span>
                          <span className="px-2 py-0.5 rounded-md text-[10px] font-semibold bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 uppercase">
                            {t.role}
                          </span>
                        </div>
                        <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate mt-0.5">
                          {t.email}
                        </div>
                        <div className="text-[10px] font-mono text-slate-400 truncate">
                          UID: {t.uid}
                        </div>
                      </div>

                      {!isSelf && (
                        <button
                          type="button"
                          disabled={togglingUid === t.uid}
                          onClick={() => handleToggleEnabled(t)}
                          className={`shrink-0 px-3 py-1.5 rounded-xl text-xs font-bold inline-flex items-center gap-1.5 border transition-colors cursor-pointer disabled:opacity-50 ${
                            t.enabled
                              ? 'bg-red-50 hover:bg-red-100 text-red-700 border-red-200 dark:bg-red-950/40 dark:text-red-300 dark:border-red-900/60'
                              : 'bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-900/60'
                          }`}
                        >
                          {togglingUid === t.uid ? (
                            <Loader2 size={13} className="animate-spin" />
                          ) : t.enabled ? (
                            <UserX size={13} />
                          ) : (
                            <CheckCircle2 size={13} />
                          )}
                          <span>{t.enabled ? 'Revocar' : 'Reactivar'}</span>
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
