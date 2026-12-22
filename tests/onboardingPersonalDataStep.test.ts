import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');
const HEADER_PATH = path.join(ROOT_DIR, 'src', 'components', 'onboarding', 'OnboardingHeader.tsx');
const PROGRESS_PATH = path.join(ROOT_DIR, 'src', 'components', 'onboarding', 'OnboardingProgressBar.tsx');
const STEP_PATH = path.join(ROOT_DIR, 'src', 'components', 'onboarding', 'PersonalDataStep.tsx');
const PHONE_PATH = path.join(ROOT_DIR, 'src', 'components', 'shared', 'PhoneInput.tsx');
const ONBOARDING_PATH = path.join(ROOT_DIR, 'src', 'components', 'OnboardingComplexView.tsx');

test('1. OnboardingHeader y OnboardingProgressBar son reutilizables y respetan colores y jerarquía', () => {
  const headerSrc = fs.readFileSync(HEADER_PATH, 'utf8');
  const progressSrc = fs.readFileSync(PROGRESS_PATH, 'utf8');

  // Logo verde oficial de Jogo existente
  assert.equal(headerSrc.includes('/assets/aistudio/Photoroom-20260208_161338_e1bc74ca.png'), true);
  assert.equal(headerSrc.includes('/Logo-jogo-blanco.jpg'), true);
  assert.equal(headerSrc.includes("color: '#999494'"), true);
  assert.equal(headerSrc.includes('{currentStep} de {totalSteps}'), true);
  assert.equal(headerSrc.includes('data-onboarding-action="back"'), true);

  // Barra de 3 segmentos no interactiva con #019F3A activo y #999494 inactivo
  assert.equal(progressSrc.includes('role="progressbar"'), true);
  assert.equal(progressSrc.includes('const isActive = index < safeCurrent;'), true);
  assert.equal(progressSrc.includes("isActive ? '#019F3A' : '#999494'"), true);
  assert.equal(progressSrc.includes('<button'), false);
});

test('2. PersonalDataStep cumple tipografía Source Sans 3, orden de campos, teléfono unificado y botón Avanzar', () => {
  const stepSrc = fs.readFileSync(STEP_PATH, 'utf8');
  const phoneSrc = fs.readFileSync(PHONE_PATH, 'utf8');

  assert.equal(stepSrc.includes("font-['Source_Sans_3',system-ui,sans-serif]"), true);
  assert.equal(stepSrc.includes('Datos personales'), true);
  assert.equal(stepSrc.includes('Creemos tu cuenta en un instante'), true);
  assert.equal(stepSrc.includes('#545454'), true);
  assert.equal(stepSrc.includes('#999494'), true);
  assert.equal(stepSrc.includes('text-[20px] font-bold'), true);
  assert.equal(stepSrc.includes('text-[12px] font-normal'), true);
  assert.equal(stepSrc.includes('text-[12px] font-bold'), true);

  // Orden exacto: Nombre y apellido -> Teléfono personal -> Correo electrónico
  const idxName = stepSrc.indexOf('Nombre y apellido*');
  const idxPhone = stepSrc.indexOf('Teléfono personal*');
  const idxEmail = stepSrc.indexOf('Correo electrónico*');
  assert.ok(idxName > 0 && idxPhone > idxName && idxEmail > idxPhone);

  // Teléfono unificado con separador vertical blanco
  assert.equal(stepSrc.includes('variant="onboardingMinimal"'), true);
  assert.equal(phoneSrc.includes('onboardingMinimal:'), true);
  assert.equal(phoneSrc.includes('border-r-[4px] border-white'), true);
  assert.equal(phoneSrc.includes("backgroundColor: '#F4F5F7'"), true);

  // Botón Avanzar usa las mismas dimensiones que Iniciar/Continuar y estados #999494 / #019F3A
  assert.equal(stepSrc.includes('Avanzar'), true);
  assert.equal(stepSrc.includes('h-[clamp(48px,7dvh,54px)] rounded-[7px]'), true);
  assert.equal(stepSrc.includes("isValid ? '#019F3A' : '#999494'"), true);
  assert.equal(stepSrc.includes('disabled={!isValid}'), true);
});

test('3. OnboardingComplexView preserva validación existente, vinculación de datos y cero lecturas extras', () => {
  const onboardingSrc = fs.readFileSync(ONBOARDING_PATH, 'utf8');
  const headerSrc = fs.readFileSync(HEADER_PATH, 'utf8');
  const progressSrc = fs.readFileSync(PROGRESS_PATH, 'utf8');
  const stepSrc = fs.readFileSync(STEP_PATH, 'utf8');

  assert.equal(onboardingSrc.includes('validateComplexOnboardingStep2'), true);
  assert.equal(onboardingSrc.includes('isValid={isPersonalDataValid}'), true);
  assert.equal(onboardingSrc.includes('currentStep={1}'), true);
  assert.equal(onboardingSrc.includes('totalSteps={3}'), true);
  assert.equal(onboardingSrc.includes('onNext={handleNextStep}'), true);
  assert.equal(onboardingSrc.includes('onBack={handlePrevStep}'), true);
  assert.equal(onboardingSrc.includes('ownerName,'), true);
  assert.equal(onboardingSrc.includes('ownerEmail,'), true);
  assert.equal(onboardingSrc.includes('ownerPhone,'), true);
  assert.equal(onboardingSrc.includes('ownerPhoneCountryCode,'), true);

  for (const forbidden of ['firebase', 'firestore', 'getDoc', 'getDocs', 'onSnapshot', 'setDoc', 'addDoc', 'updateDoc']) {
    assert.equal(headerSrc.includes(forbidden), false);
    assert.equal(progressSrc.includes(forbidden), false);
    assert.equal(stepSrc.includes(forbidden), false);
  }
});
