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
import type { Match, User } from '../../types';

export type BookingQueryErrorCode =
  | 'invalid-argument'
  | 'failed-precondition'
  | 'missing-index'
  | 'permission-denied'
  | 'unavailable'
  | 'complex-mismatch'
  | 'not-found'
  | 'unknown';

export type BookingQueryOperation =
  | 'subscribe_range'
  | 'fetch_page'
  | 'fetch_by_id'
  | 'cache_lookup';

export interface BookingQueryDateRange {
  startDate: string;
  endDate: string;
}

export type BookingCoverageStatus = 'complete' | 'partial' | 'missing' | 'stale';

export type BookingDataFreshness = 'live' | 'fresh' | 'stale' | 'none';

export type BookingDataSource =
  | 'active_listener'
  | 'retained_snapshot'
  | 'firestore_query'
  | 'point_lookup'
  | 'none';

export interface BookingRangeCoverage {
  status: BookingCoverageStatus;
  isComplete: boolean;
  freshness: BookingDataFreshness;
  source: BookingDataSource;
  hasActiveListener: boolean;
  requestedRange: BookingQueryDateRange;
  coveredRanges: BookingQueryDateRange[];
  missingRanges: BookingQueryDateRange[];
  queriedField: 'date';
  excludesLegacyWithoutDate: true;
  legacyLimitationReason: string;
  retainedAtMs: number | null;
}

export interface BookingQueryErrorDetails {
  code: BookingQueryErrorCode;
  firestoreCode?: string;
  operation: BookingQueryOperation;
  complexId?: string;
  range?: Partial<BookingQueryDateRange>;
  bookingId?: string;
  isMissingIndex?: boolean;
  indexUrl?: string;
  cause?: unknown;
}

export class BookingQueryError extends Error {
  readonly code: BookingQueryErrorCode;
  readonly firestoreCode?: string;
  readonly operation: BookingQueryOperation;
  readonly complexId?: string;
  readonly range?: Partial<BookingQueryDateRange>;
  readonly bookingId?: string;
  readonly isMissingIndex: boolean;
  readonly indexUrl?: string;
  override readonly cause?: unknown;

  constructor(message: string, details: BookingQueryErrorDetails) {
    super(message);
    this.name = 'BookingQueryError';
    this.code = details.code;
    this.firestoreCode = details.firestoreCode;
    this.operation = details.operation;
    this.complexId = details.complexId;
    this.range = details.range;
    this.bookingId = details.bookingId;
    this.isMissingIndex = Boolean(details.isMissingIndex);
    this.indexUrl = details.indexUrl;
    this.cause = details.cause;
  }
}

export type BookingRawRecord = Record<string, any> & { id: string };

export type BookingPageCursor = DocumentSnapshot<DocumentData>;

export interface BookingQueryAdapter {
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
  onSnapshot: (
    queryRef: Query<DocumentData>,
    onNext: (snapshot: QuerySnapshot<DocumentData>) => void,
    onError?: (error: unknown) => void
  ) => () => void;
}

export interface SubscribeToBookingsInDateRangeMeta {
  complexId: string;
  range: BookingQueryDateRange;
  coverage: BookingRangeCoverage;
  fromCache: boolean;
  receivedAtMs: number;
  rawDocCount: number;
}

export type SubscribeToBookingsInDateRangeCallback = (
  bookings: Match[],
  meta: SubscribeToBookingsInDateRangeMeta
) => void;

export interface SubscribeToBookingsInDateRangeOptions {
  onError?: (error: BookingQueryError) => void;
  users?: User[];
  freshnessTtlMs?: number;
  reuseCoveringListener?: boolean;
  adapter?: BookingQueryAdapter;
}

export interface FetchBookingsPageParams {
  complexId: string;
  startDate?: string;
  endDate?: string;
  pageSize?: number;
  cursor?: BookingPageCursor | null;
  direction?: 'asc' | 'desc';
  users?: User[];
  adapter?: BookingQueryAdapter;
}

export interface FetchBookingsPageResult {
  items: Match[];
  nextCursor: BookingPageCursor | null;
  hasMore: boolean;
  pageSize: number;
  direction: 'asc' | 'desc';
  rawDocCount: number;
  coverage: BookingRangeCoverage;
}

export interface FetchBookingByIdOptions {
  users?: User[];
  adapter?: BookingQueryAdapter;
}

export interface GetCachedBookingsCoveringRangeOptions {
  users?: User[];
  freshnessTtlMs?: number;
  nowMs?: number;
  includeStaleData?: boolean;
}

export interface BookingCacheLookupResult {
  bookings: Match[];
  coverage: BookingRangeCoverage;
}

export interface BookingCacheStats {
  activeListenerCount: number;
  activeSubscriberCount: number;
  retainedEntryCount: number;
  activeKeys: string[];
  retainedKeys: string[];
}

export interface FetchBookingsInDateRangeOptions {
  users?: User[];
  freshnessTtlMs?: number;
  forceRefresh?: boolean;
  signal?: AbortSignal;
  adapter?: BookingQueryAdapter;
}

export interface FetchBookingsInDateRangeResult {
  bookings: Match[];
  coverage: BookingRangeCoverage;
  fromCache: boolean;
  receivedAtMs: number;
  rawDocCount: number;
}
