import {
  collection,
  deleteField,
  doc,
  getDocs,
  writeBatch,
  type Firestore,
} from 'firebase/firestore';

export const CANONICAL_COMPLEX_COLLECTION = 'complejos' as const;
export const LEGACY_COMPLEX_COLLECTION = 'complexes' as const;

export const OPERATIONAL_COMPLEX_COLLECTIONS = [
  'bookings',
  'matches',
  'turnos',
  'users',
  'products',
  'categories',
  'inventory_movements',
  'batches',
  'operations',
  'financial_movements',
  'transactions',
  'booking_locks',
  'support_tickets',
  'payment_obligations',
  'idempotency_keys',
] as const;

export type MigrationAction =
  | 'noop'
  | 'update'
  | 'create'
  | 'delete'
  | 'conflict'
  | 'orphan'
  | 'unresolvable';

export interface DocumentMigrationPlan {
  collectionName: string;
  docId: string;
  action: MigrationAction;
  setFields: Record<string, any>;
  unsetKeys: string[];
  reason?: string;
}

export interface ComplexIdentityAuditSummary {
  totalScanned: number;
  noopCount: number;
  updateCount: number;
  createCount: number;
  deleteCount: number;
  conflictCount: number;
  orphanCount: number;
  unresolvableCount: number;
  byCollection: Record<
    string,
    {
      scanned: number;
      updates: number;
      creates: number;
      deletes: number;
      conflicts: number;
      orphans: number;
      unresolvables: number;
    }
  >;
  actionablePlans: DocumentMigrationPlan[];
  issues: DocumentMigrationPlan[];
}

export interface RunComplexIdentityMigrationOptions {
  dryRun?: boolean;
  deleteLegacyComplexesDocs?: boolean;
  collections?: string[];
}

export interface RunComplexIdentityMigrationResult {
  dryRun: boolean;
  appliedWrites: number;
  report: ComplexIdentityAuditSummary;
}

function cleanStr(value: unknown): string {
  return typeof value === 'string' ? value.trim() : value != null ? String(value).trim() : '';
}

function collectDistinctNonEmpty(values: Array<{ key: string; value: unknown }>): Array<{ key: string; value: string }> {
  const result: Array<{ key: string; value: string }> = [];
  for (const item of values) {
    const clean = cleanStr(item.value);
    if (clean) {
      result.push({ key: item.key, value: clean });
    }
  }
  return result;
}

/**
 * Planifica la migración idempotente de un documento en `complexes/{id}` hacia `complejos/{id}`.
 * Preserva ownership, roles/admins/memberships, horarios y configuración comercial sin pisar datos
 * canónicos incompatibles.
 */
