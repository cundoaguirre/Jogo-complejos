import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');
const INDEX_HTML_PATH = path.join(ROOT_DIR, 'index.html');
const LANDING_VIEW_PATH = path.join(ROOT_DIR, 'src', 'components', 'LandingAuthView.tsx');
const LOGIN_FORM_PATH = path.join(ROOT_DIR, 'src', 'components', 'auth', 'EmailPasswordLoginForm.tsx');
const INTRO_VIEW_PATH = path.join(ROOT_DIR, 'src', 'components', 'auth', 'IntroPresentationView.tsx');

test('1. Tipografía Source Sans 3, fondo blanco y logo verde oficial de Jogo', () => {
  const indexHtml = fs.readFileSync(INDEX_HTML_PATH, 'utf8');
  const landingSrc = fs.readFileSync(LANDING_VIEW_PATH, 'utf8');

  assert.equal(indexHtml.includes('Source+Sans+3'), true);
  assert.equal(landingSrc.includes("font-['Source_Sans_3',system-ui,sans-serif]"), true);
  assert.equal(landingSrc.includes("backgroundColor: '#FFFFFF'"), true);

  const logoPath = '/assets/aistudio/Photoroom-20260208_161338_e1bc74ca.png';
  const fallbackLogoPath = '/Logo-jogo-blanco.jpg';
  assert.equal(landingSrc.includes(logoPath), true);
  assert.equal(landingSrc.includes(fallbackLogoPath), true);
  assert.equal(fs.existsSync(path.join(ROOT_DIR, 'public', logoPath)), true);
  assert.equal(fs.existsSync(path.join(ROOT_DIR, 'public', fallbackLogoPath)), true);
});

test('2. Encabezado, formulario, colores, dimensiones de botones y enlace Soy nuevo según referencia', () => {
  const landingSrc = fs.readFileSync(LANDING_VIEW_PATH, 'utf8');
  const formSrc = fs.readFileSync(LOGIN_FORM_PATH, 'utf8');
  const introSrc = fs.readFileSync(INTRO_VIEW_PATH, 'utf8');

  // Encabezado
  assert.equal(landingSrc.includes('Qué bueno que estés por acá!'), true);
  assert.equal(landingSrc.includes('Ingresa a tu cuenta o crea una nueva para comenzar.'), true);
  assert.equal(landingSrc.includes('text-[20px] font-bold'), true);
  assert.equal(landingSrc.includes('text-[12px] font-normal'), true);
  assert.equal(landingSrc.includes('#535353'), true);

  // Campos, etiquetas, placeholders y colores
  assert.equal(formSrc.includes('Correo electrónico*'), true);
  assert.equal(formSrc.includes('Escribe tu correo'), true);
  assert.equal(formSrc.includes('Contraseña*'), true);
  assert.equal(formSrc.includes('Ingresa tu contraseña'), true);
  assert.equal(formSrc.includes('#F4F5F7'), true);
  assert.equal(formSrc.includes('#535353'), true);
  assert.equal(formSrc.includes('text-[14px] font-bold'), true);
  assert.equal(formSrc.includes('Ocultar contraseña'), true);
  assert.equal(formSrc.includes('Mostrar contraseña'), true);

  // Botón Continuar con validación existente y estados #999494 / #019F3A
  assert.equal(formSrc.includes('validateEmailPasswordLogin({ email, password })'), true);
  assert.equal(formSrc.includes("isFormValid ? '#019F3A' : '#999494'"), true);
  assert.equal(formSrc.includes('disabled={!canSubmit}'), true);
  assert.equal(formSrc.includes('Continuar'), true);

  // Mismas dimensiones estructurales que Iniciar (IntroPresentationView) y botón Google
  const sharedButtonSize = 'h-[clamp(48px,7dvh,54px)] rounded-[7px]';
  assert.equal(introSrc.includes(sharedButtonSize), true);
  assert.equal(formSrc.includes(sharedButtonSize), true);
  assert.equal(landingSrc.includes(sharedButtonSize), true);

  // Separador "o", Google y Soy nuevo
  assert.equal(landingSrc.includes('>o<'), true);
  assert.equal(landingSrc.includes('Inicia sesión con '), true);
  assert.equal(landingSrc.includes('>Google<'), true);
  assert.equal(landingSrc.includes('Soy nuevo'), true);
  assert.equal(landingSrc.includes("style={{ color: '#019F3A' }}"), true);
  assert.equal(landingSrc.includes('underline'), true);
});

test('3. Flecha de retroceso minimalista y preservación de la diapositiva de presentación', () => {
  const landingSrc = fs.readFileSync(LANDING_VIEW_PATH, 'utf8');
  const introSrc = fs.readFileSync(INTRO_VIEW_PATH, 'utf8');

  assert.equal(landingSrc.includes('data-entry-action="back-to-intro"'), true);
  assert.equal(landingSrc.includes("color: '#999494'"), true);
  assert.equal(landingSrc.includes('aria-label="Volver a la presentación"'), true);
  assert.equal(landingSrc.includes('ArrowLeft'), false);
  assert.equal(landingSrc.includes('ChevronLeft'), true);
  assert.equal(
    landingSrc.includes('<ChevronLeft className="w-[22px] h-[22px]" strokeWidth={1.6} />'),
    true
  );
  assert.equal(landingSrc.includes('const [introSlide, setIntroSlide] = useState<0 | 1>(0);'), true);
  assert.equal(landingSrc.includes('setIntroSlide(currentSlide);'), true);
  assert.equal(landingSrc.includes('initialSlide={introSlide}'), true);
  assert.equal(landingSrc.includes('onSlideChange={setIntroSlide}'), true);

  assert.equal(introSrc.includes('initialSlide = 0'), true);
  assert.equal(introSrc.includes('onSlideChange'), true);
  assert.equal(introSrc.includes('onClick={() => onStart(activeSlide)}'), true);
});

test('4. Cero lecturas/escrituras de Firestore y lógica de autenticación existente preservada', () => {
  const landingSrc = fs.readFileSync(LANDING_VIEW_PATH, 'utf8');
  const formSrc = fs.readFileSync(LOGIN_FORM_PATH, 'utf8');

  for (const forbidden of ['getDoc', 'getDocs', 'onSnapshot', 'setDoc', 'addDoc', 'updateDoc']) {
    assert.equal(landingSrc.includes(forbidden), false);
    assert.equal(formSrc.includes(forbidden), false);
  }

  assert.equal(formSrc.includes('loginWithEmailAndPassword({ email, password }, authDepsOverride)'), true);
  assert.equal(landingSrc.includes('handleLoginWithGoogle'), true);
  assert.equal(landingSrc.includes('onStartRegister?.()'), true);
});
