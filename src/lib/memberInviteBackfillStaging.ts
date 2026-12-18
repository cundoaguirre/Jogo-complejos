import {
  collection,
  doc,
  getDoc,
  getDocs,
  serverTimestamp,
  writeBatch,
  type Firestore,
} from 'firebase/firestore';
import {
  COMPLEX_PRIVATE_OWNER_DOC_ID,
  COMPLEX_PRIVATE_SUBCOLLECTION,
  MEMBER_INVITE_TOKENS_SUBCOLLECTION,
  buildMemberInviteTokenDocPayload,
  isHistoricalInviteSupersededByPrivateOwner,
  isMemberInviteTokenDocUpToDate,
  isValidMemberInviteTokenValue,
} from './complexPrivateData';

export const STAGING_BACKFILL_PROJECT_ID = 'jogo-complejos-staging' as const;
export const STAGING_BACKFILL_DATABASE_ID = '(default)' as const;
export const STAGING_BACKFILL_CONFIRM_PHRASE = 'BACKFILL_STAGING_MEMBER_INVITES' as const;

export interface StagingBackfillEnvironmentContext {
  environment?: string;
  projectId?: string;
  databaseId?: string;
}

export interface MemberInviteBackfillWrite {
  path: string;
  data: Record<string, any>;
  merge: true;
}

export interface MemberInviteBackfillAdapter {
  listComplexes: () => Promise<Array<{ id: string; data: Record<string, any> }>>;
  getTokenDoc: (complexId: string, token: string) => Promise<Record<string, any> | null>;
  getPrivateOwnerDoc: (complexId: string) => Promise<Record<string, any> | null>;
  commitWrites?: (writes: MemberInviteBackfillWrite[]) => Promise<void>;
  serverTimestamp: () => any;
}

export type MemberInviteBackfillItemAction =
  | 'materialize'
  | 'noop_already_materialized'
  | 'skip_disabled_or_invalid'
  | 'skip_superseded';

export interface MemberInviteBackfillReportItem {
  complexId: string;
  action: MemberInviteBackfillItemAction;
  requiresMaterialization: boolean;
  writeTokenDoc: boolean;
  writePrivateOwnerDoc: boolean;
  reason: string;
}

export interface MemberInviteBackfillSummary {
  dryRun: boolean;
  environment: 'staging';
  projectId: string;
  databaseId: string;
  totalComplexesScanned: number;
  activeHistoricalFound: number;
  needsMaterializationCount: number;
  alreadyMaterializedCount: number;
  skippedDisabledOrInvalidCount: number;
  skippedSupersededCount: number;
  appliedWrites: number;
  items: MemberInviteBackfillReportItem[];
}

export interface RunHistoricalMemberInviteBackfillOptions {
  environmentContext: StagingBackfillEnvironmentContext;
  dryRun?: boolean;
  applyWrites?: boolean;
  confirmPhrase?: string;
  limit?: number;
}

const MAX_BATCH_WRITES = 400;

/**
 * Fail-closed guard: backfill can ONLY run against Staging (jogo-complejos-staging / default).
 */
export function assertStagingBackfillEnvironment(
  ctx: StagingBackfillEnvironmentContext
): { environment: 'staging'; projectId: string; databaseId: string } {
  const environment = String(ctx?.environment || '').trim().toLowerCase();
  const projectId = String(ctx?.projectId || '').trim();
  const databaseId = String(ctx?.databaseId || STAGING_BACKFILL_DATABASE_ID).trim();

  if (environment !== 'staging') {
    throw new Error(
      `[BackfillStaging] Entorno rechazado (${environment || 'desconocido'}). Este procedimiento solo puede ejecutarse en staging.`
    );
  }
  if (projectId !== STAGING_BACKFILL_PROJECT_ID) {
    throw new Error(
      `[BackfillStaging] Proyecto rechazado (${projectId || 'desconocido'}). Solo se permite ${STAGING_BACKFILL_PROJECT_ID}.`
    );
  }
  if (databaseId !== STAGING_BACKFILL_DATABASE_ID) {
    throw new Error(
      `[BackfillStaging] Base de datos rechazada (${databaseId || 'desconocida'}). Solo se permite ${STAGING_BACKFILL_DATABASE_ID}.`
    );
  }

  return {
    environment: 'staging',
    projectId: STAGING_BACKFILL_PROJECT_ID,
    databaseId: STAGING_BACKFILL_DATABASE_ID,
  };
}

