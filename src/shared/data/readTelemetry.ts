import {
  getDoc,
  getDocs,
  onSnapshot,
  type DocumentData,
  type DocumentReference,
  type DocumentSnapshot,
  type FirestoreError,
  type Query,
  type QuerySnapshot,
  type Unsubscribe,
} from 'firebase/firestore';

export type FirestoreReadPrimitive =
  | 'getDoc'
  | 'getDocs'
  | 'onSnapshot_initial'
  | 'onSnapshot_change';

export type TelemetryCacheOutcome = 'miss' | 'hit' | 'partial' | 'listener';

export interface ReadTelemetryEvent {
  id: number;
  timestampMs: number;
  screen: string;
  module: string;
  operation: string;
  collection: string;
  primitive: FirestoreReadPrimitive;
  docsReturned: number;
  billableReads: number;
  cacheOutcome: TelemetryCacheOutcome;
  deduped: boolean;
  queryShape?: string;
  complexId?: string;
}

export interface TelemetrySummaryRow {
  key: string;
  screen: string;
  module: string;
  collection: string;
  operation: string;
  eventsCount: number;
  docsReturned: number;
  billableReads: number;
  cacheHits: number;
  missEvents: number;
}

export interface TelemetryRecordMeta {
  screen?: string;
  module: string;
  operation: string;
  collection: string;
  queryShape?: string;
  complexId?: string;
  cacheOutcome?: TelemetryCacheOutcome;
  deduped?: boolean;
  getDocImpl?: typeof getDoc;
  getDocsImpl?: typeof getDocs;
}

export interface InstrumentedSnapshotMeta extends TelemetryRecordMeta {
  isDocumentRef?: boolean;
  onSnapshotImpl?: typeof onSnapshot;
}

export function computeGetDocsBillableReads(docsReturned: number): number {
  const safeDocs = Math.max(0, Math.floor(Number(docsReturned) || 0));
  return Math.max(1, safeDocs);
}

const DEFAULT_MAX_BUFFER_SIZE = 1500;

function detectDebugReadsEnabledByEnvOrUrl(): boolean {
  try {
    const metaEnv = (import.meta as any)?.env;
    if (metaEnv && metaEnv.DEV === true) {
      return true;
    }
  } catch {}
  try {
    if (typeof window !== 'undefined' && window.location?.search) {
      const params = new URLSearchParams(window.location.search);
      if (params.get('debugReads') === '1' || params.get('debugReads') === 'true') {
        return true;
      }
    }
  } catch {}
  return false;
}

class SharedReadTelemetryController {
  private events: ReadTelemetryEvent[] = [];
  private nextEventId = 1;
  private maxBufferSize = DEFAULT_MAX_BUFFER_SIZE;
  private explicitEnabled: boolean | null = null;
  private activeScreen = 'app';

  isEnabled(): boolean {
    if (this.explicitEnabled !== null) {
      return this.explicitEnabled;
    }
    return detectDebugReadsEnabledByEnvOrUrl();
  }

  setEnabled(enabled: boolean | null): void {
    this.explicitEnabled = enabled;
  }

  setMaxBufferSize(maxSize: number): void {
    const safe = Math.max(50, Math.floor(Number(maxSize) || DEFAULT_MAX_BUFFER_SIZE));
    this.maxBufferSize = safe;
    if (this.events.length > this.maxBufferSize) {
      this.events.splice(0, this.events.length - this.maxBufferSize);
    }
  }

  setActiveScreen(screen: string): void {
    const clean = String(screen || '').trim();
    if (clean) {
      this.activeScreen = clean;
    }
  }

  getActiveScreen(): string {
    return this.activeScreen;
  }

