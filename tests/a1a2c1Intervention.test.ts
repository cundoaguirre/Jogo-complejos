import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Module from 'node:module';
import esbuild from 'esbuild';

import {
  timeStringToMinutes as scheduleTimeToMinutes,
  intervalsOverlap as scheduleIntervalsOverlap,
  computeEndTime,
} from '../src/lib/scheduleUtils';
import {
  timeStringToMinutes as syncTimeToMinutes,
  intervalsOverlap as syncIntervalsOverlap,
} from '../src/lib/firestoreSync';
import * as sharedData from '../src/shared/data';

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(process.cwd(), relPath), 'utf8');
}

function extractRelativeImports(source: string): string[] {
  const results: string[] = [];
  const regex = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"](\.[^'"]+)['"]/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(source)) !== null) {
    results.push(match[1]);
  }
  return results;
}

function resolveTsFile(fromFile: string, relImport: string): string | null {
  const base = path.resolve(path.dirname(fromFile), relImport);
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    path.join(base, 'index.ts'),
    path.join(base, 'index.tsx'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

test('A1: scheduleUtils.ts is dependency-free, breaks import cycle with firestoreSync.ts, and preserves compatibility exports', () => {
  const scheduleUtilsPath = path.join(process.cwd(), 'src/lib/scheduleUtils.ts');
  const scheduleUtilsSrc = readRepoFile('src/lib/scheduleUtils.ts');

  // 1. scheduleUtils.ts must not import firestoreSync or any internal/external module
  assert.deepEqual(extractRelativeImports(scheduleUtilsSrc), []);
  assert.doesNotMatch(scheduleUtilsSrc, /from\s+['"]\.\/firestoreSync['"]/);

  // 2. Verify no import cycle passes through scheduleUtils.ts -> ... -> scheduleUtils.ts
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const cycles: string[][] = [];

  function dfs(filePath: string, stack: string[]): void {
    if (visiting.has(filePath)) {
      const idx = stack.indexOf(filePath);
      if (idx >= 0) {
        cycles.push(stack.slice(idx).concat(filePath));
      }
      return;
    }
    if (visited.has(filePath)) return;
    visiting.add(filePath);
    const src = fs.readFileSync(filePath, 'utf8');
    for (const rel of extractRelativeImports(src)) {
      const target = resolveTsFile(filePath, rel);
      if (target) {
        dfs(target, [...stack, filePath]);
      }
    }
    visiting.delete(filePath);
    visited.add(filePath);
  }

  dfs(scheduleUtilsPath, []);
  assert.equal(cycles.length, 0, `Expected zero cycles reachable from scheduleUtils.ts, got: ${JSON.stringify(cycles)}`);

  // 3. Compatibility re-exports in firestoreSync.ts reference the exact same functions and behavior
  assert.equal(syncTimeToMinutes, scheduleTimeToMinutes);
  assert.equal(syncIntervalsOverlap, scheduleIntervalsOverlap);

  assert.equal(scheduleTimeToMinutes(''), 0);
  assert.equal(scheduleTimeToMinutes('09:30'), 570);
  assert.equal(scheduleTimeToMinutes('23:45'), 1425);
  assert.equal(computeEndTime('23:30', 60), '00:30');

  // Half-open overlap and midnight wrap checks
  assert.equal(scheduleIntervalsOverlap(600, 660, 660, 720), false);
  assert.equal(scheduleIntervalsOverlap(600, 660, 630, 690), true);
  assert.equal(scheduleIntervalsOverlap(23 * 60, 1 * 60, 23 * 60 + 30, 24 * 60 + 30), true);
  assert.equal(scheduleIntervalsOverlap(23 * 60, 1 * 60, 1 * 60, 2 * 60), false);
});

test('A2: ExposureStatsModal has no menu entry points, active state, action handler, or JSX render in App.tsx while preserving real analytics', () => {
  const appSrc = readRepoFile('src/App.tsx');
  const sidebarConfigSrc = readRepoFile('src/components/sidebar/SidebarConfig.ts');

  // No entry points or residual state/render paths for ExposureStatsModal
  assert.doesNotMatch(appSrc, /action:\s*['"]exposure['"]/);
  assert.doesNotMatch(sidebarConfigSrc, /id:\s*['"]exposure['"]/);
  assert.doesNotMatch(appSrc, /showExposureStats/);
  assert.doesNotMatch(appSrc, /setShowExposureStats/);
  assert.doesNotMatch(appSrc, /<ExposureStatsModal\b/);

  // Real analytics entries remain declared in SidebarConfig.ts
  assert.match(sidebarConfigSrc, /id:\s*['"]demand['"]/);
  assert.match(sidebarConfigSrc, /id:\s*['"]retention['"]/);
  assert.match(sidebarConfigSrc, /id:\s*['"]chart['"]/);
  assert.match(sidebarConfigSrc, /id:\s*['"]reports['"]/);

  // Real analytics handlers and modal renders remain wired in App.tsx
  assert.match(appSrc, /if\s*\(\s*action\s*===\s*['"]demand['"]\s*&&\s*canViewOwnerAnalytics\s*\)\s*setShowDemandStats\(true\)/);
  assert.match(appSrc, /if\s*\(\s*action\s*===\s*['"]retention['"]\s*&&\s*canViewOwnerAnalytics\s*\)\s*setShowRetentionStats\(true\)/);
  assert.match(appSrc, /if\s*\(\s*action\s*===\s*['"]chart['"]\s*&&\s*canViewOwnerAnalytics\s*\)\s*setShowFinanceChart\(true\)/);
  assert.match(appSrc, /if\s*\(\s*action\s*===\s*['"]reports['"]\s*&&\s*canViewOwnerAnalytics\s*\)\s*setShowReportsModal\(true\)/);
  assert.match(appSrc, /<DemandHeatmapModal\b/);
  assert.match(appSrc, /<RetentionStats\b/);
  assert.match(appSrc, /<FinanceChartModal\b/);
  assert.match(appSrc, /<ReportsModal\b/);
});

// ---------------------------------------------------------------------------
// C1 Harness: executes the REAL src/components/FirebaseContext.tsx component
// inside a deterministic React hooks runtime + real sessionLifecycle.ts
// ---------------------------------------------------------------------------

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (v: T) => void;
  reject: (err: unknown) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface SnapshotSubscriber {
  path: string;
  onData: (snap: { exists: () => boolean; data: () => any }) => void;
  onError?: (err: unknown) => void;
  unsubscribed: boolean;
}

interface ComplejoSubscriber {
  complexId: string;
  cb: (res: { exists: boolean; data: any }) => void;
  unsubscribed: boolean;
}

function createFirebaseContextHarness() {
  sharedData.resetSharedDataStoresForTests();

  const localStorageStore = new Map<string, string>();
  (globalThis as any).localStorage = {
    getItem: (k: string) => (localStorageStore.has(k) ? localStorageStore.get(k)! : null),
    setItem: (k: string, v: string) => {
      localStorageStore.set(k, String(v));
    },
    removeItem: (k: string) => {
      localStorageStore.delete(k);
    },
  };
  (globalThis as any).window = {
    location: { pathname: '/', origin: 'http://localhost:3000', hostname: 'localhost' },
  };

  let authStateListener: ((user: any) => void) | null = null;
  const mockAuth: any = { currentUser: null };
  const snapshotSubscribers: SnapshotSubscriber[] = [];
  const complejoSubscribers: ComplejoSubscriber[] = [];
  const getDocCalls: Array<{ path: string }> = [];
  const setDocCalls: Array<{ path: string; data: any; deferred: Deferred<void> }> = [];
  const deleteDocCalls: Array<{ path: string }> = [];

  // Minimal deterministic React hook runtime
  let hooks: any[] = [];
  let hookIdx = 0;
  let effectRecords: Array<{
    idx: number;
    deps: any[] | undefined;
    create: () => void | (() => void);
    cleanup?: void | (() => void);
  }> = [];
  let pendingEffects: number[] = [];
  let latestContextValue: any = null;
  let ComponentFn: any = null;
  let dirty = false;

  const depsEqual = (a?: any[], b?: any[]) => {
    if (!a || !b || a.length !== b.length) return false;
    return a.every((v, i) => Object.is(v, b[i]));
  };

  const mockReact: any = {
    createContext: (defaultVal: any) => ({ _default: defaultVal, Provider: 'Provider' }),
    useContext: (ctx: any) => ctx._default,
    useState: (initial: any) => {
      const idx = hookIdx++;
      if (!(idx in hooks)) {
        hooks[idx] = typeof initial === 'function' ? initial() : initial;
      }
      const setState = (next: any) => {
        const val = typeof next === 'function' ? next(hooks[idx]) : next;
        if (!Object.is(hooks[idx], val)) {
          hooks[idx] = val;
          dirty = true;
        }
      };
      return [hooks[idx], setState];
    },
    useRef: (initial: any) => {
      const idx = hookIdx++;
      if (!(idx in hooks)) {
        hooks[idx] = { current: initial };
      }
      return hooks[idx];
    },
    useCallback: (fn: any, deps: any[]) => {
      const idx = hookIdx++;
      const prev = hooks[idx];
      if (!prev || !depsEqual(prev.deps, deps)) {
        hooks[idx] = { fn, deps };
      }
      return hooks[idx].fn;
    },
    useEffect: (create: () => void | (() => void), deps?: any[]) => {
      const idx = hookIdx++;
      const prev = effectRecords.find((e) => e.idx === idx);
      if (!prev || !depsEqual(prev.deps, deps)) {
        if (!prev) {
          effectRecords.push({ idx, deps, create });
        } else {
          prev.deps = deps;
          prev.create = create;
        }
        pendingEffects.push(idx);
      }
    },
    createElement: (_type: any, props: any) => {
      if (props && 'value' in props) {
        latestContextValue = props.value;
      }
      return null;
    },
  };

  const fbPath = path.join(process.cwd(), 'src/components/FirebaseContext.tsx');
  const rawTsx = fs.readFileSync(fbPath, 'utf8');
  const transformed = esbuild.transformSync(rawTsx, {
    loader: 'tsx',
    format: 'cjs',
    target: 'es2022',
  });

  const mod = { exports: {} as any };
  const localRequire = (specifier: string) => {
    if (specifier === 'react') return mockReact;
    if (specifier === 'firebase/auth') {
      return {
        onAuthStateChanged: (_auth: any, cb: (u: any) => void) => {
          authStateListener = cb;
          return () => {
            if (authStateListener === cb) authStateListener = null;
          };
        },
        signInWithPopup: async () => ({ user: mockAuth.currentUser }),
        signOut: async () => {
          mockAuth.currentUser = null;
        },
        setPersistence: async () => {},
        browserLocalPersistence: {},
      };
    }
    if (specifier === 'firebase/firestore') {
      return {
        doc: (_db: any, ...segments: string[]) => ({ path: segments.join('/') }),
        getDoc: async (ref: { path: string }) => {
          getDocCalls.push({ path: ref.path });
          return { exists: () => false, data: () => ({}) };
        },
        setDoc: (ref: { path: string }, data: any) => {
          const deferred = createDeferred<void>();
          setDocCalls.push({ path: ref.path, data, deferred });
          return deferred.promise;
        },
        updateDoc: async () => {},
        deleteDoc: async (ref: { path: string }) => {
          deleteDocCalls.push({ path: ref.path });
        },
        onSnapshot: (
          ref: { path: string },
          onData: (snap: { exists: () => boolean; data: () => any }) => void,
          onError?: (err: unknown) => void
        ) => {
          const sub: SnapshotSubscriber = {
            path: ref.path,
            onData,
            onError,
            unsubscribed: false,
          };
          snapshotSubscribers.push(sub);
          return () => {
            sub.unsubscribed = true;
          };
        },
        serverTimestamp: () => 'SERVER_TS',
      };
    }
    if (specifier === '../lib/firebase' || specifier === './firebase') {
      return {
        auth: mockAuth,
        googleProvider: { setCustomParameters: () => {} },
        testConnection: () => {},
        db: {},
        FIREBASE_ENVIRONMENT: 'production',
      };
    }
    if (specifier === '../lib/authService') {
      return {
        consumeGoogleRedirectResult: async () => ({ status: 'none' }),
        refreshEmailVerificationStatus: async (u: any) => ({ status: 'verified', user: u }),
        signInWithGoogleWithFallback: async () => ({ status: 'signed_in', user: mockAuth.currentUser }),
        signOutCurrentUser: async () => {
          mockAuth.currentUser = null;
        },
      };
    }
    if (specifier === '../lib/environmentAccess') {
      return {
        subscribeEnvironmentAccess: () => () => {},
      };
    }
    if (specifier === '../lib/stagingSandbox') {
      return {
        shouldAutoProvisionStagingSandbox: () => false,
        ensureStagingSandboxComplex: async () => {},
      };
    }
    if (specifier === '../lib/complexPrivateData') {
      return {
        materializeHistoricalMemberInviteIfNeeded: async () => {},
        resetHistoricalInviteMaterializationCache: () => {},
      };
    }
    if (specifier === '../lib/firestoreSync') {
      return {
        subscribeToComplejoDoc: (complexId: string, cb: (res: { exists: boolean; data: any }) => void) => {
          const sub: ComplejoSubscriber = { complexId, cb, unsubscribed: false };
          complejoSubscribers.push(sub);
          return () => {
            sub.unsubscribed = true;
          };
        },
      };
    }
    if (specifier === '../lib/publicOrigin') {
      return {
        isAllowedPublicHostnameForEnvironment: () => false,
      };
    }
    if (specifier === '../lib/invitations') {
      return {
        parseTrialExpiration: () => null,
        isComplexCommerciallyAuthorized: (cData: any) =>
          String(cData?.clientStatus || '').toLowerCase() === 'active',
        isAiStudioOrLocalOrigin: () => true,
      };
    }
    if (specifier === '../lib/weeklyBilling') {
      return {
        DEFAULT_BILLING_CONFIG: { monthlyFee: 0 },
        subscribeBillingConfig: () => () => {},
      };
    }
    if (specifier === '../shared/data') {
      return sharedData;
    }
    const resolved = path.resolve(path.dirname(fbPath), specifier);
    return Module.createRequire(import.meta.url)(resolved);
  };

  const fn = new Function('exports', 'require', 'module', '__filename', '__dirname', transformed.code);
  fn(mod.exports, localRequire, mod, fbPath, path.dirname(fbPath));
  ComponentFn = mod.exports.FirebaseProvider;

  function renderOnly(): void {
    dirty = false;
    hookIdx = 0;
    ComponentFn({ children: null });
  }

  function flushEffects(): void {
    const toRun = [...pendingEffects];
    pendingEffects = [];
    for (const idx of toRun) {
      const rec = effectRecords.find((e) => e.idx === idx);
      if (!rec) continue;
      if (typeof rec.cleanup === 'function') {
        rec.cleanup();
      }
      rec.cleanup = rec.create();
    }
  }

  function renderAndFlush(maxCycles = 10): void {
    let cycle = 0;
    do {
      renderOnly();
      flushEffects();
      cycle++;
    } while ((dirty || pendingEffects.length > 0) && cycle < maxCycles);
  }

  function unmount(): void {
    for (const rec of effectRecords) {
      if (typeof rec.cleanup === 'function') {
        rec.cleanup();
        rec.cleanup = undefined;
      }
    }
  }

  function emitAuth(userObj: any, flush = true): void {
    mockAuth.currentUser = userObj;
    assert.ok(authStateListener, 'authStateListener must be registered');
    authStateListener!(userObj);
    if (flush) renderAndFlush();
  }

  function latestColabSub(uid: string): SnapshotSubscriber {
    const matches = snapshotSubscribers.filter((s) => s.path === `collaborators/${uid}`);
    assert.ok(matches.length > 0, `Expected collaborators/${uid} subscriber`);
    return matches[matches.length - 1];
  }

  function latestMemberSub(cid: string, uid: string): SnapshotSubscriber {
    const matches = snapshotSubscribers.filter((s) => s.path === `complejos/${cid}/members/${uid}`);
    assert.ok(matches.length > 0, `Expected complejos/${cid}/members/${uid} subscriber`);
    return matches[matches.length - 1];
  }

  function latestComplejoSub(cid: string): ComplejoSubscriber {
    const matches = complejoSubscribers.filter((s) => s.complexId === cid);
    assert.ok(matches.length > 0, `Expected complejos/${cid} subscriber`);
    return matches[matches.length - 1];
  }

  return {
    get state() {
      return latestContextValue;
    },
    localStorageStore,
    snapshotSubscribers,
    complejoSubscribers,
    getDocCalls,
    setDocCalls,
    deleteDocCalls,
    resolveAuthorizedComplexSelection: mod.exports.resolveAuthorizedComplexSelection,
    renderOnly,
    flushEffects,
    renderAndFlush,
    unmount,
    emitAuth,
    latestColabSub,
    latestMemberSub,
    latestComplejoSub,
  };
}

test('C1.1: Active memberships subscription authorizes active complex and assigns owner role', () => {
  const h = createFirebaseContextHarness();
  try {
    h.renderAndFlush();
    h.emitAuth({ uid: 'uid_a', email: 'owner@test.com', displayName: 'Owner A' });

    const colabSub = h.latestColabSub('uid_a');
    colabSub.onData({
      exists: () => true,
      data: () => ({
        activeComplexId: 'comp_a',
        memberships: [{ complexId: 'comp_a', complexName: 'Complejo A', role: 'owner' }],
      }),
    });
    h.renderAndFlush();

    h.latestComplejoSub('comp_a').cb({
      exists: true,
      data: { name: 'Complejo A', ownerUid: 'uid_a', clientStatus: 'active' },
    });
    h.latestMemberSub('comp_a', 'uid_a').onData({
      exists: () => true,
      data: () => ({ role: 'owner' }),
    });
    h.renderAndFlush();

    assert.equal(h.state.hasAccess, true);
    assert.equal(h.state.activeComplexId, 'comp_a');
    assert.equal(h.state.activeRole, 'owner');
    assert.deepEqual(
      h.state.authorizedComplexes.map((c: any) => c.complexId),
      ['comp_a']
    );
  } finally {
    h.unmount();
  }
});

test('C1.2: Late onSnapshot arrival from invalidated UID_A session must not contaminate UID_B session or storage', () => {
  const h = createFirebaseContextHarness();
  try {
    h.renderAndFlush();
    h.emitAuth({ uid: 'uid_a', email: 'a@test.com' });

    h.latestColabSub('uid_a').onData({
      exists: () => true,
      data: () => ({
        activeComplexId: 'comp_a',
        memberships: [{ complexId: 'comp_a', complexName: 'Complejo A', role: 'owner' }],
      }),
    });
    h.renderAndFlush();

    // Capture UID_A's pending complex and member listeners BEFORE snapshots arrive
    const compASub = h.latestComplejoSub('comp_a');
    const memberASub = h.latestMemberSub('comp_a', 'uid_a');

    // Switch to UID_B via onAuthStateChanged BEFORE UID_A snapshots resolve,
    // and trigger render+flush for UID_B while simulating a late queued snapshot from UID_A
    h.emitAuth({ uid: 'uid_b', email: 'b@test.com' }, false);
    // Suppose UID_A's queued onSnapshot callback fires right after session invalidation
    // (before React commits effect cleanup or due to an already-queued async delivery)
    compASub.cb({
      exists: true,
      data: { name: 'Complejo A', ownerUid: 'uid_a', clientStatus: 'active' },
    });
    memberASub.onData({
      exists: () => true,
      data: () => ({ role: 'owner' }),
    });

    h.renderAndFlush();

    // UID_B has not received any collaborator/complex snapshot yet -> must NOT inherit comp_a or hasAccess=true
    assert.equal(h.state.user?.uid, 'uid_b');
    assert.equal(h.state.hasAccess, false);
    assert.equal(h.state.activeComplexId, null);
    assert.equal(h.localStorageStore.get('activeComplexId') ?? null, null);
  } finally {
    h.unmount();
  }
});

test('C1.3: Late onSnapshot after Effect #3 cleanup (memberships change) must not leak revoked/old complex into active state', () => {
  const h = createFirebaseContextHarness();
  try {
    h.renderAndFlush();
    h.emitAuth({ uid: 'uid_a', email: 'a@test.com' });

    // Start with membership comp_a
    const colabSub = h.latestColabSub('uid_a');
    colabSub.onData({
      exists: () => true,
      data: () => ({
        activeComplexId: 'comp_a',
        memberships: [{ complexId: 'comp_a', complexName: 'Complejo A', role: 'staff' }],
      }),
    });
    h.renderAndFlush();

    const oldCompASub = h.latestComplejoSub('comp_a');
    const oldMemberASub = h.latestMemberSub('comp_a', 'uid_a');

    // Membership switches to comp_b -> triggers cleanup of previous Effect #3
    colabSub.onData({
      exists: () => true,
      data: () => ({
        activeComplexId: 'comp_b',
        memberships: [{ complexId: 'comp_b', complexName: 'Complejo B', role: 'staff' }],
      }),
    });
    h.renderAndFlush();

    assert.equal(oldCompASub.unsubscribed, true);
    assert.equal(oldMemberASub.unsubscribed, true);

    // Late queued callbacks from old Effect #3 fire after disposal
    oldCompASub.cb({
      exists: true,
      data: { name: 'Complejo A', ownerUid: 'other', clientStatus: 'active' },
    });
    oldMemberASub.onData({
      exists: () => true,
      data: () => ({ role: 'owner' }),
    });
    h.renderAndFlush();

    // Also deliver comp_b denial/pending -> comp_a must NEVER appear or trigger setHasAccess
    assert.equal(h.state.hasAccess, false);
    assert.equal(h.state.activeComplexId, null);
    assert.equal(h.deleteDocCalls.length, 0);
  } finally {
    h.unmount();
  }
});

test('C1.4: Late rejection/completion of owner auto-provision setDoc from invalidated session must not clear new session provKey or write cross-session', async () => {
  const h = createFirebaseContextHarness();
  try {
    h.renderAndFlush();
    h.emitAuth({ uid: 'uid_a', email: 'owner@test.com' });

    h.latestColabSub('uid_a').onData({
      exists: () => true,
      data: () => ({
        activeComplexId: 'comp_a',
        memberships: [{ complexId: 'comp_a', complexName: 'Complejo A', role: 'owner' }],
      }),
    });
    h.renderAndFlush();

    // Owner doc exists on complejo, but members/uid_a does not yet -> triggers auto-provision setDoc #1
    h.latestComplejoSub('comp_a').cb({
      exists: true,
      data: { name: 'Complejo A', ownerUid: 'uid_a', clientStatus: 'active' },
    });
    h.latestMemberSub('comp_a', 'uid_a').onData({
      exists: () => false,
      data: () => null,
    });
    h.renderAndFlush();

    assert.equal(h.setDocCalls.length, 1);
    const firstSetDoc = h.setDocCalls[0];

    // Logout & re-login as uid_a (new sessionGeneration) BEFORE firstSetDoc rejects
    await h.state.logout();
    h.renderAndFlush();

    h.emitAuth({ uid: 'uid_a', email: 'owner@test.com' });
    h.latestColabSub('uid_a').onData({
      exists: () => true,
      data: () => ({
        activeComplexId: 'comp_a',
        memberships: [{ complexId: 'comp_a', complexName: 'Complejo A', role: 'owner' }],
      }),
    });
    h.renderAndFlush();

    h.latestComplejoSub('comp_a').cb({
      exists: true,
      data: { name: 'Complejo A', ownerUid: 'uid_a', clientStatus: 'active' },
    });
    h.latestMemberSub('comp_a', 'uid_a').onData({
      exists: () => false,
      data: () => null,
    });
    h.renderAndFlush();

    // New session triggered auto-provision setDoc #2
    assert.equal(h.setDocCalls.length, 2);

    // Now the FIRST session's setDoc rejects late!
    firstSetDoc.deferred.reject(new Error('late network timeout from previous session'));
    await Promise.resolve();
    await Promise.resolve();

    // If a subsequent snapshot arrives in the CURRENT session while setDoc #2 is still in flight,
    // provisionedOwnerRefs must STILL contain comp_a:uid_a so it does NOT issue a duplicate setDoc #3
    h.latestComplejoSub('comp_a').cb({
      exists: true,
      data: { name: 'Complejo A Updated', ownerUid: 'uid_a', clientStatus: 'active' },
    });
    h.renderAndFlush();

    assert.equal(
      h.setDocCalls.length,
      2,
      'Stale setDoc rejection from previous session must not delete active session provisionedOwnerRefs entry and cause duplicate setDoc'
    );
  } finally {
    h.unmount();
  }
});

test('C1.5 (Defecto #1): Invitación reclamada sincroniza activeComplexId aunque sandbox/complejo previo responda antes que el nuevo, sin lecturas extra', () => {
  const h = createFirebaseContextHarness();
  try {
    h.renderAndFlush();
    h.emitAuth({ uid: 'uid_emp', email: 'emp@test.com' });

    const sandboxId = 'staging-sandbox-uid_emp';
    const colabSub = h.latestColabSub('uid_emp');
    colabSub.onData({
      exists: () => true,
      data: () => ({
        activeComplexId: sandboxId,
        memberships: [{ complexId: sandboxId, complexName: 'Sandbox', role: 'owner' }],
      }),
    });
    h.renderAndFlush();

    h.latestComplejoSub(sandboxId).cb({
      exists: true,
      data: { name: 'Sandbox', ownerUid: 'uid_emp', clientStatus: 'active' },
    });
    h.latestMemberSub(sandboxId, 'uid_emp').onData({
      exists: () => true,
      data: () => ({ role: 'owner' }),
    });
    h.renderAndFlush();

    assert.equal(h.state.activeComplexId, sandboxId);
    assert.equal(h.localStorageStore.get('activeComplexId'), sandboxId);

    // Reclamo transaccional agrega comp_new y setea activeComplexId = 'comp_new'
    colabSub.onData({
      exists: () => true,
      data: () => ({
        activeComplexId: 'comp_new',
        memberships: [
          { complexId: sandboxId, complexName: 'Sandbox', role: 'owner' },
          { complexId: 'comp_new', complexName: 'Club Invitado', role: 'staff' },
        ],
      }),
    });
    h.renderAndFlush();

    // Carrera típica de cache: el complejo previo responde ANTES que comp_new
    h.latestComplejoSub(sandboxId).cb({
      exists: true,
      data: { name: 'Sandbox', ownerUid: 'uid_emp', clientStatus: 'active' },
    });
    h.latestMemberSub(sandboxId, 'uid_emp').onData({
      exists: () => true,
      data: () => ({ role: 'owner' }),
    });
    h.renderAndFlush();

    // Invariante: NO revierte a sandbox ni pisa localStorage con sandbox mientras espera a comp_new
    assert.notEqual(h.localStorageStore.get('activeComplexId'), 'comp_wrong');
    assert.equal(h.state.activeComplexId, sandboxId);
    assert.equal(h.localStorageStore.get('activeComplexId'), sandboxId);

    // Llega la autorización real de comp_new
    h.latestComplejoSub('comp_new').cb({
      exists: true,
      data: { name: 'Club Invitado', ownerUid: 'owner_other', clientStatus: 'active' },
    });
    h.latestMemberSub('comp_new', 'uid_emp').onData({
      exists: () => true,
      data: () => ({ role: 'staff' }),
    });
    h.renderAndFlush();

    assert.equal(h.state.hasAccess, true);
    assert.equal(h.state.activeComplexId, 'comp_new');
    assert.equal(h.state.activeRole, 'staff');
    assert.equal(h.state.activeComplexName, 'Club Invitado');
    assert.equal(h.localStorageStore.get('activeComplexId'), 'comp_new');
    assert.equal(h.getDocCalls.length, 0, 'Sincronización tras reclamo no debe disparar getDoc extra');
  } finally {
    h.unmount();
  }
});

test('C1.6 (Defecto #1): Re-reclamo con membresías sin cambios (areMembershipsEqual=true) cambia activeComplexId en vivo sin lecturas extra', () => {
  const h = createFirebaseContextHarness();
  try {
    h.renderAndFlush();
    h.emitAuth({ uid: 'uid_emp', email: 'emp@test.com' });

    const memberships = [
      { complexId: 'comp_a', complexName: 'Complejo A', role: 'owner' },
      { complexId: 'comp_b', complexName: 'Complejo B', role: 'staff' },
    ];
    const colabSub = h.latestColabSub('uid_emp');
    colabSub.onData({
      exists: () => true,
      data: () => ({ activeComplexId: 'comp_a', memberships }),
    });
    h.renderAndFlush();

    h.latestComplejoSub('comp_a').cb({
      exists: true,
      data: { name: 'Complejo A', ownerUid: 'uid_emp', clientStatus: 'active' },
    });
    h.latestMemberSub('comp_a', 'uid_emp').onData({ exists: () => true, data: () => ({ role: 'owner' }) });
    h.latestComplejoSub('comp_b').cb({
      exists: true,
      data: { name: 'Complejo B', ownerUid: 'owner_b', clientStatus: 'active' },
    });
    h.latestMemberSub('comp_b', 'uid_emp').onData({ exists: () => true, data: () => ({ role: 'staff' }) });
    h.renderAndFlush();

    assert.equal(h.state.activeComplexId, 'comp_a');
    assert.equal(h.state.activeRole, 'owner');

    // Re-reclamo de comp_b mantiene mismas membresías pero cambia activeComplexId a comp_b
    colabSub.onData({
      exists: () => true,
      data: () => ({ activeComplexId: 'comp_b', memberships }),
    });
    h.renderAndFlush();

    assert.equal(h.state.activeComplexId, 'comp_b');
    assert.equal(h.state.activeRole, 'staff');
    assert.equal(h.localStorageStore.get('activeComplexId'), 'comp_b');
    assert.equal(h.getDocCalls.length, 0);
  } finally {
    h.unmount();
  }
});

test('C1.7 (Defecto #1): Arranque con localStorage obsoleto respeta servidor y setActiveComplexId manual evita escrituras redundantes', () => {
  const h = createFirebaseContextHarness();
  try {
    h.localStorageStore.set('activeComplexId', 'comp_a');
    h.renderAndFlush();
    h.emitAuth({ uid: 'uid_u', email: 'u@test.com' });

    const colabSub = h.latestColabSub('uid_u');
    colabSub.onData({
      exists: () => true,
      data: () => ({
        activeComplexId: 'comp_b',
        memberships: [
          { complexId: 'comp_a', complexName: 'Complejo A', role: 'owner' },
          { complexId: 'comp_b', complexName: 'Complejo B', role: 'manager' },
        ],
      }),
    });
    h.renderAndFlush();

    // Responde primero comp_a (coincidente con localStorage obsoleto)
    h.latestComplejoSub('comp_a').cb({
      exists: true,
      data: { name: 'Complejo A', ownerUid: 'uid_u', clientStatus: 'active' },
    });
    h.latestMemberSub('comp_a', 'uid_u').onData({ exists: () => true, data: () => ({ role: 'owner' }) });
    h.renderAndFlush();

    // Debe esperar a comp_b antes de fijar comp_a
    assert.equal(h.state.hasAccess, false);
    assert.equal(h.state.activeComplexId, null);

    h.latestComplejoSub('comp_b').cb({
      exists: true,
      data: { name: 'Complejo B', ownerUid: 'other', clientStatus: 'active' },
    });
    h.latestMemberSub('comp_b', 'uid_u').onData({ exists: () => true, data: () => ({ role: 'manager' }) });
    h.renderAndFlush();

    assert.equal(h.state.hasAccess, true);
    assert.equal(h.state.activeComplexId, 'comp_b');
    assert.equal(h.state.activeRole, 'manager');
    assert.equal(h.localStorageStore.get('activeComplexId'), 'comp_b');

    // Cambio manual a comp_a escribe setDoc una vez; repetir comp_a no escribe otra vez
    const writesBefore = h.setDocCalls.length;
    h.state.setActiveComplexId('comp_a');
    h.renderAndFlush();
    assert.equal(h.state.activeComplexId, 'comp_a');
    assert.equal(h.localStorageStore.get('activeComplexId'), 'comp_a');
    assert.equal(h.setDocCalls.length, writesBefore + 1);

    h.state.setActiveComplexId('comp_a');
    h.renderAndFlush();
    assert.equal(h.setDocCalls.length, writesBefore + 1);
  } finally {
    h.unmount();
  }
});

test('C1.8 (Defecto #1 Seguridad): activeComplexId no autorizado/revocado nunca se activa y cae a complejo autorizado', () => {
  const h = createFirebaseContextHarness();
  try {
    // Verificación directa del selector puro
    const pendingWaiting = h.resolveAuthorizedComplexSelection({
      authorizedComplexIds: ['comp_a'],
      membershipComplexIds: ['comp_a', 'comp_b'],
      respondedComplexIds: new Set(['comp_a']),
      respondedMemberIds: new Set(['comp_a']),
      pendingExternalComplexId: 'comp_b',
      currentActiveComplexId: 'comp_a',
      collaboratorActiveComplexId: 'comp_b',
      savedPreferenceComplexId: 'comp_a',
    });
    assert.equal(pendingWaiting.status, 'awaiting_pending');

    const resolvedRevoked = h.resolveAuthorizedComplexSelection({
      authorizedComplexIds: ['comp_a'],
      membershipComplexIds: ['comp_a', 'comp_b'],
      respondedComplexIds: new Set(['comp_a', 'comp_b']),
      respondedMemberIds: new Set(['comp_a', 'comp_b']),
      pendingExternalComplexId: 'comp_b',
      currentActiveComplexId: null,
      collaboratorActiveComplexId: 'comp_b',
      savedPreferenceComplexId: 'comp_b',
    });
    assert.equal(resolvedRevoked.status, 'resolved');
    assert.equal(resolvedRevoked.chosenComplexId, 'comp_a');
    assert.equal(resolvedRevoked.nextPendingExternalComplexId, null);

    // Verificación integrada en FirebaseProvider
    h.renderAndFlush();
    h.emitAuth({ uid: 'uid_u', email: 'u@test.com' });
    h.latestColabSub('uid_u').onData({
      exists: () => true,
      data: () => ({
        activeComplexId: 'comp_revoked',
        memberships: [
          { complexId: 'comp_a', complexName: 'Complejo A', role: 'owner' },
          { complexId: 'comp_revoked', complexName: 'Complejo Revocado', role: 'staff' },
        ],
      }),
    });
    h.renderAndFlush();

    h.latestComplejoSub('comp_a').cb({
      exists: true,
      data: { name: 'Complejo A', ownerUid: 'uid_u', clientStatus: 'active' },
    });
    h.latestMemberSub('comp_a', 'uid_u').onData({ exists: () => true, data: () => ({ role: 'owner' }) });
    h.latestComplejoSub('comp_revoked').cb({
      exists: true,
      data: { name: 'Complejo Revocado', ownerUid: 'other', clientStatus: 'active' },
    });
    h.latestMemberSub('comp_revoked', 'uid_u').onData({ exists: () => false, data: () => null });
    h.renderAndFlush();

    assert.equal(h.state.hasAccess, true);
    assert.equal(h.state.activeComplexId, 'comp_a');
    assert.equal(h.localStorageStore.get('activeComplexId'), 'comp_a');
  } finally {
    h.unmount();
  }
});