export function createFirestoreBackfillAdapter(firestore: Firestore): MemberInviteBackfillAdapter {
  return {
    listComplexes: async () => {
      const snap = await getDocs(collection(firestore, 'complejos'));
      return snap.docs.map((d) => ({
        id: d.id,
        data: (d.data() || {}) as Record<string, any>,
      }));
    },
    getTokenDoc: async (complexId, token) => {
      const snap = await getDoc(
        doc(firestore, 'complejos', complexId, MEMBER_INVITE_TOKENS_SUBCOLLECTION, token)
      );
      return snap.exists() ? ((snap.data() || {}) as Record<string, any>) : null;
    },
    getPrivateOwnerDoc: async (complexId) => {
      const snap = await getDoc(
        doc(
          firestore,
          'complejos',
          complexId,
          COMPLEX_PRIVATE_SUBCOLLECTION,
          COMPLEX_PRIVATE_OWNER_DOC_ID
        )
      );
      return snap.exists() ? ((snap.data() || {}) as Record<string, any>) : null;
    },
    commitWrites: async (writes) => {
      for (let i = 0; i < writes.length; i += MAX_BATCH_WRITES) {
        const chunk = writes.slice(i, i + MAX_BATCH_WRITES);
        const batch = writeBatch(firestore);
        for (const w of chunk) {
          const segments = w.path.split('/').filter(Boolean);
          if (segments.length < 2 || segments.length % 2 !== 0) {
            throw new Error(`[BackfillStaging] Ruta de documento inválida: ${w.path}`);
          }
          const ref = doc(firestore, segments[0], ...segments.slice(1));
          batch.set(ref, w.data, { merge: true });
        }
        await batch.commit();
      }
    },
    serverTimestamp: () => serverTimestamp(),
  };
}

/**
 * Ejecuta planificación/backfill controlado e idempotente de invitaciones históricas `member-*` en Staging.
 * - Default estricto: `dryRun = true` (0 escrituras).
 * - Para escritura real exige `dryRun === false`, `applyWrites === true` y `confirmPhrase === STAGING_BACKFILL_CONFIRM_PHRASE`.
 * - Reporte completamente libre de PII (emails, teléfonos, nombres personales o tokens).
 */
