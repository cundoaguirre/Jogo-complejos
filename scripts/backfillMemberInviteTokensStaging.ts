/**
 * Procedimiento manual de backfill para invitaciones históricas `member-*` en Staging.
 *
 * Seguridad y restricciones:
 * - Solo se ejecuta contra el proyecto Staging (`jogo-complejos-staging`, DB `(default)`).
 * - Corre en modo `--dry-run` por defecto (sin escrituras).
 * - Para ejecutar escrituras reales requiere explícitamente `--apply --confirm=BACKFILL_STAGING_MEMBER_INVITES`
 *   y credenciales autorizadas en Staging (Admin Tester) vía variables de entorno.
 * - No imprime ni exporta PII (sin emails, teléfonos, nombres personales ni tokens).
 * - Nunca se importa desde la app, Vite, servidor o tests automáticos.
 */

import { initializeApp } from 'firebase/app';
import { getAuth, signInWithEmailAndPassword, signOut } from 'firebase/auth';
import { getFirestore } from 'firebase/firestore';
import { resolveFirebaseEnvironment } from '../src/lib/firebaseEnvironment';
import {
  STAGING_BACKFILL_CONFIRM_PHRASE,
  STAGING_BACKFILL_DATABASE_ID,
  STAGING_BACKFILL_PROJECT_ID,
  assertStagingBackfillEnvironment,
  createFirestoreBackfillAdapter,
  runHistoricalMemberInviteBackfill,
} from '../src/lib/memberInviteBackfillStaging';

interface CliArgs {
  apply: boolean;
  confirmPhrase: string;
  limit?: number;
}

function parseArgs(argv: string[]): CliArgs {
  let apply = false;
  let confirmPhrase = '';
  let limit: number | undefined;

  for (const arg of argv) {
    if (arg === '--apply') {
      apply = true;
    } else if (arg === '--dry-run') {
      apply = false;
    } else if (arg.startsWith('--confirm=')) {
      confirmPhrase = arg.slice('--confirm='.length).trim();
    } else if (arg.startsWith('--limit=')) {
      const parsed = Number(arg.slice('--limit='.length).trim());
      if (Number.isFinite(parsed) && parsed > 0) {
        limit = Math.floor(parsed);
      }
    }
  }

  return { apply, confirmPhrase, limit };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const targetEnv = (process.env.JOGO_TARGET_ENV || process.env.VITE_APP_ENV || 'staging').trim();
  const resolved = resolveFirebaseEnvironment({
    mode: 'staging',
    command: 'build',
    env: process.env as Record<string, string | undefined>,
  });

  assertStagingBackfillEnvironment({
    environment: targetEnv,
    projectId: resolved.projectId,
    databaseId: resolved.firestoreDatabaseId || STAGING_BACKFILL_DATABASE_ID,
  });

  if (args.apply && args.confirmPhrase !== STAGING_BACKFILL_CONFIRM_PHRASE) {
    throw new Error(
      `Confirmación explícita requerida para aplicar escrituras: --apply --confirm=${STAGING_BACKFILL_CONFIRM_PHRASE}`
    );
  }

  const email = (process.env.STAGING_BACKFILL_ADMIN_EMAIL || '').trim();
  const password = (process.env.STAGING_BACKFILL_ADMIN_PASSWORD || '').trim();
  if (!email || !password) {
    throw new Error(
      `Faltan credenciales de Admin Staging en variables de entorno (STAGING_BACKFILL_ADMIN_EMAIL / STAGING_BACKFILL_ADMIN_PASSWORD) para autenticar contra ${STAGING_BACKFILL_PROJECT_ID}.`
    );
  }

  const app = initializeApp(resolved.firebaseConfig, `staging-member-invite-backfill-${Date.now()}`);
  const auth = getAuth(app);
  const db = getFirestore(app, STAGING_BACKFILL_DATABASE_ID);

  try {
    await signInWithEmailAndPassword(auth, email, password);
    const adapter = createFirestoreBackfillAdapter(db);
    const summary = await runHistoricalMemberInviteBackfill(adapter, {
      environmentContext: {
        environment: 'staging',
        projectId: resolved.projectId,
        databaseId: resolved.firestoreDatabaseId || STAGING_BACKFILL_DATABASE_ID,
      },
      dryRun: !args.apply,
      applyWrites: args.apply,
      confirmPhrase: args.confirmPhrase,
      limit: args.limit,
    });

    console.log(JSON.stringify(summary, null, 2));
  } finally {
    await signOut(auth).catch(() => {});
  }
}

main().catch((err) => {
  console.error('[BackfillStaging] Error:', err?.message || err);
  process.exit(1);
});