  recordRead(params: {
    screen?: string;
    module: string;
    operation: string;
    collection: string;
    primitive: FirestoreReadPrimitive;
    docsReturned: number;
    billableReads?: number;
    cacheOutcome?: TelemetryCacheOutcome;
    deduped?: boolean;
    queryShape?: string;
    complexId?: string;
  }): ReadTelemetryEvent | null {
    if (!this.isEnabled()) {
      return null;
    }

    const safeDocs = Math.max(0, Math.floor(Number(params.docsReturned) || 0));
    const computedBillable =
      params.billableReads !== undefined
        ? Math.max(0, Math.floor(Number(params.billableReads) || 0))
        : params.primitive === 'getDoc'
          ? 1
          : params.primitive === 'onSnapshot_change'
            ? safeDocs
            : computeGetDocsBillableReads(safeDocs);

    const event: ReadTelemetryEvent = {
      id: this.nextEventId++,
      timestampMs: Date.now(),
      screen: String(params.screen || this.activeScreen || 'app').trim(),
      module: String(params.module || 'unknown').trim(),
      operation: String(params.operation || 'unknown').trim(),
      collection: String(params.collection || 'unknown').trim(),
      primitive: params.primitive,
      docsReturned: safeDocs,
      billableReads: computedBillable,
      cacheOutcome:
        params.cacheOutcome ??
        (params.primitive === 'onSnapshot_initial' || params.primitive === 'onSnapshot_change'
          ? 'listener'
          : 'miss'),
      deduped: Boolean(params.deduped),
      ...(params.queryShape ? { queryShape: params.queryShape } : {}),
      ...(params.complexId ? { complexId: params.complexId } : {}),
    };

    this.events.push(event);
    if (this.events.length > this.maxBufferSize) {
      this.events.splice(0, this.events.length - this.maxBufferSize);
    }

    return event;
  }

  recordCacheHit(params: {
    screen?: string;
    module: string;
    operation: string;
    collection: string;
    docsReturned?: number;
    queryShape?: string;
    complexId?: string;
    deduped?: boolean;
  }): ReadTelemetryEvent | null {
    if (!this.isEnabled()) {
      return null;
    }
    const safeDocs = Math.max(0, Math.floor(Number(params.docsReturned) || 0));
    const event: ReadTelemetryEvent = {
      id: this.nextEventId++,
      timestampMs: Date.now(),
      screen: String(params.screen || this.activeScreen || 'app').trim(),
      module: String(params.module || 'unknown').trim(),
      operation: String(params.operation || 'unknown').trim(),
      collection: String(params.collection || 'unknown').trim(),
      primitive: 'getDocs',
      docsReturned: safeDocs,
      billableReads: 0,
      cacheOutcome: 'hit',
      deduped: Boolean(params.deduped),
      ...(params.queryShape ? { queryShape: params.queryShape } : {}),
      ...(params.complexId ? { complexId: params.complexId } : {}),
    };

    this.events.push(event);
    if (this.events.length > this.maxBufferSize) {
      this.events.splice(0, this.events.length - this.maxBufferSize);
    }
    return event;
  }

  getEvents(filter?: {
    screen?: string;
    module?: string;
    collection?: string;
    sinceMs?: number;
  }): ReadTelemetryEvent[] {
    let list = this.events;
    if (filter) {
      list = list.filter((e) => {
        if (filter.screen && e.screen !== filter.screen) return false;
        if (filter.module && e.module !== filter.module) return false;
        if (filter.collection && e.collection !== filter.collection) return false;
        if (filter.sinceMs !== undefined && e.timestampMs < filter.sinceMs) return false;
        return true;
      });
    }
    return list.map((e) => ({ ...e }));
  }

