import type {
  CollectionReference,
  DocumentData,
  DocumentReference,
  DocumentSnapshot,
  Firestore,
  Query,
  QueryConstraint,
  QuerySnapshot,
} from 'firebase/firestore';
import type { BookingQueryAdapter } from '../bookings';

export type FinanceQueryErrorCode =
  | 'invalid-argument'
  | 'failed-precondition'
  | 'missing-index'
  | 'permission-denied'
  | 'unavailable'
  | 'complex-mismatch'
  | 'not-found'
  | 'unknown';

export type FinanceQueryCollection =
  | 'operations'
  | 'financial_movements'
  | 'transactions'
  | 'bookings'
  | 'finance_cache';

export type FinanceQueryOperation =
  | 'fetch_window'
  | 'fetch_pending'
  | 'fetch_history_page'
  | 'fetch_by_id'
  | 'fetch_by_operation'
  | 'cache_lookup';

export interface FinanceQueryErrorDetails {
  code: FinanceQueryErrorCode;
  firestoreCode?: string;
  operation: FinanceQueryOperation;
  collection?: FinanceQueryCollection;
  complexId?: string;
  docId?: string;
  isMissingIndex?: boolean;
  indexUrl?: string;
  cause?: unknown;
}

export class FinanceQueryError extends Error {
  readonly code: FinanceQueryErrorCode;
  readonly firestoreCode?: string;
  readonly operation: FinanceQueryOperation;
  readonly collection?: FinanceQueryCollection;
  readonly complexId?: string;
  readonly docId?: string;
  readonly isMissingIndex: boolean;
  readonly indexUrl?: string;
  override readonly cause?: unknown;

  constructor(message: string, details: FinanceQueryErrorDetails) {
    super(message);
    this.name = 'FinanceQueryError';
    this.code = details.code;
    this.firestoreCode = details.firestoreCode;
    this.operation = details.operation;
    this.collection = details.collection;
    this.complexId = details.complexId;
    this.docId = details.docId;
    this.isMissingIndex = Boolean(details.isMissingIndex);
    this.indexUrl = details.indexUrl;
    this.cause = details.cause;
  }
}

export type FinanceRawRecord = Record<string, any> & { id: string };

export interface FinanceQueryAdapter {
  db: Firestore;
  collection: (firestore: Firestore, path: string, ...pathSegments: string[]) => CollectionReference<DocumentData>;
  doc: (firestore: Firestore, path: string, ...pathSegments: string[]) => DocumentReference<DocumentData>;
  query: (target: Query<DocumentData>, ...constraints: QueryConstraint[]) => Query<DocumentData>;
  where: (fieldPath: string, opStr: any, value: unknown) => QueryConstraint;
  orderBy: (fieldPath: string, directionStr?: 'asc' | 'desc') => QueryConstraint;
  limit: (limitCount: number) => QueryConstraint;
  startAfter: (snapshot: DocumentSnapshot<DocumentData>) => QueryConstraint;
  getDoc: (reference: DocumentReference<DocumentData>) => Promise<DocumentSnapshot<DocumentData>>;
  getDocs: (queryRef: Query<DocumentData>) => Promise<QuerySnapshot<DocumentData>>;
  onSnapshot?: (
    queryRef: Query<DocumentData>,
    onNext: (snapshot: QuerySnapshot<DocumentData>) => void,
    onError?: (error: unknown) => void
  ) => () => void;
  timestampFromMillis: (ms: number) => unknown;
}

export interface FinanceTimeWindow {
  startMs: number;
  endMs: number;
  startDate: string;
  endDate: string;
  timeZone: string;
}

export interface FetchFinanceWindowParams {
  complexId: string;
  startMs: number;
  endMs: number;
  timeZone?: string;
  includeBookings?: boolean;
  includeLegacyTransactions?: boolean;
  forceRefresh?: boolean;
  freshnessTtlMs?: number;
  signal?: AbortSignal;
  adapter?: FinanceQueryAdapter;
  bookingAdapter?: BookingQueryAdapter;
}

export interface FetchFinanceWindowResult {
  operations: FinanceRawRecord[];
  financialMovements: FinanceRawRecord[];
  legacyTransactions: FinanceRawRecord[];
  bookings: FinanceRawRecord[];
  window: FinanceTimeWindow;
  fromCache: boolean;
  receivedAtMs: number;
}

export interface FetchFinancePendingDebtsOptions {
  includeLegacyBookings?: boolean;
  includeLegacyTransactions?: boolean;
  forceRefresh?: boolean;
  freshnessTtlMs?: number;
  signal?: AbortSignal;
  adapter?: FinanceQueryAdapter;
}

export interface FetchFinancePendingDebtsResult {
  operations: FinanceRawRecord[];
  legacyTransactions: FinanceRawRecord[];
  legacyBookings: FinanceRawRecord[];
  fromCache: boolean;
  receivedAtMs: number;
}

export interface BufferedHistoryEntry {
  doc: FinanceRawRecord;
  sortMs: number;
  snap: DocumentSnapshot<DocumentData>;
}

export interface FinanceHistoryCursor {
  complexId: string;
  target: 'movements' | 'operations';
  beforeMs: number;
  afterMs?: number;
  filterKey?: string;
  tsCursor: DocumentSnapshot<DocumentData> | null;
  tsExhausted: boolean;
  tsBuffer: BufferedHistoryEntry[];
  isoCursor: DocumentSnapshot<DocumentData> | null;
  isoExhausted: boolean;
  isoBuffer: BufferedHistoryEntry[];
}

export interface FetchFinanceHistoryPageParams {
  complexId: string;
  target: 'movements' | 'operations';
  beforeMs: number;
  afterMs?: number;
  filterKey?: string;
  itemPredicate?: (record: FinanceRawRecord) => boolean;
  cursor?: FinanceHistoryCursor | null;
  pageSize?: number;
  timeZone?: string;
  excludeIds?: ReadonlySet<string>;
  useCache?: boolean;
  forceRefresh?: boolean;
  freshnessTtlMs?: number;
  signal?: AbortSignal;
  adapter?: FinanceQueryAdapter;
}

export interface FetchFinanceHistoryPageResult {
  items: FinanceRawRecord[];
  nextCursor: FinanceHistoryCursor | null;
  hasMore: boolean;
  rawDocCount: number;
  fromCache?: boolean;
}

export interface FinancePointLookupOptions {
  adapter?: FinanceQueryAdapter;
  signal?: AbortSignal;
  useCache?: boolean;
  forceRefresh?: boolean;
  freshnessTtlMs?: number;
}

export interface FinanceCacheStats {
  windowEntryCount: number;
  pendingEntryCount: number;
  windowKeys: string[];
  pendingKeys: string[];
}
