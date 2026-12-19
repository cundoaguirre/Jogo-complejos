import { getMessaging, getToken, onMessage, isSupported } from 'firebase/messaging';
import { doc, setDoc, serverTimestamp } from 'firebase/firestore';
import {
  db,
  app,
  FIREBASE_ENVIRONMENT,
  FIREBASE_PROJECT_ID,
  FIREBASE_VAPID_KEY,
} from './firebase';

export async function requestNotificationPermissionAndGetToken(complexId: string): Promise<string | null> {
  try {
    if (typeof window === 'undefined') return null;

    if (app.options.projectId !== FIREBASE_PROJECT_ID) {
      console.warn('[FCM] Abortando registro de notificaciones por discrepancia de proyecto Firebase.');
      return null;
    }

    if (!FIREBASE_VAPID_KEY) {
      console.info(
        `[FCM] Notificaciones Push omitidas en entorno ${FIREBASE_ENVIRONMENT}: VITE_FIREBASE_VAPID_KEY no configurada.`
      );
      return null;
    }

    const supported = await isSupported();
    if (!supported) {
      console.warn('[FCM] Notificaciones Push no soportadas en este navegador.');
      return null;
    }

    if (!('Notification' in window)) return null;

    const permission = await Notification.requestPermission();
    if (permission !== 'granted') {
      console.log('[FCM] Permiso de notificaciones denegado por el usuario.');
      return null;
    }

    // Registrar el service worker correspondiente al entorno compilado evitando caché HTTP obsoleto
    const registration = await navigator.serviceWorker.register('/firebase-messaging-sw.js', {
      updateViaCache: 'none',
    });
    try {
      await registration.update();
    } catch {
      // Actualización en segundo plano no bloqueante
    }
    const messaging = getMessaging(app);

    const token = await getToken(messaging, {
      vapidKey: FIREBASE_VAPID_KEY,
      serviceWorkerRegistration: registration
    });

    if (token && complexId) {
      const tokenRef = doc(db, 'complejos', complexId, 'fcm_tokens', token);
      await setDoc(tokenRef, {
        token,
        complexId,
        platform: /iPhone|iPad|iPod|Android/i.test(navigator.userAgent) ? 'mobile' : 'desktop',
        userAgent: navigator.userAgent,
        updatedAt: serverTimestamp(),
        createdAt: serverTimestamp()
      }, { merge: true });

      console.log('[FCM] Token registrado con éxito para el complejo:', complexId);
      return token;
    }
    return null;
  } catch (error) {
    console.error('[FCM] Error al solicitar token de notificación:', error);
    return null;
  }
}

export async function initForegroundNotificationListener(onNotificationReceived?: (payload: any) => void) {
  try {
    if (typeof window === 'undefined') return;
    if (!FIREBASE_VAPID_KEY || app.options.projectId !== FIREBASE_PROJECT_ID) return;

    const supported = await isSupported();
    if (!supported) return;

    const messaging = getMessaging(app);
    return onMessage(messaging, (payload) => {
      console.log('[FCM] Notificación recibida en primer plano:', payload);
      onNotificationReceived?.(payload);
    });
  } catch (err) {
    console.warn('[FCM] Error inicializando listener foreground:', err);
  }
}