  getSummary(filter?: {
    screen?: string;
    module?: string;
    collection?: string;
    sinceMs?: number;
  }): TelemetrySummaryRow[] {
    const events = this.getEvents(filter);
    const byKey = new Map<string, TelemetrySummaryRow>();

    for (const ev of events) {
      const key = `${ev.screen}::${ev.module}::${ev.collection}::${ev.operation}`;
      let row = byKey.get(key);
      if (!row) {
        row = {
          key,
          screen: ev.screen,
          module: ev.module,
          collection: ev.collection,
          operation: ev.operation,
          eventsCount: 0,
          docsReturned: 0,
          billableReads: 0,
          cacheHits: 0,
          missEvents: 0,
        };
        byKey.set(key, row);
      }
      row.eventsCount += 1;
      row.docsReturned += ev.docsReturned;
      row.billableReads += ev.billableReads;
      if (ev.cacheOutcome === 'hit') {
        row.cacheHits += 1;
      } else {
        row.missEvents += 1;
      }
    }

    return Array.from(byKey.values()).sort((a, b) => b.billableReads - a.billableReads);
  }

  getTotals(filter?: {
    screen?: string;
    module?: string;
    collection?: string;
    sinceMs?: number;
  }): {
    eventsCount: number;
    billableReads: number;
    docsReturned: number;
    cacheHits: number;
  } {
    const events = this.getEvents(filter);
    let billableReads = 0;
    let docsReturned = 0;
    let cacheHits = 0;
    for (const ev of events) {
      billableReads += ev.billableReads;
      docsReturned += ev.docsReturned;
      if (ev.cacheOutcome === 'hit') cacheHits += 1;
    }
    return {
      eventsCount: events.length,
      billableReads,
      docsReturned,
      cacheHits,
    };
  }

  printSummary(filter?: {
    screen?: string;
    module?: string;
    collection?: string;
    sinceMs?: number;
  }): TelemetrySummaryRow[] {
    const summary = this.getSummary(filter);
    const totals = this.getTotals(filter);
    if (typeof console !== 'undefined') {
      if (typeof console.table === 'function') {
        console.table(summary);
      }
      console.info(
        `[ReadTelemetry] totals -> billableReads=${totals.billableReads}, docsReturned=${totals.docsReturned}, cacheHits=${totals.cacheHits}, events=${totals.eventsCount}`
      );
    }
    return summary;
  }

  reset(): void {
    this.events = [];
    this.nextEventId = 1;
  }
}

export const readTelemetry = new SharedReadTelemetryController();

export function inferCollectionFromTarget(target: any, fallback = 'unknown'): string {
  try {
    if (!target || typeof target !== 'object') return fallback;
    if (typeof target.path === 'string' && target.path) {
      const parts = target.path.split('/').filter(Boolean);
      if (parts.length === 1) return parts[0];
      if (parts.length >= 2) {
        return parts.length % 2 === 0 ? parts[parts.length - 2] : parts[parts.length - 1];
      }
    }
    const qPathSegments = target?._query?.path?.segments;
    if (Array.isArray(qPathSegments) && qPathSegments.length > 0) {
      return String(qPathSegments[qPathSegments.length - 1] || fallback);
    }
    if (typeof target?._query?.collectionGroup === 'string' && target._query.collectionGroup) {
      return target._query.collectionGroup;
    }
    if (typeof target?.parent?.id === 'string' && target.parent.id) {
      return target.parent.id;
    }
  } catch {}
  return fallback;
}

export async function instrumentedGetDoc<T = DocumentData>(
  ref: DocumentReference<T>,
  meta: TelemetryRecordMeta
): Promise<DocumentSnapshot<T>> {
  const execGetDoc = meta.getDocImpl ?? getDoc;
  const snap = await execGetDoc(ref);
  readTelemetry.recordRead({
    ...meta,
    collection: inferCollectionFromTarget(ref, meta.collection),
    primitive: 'getDoc',
    docsReturned: snap.exists() ? 1 : 0,
    billableReads: 1,
    cacheOutcome: meta.cacheOutcome ?? 'miss',
  });
  return snap;
}