export function planComplexRecordMigration(
  complexId: string,
  legacyData: Record<string, any> | null,
  existingCanonicalData: Record<string, any> | null
): DocumentMigrationPlan {
  const cleanId = cleanStr(complexId);
  if (!cleanId || !legacyData) {
    return {
      collectionName: LEGACY_COMPLEX_COLLECTION,
      docId: cleanId,
      action: 'noop',
      setFields: {},
      unsetKeys: [],
    };
  }

  if (!existingCanonicalData) {
    const normalizedPayload: Record<string, any> = {
      ...legacyData,
      id: cleanStr(legacyData.id) || cleanId,
    };
    return {
      collectionName: CANONICAL_COMPLEX_COLLECTION,
      docId: cleanId,
      action: 'create',
      setFields: normalizedPayload,
      unsetKeys: [],
      reason: `Copiar complejo legacy ${LEGACY_COMPLEX_COLLECTION}/${cleanId} -> ${CANONICAL_COMPLEX_COLLECTION}/${cleanId}`,
    };
  }

  const legacyOwner = cleanStr(legacyData.ownerUid);
  const canonicalOwner = cleanStr(existingCanonicalData.ownerUid);
  if (legacyOwner && canonicalOwner && legacyOwner !== canonicalOwner) {
    return {
      collectionName: LEGACY_COMPLEX_COLLECTION,
      docId: cleanId,
      action: 'conflict',
      setFields: {},
      unsetKeys: [],
      reason: `Conflicto ownerUid entre ${LEGACY_COMPLEX_COLLECTION}/${cleanId} (${legacyOwner}) y ${CANONICAL_COMPLEX_COLLECTION}/${cleanId} (${canonicalOwner})`,
    };
  }

  // Merge non-destructively only missing canonical fields
  const patch: Record<string, any> = {};
  for (const [key, val] of Object.entries(legacyData)) {
    if (val === undefined || val === null || val === '') continue;
    if (
      existingCanonicalData[key] === undefined ||
      existingCanonicalData[key] === null ||
      existingCanonicalData[key] === ''
    ) {
      patch[key] = val;
    }
  }

  if (Object.keys(patch).length === 0) {
    return {
      collectionName: CANONICAL_COMPLEX_COLLECTION,
      docId: cleanId,
      action: 'noop',
      setFields: {},
      unsetKeys: [],
      reason: `${LEGACY_COMPLEX_COLLECTION}/${cleanId} ya reflejado en ${CANONICAL_COMPLEX_COLLECTION}/${cleanId}`,
    };
  }

  return {
    collectionName: CANONICAL_COMPLEX_COLLECTION,
    docId: cleanId,
    action: 'update',
    setFields: patch,
    unsetKeys: [],
    reason: `Completar campos faltantes en ${CANONICAL_COMPLEX_COLLECTION}/${cleanId} desde ${LEGACY_COMPLEX_COLLECTION}/${cleanId}`,
  };
}

/**
 * Planifica la normalización idempotente de campos de identidad de complejo en cualquier documento
 * de colección operativa, `users` o `collaborators`.
 */
