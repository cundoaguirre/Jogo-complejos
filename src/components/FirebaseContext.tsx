import React, { createContext, useContext, useEffect, useState, useCallback, useRef } from 'react';
import { 
  User as FirebaseUser, 
  onAuthStateChanged, 
  setPersistence,
  browserLocalPersistence
} from 'firebase/auth';
import { doc, getDoc, onSnapshot, setDoc, updateDoc, serverTimestamp } from 'firebase/firestore';
import { auth, testConnection, db, FIREBASE_ENVIRONMENT } from '../lib/firebase';
import { isAllowedPublicHostnameForEnvironment } from '../lib/publicOrigin';
import {
  consumeGoogleRedirectResult,
  refreshEmailVerificationStatus,
  signInWithGoogleWithFallback,
  signOutCurrentUser,
  type GoogleAuthEntrySource,
} from '../lib/authService';
import { clearOnboardingDraft } from '../lib/onboardingDraftStorage';
import { subscribeToComplejoDoc } from '../lib/firestoreSync';
import {
  parseTrialExpiration,
  isComplexCommerciallyAuthorized,
  isAiStudioOrLocalOrigin
} from '../lib/invitations';
import { sanitizeComplexDocForRole } from '../lib/complexPrivacy';
import {
  materializeHistoricalMemberInviteIfNeeded,
  resetHistoricalInviteMaterializationCache,
} from '../lib/complexPrivateData';
import {
  subscribeEnvironmentAccess,
  type EnvironmentAccessDeniedReason,
  type EnvironmentAccessStatus,
} from '../lib/environmentAccess';
import {
  ensureStagingSandboxComplex,
  shouldAutoProvisionStagingSandbox,
} from '../lib/stagingSandbox';
import type { ComplexMembership, CollaboratorProfile, ComplexClientStatus, ComplexUserRole } from '../types';
import type { BillingConfig } from '../lib/weeklyBilling';
import { DEFAULT_BILLING_CONFIG, subscribeBillingConfig } from '../lib/weeklyBilling';
import {
  getSessionGeneration,
  instrumentedGetDoc,
  instrumentedOnSnapshot,
  isSessionGenerationCurrent,
  resetClientSessionState,
  syncAuthenticatedSessionUid,
} from '../shared/data';

export interface AuthorizedComplexItem {
  complexId: string;
  complexName: string;
  role: string;
  clientStatus: ComplexClientStatus;
}

export interface ExpiredTrialComplexInfo {
  complexId: string;
  complexName: string;
  trialEndsAt: any;
}

interface FirebaseContextType {
  user: FirebaseUser | null;
  loading: boolean;
  isGoogleAuthPending: boolean;
  isAdmin: boolean;
  environmentAccessStatus: EnvironmentAccessStatus;
  environmentAccessDeniedReason: EnvironmentAccessDeniedReason;
  isEnvironmentAdmin: boolean;
  hasAccess: boolean;
  expiredTrialComplex: ExpiredTrialComplexInfo | null;
  authorizedComplexes: AuthorizedComplexItem[];
  activeComplexId: string | null;
  activeComplexName: string;
  activeComplex: any | null;
  collaboratorData: CollaboratorProfile | null;
  billingConfig: BillingConfig;
  authError: string | null;
  authErrorCode: string | null;
  lastGoogleSignInIsNewUser: boolean | null;
  activeRole: ComplexUserRole | null;
  isOwner: boolean;
  isManager: boolean;
  isStaff: boolean;
  clearAuthError: () => void;
  signInWithGoogle: (source?: GoogleAuthEntrySource) => Promise<FirebaseUser | null>;
  refreshCurrentUser: () => Promise<FirebaseUser | null>;
  logout: (options?: { preserveOnboardingDraft?: boolean } | unknown) => Promise<void>;
  setActiveComplexId: (complexId: string) => void;
  reloadCollaboratorData: (preferredComplexId?: string) => Promise<void>;
}

const FirebaseContext = createContext<FirebaseContextType>({
  user: null,
  loading: true,
  isGoogleAuthPending: false,
  isAdmin: false,
  environmentAccessStatus: 'idle',
  environmentAccessDeniedReason: null,
  isEnvironmentAdmin: false,
  hasAccess: false,
  expiredTrialComplex: null,
  authorizedComplexes: [],
  activeComplexId: null,
  activeComplexName: 'Complejo Deportivo',
  activeComplex: null,
  collaboratorData: null,
  billingConfig: DEFAULT_BILLING_CONFIG,
  authError: null,
  authErrorCode: null,
  lastGoogleSignInIsNewUser: null,
  activeRole: null,
  isOwner: false,
  isManager: false,
  isStaff: false,
  clearAuthError: () => {},
  signInWithGoogle: async () => null,
  refreshCurrentUser: async () => null,
  logout: async () => {},
  setActiveComplexId: () => {},
  reloadCollaboratorData: async () => {},
});

export function normalizeMemberRole(rawRoleValue: any): ComplexUserRole {
  const raw = (rawRoleValue || '').toString().toLowerCase().trim();
  if (raw === 'owner' || raw === 'propietario') return 'owner';
  if (raw === 'manager' || raw === 'encargado') return 'manager';
  return 'staff';
}

function areMembershipsEqual(a: ComplexMembership[], b: ComplexMembership[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (
      (a[i]?.complexId || '') !== (b[i]?.complexId || '') ||
      (a[i]?.complexName || '') !== (b[i]?.complexName || '') ||
      (a[i]?.role || '') !== (b[i]?.role || '')
    ) {
      return false;
    }
  }
  return true;
}

export interface ResolveAuthorizedComplexSelectionParams {
  authorizedComplexIds: string[];
  membershipComplexIds: string[];
  respondedComplexIds: ReadonlySet<string>;
  respondedMemberIds: ReadonlySet<string>;
  pendingExternalComplexId: string | null;
  currentActiveComplexId: string | null;
  collaboratorActiveComplexId: string | null;
  savedPreferenceComplexId: string | null;
}

