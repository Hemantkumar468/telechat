import { apiFetch } from './api';

const urlBase64ToUint8Array = (base64String) => {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; i += 1) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
};

export const isPushSupported = () =>
  typeof window !== 'undefined' &&
  'serviceWorker' in navigator &&
  'PushManager' in window &&
  'Notification' in window;

export const registerCallServiceWorker = async () => {
  if (!isPushSupported()) return null;
  try {
    return await navigator.serviceWorker.register('/sw.js', { scope: '/' });
  } catch {
    return null;
  }
};

export const getCallPushStatus = async () => {
  if (!isPushSupported()) {
    return { supported: false, enabledOnServer: false, permission: 'unsupported', subscribed: false };
  }

  try {
    const [keyData, registration] = await Promise.all([
      apiFetch('/api/push/vapid-public-key'),
      registerCallServiceWorker(),
    ]);

    const existingSub = registration
      ? await registration.pushManager.getSubscription()
      : null;

    return {
      supported: true,
      enabledOnServer: Boolean(keyData?.enabled && keyData?.publicKey),
      publicKey: keyData?.publicKey || null,
      permission: Notification.permission,
      subscribed: Boolean(existingSub),
    };
  } catch {
    return {
      supported: true,
      enabledOnServer: false,
      permission: Notification.permission,
      subscribed: false,
    };
  }
};

export const syncExistingPushSubscription = async () => {
  if (!isPushSupported() || Notification.permission !== 'granted') return false;
  try {
    const registration = await registerCallServiceWorker();
    if (!registration) return false;
    const sub = await registration.pushManager.getSubscription();
    if (!sub) return false;
    await apiFetch('/api/push/subscribe', {
      method: 'POST',
      data: { subscription: sub.toJSON() },
    });
    return true;
  } catch {
    return false;
  }
};

export const subscribeToCallPush = async () => {
  if (!isPushSupported()) {
    throw new Error('Background notifications are not supported in this browser.');
  }

  const keyData = await apiFetch('/api/push/vapid-public-key');
  if (!keyData?.enabled || !keyData?.publicKey) {
    throw new Error('Background call alerts are not configured on the server yet.');
  }

  const permission =
    Notification.permission === 'granted'
      ? 'granted'
      : await Notification.requestPermission();

  if (permission !== 'granted') {
    throw new Error('Notification permission was not granted.');
  }

  const registration = await registerCallServiceWorker();
  if (!registration) {
    throw new Error('Could not register the notification service worker.');
  }

  let subscription = await registration.pushManager.getSubscription();
  if (!subscription) {
    subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(keyData.publicKey),
    });
  }

  await apiFetch('/api/push/subscribe', {
    method: 'POST',
    data: { subscription: subscription.toJSON() },
  });

  return subscription;
};