export function planDocumentComplexIdentityMigration(
  collectionName: string,
  docId: string,
  rawData: Record<string, any> | null | undefined,
  knownComplexIds?: Set<string>
): DocumentMigrationPlan {
  const data = rawData || {};

  if (collectionName === 'collaborators') {
    const activeEntries = collectDistinctNonEmpty([
      { key: 'activeComplexId', value: data.activeComplexId },
      { key: 'activeComplejoId', value: data.activeComplejoId },
    ]);
    const uniqueActiveIds = Array.from(new Set(activeEntries.map((e) => e.value)));
    if (uniqueActiveIds.length > 1) {
      return {
        collectionName,
        docId,
        action: 'conflict',
        setFields: {},
        unsetKeys: [],
        reason: `Conflicto entre activeComplexId y activeComplejoId: ${activeEntries.map((e) => `${e.key}=${e.value}`).join(', ')}`,
      };
    }

    const setFields: Record<string, any> = {};
    const unsetKeys: string[] = [];

    const resolvedActiveId = uniqueActiveIds[0] || '';
    if (resolvedActiveId && cleanStr(data.activeComplexId) !== resolvedActiveId) {
      setFields.activeComplexId = resolvedActiveId;
    }
    if ('activeComplejoId' in data) {
      unsetKeys.push('activeComplejoId');
    }

    if (Array.isArray(data.memberships)) {
      let membershipsChanged = false;
      const normalizedMemberships: any[] = [];
      for (const rawMem of data.memberships) {
        if (!rawMem || typeof rawMem !== 'object') {
          normalizedMemberships.push(rawMem);
          continue;
        }
        const mCid = cleanStr(rawMem.complexId);
        const mLegacyCid = cleanStr(rawMem.complejoId);
        if (mCid && mLegacyCid && mCid !== mLegacyCid) {
          return {
            collectionName,
            docId,
            action: 'conflict',
            setFields: {},
            unsetKeys: [],
            reason: `Conflicto en membership: complexId=${mCid} vs complejoId=${mLegacyCid}`,
          };
        }
        const finalCid = mCid || mLegacyCid;
        const finalName = cleanStr(rawMem.complexName) || cleanStr(rawMem.complejoName);
        const nextMem: Record<string, any> = { ...rawMem };
        if (finalCid && nextMem.complexId !== finalCid) {
          nextMem.complexId = finalCid;
          membershipsChanged = true;
        }
        if (finalName && nextMem.complexName !== finalName) {
          nextMem.complexName = finalName;
          membershipsChanged = true;
        }
        if ('complejoId' in nextMem) {
          delete nextMem.complejoId;
          membershipsChanged = true;
        }
        if ('complejoName' in nextMem) {
          delete nextMem.complejoName;
          membershipsChanged = true;
        }
        normalizedMemberships.push(nextMem);
      }

      if (membershipsChanged) {
        setFields.memberships = normalizedMemberships;
      }

      const derivedComplexIds = Array.from(
        new Set(normalizedMemberships.map((m) => cleanStr(m?.complexId)).filter(Boolean))
      );
      const existingComplexIds = Array.isArray(data.complexIds)
        ? data.complexIds.map((id: any) => cleanStr(id)).filter(Boolean)
        : [];
      const mergedComplexIds = Array.from(new Set([...existingComplexIds, ...derivedComplexIds]));
      if (
        mergedComplexIds.length !== existingComplexIds.length ||
        mergedComplexIds.some((id, idx) => existingComplexIds[idx] !== id)
      ) {
        setFields.complexIds = mergedComplexIds;
      }
    }

    if (
      knownComplexIds &&
      resolvedActiveId &&
      !knownComplexIds.has(resolvedActiveId)
    ) {
      return {
        collectionName,
        docId,
        action: 'orphan',
        setFields,
        unsetKeys,
        reason: `activeComplexId "${resolvedActiveId}" no existe en ${CANONICAL_COMPLEX_COLLECTION}`,
      };
    }

    if (Object.keys(setFields).length === 0 && unsetKeys.length === 0) {
      return { collectionName, docId, action: 'noop', setFields: {}, unsetKeys: [] };
    }

    return {
      collectionName,
      docId,
      action: 'update',
      setFields,
      unsetKeys,
      reason: 'Normalizar collaborator a activeComplexId y memberships canónicos',
    };
  }

  // Operational collections & users
  const idCandidates = collectDistinctNonEmpty([
    { key: 'complexId', value: data.complexId },
    { key: 'complejoId', value: data.complejoId },
    { key: 'originComplejoId', value: data.originComplejoId },
    { key: 'originComplexId', value: data.originComplexId },
  ]);
  const uniqueIds = Array.from(new Set(idCandidates.map((c) => c.value)));

  if (uniqueIds.length > 1) {
    return {
      collectionName,
      docId,
      action: 'conflict',
      setFields: {},
      unsetKeys: [],
      reason: `Múltiples complexId incompatibles en el mismo documento: ${idCandidates.map((c) => `${c.key}=${c.value}`).join(', ')}`,
    };
  }

  const resolvedComplexId = uniqueIds[0] || '';
  const nameCandidates = collectDistinctNonEmpty([
    { key: 'complexName', value: data.complexName },
    { key: 'complejoName', value: data.complejoName },
    { key: 'originComplejoName', value: data.originComplejoName },
  ]);
  const resolvedComplexName = nameCandidates[0]?.value || '';

  const legacyKeysPresent = [
    'complejoId',
    'complejoName',
    'originComplejoId',
    'originComplexId',
    'originComplejoName',
  ].filter((k) => k in data);

  // Global support tickets without complexId are valid if none of the keys are set
  if (!resolvedComplexId) {
    if (collectionName === 'support_tickets' && legacyKeysPresent.length === 0) {
      return { collectionName, docId, action: 'noop', setFields: {}, unsetKeys: [] };
    }
    return {
      collectionName,
      docId,
      action: 'unresolvable',
      setFields: {},
      unsetKeys: [],
      reason: `Documento sin complexId/complejoId resoluble`,
    };
  }

  if (knownComplexIds && !knownComplexIds.has(resolvedComplexId)) {
    return {
      collectionName,
      docId,
      action: 'orphan',
      setFields: {},
      unsetKeys: [],
      reason: `Referencia huérfana a complexId "${resolvedComplexId}" inexistente en ${CANONICAL_COMPLEX_COLLECTION}`,
    };
  }

  const setFields: Record<string, any> = {};
  if (cleanStr(data.complexId) !== resolvedComplexId) {
    setFields.complexId = resolvedComplexId;
  }
  if (resolvedComplexName && cleanStr(data.complexName) !== resolvedComplexName) {
    setFields.complexName = resolvedComplexName;
  }

  if (Object.keys(setFields).length === 0 && legacyKeysPresent.length === 0) {
    return { collectionName, docId, action: 'noop', setFields: {}, unsetKeys: [] };
  }

  return {
    collectionName,
    docId,
    action: 'update',
    setFields,
    unsetKeys: legacyKeysPresent,
    reason: `Normalizar a complexId="${resolvedComplexId}" y limpiar campos legacy (${legacyKeysPresent.join(', ') || 'ninguno'})`,
  };
}