export async function runHistoricalMemberInviteBackfill(
  adapter: MemberInviteBackfillAdapter,
  options: RunHistoricalMemberInviteBackfillOptions
): Promise<MemberInviteBackfillSummary> {
  const verifiedEnv = assertStagingBackfillEnvironment(options.environmentContext);
  const dryRun = options.dryRun !== false;

  if (!dryRun) {
    if (
      options.applyWrites !== true ||
      options.confirmPhrase !== STAGING_BACKFILL_CONFIRM_PHRASE
    ) {
      throw new Error(
        `[BackfillStaging] Escritura real bloqueada: requiere applyWrites=true y confirmPhrase="${STAGING_BACKFILL_CONFIRM_PHRASE}".`
      );
    }
    if (typeof adapter.commitWrites !== 'function') {
      throw new Error(
        '[BackfillStaging] El adaptador no implementa commitWrites para aplicar escrituras reales.'
      );
    }
  }

  const allComplexes = await adapter.listComplexes();
  const maxLimit =
    typeof options.limit === 'number' && Number.isFinite(options.limit) && options.limit > 0
      ? Math.floor(options.limit)
      : allComplexes.length;
  const complexesToScan = allComplexes.slice(0, maxLimit);

  const items: MemberInviteBackfillReportItem[] = [];
  const pendingWrites: MemberInviteBackfillWrite[] = [];

  let activeHistoricalFound = 0;
  let needsMaterializationCount = 0;
  let alreadyMaterializedCount = 0;
  let skippedDisabledOrInvalidCount = 0;
  let skippedSupersededCount = 0;

  for (const entry of complexesToScan) {
    const complexId = String(entry.id || '').trim();
    const complexData = entry.data || {};

    if (
      !isValidMemberInviteTokenValue(complexId) ||
      complexData.memberInviteEnabled !== true ||
      !isValidMemberInviteTokenValue(complexData.memberInviteToken)
    ) {
      skippedDisabledOrInvalidCount += 1;
      items.push({
        complexId: complexId || '(empty)',
        action: 'skip_disabled_or_invalid',
        requiresMaterialization: false,
        writeTokenDoc: false,
        writePrivateOwnerDoc: false,
        reason: 'missing_or_disabled_legacy_member_invite',
      });
      continue;
    }

    activeHistoricalFound += 1;
    const legacyToken = complexData.memberInviteToken;

    const [tokenData, privateData] = await Promise.all([
      adapter.getTokenDoc(complexId, legacyToken),
      adapter.getPrivateOwnerDoc(complexId),
    ]);

    if (isHistoricalInviteSupersededByPrivateOwner(privateData, legacyToken)) {
      skippedSupersededCount += 1;
      items.push({
        complexId,
        action: 'skip_superseded',
        requiresMaterialization: false,
        writeTokenDoc: false,
        writePrivateOwnerDoc: false,
        reason: 'superseded_by_private_owner_state',
      });
      continue;
    }

    const resolvedComplexName =
      String(complexData.name || complexData.company || '').trim() || 'Mi Complejo';
    const expectedTokenDoc = buildMemberInviteTokenDocPayload({
      complexId,
      token: legacyToken,
      enabled: true,
      complexName: resolvedComplexName,
      countryCode: complexData.countryCode,
      country: complexData.country,
      timeZone: complexData.timeZone,
    });

    const needsTokenWrite = !isMemberInviteTokenDocUpToDate(tokenData, expectedTokenDoc);
    const privateAlreadySynced = Boolean(
      privateData &&
        privateData.memberInviteEnabled === true &&
        String(privateData.memberInviteToken || '').trim() === legacyToken &&
        String(privateData.complexId || '').trim() === complexId
    );
    const needsPrivateWrite = !privateAlreadySynced;

    if (!needsTokenWrite && !needsPrivateWrite) {
      alreadyMaterializedCount += 1;
      items.push({
        complexId,
        action: 'noop_already_materialized',
        requiresMaterialization: false,
        writeTokenDoc: false,
        writePrivateOwnerDoc: false,
        reason: 'already_materialized',
      });
      continue;
    }

    needsMaterializationCount += 1;
    items.push({
      complexId,
      action: 'materialize',
      requiresMaterialization: true,
      writeTokenDoc: needsTokenWrite,
      writePrivateOwnerDoc: needsPrivateWrite,
      reason:
        needsTokenWrite && needsPrivateWrite
          ? 'missing_token_and_private_owner_sync'
          : needsTokenWrite
            ? 'missing_or_outdated_member_invite_token_doc'
            : 'missing_private_owner_invite_sync',
    });

    if (!dryRun) {
      const ts = adapter.serverTimestamp();
      if (needsTokenWrite) {
        pendingWrites.push({
          path: `complejos/${complexId}/${MEMBER_INVITE_TOKENS_SUBCOLLECTION}/${legacyToken}`,
          data: {
            ...expectedTokenDoc,
            updatedAt: ts,
          },
          merge: true,
        });
      }
      if (needsPrivateWrite) {
        const resolvedOwnerUid = String(
          privateData?.ownerUid || complexData.ownerUid || ''
        ).trim();
        pendingWrites.push({
          path: `complejos/${complexId}/${COMPLEX_PRIVATE_SUBCOLLECTION}/${COMPLEX_PRIVATE_OWNER_DOC_ID}`,
          data: {
            complexId,
            ...(resolvedOwnerUid ? { ownerUid: resolvedOwnerUid } : {}),
            memberInviteEnabled: true,
            memberInviteToken: legacyToken,
            updatedAt: ts,
          },
          merge: true,
        });
      }
    }
  }

  let appliedWrites = 0;
  if (!dryRun && pendingWrites.length > 0 && adapter.commitWrites) {
    await adapter.commitWrites(pendingWrites);
    appliedWrites = pendingWrites.length;
  }

  return {
    dryRun,
    environment: verifiedEnv.environment,
    projectId: verifiedEnv.projectId,
    databaseId: verifiedEnv.databaseId,
    totalComplexesScanned: complexesToScan.length,
    activeHistoricalFound,
    needsMaterializationCount,
    alreadyMaterializedCount,
    skippedDisabledOrInvalidCount,
    skippedSupersededCount,
    appliedWrites,
    items,
  };
}
