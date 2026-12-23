import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');
const INTRO_VIEW_PATH = path.join(ROOT_DIR, 'src', 'components', 'auth', 'IntroPresentationView.tsx');
const LANDING_VIEW_PATH = path.join(ROOT_DIR, 'src', 'components', 'LandingAuthView.tsx');

test('1. Assets oficiales de fondo y logo blanco existen en public/ y se reutilizan de forma estática', () => {
  const src = fs.readFileSync(INTRO_VIEW_PATH, 'utf8');

  const bgPath = '/assets/aistudio/e94f9191adb49f03cefcb043b9c5aa3a_0b8084e3.jpg';
  const logoPath = '/assets/jogo-logo-white.png';
  const fallbackLogoPath = '/logo-white.png';

  assert.equal(src.includes(bgPath), true);
  assert.equal(src.includes(logoPath), true);
  assert.equal(src.includes(fallbackLogoPath), true);

  assert.equal(fs.existsSync(path.join(ROOT_DIR, 'public', bgPath)), true);
  assert.equal(fs.existsSync(path.join(ROOT_DIR, 'public', logoPath)), true);
  assert.equal(fs.existsSync(path.join(ROOT_DIR, 'public', fallbackLogoPath)), true);

  // Fondo negro sólido y una única instancia estática de foto y logo fuera de la pista deslizable
  assert.equal(src.includes('#000000'), true);
  const bgImgMatches = src.match(/INTRO_BACKGROUND_SRC/g) || [];
  assert.equal(bgImgMatches.length, 2, 'La foto debe declararse una vez y renderizarse una sola vez');
  assert.equal(src.indexOf('INTRO_BACKGROUND_SRC') < src.indexOf('trackTransform'), true);
  assert.equal(src.indexOf('JOGO_LOGO_WHITE_SRC') < src.indexOf('trackTransform'), true);
});

test('2. Textos exactos, saltos de línea, estilos y botón Iniciar de ambas diapositivas', () => {
  const src = fs.readFileSync(INTRO_VIEW_PATH, 'utf8');

  // Diapositiva 1 exacta
  for (const line of [
    'Manejá tu',
    'complejo deportivo',
    'desde cualquier parte',
    'con tu teléfono',
  ]) {
    assert.equal(src.includes(line), true, `Falta línea de diapositiva 1: ${line}`);
  }

  // Diapositiva 2 exacta
  for (const line of [
    'Reservas, ventas,',
    'clientes, toda la',
    'información de tu',
    'negocio y más!',
    'Siempre a mano y fácil de usar',
  ]) {
    assert.equal(src.includes(line), true, `Falta línea de diapositiva 2: ${line}`);
  }

  // Botón Iniciar con verde oficial #019f3a, peso regular (no negrita) y más ancho que el bloque de texto
  assert.equal(src.includes('bg-[#019f3a]'), true);
  assert.equal(src.includes("backgroundColor: '#019f3a'"), true);
  assert.equal(src.includes('font-normal'), true);
  assert.equal(src.includes('Iniciar'), true);
  assert.equal(src.includes('px-[9.5%]'), true);
  assert.equal(src.includes('px-[6.5%]'), true);

  // Ambas diapositivas aplican px-[9.5%] en el contenedor interno y NO sobre <section>
  const sectionTags = src.match(/<section[\s\S]*?>/g) || [];
  assert.equal(sectionTags.length, 2, 'Deben existir exactamente 2 diapositivas <section>');
  for (const tag of sectionTags) {
    assert.equal(
      tag.includes('px-[9.5%]'),
      false,
      'No aplicar px-[9.5%] directamente sobre <section> (se resolvería contra el 200% de la pista)'
    );
  }
  const innerContainerMatches = src.match(/<div className="px-\[9\.5%\]">/g) || [];
  assert.equal(
    innerContainerMatches.length,
    3,
    'Título de diap. 1, título de diap. 2 y subtítulo de diap. 2 deben compartir div.px-[9.5%]'
  );

  // Tres espacios verticales iguales garantizados mediante gap uniforme hasta el borde superior de los puntos
  assert.equal(src.includes("gap: 'clamp(26px, 4.4dvh, 38px)'"), true);
  assert.equal(src.includes('pb-[calc(env(safe-area-inset-bottom)+18px+9px)]'), true);
});

test('3. Progreso en puntos, gestos horizontales fluidos sin librerías externas y controles de escritorio', () => {
  const src = fs.readFileSync(INTRO_VIEW_PATH, 'utf8');

  // Indicador de progreso (diap 1: blanco/gris, diap 2: blanco/blanco)
  assert.equal(src.includes('const isFilled = index <= activeSlide;'), true);
  assert.equal(src.includes("isFilled ? '#FFFFFF' : '#666666'"), true);

  // Gestos táctiles/puntero horizontales sin bloquear scroll vertical ni autoplay
  assert.equal(src.includes("touchAction: 'pan-y'"), true);
  assert.equal(src.includes('onPointerDown={handlePointerDown}'), true);
  assert.equal(src.includes('onPointerMove={handlePointerMove}'), true);
  assert.equal(src.includes('onPointerUp={handlePointerRelease}'), true);
  assert.equal(src.includes('setInterval'), false);

  // Controles de escritorio accesibles (teclado y flechas ocultas en móvil)
  assert.equal(src.includes("event.key === 'ArrowRight'"), true);
  assert.equal(src.includes("event.key === 'ArrowLeft'"), true);
  assert.equal(src.includes('hidden md:flex'), true);
});

test('4. Cero lecturas/escrituras de Firestore ni autenticación en la pantalla de presentación e integración limpia en LandingAuthView', () => {
  const introSrc = fs.readFileSync(INTRO_VIEW_PATH, 'utf8');
  const landingSrc = fs.readFileSync(LANDING_VIEW_PATH, 'utf8');

  for (const forbidden of [
    'firebase',
    'firestore',
    'getDoc',
    'getDocs',
    'onSnapshot',
    'setDoc',
    'addDoc',
    'updateDoc',
    'signInWith',
    'useFirebase',
  ]) {
    assert.equal(introSrc.includes(forbidden), false, `No debe importar/usar ${forbidden}`);
  }

  assert.equal(landingSrc.includes("import { IntroPresentationView } from './auth/IntroPresentationView';"), true);
  assert.equal(landingSrc.includes('<IntroPresentationView'), true);
  assert.equal(landingSrc.includes('initialSlide={introSlide}'), true);
  assert.equal(landingSrc.includes('onSlideChange={setIntroSlide}'), true);
  assert.equal(landingSrc.includes('onStart={handleStartFromPresentation}'), true);
  assert.equal(
    landingSrc.includes("if (showPresentation && entryMode === 'options' && !authError)"),
    true
  );
  assert.equal(landingSrc.includes('setShowPresentation(false);'), true);
  assert.equal(landingSrc.includes('setShowPresentation(true);'), true);
});