export function buildComplexIdentityAuditReport(plans: DocumentMigrationPlan[]): ComplexIdentityAuditSummary {
  const summary: ComplexIdentityAuditSummary = {
    totalScanned: plans.length,
    noopCount: 0,
    updateCount: 0,
    createCount: 0,
    deleteCount: 0,
    conflictCount: 0,
    orphanCount: 0,
    unresolvableCount: 0,
    byCollection: {},
    actionablePlans: [],
    issues: [],
  };

  for (const plan of plans) {
    if (!summary.byCollection[plan.collectionName]) {
      summary.byCollection[plan.collectionName] = {
        scanned: 0,
        updates: 0,
        creates: 0,
        deletes: 0,
        conflicts: 0,
        orphans: 0,
        unresolvables: 0,
      };
    }
    const bucket = summary.byCollection[plan.collectionName];
    bucket.scanned += 1;

    switch (plan.action) {
      case 'noop':
        summary.noopCount += 1;
        break;
      case 'update':
        summary.updateCount += 1;
        bucket.updates += 1;
        summary.actionablePlans.push(plan);
        break;
      case 'create':
        summary.createCount += 1;
        bucket.creates += 1;
        summary.actionablePlans.push(plan);
        break;
      case 'delete':
        summary.deleteCount += 1;
        bucket.deletes += 1;
        summary.actionablePlans.push(plan);
        break;
      case 'conflict':
        summary.conflictCount += 1;
        bucket.conflicts += 1;
        summary.issues.push(plan);
        break;
      case 'orphan':
        summary.orphanCount += 1;
        bucket.orphans += 1;
        summary.issues.push(plan);
        break;
      case 'unresolvable':
        summary.unresolvableCount += 1;
        bucket.unresolvables += 1;
        summary.issues.push(plan);
        break;
    }
  }

  return summary;
}

/**
 * Ejecuta auditoría y (opcionalmente) migración por lotes idempotente sobre Firestore.
 * Por defecto corre en modo `dryRun: true` para inspección segura sin mutar datos.
 */