export async function instrumentedGetDocs<T = DocumentData>(
  q: Query<T>,
  meta: TelemetryRecordMeta
): Promise<QuerySnapshot<T>> {
  const execGetDocs = meta.getDocsImpl ?? getDocs;
  const snap = await execGetDocs(q);
  const docsReturned = snap.size ?? snap.docs.length;
  readTelemetry.recordRead({
    ...meta,
    collection: inferCollectionFromTarget(q, meta.collection),
    primitive: 'getDocs',
    docsReturned,
    billableReads: computeGetDocsBillableReads(docsReturned),
    cacheOutcome: meta.cacheOutcome ?? 'miss',
  });
  return snap;
}

export function instrumentedOnSnapshot<T = DocumentData>(
  target: Query<T>,
  onNext: (snap: QuerySnapshot<T>) => void,
  onError: ((err: FirestoreError) => void) | undefined,
  meta: InstrumentedSnapshotMeta
): Unsubscribe;
export function instrumentedOnSnapshot<T = DocumentData>(
  target: DocumentReference<T>,
  onNext: (snap: DocumentSnapshot<T>) => void,
  onError: ((err: FirestoreError) => void) | undefined,
  meta: InstrumentedSnapshotMeta
): Unsubscribe;
export function instrumentedOnSnapshot(
  target: any,
  onNext: (snap: any) => void,
  onError: ((err: FirestoreError) => void) | undefined,
  meta: InstrumentedSnapshotMeta
): Unsubscribe {
  let hasReceivedInitial = false;
  const resolvedCollection = inferCollectionFromTarget(target, meta.collection);
  const execOnSnapshot: any = meta.onSnapshotImpl ?? onSnapshot;

  const handleNext = (snap: any) => {
    const isDocSnap =
      meta.isDocumentRef === true ||
      (typeof snap?.exists === 'function' && typeof snap?.docChanges !== 'function');

    if (!hasReceivedInitial) {
      hasReceivedInitial = true;
      const docsReturned = isDocSnap
        ? snap?.exists?.() ? 1 : 0
        : Number(snap?.size ?? snap?.docs?.length ?? 0);
      readTelemetry.recordRead({
        ...meta,
        collection: resolvedCollection,
        primitive: 'onSnapshot_initial',
        docsReturned,
        billableReads: isDocSnap ? 1 : computeGetDocsBillableReads(docsReturned),
        cacheOutcome: 'listener',
      });
    } else if (isDocSnap) {
      readTelemetry.recordRead({
        ...meta,
        collection: resolvedCollection,
        primitive: 'onSnapshot_change',
        docsReturned: snap?.exists?.() ? 1 : 0,
        billableReads: 1,
        cacheOutcome: 'listener',
      });
    } else if (typeof snap?.docChanges === 'function') {
      const changesCount = snap.docChanges().length;
      if (changesCount > 0) {
        readTelemetry.recordRead({
          ...meta,
          collection: resolvedCollection,
          primitive: 'onSnapshot_change',
          docsReturned: changesCount,
          billableReads: changesCount,
          cacheOutcome: 'listener',
        });
      }
    }

    onNext(snap);
  };

  return onError
    ? execOnSnapshot(target, handleNext, onError)
    : execOnSnapshot(target, handleNext);
}

if (typeof window !== 'undefined' && detectDebugReadsEnabledByEnvOrUrl()) {
  try {
    (window as any).__JOGO_READ_TELEMETRY__ = {
      getEvents: (filter?: Parameters<SharedReadTelemetryController['getEvents']>[0]) =>
        readTelemetry.getEvents(filter),
      getSummary: (filter?: Parameters<SharedReadTelemetryController['getSummary']>[0]) =>
        readTelemetry.getSummary(filter),
      getTotals: (filter?: Parameters<SharedReadTelemetryController['getTotals']>[0]) =>
        readTelemetry.getTotals(filter),
      printSummary: (filter?: Parameters<SharedReadTelemetryController['printSummary']>[0]) =>
        readTelemetry.printSummary(filter),
      reset: () => readTelemetry.reset(),
      setEnabled: (enabled: boolean | null) => readTelemetry.setEnabled(enabled),
      getActiveScreen: () => readTelemetry.getActiveScreen(),
    };
  } catch {}
}