export interface ResolveAuthorizedComplexSelectionResult {
  status: 'awaiting_pending' | 'resolved';
  chosenComplexId: string | null;
  nextPendingExternalComplexId: string | null;
  shouldPersistLocalPreference: boolean;
}

export function resolveAuthorizedComplexSelection(
  params: ResolveAuthorizedComplexSelectionParams
): ResolveAuthorizedComplexSelectionResult {
  const {
    authorizedComplexIds,
    membershipComplexIds,
    respondedComplexIds,
    respondedMemberIds,
    pendingExternalComplexId,
    currentActiveComplexId,
    collaboratorActiveComplexId,
    savedPreferenceComplexId,
  } = params;

  const authorizedSet = new Set(authorizedComplexIds);
  const pending = pendingExternalComplexId?.trim() || null;
  let resolvedPending: string | null = null;
  let nextPending: string | null = pending;

  if (pending) {
    if (authorizedSet.has(pending)) {
      resolvedPending = pending;
      nextPending = null;
    } else {
      const inMemberships = membershipComplexIds.includes(pending);
      const hasResponded =
        respondedComplexIds.has(pending) && respondedMemberIds.has(pending);
      if (inMemberships && !hasResponded) {
        return {
          status: 'awaiting_pending',
          chosenComplexId: null,
          nextPendingExternalComplexId: pending,
          shouldPersistLocalPreference: false,
        };
      }
      nextPending = null;
    }
  }

  if (authorizedComplexIds.length === 0) {
    return {
      status: 'resolved',
      chosenComplexId: null,
      nextPendingExternalComplexId: nextPending,
      shouldPersistLocalPreference: false,
    };
  }

  const candidate =
    resolvedPending ||
    currentActiveComplexId ||
    collaboratorActiveComplexId ||
    savedPreferenceComplexId;

  const chosenComplexId =
    candidate && authorizedSet.has(candidate)
      ? candidate
      : authorizedComplexIds[0];

  return {
    status: 'resolved',
    chosenComplexId,
    nextPendingExternalComplexId: nextPending,
    shouldPersistLocalPreference: savedPreferenceComplexId !== chosenComplexId,
  };
}

// Super admin email list for support purposes
const SUPER_ADMIN_EMAILS = [
  'aguirrecundo@gmail.com', 
  'cundooaguirre@gmail.com', 
  'thekillerpro.fa@gmail.com'
];