export async function runComplexIdentityAuditAndMigration(
  db: Firestore,
  options: RunComplexIdentityMigrationOptions = {}
): Promise<RunComplexIdentityMigrationResult> {
  const dryRun = options.dryRun !== false;
  const deleteLegacyComplexesDocs = Boolean(options.deleteLegacyComplexesDocs);
  const targetCollections = options.collections || [...OPERATIONAL_COMPLEX_COLLECTIONS];

  const [canonicalComplexSnap, legacyComplexSnap] = await Promise.all([
    getDocs(collection(db, CANONICAL_COMPLEX_COLLECTION)),
    getDocs(collection(db, LEGACY_COMPLEX_COLLECTION)),
  ]);

  const canonicalComplexMap = new Map<string, Record<string, any>>();
  for (const d of canonicalComplexSnap.docs) {
    canonicalComplexMap.set(d.id, d.data() || {});
  }

  const plans: DocumentMigrationPlan[] = [];
  const knownComplexIds = new Set<string>(canonicalComplexMap.keys());
  const migratableLegacyComplexIds: string[] = [];

  for (const legacyDoc of legacyComplexSnap.docs) {
    const existingCanonical = canonicalComplexMap.get(legacyDoc.id) || null;
    const plan = planComplexRecordMigration(legacyDoc.id, legacyDoc.data() || {}, existingCanonical);
    plans.push(plan);

    if (plan.action !== 'conflict') {
      knownComplexIds.add(legacyDoc.id);
      migratableLegacyComplexIds.push(legacyDoc.id);
      if (deleteLegacyComplexesDocs) {
        plans.push({
          collectionName: LEGACY_COMPLEX_COLLECTION,
          docId: legacyDoc.id,
          action: 'delete',
          setFields: {},
          unsetKeys: [],
          reason: `Eliminar documento legacy ${LEGACY_COMPLEX_COLLECTION}/${legacyDoc.id} migrado a ${CANONICAL_COMPLEX_COLLECTION}/${legacyDoc.id}`,
        });
      }
    }
  }

  // Collaborators
  const collaboratorsSnap = await getDocs(collection(db, 'collaborators'));
  for (const colabDoc of collaboratorsSnap.docs) {
    plans.push(
      planDocumentComplexIdentityMigration('collaborators', colabDoc.id, colabDoc.data(), knownComplexIds)
    );
  }

  // Operational collections & users
  for (const colName of targetCollections) {
    const colSnap = await getDocs(collection(db, colName));
    for (const d of colSnap.docs) {
      plans.push(
        planDocumentComplexIdentityMigration(colName, d.id, d.data(), knownComplexIds)
      );
    }
  }

  const report = buildComplexIdentityAuditReport(plans);
  let appliedWrites = 0;

  if (!dryRun && report.actionablePlans.length > 0) {
    const CHUNK_SIZE = 400;
    for (let i = 0; i < report.actionablePlans.length; i += CHUNK_SIZE) {
      const slice = report.actionablePlans.slice(i, i + CHUNK_SIZE);
      const batch = writeBatch(db);
      for (const plan of slice) {
        const ref = doc(db, plan.collectionName, plan.docId);
        if (plan.action === 'create') {
          batch.set(ref, plan.setFields, { merge: true });
          appliedWrites += 1;
        } else if (plan.action === 'update') {
          const updatePayload: Record<string, any> = { ...plan.setFields };
          for (const unsetKey of plan.unsetKeys) {
            updatePayload[unsetKey] = deleteField();
          }
          batch.set(ref, updatePayload, { merge: true });
          appliedWrites += 1;
        } else if (plan.action === 'delete') {
          batch.delete(ref);
          appliedWrites += 1;
        }
      }
      await batch.commit();
    }

    // Copy members and payment_obligations subcollections from legacy complexes/{id} -> complejos/{id}
    for (const legacyId of migratableLegacyComplexIds) {
      for (const subName of ['members', 'payment_obligations']) {
        const subSnap = await getDocs(collection(db, LEGACY_COMPLEX_COLLECTION, legacyId, subName));
        if (subSnap.empty) continue;
        const subBatch = writeBatch(db);
        for (const subDoc of subSnap.docs) {
          subBatch.set(
            doc(db, CANONICAL_COMPLEX_COLLECTION, legacyId, subName, subDoc.id),
            subDoc.data(),
            { merge: true }
          );
          appliedWrites += 1;
        }
        await subBatch.commit();
      }
    }
  }

  return {
    dryRun,
    appliedWrites,
    report,
  };
}
