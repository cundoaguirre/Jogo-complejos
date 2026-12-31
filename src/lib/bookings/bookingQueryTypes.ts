import type {
  CollectionReference,
  DocumentData,
  DocumentReference,
  DocumentSnapshot,
  FieldValue,
  Firestore,
  Query,
  QueryConstraint,
  QuerySnapshot,
  WriteBatch,
} from 'firebase/firestore';
import type { NormalizedComplexSchedule } from '../../shared/temporal';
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
  | 'fetch_range'
  | 'fetch_page'
  | 'fetch_by_id'
  | 'fetch_weekly_billing'
  | 'sync_played_bookings'
  | 'fetch_crm_bookings'
  | 'fetch_user_detail_bookings'
  | 'fetch_analytics_bookings'
  | 'fetch_report_bookings'
  | 'cache_lookup';

export type BookingMutationImpactKind =
  | 'created'
  | 'updated_irrelevant'
  | 'updated_schedule'
  | 'updated_status'
  | 'updated_participants'
  | 'updated_owner'
  | 'updated_payment'
  | 'cancelled'
  | 'deleted'
  | 'complex_reset';

export interface BookingCacheInvalidationEvent {
  complexId?: string;
  range?: BookingQueryDateRange;
  ranges?: BookingQueryDateRange[];
  bookingIds?: string[];
  reason?: string;
  createdSource?: string;
  previousStatus?: string;
  nextStatus?: string;
  mutationKind?: BookingMutationImpactKind;
  affectsFinance?: boolean;
  affectsSchedule?: boolean;
  affectsStatus?: boolean;
  affectsMembership?: boolean;
  fullComplexUpdatedInPlace?: boolean;
}

export interface BookingBatchWriteAdapter {
  db: Firestore;
  doc: (firestore: Firestore, path: string, ...pathSegments: string[]) => DocumentReference<DocumentData>;
  writeBatch: (firestore: Firestore) => WriteBatch;
  serverTimestamp: () => FieldValue;
}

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
  documentId?: () => unknown;
  timestampFromMillis?: (ms: number) => unknown;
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
  useCache?: boolean;
  forceRefresh?: boolean;
  freshnessTtlMs?: number;
  signal?: AbortSignal;
  adapter?: BookingQueryAdapter;
}

export type AgendaSectionKey = 'en_juego' | 'proximos' | 'jugados' | 'cancelados';

export interface AgendaSectionCursor {
  complexId: string;
  section: AgendaSectionKey;
  todayYmd: string;
  docCursor: BookingPageCursor | null;
  exhausted: boolean;
  bufferedDocs: BookingRawRecord[];
  minDateBound?: string;
  maxDateBound?: string;
  futurePlayedExhausted?: boolean;
  phase?: 'future_played' | 'past_window';
}

export interface PrefetchAgendaRecentWindowParams {
  complexId: string;
  todayYmd: string;
  schedule?: NormalizedComplexSchedule;
  forceRefresh?: boolean;
  freshnessTtlMs?: number;
  signal?: AbortSignal;
  adapter?: BookingQueryAdapter;
}

export interface PrefetchAgendaRecentWindowResult {
  complexId?: string;
  todayYmd?: string;
  covered: boolean;
  rawDocs: BookingRawRecord[];
  fromCache: boolean;
  docsRead: number;
}

export type AgendaRecentWindowPrefetchResult = PrefetchAgendaRecentWindowResult;

export interface FetchAgendaSectionPageParams {
  complexId: string;
  section: AgendaSectionKey;
  todayYmd: string;
  schedule: NormalizedComplexSchedule;
  nowMs?: number;
  pageSize?: number;
  cursor?: AgendaSectionCursor | null;
  excludeIds?: ReadonlySet<string>;
  prefetchedRecentWindow?: PrefetchAgendaRecentWindowResult;
  users?: User[];
  useCache?: boolean;
  forceRefresh?: boolean;
  freshnessTtlMs?: number;
  signal?: AbortSignal;
  adapter?: BookingQueryAdapter;
}

export interface FetchAgendaSectionPageResult {
  section: AgendaSectionKey;
  items: Match[];
  rawRecords: BookingRawRecord[];
  nextCursor: AgendaSectionCursor | null;
  hasMore: boolean;
  pageSize: number;
  rawDocCount: number;
  fromCache?: boolean;
}

export interface FetchBookingsPageResult {
  items: Match[];
  rawRecords?: BookingRawRecord[];
  nextCursor: BookingPageCursor | null;
  hasMore: boolean;
  pageSize: number;
  direction: 'asc' | 'desc';
  rawDocCount: number;
  coverage: BookingRangeCoverage;
  fromCache?: boolean;
}

export interface FetchBookingByIdOptions {
  users?: User[];
  useCache?: boolean;
  forceRefresh?: boolean;
  freshnessTtlMs?: number;
  signal?: AbortSignal;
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