export const FirebaseProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<FirebaseUser | null>(null);
  const [loading, setLoading] = useState(true);
  const [environmentAccessStatus, setEnvironmentAccessStatus] = useState<EnvironmentAccessStatus>('idle');
  const [environmentAccessDeniedReason, setEnvironmentAccessDeniedReason] = useState<EnvironmentAccessDeniedReason>(null);
  const [isEnvironmentAdmin, setIsEnvironmentAdmin] = useState(false);
  const [hasAccess, setHasAccess] = useState(false);
  const [expiredTrialComplex, setExpiredTrialComplex] = useState<ExpiredTrialComplexInfo | null>(null);
  const [authorizedComplexes, setAuthorizedComplexes] = useState<AuthorizedComplexItem[]>([]);
  const [activeComplexId, setActiveComplexIdState] = useState<string | null>(null);
  const activeComplexIdRef = useRef<string | null>(null);
  const collaboratorActiveComplexIdRef = useRef<string | null>(null);
  const lastObservedCollaboratorActiveIdRef = useRef<string | null>(null);
  const pendingExternalComplexSelectionRef = useRef<string | null>(null);
  const recomputeAuthorizationRef = useRef<(() => void) | null>(null);
  const [activeComplex, setActiveComplex] = useState<any | null>(null);
  const [collaboratorData, setCollaboratorData] = useState<CollaboratorProfile | null>(null);
  const [memberships, setMemberships] = useState<ComplexMembership[]>([]);
  const membershipsRef = useRef<ComplexMembership[]>([]);
  const liveComplexMapRef = useRef<Record<string, any>>({});
  const liveMemberMapRef = useRef<Record<string, { exists: boolean; role: ComplexUserRole | null }>>({});
  const [billingConfig, setBillingConfig] = useState<BillingConfig>(DEFAULT_BILLING_CONFIG);
  const [authError, setAuthError] = useState<string | null>(null);
  const [authErrorCode, setAuthErrorCode] = useState<string | null>(null);
  const [lastGoogleSignInIsNewUser, setLastGoogleSignInIsNewUser] = useState<boolean | null>(null);
  const [isGoogleAuthPending, setIsGoogleAuthPending] = useState(false);
  const [authRefreshVersion, setAuthRefreshVersion] = useState(0);
  const [activeRole, setActiveRole] = useState<ComplexUserRole | null>(null);
  const expirationTimerRef = useRef<NodeJS.Timeout | null>(null);
  const revokedCleanupAttemptedRef = useRef<Set<string>>(new Set());
  const provisionedOwnerRefs = useRef<Set<string>>(new Set());
  const syncedPublicUrlRefs = useRef<Set<string>>(new Set());
  const sandboxBootstrapAttemptedRef = useRef<Set<string>>(new Set());
  const lastAuthUidRef = useRef<string | null>(null);

  const isOwner = activeRole === 'owner';
  const isManager = activeRole === 'manager';
  const isStaff = activeRole === 'staff';
  const isEnvironmentAuthorized =
    FIREBASE_ENVIRONMENT !== 'staging'
      ? Boolean(user)
      : Boolean(user && environmentAccessStatus === 'authorized');

  const clearContextRefs = useCallback(() => {
    if (expirationTimerRef.current) {
      clearTimeout(expirationTimerRef.current);
      expirationTimerRef.current = null;
    }
    collaboratorActiveComplexIdRef.current = null;
    lastObservedCollaboratorActiveIdRef.current = null;
    pendingExternalComplexSelectionRef.current = null;
    recomputeAuthorizationRef.current = null;
    membershipsRef.current = [];
    liveComplexMapRef.current = {};
    liveMemberMapRef.current = {};
    activeComplexIdRef.current = null;
    revokedCleanupAttemptedRef.current.clear();
    provisionedOwnerRefs.current.clear();
    syncedPublicUrlRefs.current.clear();
    sandboxBootstrapAttemptedRef.current.clear();
  }, []);

  const clearAuthError = useCallback(() => {
    setAuthError(null);
    setAuthErrorCode(null);
  }, []);

  // Subscribe in real-time to ERP billing config (settings/billing_config) only when authorized
  useEffect(() => {
    if (!isEnvironmentAuthorized) {
      setBillingConfig(DEFAULT_BILLING_CONFIG);
      return;
    }
    const capturedSessionGen = getSessionGeneration();
    let disposed = false;
    const unsubBilling = subscribeBillingConfig((config) => {
      if (disposed || !isSessionGenerationCurrent(capturedSessionGen)) return;
      setBillingConfig(config);
    });
    return () => {
      disposed = true;
      unsubBilling();
    };
  }, [isEnvironmentAuthorized]);

  // Configure explicit browserLocalPersistence and process any pending Google redirect return
  useEffect(() => {
    try {
      setPersistence(auth, browserLocalPersistence).catch((err) => {
        console.warn('[Auth] Error setting browserLocalPersistence:', err);
      });
    } catch (e) {
      console.warn('[Auth] Exception setting persistence:', e);
    }

    if (typeof window !== 'undefined' && window.location.pathname.startsWith('/invite/')) {
      return;
    }

    let cancelled = false;
    void consumeGoogleRedirectResult().then((outcome) => {
      if (cancelled) return;
      if (outcome.status === 'signed_in') {
        setLastGoogleSignInIsNewUser(
          typeof outcome.isNewUser === 'boolean' ? outcome.isNewUser : null
        );
        setUser(outcome.user);
        setAuthError(null);
        setAuthErrorCode(null);
      } else if (outcome.status === 'error') {
        setAuthError(outcome.error.message);
        setAuthErrorCode(outcome.error.code || null);
        setLoading(false);
      }
    });

    return () => {
      cancelled = true;
    };
  }, []);

  // Test Firestore connection on boot (solo en Producción; en Staging se bloquean lecturas anónimas)
  useEffect(() => {
    if (FIREBASE_ENVIRONMENT !== 'staging') {
      testConnection();
    }
  }, []);

  // Automatically persist the real public Vercel origin on complejos/{activeComplexId} when opened by owner
  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (!isOwner || !activeComplexId || !activeComplex) return;
    const currentOrigin = window.location.origin;
    if (isAiStudioOrLocalOrigin(window.location.hostname)) return;
    if (!isAllowedPublicHostnameForEnvironment(window.location.hostname, FIREBASE_ENVIRONMENT)) return;

    if (activeComplex.publicAppUrl === currentOrigin) return;

    const syncKey = `${activeComplexId}:${currentOrigin}`;
    if (syncedPublicUrlRefs.current.has(syncKey)) return;
    syncedPublicUrlRefs.current.add(syncKey);

    updateDoc(doc(db, 'complejos', activeComplexId), {
      publicAppUrl: currentOrigin,
      updatedAt: serverTimestamp()
    }).catch(() => {
      // Ignore silent background sync errors
    });
  }, [isOwner, activeComplexId, activeComplex]);

  // Lazy, idempotent materialization for historical member-* invites when Owner opens complex in Staging
  useEffect(() => {
    if (FIREBASE_ENVIRONMENT !== 'staging') return;
    if (!isEnvironmentAuthorized || !user?.uid) return;
    if (activeRole !== 'owner' || !activeComplexId || !activeComplex) return;
    if (activeComplex.memberInviteEnabled !== true) return;
    if (typeof activeComplex.memberInviteToken !== 'string' || !activeComplex.memberInviteToken.trim()) {
      return;
    }

    void materializeHistoricalMemberInviteIfNeeded(
      {
        complexId: activeComplexId,
        currentUserUid: user.uid,
        isOwner: activeRole === 'owner',
        complexDoc: activeComplex,
      },
      { environment: FIREBASE_ENVIRONMENT }
    ).catch((err) => {
      console.warn('[Invitations] Lazy historical member invite materialization warning:', err);
    });
  }, [isEnvironmentAuthorized, user?.uid, activeComplexId, activeRole, activeComplex]);

  // 1. Auth State Observer (Identidad):
  // Listens to Firebase Authentication changes and isolates state across logout / account switches
  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, (currentUser) => {
      const nextUid = currentUser?.uid || null;
      const prevUid = lastAuthUidRef.current;
      lastAuthUidRef.current = nextUid;

      const syncResult = syncAuthenticatedSessionUid(nextUid);
      const accountSwitched = Boolean(prevUid && nextUid && prevUid !== nextUid);

      if (!currentUser || accountSwitched || syncResult.resetPerformed) {
        resetHistoricalInviteMaterializationCache();
        clearContextRefs();
        setCollaboratorData(null);
        setMemberships([]);
        setAuthorizedComplexes([]);
        setHasAccess(false);
        setExpiredTrialComplex(null);
        setActiveComplexIdState(null);
        setActiveComplex(null);
        setActiveRole(null);
        setIsEnvironmentAdmin(false);
        setEnvironmentAccessDeniedReason(null);
        try {
          localStorage.removeItem('activeComplexId');
        } catch (e) {}
      }

      setUser(currentUser);
      if (!currentUser) {
        setEnvironmentAccessStatus('idle');
        setEnvironmentAccessDeniedReason(null);
        setIsEnvironmentAdmin(false);
        setBillingConfig(DEFAULT_BILLING_CONFIG);
        setLoading(false);
      } else if (FIREBASE_ENVIRONMENT === 'staging') {
        setEnvironmentAccessStatus('checking');
        setEnvironmentAccessDeniedReason(null);
        setLoading(true);
      } else {
        setEnvironmentAccessStatus('authorized');
        setEnvironmentAccessDeniedReason(null);
      }
    });

    return () => unsubscribe();
  }, [clearContextRefs]);

  // 1B. Environment Authorization Observer (Staging Allowlist Gate pre-datos):
  // En Staging escucha EXCLUSIVAMENTE staging_testers/{uid} antes de abrir listeners operativos.
  // Si el usuario no está autorizado o es revocado en tiempo real, limpia caché y corta listeners.
  useEffect(() => {
    if (!user) {
      return;
    }
    if (FIREBASE_ENVIRONMENT !== 'staging') {
      setEnvironmentAccessStatus('authorized');
      setEnvironmentAccessDeniedReason(null);
      setIsEnvironmentAdmin(false);
      return;
    }

    const capturedSessionGen = getSessionGeneration();
    let disposed = false;
    setEnvironmentAccessStatus('checking');
    setLoading(true);

    const unsubEnv = subscribeEnvironmentAccess(user, (evaluation) => {
      if (disposed || !isSessionGenerationCurrent(capturedSessionGen)) {
        return;
      }

      setEnvironmentAccessStatus(evaluation.status);
      setEnvironmentAccessDeniedReason(evaluation.reason);
      setIsEnvironmentAdmin(evaluation.isEnvironmentAdmin);

      if (evaluation.status === 'denied') {
        resetHistoricalInviteMaterializationCache();
        resetClientSessionState('manual_reset');
        clearContextRefs();
        setCollaboratorData(null);
        setMemberships([]);
        setAuthorizedComplexes([]);
        setHasAccess(false);
        setExpiredTrialComplex(null);
        setActiveComplexIdState(null);
        setActiveComplex(null);
        setActiveRole(null);
        setBillingConfig(DEFAULT_BILLING_CONFIG);
        try {
          localStorage.removeItem('activeComplexId');
        } catch (e) {}
        setLoading(false);
      }
    });

    return () => {
      disposed = true;
      unsubEnv();
    };
  }, [user, authRefreshVersion, clearContextRefs]);

  // 2. Real-Time Collaborator Listener:
  // Solo se suscribe cuando la identidad Y la autorización del entorno están confirmadas.
  useEffect(() => {
    if (!isEnvironmentAuthorized || !user) {
      // Do not prematurely set loading(false) here while waiting for initial auth / env check
      return;
    }

    const capturedSessionGen = getSessionGeneration();
    const capturedUid = user.uid;
    let disposed = false;

    setLoading(true);
    const colabRef = doc(db, 'collaborators', capturedUid);
    const unsubColab = instrumentedOnSnapshot(
      colabRef,
      (colabSnap) => {
      if (disposed || !isSessionGenerationCurrent(capturedSessionGen)) {
        return;
      }
      if (!colabSnap.exists()) {
        console.log('[Auth] Collaborator document does not exist for UID:', capturedUid);
        setCollaboratorData(null);
        collaboratorActiveComplexIdRef.current = null;
        lastObservedCollaboratorActiveIdRef.current = null;
        pendingExternalComplexSelectionRef.current = null;
        if (membershipsRef.current.length > 0) {
          membershipsRef.current = [];
          setMemberships([]);
        }
        liveComplexMapRef.current = {};
        liveMemberMapRef.current = {};
        setAuthorizedComplexes([]);
        setHasAccess(false);
        setExpiredTrialComplex(null);
        activeComplexIdRef.current = null;
        setActiveComplexIdState(null);
        setActiveComplex(null);
        setActiveRole(null);
        try {
          localStorage.removeItem('activeComplexId');
        } catch (e) {}

        if (
          shouldAutoProvisionStagingSandbox({ environment: FIREBASE_ENVIRONMENT }) &&
          !sandboxBootstrapAttemptedRef.current.has(capturedUid)
        ) {
          sandboxBootstrapAttemptedRef.current.add(capturedUid);
          ensureStagingSandboxComplex(user).catch((err) => {
            if (disposed || !isSessionGenerationCurrent(capturedSessionGen)) return;
            console.warn('[StagingSandbox] Error provisioning sandbox complex:', err);
            setLoading(false);
          });
          return;
        }

        setLoading(false);
        return;
      }

      const data = colabSnap.data() as CollaboratorProfile;
      setCollaboratorData(data);
      const prevServerActiveId = lastObservedCollaboratorActiveIdRef.current;
      const nextServerActiveId =
        typeof data.activeComplexId === 'string' && data.activeComplexId.trim()
          ? data.activeComplexId.trim()
          : null;
      lastObservedCollaboratorActiveIdRef.current = nextServerActiveId;
      collaboratorActiveComplexIdRef.current = nextServerActiveId;

      const serverActiveComplexChanged = Boolean(
        nextServerActiveId && nextServerActiveId !== prevServerActiveId
      );
      if (serverActiveComplexChanged) {
        pendingExternalComplexSelectionRef.current = nextServerActiveId;
      }

      const mList = Array.isArray(data.memberships) ? data.memberships : [];
      if (!areMembershipsEqual(membershipsRef.current, mList)) {
        membershipsRef.current = mList;
        setMemberships(mList);
      } else if (serverActiveComplexChanged && mList.length > 0) {
        recomputeAuthorizationRef.current?.();
      }

      if (mList.length === 0) {
        console.log('[Auth] Collaborator has 0 memberships for UID:', capturedUid);
        pendingExternalComplexSelectionRef.current = null;
        liveComplexMapRef.current = {};
        liveMemberMapRef.current = {};
        setAuthorizedComplexes([]);
        setHasAccess(false);
        setExpiredTrialComplex(null);
        activeComplexIdRef.current = null;
        setActiveComplexIdState(null);
        setActiveComplex(null);
        setActiveRole(null);
        try {
          localStorage.removeItem('activeComplexId');
        } catch (e) {}

        if (
          shouldAutoProvisionStagingSandbox({ environment: FIREBASE_ENVIRONMENT }) &&
          !sandboxBootstrapAttemptedRef.current.has(capturedUid)
        ) {
          sandboxBootstrapAttemptedRef.current.add(capturedUid);
          ensureStagingSandboxComplex(user).catch((err) => {
            if (disposed || !isSessionGenerationCurrent(capturedSessionGen)) return;
            console.warn('[StagingSandbox] Error provisioning sandbox complex (empty memberships):', err);
            setLoading(false);
          });
          return;
        }

        setLoading(false);
      }
    }, (err) => {
      if (disposed || !isSessionGenerationCurrent(capturedSessionGen)) {
        return;
      }
      console.warn('[Collaborators] Real-time listener error:', err);
      setCollaboratorData(null);
      collaboratorActiveComplexIdRef.current = null;
      lastObservedCollaboratorActiveIdRef.current = null;
      pendingExternalComplexSelectionRef.current = null;
      membershipsRef.current = [];
      liveComplexMapRef.current = {};
      liveMemberMapRef.current = {};
      setMemberships([]);
      setAuthorizedComplexes([]);
      setHasAccess(false);
      setExpiredTrialComplex(null);
      activeComplexIdRef.current = null;
      setActiveComplexIdState(null);
      setActiveComplex(null);
      setActiveRole(null);
      setLoading(false);
    }, {
      module: 'auth',
      operation: 'subscribe_collaborator',
      collection: 'collaborators',
      isDocumentRef: true,
      onSnapshotImpl: onSnapshot,
    });

    return () => {
      disposed = true;
      unsubColab();
    };
  }, [isEnvironmentAuthorized, user]);

  const cleanupRevokedMemberships = useCallback((uid: string, revokedIds: string[], currentMemberships: ComplexMembership[]) => {
    if (!uid || revokedIds.length === 0) return;
    const isInviteRoute = typeof window !== 'undefined' && window.location.pathname.startsWith('/invite/');
    if (isInviteRoute) return;

    const unattempted = revokedIds.filter(id => !revokedCleanupAttemptedRef.current.has(`${uid}:${id}`));
    if (unattempted.length === 0) return;
    for (const id of unattempted) {
      revokedCleanupAttemptedRef.current.add(`${uid}:${id}`);
    }

    const revokedSet = new Set(revokedIds);
    const remainingMemberships = currentMemberships.filter(m => m?.complexId && !revokedSet.has(m.complexId));
    const remainingComplexIds = remainingMemberships.map(m => m.complexId);

    if (remainingMemberships.length === 0) {
      setDoc(doc(db, 'collaborators', uid), {
        memberships: [],
        complexIds: [],
        activeComplexId: '',
        updatedAt: serverTimestamp()
      }, { merge: true }).catch(() => {});
    } else {
      setDoc(doc(db, 'collaborators', uid), {
        memberships: remainingMemberships,
        complexIds: remainingComplexIds,
        activeComplexId: remainingMemberships[0].complexId,
        updatedAt: serverTimestamp()
      }, { merge: true }).catch(() => {});
    }
  }, []);

  // 3. Real-Time Complexes + Memberships Authorization (Reactive Authorization):
  // Dynamically subscribes to onSnapshot on each complejos/{cid} AND complejos/{cid}/members/{user.uid}.
  // NEVER grants hasAccess=true until confirming that complejos/{cid}/members/{user.uid} exists
  // (unless complexData.ownerUid === user.uid) AND commercial status is valid.
  useEffect(() => {
    if (!isEnvironmentAuthorized || !user || memberships.length === 0) {
      if (expirationTimerRef.current) {
        clearTimeout(expirationTimerRef.current);
        expirationTimerRef.current = null;
      }
      setAuthorizedComplexes([]);
      setHasAccess(false);
      setExpiredTrialComplex(null);
      activeComplexIdRef.current = null;
      setActiveComplexIdState(null);
      setActiveComplex(null);
      setActiveRole(null);
      // Keep loading: true while waiting for collaborator snapshot; if collaborator had 0 memberships, listener already set loading(false).
      return;
    }

    const complexIds = Array.from(new Set(memberships.map(m => m.complexId).filter(Boolean)));
    if (complexIds.length === 0) {
      if (expirationTimerRef.current) {
        clearTimeout(expirationTimerRef.current);
        expirationTimerRef.current = null;
      }
      setAuthorizedComplexes([]);
      setHasAccess(false);
      activeComplexIdRef.current = null;
      setActiveComplexIdState(null);
      setActiveComplex(null);
      setActiveRole(null);
      setLoading(false);
      return;
    }

    const capturedSessionGen = getSessionGeneration();
    let disposed = false;

    // In-memory live mirror of complex & member documents (stored in refs for instant complex switching)
    liveComplexMapRef.current = {};
    liveMemberMapRef.current = {};
    const respondedComplexIds = new Set<string>();
    const respondedMemberIds = new Set<string>();

    const recomputeAuthorization = () => {
      if (disposed || !isSessionGenerationCurrent(capturedSessionGen)) {
        return;
      }
      if (expirationTimerRef.current) {
        clearTimeout(expirationTimerRef.current);
        expirationTimerRef.current = null;
      }

      const authorized: AuthorizedComplexItem[] = [];
      const expiredTrials: ExpiredTrialComplexInfo[] = [];
      const seenAuthorizedCids = new Set<string>();
      const revokedComplexIds: string[] = [];
      const nowMs = Date.now();
      const upcomingExpirations: number[] = [];

      for (const m of memberships) {
        const cid = m.complexId;
        if (!cid || seenAuthorizedCids.has(cid)) continue;
        if (!respondedComplexIds.has(cid) || !respondedMemberIds.has(cid)) continue;
        seenAuthorizedCids.add(cid);

        const cData = liveComplexMapRef.current[cid];
        if (!cData) {
          revokedComplexIds.push(cid);
          continue;
        }

        const isOwnerByComplexUid = cData.ownerUid === user.uid;
        const memberState = liveMemberMapRef.current[cid];
        const hasVerifiedMemberDoc = Boolean(memberState?.exists);

        // Strict rule: DO NOT grant access if members/{uid} does not exist and user is not ownerUid
        if (!hasVerifiedMemberDoc && !isOwnerByComplexUid) {
          console.warn(`[Auth] Revoked or missing member doc for complex ${cid} (UID: ${user.uid}). Blocking access.`);
          revokedComplexIds.push(cid);
          continue;
        }
        revokedCleanupAttemptedRef.current.delete(`${user.uid}:${cid}`);

        // Auto-provision missing owner member doc ONCE when ownerUid === user.uid
        if (isOwnerByComplexUid && !hasVerifiedMemberDoc) {
          const provKey = `${cid}:${user.uid}`;
          if (!provisionedOwnerRefs.current.has(provKey)) {
            provisionedOwnerRefs.current.add(provKey);
            setDoc(doc(db, 'complejos', cid, 'members', user.uid), {
              uid: user.uid,
              email: user.email || '',
              displayName: user.displayName || user.email?.split('@')[0] || 'Propietario',
              photoURL: user.photoURL || null,
              role: 'owner',
              joinedAt: serverTimestamp()
            }, { merge: true }).catch((err) => {
              if (disposed || !isSessionGenerationCurrent(capturedSessionGen)) {
                return;
              }
              provisionedOwnerRefs.current.delete(provKey);
              console.warn('[Members] Auto-provision owner member error:', err);
            });
          }
        }

        const resolvedRole: ComplexUserRole = isOwnerByComplexUid
          ? 'owner'
          : (memberState?.role || 'staff');

        const rawStatus = (cData.clientStatus || '').toString().toLowerCase().trim();
        const isAuthorized = isComplexCommerciallyAuthorized(cData, nowMs);

        if (isAuthorized) {
          authorized.push({
            complexId: cid,
            complexName: cData.name || cData.company || m.complexName || 'Mi Complejo',
            role: resolvedRole,
            clientStatus: rawStatus === 'active' ? 'active' : 'trial'
          });

          if (rawStatus === 'trial') {
            const expMs = parseTrialExpiration(cData.trialEndsAt || cData.trialEndDate);
            if (expMs !== null && expMs > nowMs) {
              upcomingExpirations.push(expMs);
            }
          }
        } else {
          if (rawStatus === 'trial') {
            expiredTrials.push({
              complexId: cid,
              complexName: cData.name || cData.company || m.complexName || 'Mi Complejo',
              trialEndsAt: cData.trialEndsAt || cData.trialEndDate || null,
            });
          }
          console.log(`[Auth] Real-time: Complex ${cid} clientStatus is "${rawStatus}" (authorized: false). Access disallowed.`);
        }
      }

      const isInviteRoute = typeof window !== 'undefined' && window.location.pathname.startsWith('/invite/');
      const isOnboardingRoute =
        typeof window !== 'undefined' &&
        (window.location.pathname.startsWith('/onboarding') ||
          new URLSearchParams(window.location.search).get('onboarding') === '1');
      if (revokedComplexIds.length > 0 && !isInviteRoute) {
        cleanupRevokedMemberships(user.uid, revokedComplexIds, memberships);
      }

      if (authorized.length > 0) {
        let savedPref: string | null = null;
        try {
          savedPref = localStorage.getItem('activeComplexId');
        } catch (e) {}

        const selection = resolveAuthorizedComplexSelection({
          authorizedComplexIds: authorized.map((c) => c.complexId),
          membershipComplexIds: complexIds,
          respondedComplexIds,
          respondedMemberIds,
          pendingExternalComplexId: pendingExternalComplexSelectionRef.current,
          currentActiveComplexId: activeComplexIdRef.current,
          collaboratorActiveComplexId: collaboratorActiveComplexIdRef.current,
          savedPreferenceComplexId: savedPref,
        });

        pendingExternalComplexSelectionRef.current = selection.nextPendingExternalComplexId;

        if (selection.status === 'awaiting_pending' || !selection.chosenComplexId) {
          return;
        }

        const chosenId = selection.chosenComplexId;
        if (selection.shouldPersistLocalPreference) {
          try {
            localStorage.setItem('activeComplexId', chosenId);
          } catch (e) {}
        }

        activeComplexIdRef.current = chosenId;

        const currentDoc = liveComplexMapRef.current[chosenId];
        const chosenMemberState = liveMemberMapRef.current[chosenId];
        const chosenRole: ComplexUserRole | null = currentDoc?.ownerUid === user.uid
          ? 'owner'
          : (chosenMemberState?.exists ? (chosenMemberState.role || 'staff') : null);
        if (currentDoc) {
          setActiveComplex(sanitizeComplexDocForRole({ id: chosenId, ...currentDoc }, chosenRole));
        }

        if (upcomingExpirations.length > 0) {
          const nextExpMs = Math.min(...upcomingExpirations);
          const delayMs = Math.min(2147483647, Math.max(100, nextExpMs - Date.now() + 500));
          console.log(`[Auth] Scheduled targeted trial expiration timer in ${Math.round(delayMs / 1000)}s.`);
          expirationTimerRef.current = setTimeout(() => {
            if (disposed || !isSessionGenerationCurrent(capturedSessionGen)) {
              return;
            }
            console.log('[Auth] Trial expiration timer fired! Recomputing authorization...');
            recomputeAuthorization();
          }, delayMs);
        }

        setAuthorizedComplexes(authorized);
        setExpiredTrialComplex(null);
        setActiveRole(chosenRole);
        setHasAccess(true);
        setActiveComplexIdState(chosenId);
        setLoading(false);
      } else {
        const allResponded = complexIds.every(
          id => respondedComplexIds.has(id) && respondedMemberIds.has(id)
        );
        if (allResponded) {
          pendingExternalComplexSelectionRef.current = null;
        }
        if (allResponded && !isInviteRoute && !isOnboardingRoute) {
          if (
            shouldAutoProvisionStagingSandbox({ environment: FIREBASE_ENVIRONMENT }) &&
            !sandboxBootstrapAttemptedRef.current.has(`${user.uid}:fallback`)
          ) {
            sandboxBootstrapAttemptedRef.current.add(`${user.uid}:fallback`);
            ensureStagingSandboxComplex(user).catch((err) => {
              if (disposed || !isSessionGenerationCurrent(capturedSessionGen)) return;
              console.warn('[StagingSandbox] Fallback sandbox provisioning error:', err);
              setLoading(false);
            });
            return;
          }
          console.log('[Auth] Real-time: All complex & member checks completed, none authorized. Setting hasAccess=false.');
          setAuthorizedComplexes([]);
          setExpiredTrialComplex(expiredTrials[0] || null);
          setHasAccess(false);
          activeComplexIdRef.current = null;
          setActiveComplexIdState(null);
          setActiveComplex(null);
          setActiveRole(null);
          try {
            localStorage.removeItem('activeComplexId');
          } catch (e) {}
          setLoading(false);
        } else if (allResponded) {
          setExpiredTrialComplex(expiredTrials[0] || null);
          setLoading(false);
        }
      }
    };

    recomputeAuthorizationRef.current = recomputeAuthorization;

    // Attach onSnapshot to every complex document AND member document in memberships
    const unsubs: Array<() => void> = [];

    for (const cid of complexIds) {
      unsubs.push(
        subscribeToComplejoDoc(cid, ({ exists, data }) => {
          if (disposed || !isSessionGenerationCurrent(capturedSessionGen)) {
            return;
          }
          respondedComplexIds.add(cid);
          if (exists && data) {
            liveComplexMapRef.current[cid] = data;
          } else {
            delete liveComplexMapRef.current[cid];
          }
          recomputeAuthorization();
        })
      );

      const memberRef = doc(db, 'complejos', cid, 'members', user.uid);
      unsubs.push(
        instrumentedOnSnapshot(
          memberRef,
          (snap) => {
            if (disposed || !isSessionGenerationCurrent(capturedSessionGen)) {
              return;
            }
            respondedMemberIds.add(cid);
            if (snap.exists()) {
              liveMemberMapRef.current[cid] = {
                exists: true,
                role: normalizeMemberRole(snap.data()?.role)
              };
            } else {
              liveMemberMapRef.current[cid] = { exists: false, role: null };
            }
            recomputeAuthorization();
          },
          (err) => {
            if (disposed || !isSessionGenerationCurrent(capturedSessionGen)) {
              return;
            }
            console.warn(`[Auth] Real-time member snapshot error for complejo ${cid}:`, err);
            respondedMemberIds.add(cid);
            liveMemberMapRef.current[cid] = { exists: false, role: null };
            recomputeAuthorization();
          },
          {
            module: 'auth',
            operation: 'subscribe_member_role',
            collection: 'members',
            complexId: cid,
            isDocumentRef: true,
            onSnapshotImpl: onSnapshot,
          }
        )
      );
    }

    return () => {
      disposed = true;
      if (recomputeAuthorizationRef.current === recomputeAuthorization) {
        recomputeAuthorizationRef.current = null;
      }
      if (expirationTimerRef.current) {
        clearTimeout(expirationTimerRef.current);
        expirationTimerRef.current = null;
      }
      unsubs.forEach(u => u());
    };
  }, [isEnvironmentAuthorized, user, memberships, cleanupRevokedMemberships]);

  /**
   * Switch active complex among the authorized complexes.
   * Never allows arbitrary complexIds.
   */
  const setActiveComplexId = useCallback((newId: string) => {
    if (!newId) return;

    // Security check: Must exist in authorizedComplexes
    const isAuthorized = authorizedComplexes.some(c => c.complexId === newId);
    if (!isAuthorized) {
      console.warn('[Auth] Denied switch to unauthorized complexId:', newId);
      return;
    }

    if (
      activeComplexIdRef.current === newId &&
      collaboratorActiveComplexIdRef.current === newId
    ) {
      try {
        if (localStorage.getItem('activeComplexId') !== newId) {
          localStorage.setItem('activeComplexId', newId);
        }
      } catch (e) {}
      return;
    }

    pendingExternalComplexSelectionRef.current = null;
    activeComplexIdRef.current = newId;
    collaboratorActiveComplexIdRef.current = newId;

    const currentDoc = liveComplexMapRef.current[newId];
    const chosenMemberState = liveMemberMapRef.current[newId];
    const nextRole: ComplexUserRole | null = (user && currentDoc?.ownerUid === user.uid)
      ? 'owner'
      : (chosenMemberState?.exists ? (chosenMemberState.role || 'staff') : null);
    if (currentDoc) {
      setActiveComplex(sanitizeComplexDocForRole({ id: newId, ...currentDoc }, nextRole));
    }
    if (nextRole) {
      setActiveRole(nextRole);
    }

    setActiveComplexIdState(newId);
    try {
      if (localStorage.getItem('activeComplexId') !== newId) {
        localStorage.setItem('activeComplexId', newId);
      }
    } catch (e) {}

    // Persist UI selection in collaborator profile
    if (user) {
      setDoc(doc(db, 'collaborators', user.uid), { 
        activeComplexId: newId,
        updatedAt: serverTimestamp() 
      }, { merge: true }).catch(() => {});
    }
  }, [authorizedComplexes, user]);

  const signInWithGoogle = useCallback(async (
    source: GoogleAuthEntrySource = 'landing'
  ): Promise<FirebaseUser | null> => {
    setIsGoogleAuthPending(true);
    try {
      setAuthError(null);
      setAuthErrorCode(null);
      setLastGoogleSignInIsNewUser(null);
      const outcome = await signInWithGoogleWithFallback(source);
      if (outcome.status === 'signed_in') {
        setLoading(true);
        setLastGoogleSignInIsNewUser(
          typeof outcome.isNewUser === 'boolean' ? outcome.isNewUser : null
        );
        setUser(outcome.user);
        return outcome.user;
      }
      if (outcome.status === 'redirecting') {
        return null;
      }
      setAuthError(outcome.error.message);
      setAuthErrorCode(outcome.error.code || null);
      setLoading(false);
      return null;
    } catch (error: any) {
      console.error('[Auth Diagnostic] Fallo inesperado en signInWithGoogle:', {
        code: error?.code || 'auth/unknown',
        origin: typeof window !== 'undefined' ? window.location.origin : null,
      });
      setAuthError('No pudimos completar el inicio de sesión con Google. Intentá nuevamente.');
      setAuthErrorCode(typeof error?.code === 'string' ? error.code : null);
      setLoading(false);
      return null;
    } finally {
      setIsGoogleAuthPending(false);
    }
  }, []);

  const refreshCurrentUser = useCallback(async (): Promise<FirebaseUser | null> => {
    const outcome = await refreshEmailVerificationStatus(auth.currentUser || user);
    if (outcome.status === 'verified' || outcome.status === 'pending') {
      setUser(outcome.user);
      setAuthRefreshVersion((v) => v + 1);
      return outcome.user;
    }
    if (outcome.status === 'error') {
      setAuthError(outcome.error.message);
    }
    return auth.currentUser || user || null;
  }, [user]);

  const logout = async (options?: { preserveOnboardingDraft?: boolean } | unknown) => {
    try {
      const preserveOnboardingDraft = Boolean(
        options &&
          typeof options === 'object' &&
          'preserveOnboardingDraft' in options &&
          (options as { preserveOnboardingDraft?: boolean }).preserveOnboardingDraft
      );
      if (typeof window !== 'undefined') {
        try {
          localStorage.removeItem('activeComplexId');
        } catch {}
      }
      const isOnOnboardingRoute =
        typeof window !== 'undefined' &&
        (window.location.pathname.startsWith('/onboarding') ||
          new URLSearchParams(window.location.search).get('onboarding') === '1');
      if (!isOnOnboardingRoute && !preserveOnboardingDraft) {
        clearOnboardingDraft();
      }
      lastAuthUidRef.current = null;
      resetHistoricalInviteMaterializationCache();
      resetClientSessionState('logout');
      clearContextRefs();
      setUser(null);
      setEnvironmentAccessStatus('idle');
      setEnvironmentAccessDeniedReason(null);
      setIsEnvironmentAdmin(false);
      setCollaboratorData(null);
      setMemberships([]);
      setAuthorizedComplexes([]);
      setHasAccess(false);
      setExpiredTrialComplex(null);
      setActiveComplexIdState(null);
      setActiveComplex(null);
      setActiveRole(null);
      setBillingConfig(DEFAULT_BILLING_CONFIG);
      setAuthError(null);
      setAuthErrorCode(null);
      setLastGoogleSignInIsNewUser(null);
      await signOutCurrentUser();
    } catch (error) {
      console.error('[Auth] Error signing out:', error);
    }
  };

  const reloadCollaboratorData = useCallback(async (preferredComplexId?: string) => {
    if (preferredComplexId) {
      pendingExternalComplexSelectionRef.current = preferredComplexId;
      activeComplexIdRef.current = preferredComplexId;
      collaboratorActiveComplexIdRef.current = preferredComplexId;
      try {
        localStorage.setItem('activeComplexId', preferredComplexId);
      } catch (e) {}
    }

    const currentUser = auth.currentUser || user;
    if (!currentUser) {
      setLoading(false);
      return;
    }

    const capturedSessionGen = getSessionGeneration();
    const capturedUid = currentUser.uid;

    setLoading(true);
    try {
      const colabSnap = await instrumentedGetDoc(doc(db, 'collaborators', capturedUid), {
        module: 'auth',
        operation: 'reload_collaborator_data',
        collection: 'collaborators',
        getDocImpl: getDoc,
      });
      if (
        !isSessionGenerationCurrent(capturedSessionGen) ||
        (auth.currentUser && auth.currentUser.uid !== capturedUid)
      ) {
        return;
      }
      if (!colabSnap.exists()) {
        setCollaboratorData(null);
        collaboratorActiveComplexIdRef.current = null;
        lastObservedCollaboratorActiveIdRef.current = null;
        pendingExternalComplexSelectionRef.current = null;
        membershipsRef.current = [];
        setMemberships([]);
        setLoading(false);
        return;
      }

      const data = colabSnap.data() as CollaboratorProfile;
      setCollaboratorData(data);
      const nextServerActiveId =
        typeof data.activeComplexId === 'string' && data.activeComplexId.trim()
          ? data.activeComplexId.trim()
          : null;
      lastObservedCollaboratorActiveIdRef.current = nextServerActiveId;
      const effectivePreferredId = preferredComplexId || nextServerActiveId;
      collaboratorActiveComplexIdRef.current = effectivePreferredId;
      if (effectivePreferredId && effectivePreferredId !== activeComplexIdRef.current) {
        pendingExternalComplexSelectionRef.current = effectivePreferredId;
      }
      const mList = Array.isArray(data.memberships) ? data.memberships : [];
      if (!areMembershipsEqual(membershipsRef.current, mList)) {
        membershipsRef.current = mList;
        setMemberships(mList);
      } else if (pendingExternalComplexSelectionRef.current && mList.length > 0) {
        recomputeAuthorizationRef.current?.();
      } else {
        setLoading(false);
      }
      if (mList.length === 0) {
        pendingExternalComplexSelectionRef.current = null;
        setLoading(false);
      }
    } catch (err) {
      if (!isSessionGenerationCurrent(capturedSessionGen)) {
        return;
      }
      console.warn('[Auth] reloadCollaboratorData error:', err);
      setLoading(false);
    }
  }, [user]);

  const userEmail = user?.email?.toLowerCase() || '';
  const isAdmin =
    FIREBASE_ENVIRONMENT === 'staging'
      ? isEnvironmentAdmin
      : Boolean(user && SUPER_ADMIN_EMAILS.includes(userEmail));

  const activeComplexName = activeComplex?.name || 
    activeComplex?.company || 
    (authorizedComplexes.find(c => c.complexId === activeComplexId)?.complexName) || 
    'Complejo Deportivo';

  return (
    <FirebaseContext.Provider 
      value={{ 
        user, 
        loading, 
        isGoogleAuthPending,
        isAdmin,
        environmentAccessStatus,
        environmentAccessDeniedReason,
        isEnvironmentAdmin,
        hasAccess,
        expiredTrialComplex,
        authorizedComplexes,
        activeComplexId,
        activeComplexName,
        activeComplex,
        collaboratorData,
        billingConfig,
        authError,
        authErrorCode,
        lastGoogleSignInIsNewUser,
        activeRole,
        isOwner,
        isManager,
        isStaff,
        clearAuthError,
        signInWithGoogle, 
        refreshCurrentUser,
        logout,
        setActiveComplexId,
        reloadCollaboratorData
      }}
    >
      {children}
    </FirebaseContext.Provider>
  );
};

export const useFirebase = () => useContext(FirebaseContext);
