import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  FINANCE_AMOUNTS_HIDDEN_STORAGE_KEY,
  loadFinanceAmountsHidden,
  saveFinanceAmountsHidden,
  type FinancePreferenceStorage
} from '../../src/modules/finance/domain/visibilityPreference';

function createMemoryStorage(initial: Record<string, string> = {}): FinancePreferenceStorage & { data: Map<string, string> } {
  const data = new Map<string, string>(Object.entries(initial));
  return {
    data,
    getItem(key: string) {
      return data.has(key) ? data.get(key)! : null;
    },
    setItem(key: string, value: string) {
      data.set(key, String(value));
    }
  };
}

test('JOGO SAAS — FINANZAS: persistencia local de visibilidad de montos', async (t) => {
  await t.test('1. Primera carga sin preferencia guardada mantiene montos visibles (false)', () => {
    const storage = createMemoryStorage();
    assert.equal(loadFinanceAmountsHidden(storage), false);
    assert.equal(storage.data.size, 0);
  });

  await t.test('2. Valor inválido o corrupto cae de forma segura a visible (false)', () => {
    for (const invalidValue of ['', 'yes', '1', 'TRUE', 'null', 'undefined', 'corrupt']) {
      const storage = createMemoryStorage({ [FINANCE_AMOUNTS_HIDDEN_STORAGE_KEY]: invalidValue });
      assert.equal(loadFinanceAmountsHidden(storage), false);
    }
  });

  await t.test('3. Ocultar montos persiste "true" y se conserva al reingresar o reiniciar', () => {
    const storage = createMemoryStorage();
    assert.equal(saveFinanceAmountsHidden(true, storage), true);
    assert.equal(storage.getItem(FINANCE_AMOUNTS_HIDDEN_STORAGE_KEY), 'true');

    // Simula salir de Finanzas y volver / cerrar y reiniciar la aplicación
    assert.equal(loadFinanceAmountsHidden(storage), true);
  });

  await t.test('4. Mostrar montos persiste "false" y se conserva al reingresar o reiniciar', () => {
    const storage = createMemoryStorage({ [FINANCE_AMOUNTS_HIDDEN_STORAGE_KEY]: 'true' });
    assert.equal(loadFinanceAmountsHidden(storage), true);

    assert.equal(saveFinanceAmountsHidden(false, storage), true);
    assert.equal(storage.getItem(FINANCE_AMOUNTS_HIDDEN_STORAGE_KEY), 'false');

    // Simula salir de Finanzas y volver / cerrar y reiniciar la aplicación
    assert.equal(loadFinanceAmountsHidden(storage), false);
  });

  await t.test('5. Almacenamiento no disponible o bloqueado degrada sin errores', () => {
    assert.equal(loadFinanceAmountsHidden(null), false);
    assert.equal(saveFinanceAmountsHidden(true, null), false);

    const throwingStorage: FinancePreferenceStorage = {
      getItem() {
        throw new Error('SecurityError');
      },
      setItem() {
        throw new Error('QuotaExceededError');
      }
    };
    assert.equal(loadFinanceAmountsHidden(throwingStorage), false);
    assert.equal(saveFinanceAmountsHidden(true, throwingStorage), false);
  });

  await t.test('6. Integración en App.tsx inicializa desde helper local, persiste al alternar, sincroniza ícono y no usa Firestore', () => {
    const helperSource = fs.readFileSync(
      path.resolve('src/modules/finance/domain/visibilityPreference.ts'),
      'utf8'
    );
    assert.doesNotMatch(helperSource, /from\s+['"]firebase|setDoc\s*\(|updateDoc\s*\(|addDoc\s*\(/i);

    const appSource = fs.readFileSync(path.resolve('src/App.tsx'), 'utf8');
    assert.match(
      appSource,
      /const \[isFinanceAmountsHidden, setIsFinanceAmountsHidden\] = useState<boolean>\(\(\) =>\s*loadFinanceAmountsHidden\(\)\s*\);/
    );
    assert.match(
      appSource,
      /const next = !isFinanceAmountsHidden;\s*setIsFinanceAmountsHidden\(next\);\s*saveFinanceAmountsHidden\(next\);/
    );
    assert.match(appSource, /aria-pressed=\{isFinanceAmountsHidden\}/);
    assert.match(appSource, /aria-label=\{isFinanceAmountsHidden \? 'Mostrar montos financieros' : 'Ocultar montos financieros'\}/);
    assert.match(appSource, /title=\{isFinanceAmountsHidden \? 'Mostrar montos' : 'Ocultar montos'\}/);
    assert.match(appSource, /\{isFinanceAmountsHidden \?\s*\(\s*<EyeOff size=\{15\} strokeWidth=\{2\} \/>\s*\)\s*:\s*\(\s*<Eye size=\{15\} strokeWidth=\{2\} \/>\s*\)\}/);
    assert.match(appSource, /isAmountsHidden=\{isFinanceAmountsHidden\}/);
  });
});
