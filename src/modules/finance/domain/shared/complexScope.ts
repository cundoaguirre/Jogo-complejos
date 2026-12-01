/**
 * Reglas puras de aislamiento/alcance por complejo para el módulo de Finanzas.
 *
 * Contratos:
 * - `matchesStrictComplexScope`: fuente única de verdad para consumidores de dominio
 *   consolidados (`summary.ts`, `reportMetrics.ts`, alineado con `financialMath.ts`).
 *   Normaliza con `trim().toLowerCase()` y excluye registros sin `complexId` ni `complejoId`
 *   cuando se consulta un subconjunto específico de complejos (`targetIds` no vacío).
 * - `matchesComplexScope`: compatibilidad histórica documentada para adaptadores de ingesta
 *   2D.1 (`/operations`, `/transactions`, `/bookings`, `/financial_movements`), conservando
 *   tolerancia a registros huérfanos sin identificador mientras normaliza `trim().toLowerCase()`.
 */

export interface ComplexScopedDoc {
  complexId?: string | null;
  complejoId?: string | null;
}

/**
 * Normaliza una lista de identificadores de complejo mediante `trim().toLowerCase()`,
 * descartando entradas vacías.
 */
export function normalizeTargetComplexIds(
  targetIds: ReadonlyArray<string>
): Set<string> {
  const normalized = new Set<string>();
  for (const id of targetIds) {
    if (id === null || id === undefined) continue;
    const clean = String(id).trim().toLowerCase();
    if (clean) {
      normalized.add(clean);
    }
  }
  return normalized;
}

function toAllowedSet(
  targetIds: ReadonlyArray<string> | ReadonlySet<string>
): ReadonlySet<string> {
  return targetIds instanceof Set
    ? targetIds
    : normalizeTargetComplexIds(targetIds as ReadonlyArray<string>);
}

function extractNormalizedComplexIds(doc: ComplexScopedDoc): {
  c1: string;
  c2: string;
} {
  const c1 = doc.complexId ? String(doc.complexId).trim().toLowerCase() : '';
  const c2 = doc.complejoId ? String(doc.complejoId).trim().toLowerCase() : '';
  return { c1, c2 };
}

/**
 * Aislamiento estricto multi-complejo (fuente única de verdad para resumen financiero
 * y métricas operativas). Si `targetIds` está vacío, conserva la política global (`true`).
 */
export function matchesStrictComplexScope(
  doc: ComplexScopedDoc,
  targetIds: ReadonlyArray<string> | ReadonlySet<string>
): boolean {
  const allowedIds = toAllowedSet(targetIds);
  if (allowedIds.size === 0) return true;
  const { c1, c2 } = extractNormalizedComplexIds(doc);
  return Boolean((c1 && allowedIds.has(c1)) || (c2 && allowedIds.has(c2)));
}

/**
 * Compatibilidad histórica documentada para adaptadores de ingesta 2D.1:
 * `(!complexId && !complejoId) || matches`. No endurecer sin migrar datos heredados.
 */
export function matchesComplexScope(
  doc: ComplexScopedDoc,
  targetIds: ReadonlyArray<string>
): boolean {
  const allowedIds = normalizeTargetComplexIds(targetIds);
  if (allowedIds.size === 0) return true;
  const { c1, c2 } = extractNormalizedComplexIds(doc);
  if (!c1 && !c2) return true;
  return Boolean((c1 && allowedIds.has(c1)) || (c2 && allowedIds.has(c2)));
}
